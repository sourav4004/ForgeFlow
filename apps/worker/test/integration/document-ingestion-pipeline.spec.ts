import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
} from '@flowforge/contracts';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  DocumentRepository,
  DocumentRetrievalRepository,
  DocumentStatus,
  getTestDatabaseUrl,
  LocalPrivateDocumentStorage,
  OutboxDeliveryRepository,
  OutboxStatus,
  Prisma,
  verifyLiveTestDatabaseIdentity,
  WorkspaceRole,
  type PrismaClient,
} from '@flowforge/database';
import {
  buildDocumentRecoveryBullMqJobId,
  buildDocumentRecoveryJobData,
  DEFAULT_MAX_RECOVERY_CYCLES,
  DOCUMENT_INGESTION_JOB_NAME,
  DocumentIngestionOutboxRelay,
  DocumentIngestionProcessor,
  DocumentIngestionQueueWorker,
  scheduleExpiredDocumentRecovery,
} from '../../src/ingestion/index.js';
import {
  EmbeddingProviderError,
  type EmbeddingProvider,
} from '../../src/llm/gemini-embedding-provider.js';
import { createBullMqConnectionOptions } from '../../src/queue/execution-queue-contracts.js';
import { assertTestRedisUrl, getTestRedisUrl } from '../../src/queue/redis-test-safety.js';
import { FlowForgeWorkerService } from '../../src/worker-service.js';

function deterministicKeywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = new Array<number>(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0);
  vec[0] = lower.includes('rotation') || lower.includes('credential') ? 1 : 0.05;
  vec[1] = lower.includes('retention') || lower.includes('backup') ? 1 : 0.05;
  vec[2] = lower.includes('lunch') || lower.includes('tacos') ? 1 : 0.05;
  return vec;
}

describe('Phase 3E-A Live Document Ingestion Pipeline (PostgreSQL + pgvector + Redis/BullMQ)', () => {
  const dbUrl = getTestDatabaseUrl();
  const redisUrl = getTestRedisUrl();
  const suffix = randomUUID().slice(0, 8);
  const queueName = `flowforge-doc-it-${suffix}`;
  const execQueueName = `flowforge-exec-untouched-${suffix}`;

  let prisma: PrismaClient;
  let docRepo: DocumentRepository;
  let retrievalRepo: DocumentRetrievalRepository;
  let outboxRepo: OutboxDeliveryRepository;
  let storageDir: string;
  let storage: LocalPrivateDocumentStorage;
  let queue: Queue;
  let execQueue: Queue;

  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdDocumentIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let ownerUserId: string;
  let workspaceAId: string;
  let workspaceBId: string;

  const fakeEmbeddingProvider: EmbeddingProvider = {
    model: DEFAULT_GEMINI_EMBEDDING_MODEL,
    dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
    async embedDocumentChunks(chunks) {
      return chunks.map((c) => deterministicKeywordVector(c.content));
    },
    async embedQuery(query) {
      return deterministicKeywordVector(query);
    },
  };

  beforeAll(async () => {
    assertTestDatabaseUrl(dbUrl);
    assertTestRedisUrl(redisUrl);
    prisma = createPrismaClient({ connectionString: dbUrl });
    await prisma.$connect();
    await verifyLiveTestDatabaseIdentity(prisma);

    docRepo = new DocumentRepository(prisma);
    retrievalRepo = new DocumentRetrievalRepository(prisma);
    outboxRepo = new OutboxDeliveryRepository(prisma);

    storageDir = await mkdtemp(join(tmpdir(), 'flowforge-worker-ingest-'));
    storage = new LocalPrivateDocumentStorage(storageDir);
    await storage.ensureReady();

    const connection = createBullMqConnectionOptions(redisUrl);
    queue = new Queue(queueName, { connection });
    execQueue = new Queue(execQueueName, { connection });
    await queue.waitUntilReady();
    await execQueue.waitUntilReady();

    const owner = await prisma.user.create({
      data: { email: `ingest-it-${suffix}@flowforge.local`, name: 'Ingest IT Owner' },
      select: { id: true },
    });
    ownerUserId = owner.id;
    createdUserIds.add(owner.id);

    const wsA = await prisma.workspace.create({
      data: { name: `Ingest A ${suffix}`, slug: `ingest-a-${suffix}` },
      select: { id: true },
    });
    workspaceAId = wsA.id;
    createdWorkspaceIds.add(wsA.id);

    const wsB = await prisma.workspace.create({
      data: { name: `Ingest B ${suffix}`, slug: `ingest-b-${suffix}` },
      select: { id: true },
    });
    workspaceBId = wsB.id;
    createdWorkspaceIds.add(wsB.id);

    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: ownerUserId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceBId, userId: ownerUserId, role: WorkspaceRole.OWNER },
      ],
    });
  });

  afterAll(async () => {
    try {
      await queue?.obliterate({ force: true }).catch(() => undefined);
      await queue?.close().catch(() => undefined);
      await execQueue?.obliterate({ force: true }).catch(() => undefined);
      await execQueue?.close().catch(() => undefined);

      if (createdOutboxIds.size > 0) {
        await prisma.outboxEvent.deleteMany({ where: { id: { in: [...createdOutboxIds] } } });
      }
      if (createdDocumentIds.size > 0) {
        await prisma.document.deleteMany({ where: { id: { in: [...createdDocumentIds] } } });
      }
      if (createdWorkspaceIds.size > 0) {
        await prisma.workspaceMember.deleteMany({
          where: { workspaceId: { in: [...createdWorkspaceIds] } },
        });
        await prisma.workspace.deleteMany({ where: { id: { in: [...createdWorkspaceIds] } } });
      }
      if (createdUserIds.size > 0) {
        await prisma.user.deleteMany({ where: { id: { in: [...createdUserIds] } } });
      }
    } finally {
      await prisma?.$disconnect();
      if (storageDir) {
        await rm(storageDir, { recursive: true, force: true });
      }
    }
  });

  it('ingests a document asynchronously via outbox -> relay -> BullMQ -> worker -> pgvector -> retrieval', async () => {
    const markdown = [
      '# Security Controls',
      '',
      'Production credential rotation happens strictly every 90 days across all services.',
      '',
      '# Cafeteria',
      '',
      'Lunch menu serves tacos on Tuesday afternoons.',
    ].join('\n');

    const stored = await storage.put(Buffer.from(markdown, 'utf8'));
    const created = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Security Handbook',
        originalFilename: 'security.md',
        mimeType: 'text/markdown',
        fileSizeBytes: stored.fileSizeBytes,
        sha256: stored.sha256,
        storageKey: stored.storageKey,
      },
    );
    createdDocumentIds.add(created.document.id);
    createdOutboxIds.add(created.outboxEventId);

    const processor = new DocumentIngestionProcessor({
      workerId: `worker-it-${suffix}`,
      documentRepo: docRepo,
      storage,
      embeddingProvider: fakeEmbeddingProvider,
      maxChunkChars: 120,
      chunkOverlapChars: 20,
      leaseDurationMs: 20_000,
    });

    const consumer = new DocumentIngestionQueueWorker({
      queueName,
      connection: createBullMqConnectionOptions(redisUrl),
      processor,
      concurrency: 1,
      leaseDurationMs: 20_000,
    });
    await consumer.waitUntilReady();

    try {
      const relay = new DocumentIngestionOutboxRelay({
        outboxRepo,
        queue,
        leaseOwner: `relay-it-${suffix}`,
        batchSize: 10,
      });

      const cycle = await relay.runOnce();
      expect(cycle.claimedCount).toBeGreaterThanOrEqual(1);
      expect(cycle.dispatchedCount).toBeGreaterThanOrEqual(1);

      // Verify execution queue stayed completely untouched
      expect(await execQueue.getWaitingCount()).toBe(0);

      // Wait for worker completion
      let doc = await docRepo.getDocument(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        created.document.id,
      );
      for (let i = 0; i < 60 && doc.status !== DocumentStatus.READY; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        doc = await docRepo.getDocument(
          { actorUserId: ownerUserId, workspaceId: workspaceAId },
          created.document.id,
        );
      }

      expect(doc.status).toBe(DocumentStatus.READY);
      expect(doc.chunkCount).toBeGreaterThanOrEqual(2);
      expect(doc.embeddingModel).toBe(DEFAULT_GEMINI_EMBEDDING_MODEL);
      expect(doc.embeddingDimensions).toBe(DOCUMENT_EMBEDDING_DIMENSIONS);

      const outbox = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: created.outboxEventId },
      });
      expect(outbox.status).toBe(OutboxStatus.PROCESSED);

      // Semantic search ranks the rotation chunk #1 in workspace A and returns 0 in workspace B
      const queryVec = await fakeEmbeddingProvider.embedQuery('credential rotation');
      const hitsA = await retrievalRepo.searchSimilarChunks({
        workspaceId: workspaceAId,
        queryEmbedding: queryVec,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        topK: 3,
      });
      expect(hitsA.length).toBeGreaterThanOrEqual(1);
      expect(hitsA[0]!.content).toContain('rotation');
      expect(hitsA[0]!.documentId).toBe(created.document.id);

      const hitsB = await retrievalRepo.searchSimilarChunks({
        workspaceId: workspaceBId,
        queryEmbedding: queryVec,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        topK: 3,
      });
      expect(hitsB).toEqual([]);

      // Duplicate delivery skips already-READY document idempotently
      const duplicate = await processor.processDocument(created.document.id);
      expect(duplicate).toEqual({
        action: 'skipped',
        reason: 'skipped_ready',
        documentId: created.document.id,
      });
    } finally {
      await consumer.close();
    }
  });

  it('recovers an expired PROCESSING document lease via bounded BullMQ recovery job with dedup and transient retry (R3)', async () => {
    const stored = await storage.put(
      Buffer.from('Nightly backup retention policy requires 30 daily snapshots.', 'utf8'),
    );
    const created = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Backup Policy',
        originalFilename: 'backup.txt',
        mimeType: 'text/plain',
        fileSizeBytes: stored.fileSizeBytes,
        sha256: stored.sha256,
        storageKey: stored.storageKey,
      },
    );
    createdDocumentIds.add(created.document.id);
    createdOutboxIds.add(created.outboxEventId);

    // Simulate dead worker holding an expired lease
    const crashed = await docRepo.claimDocumentForIngestion(
      'crashed-worker',
      created.document.id,
      20_000,
    );
    expect(crashed.outcome).toBe('claimed');
    await prisma.$executeRaw(
      Prisma.sql`
        UPDATE "Document"
        SET "leaseExpiresAt" = NOW() - INTERVAL '10 seconds'
        WHERE "id" = ${created.document.id}
      `,
    );

    const expiredIds = await docRepo.findExpiredProcessingDocumentIds(20);
    expect(expiredIds).toContain(created.document.id);

    const recoveryQueueName = `flowforge-doc-rec-it-${suffix}`;
    const recConn = createBullMqConnectionOptions(redisUrl);
    const recoveryQueue = new Queue(recoveryQueueName, { connection: recConn });
    await recoveryQueue.waitUntilReady();

    let attempts = 0;
    const flakyProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      async embedDocumentChunks(chunks) {
        attempts += 1;
        if (attempts === 1) {
          throw new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', 'Transient 429 on recovery', {
            retryable: true,
            httpStatus: 429,
          });
        }
        return chunks.map((c) => deterministicKeywordVector(c.content));
      },
      async embedQuery(query) {
        return deterministicKeywordVector(query);
      },
    };

    const recoveryProcessor = new DocumentIngestionProcessor({
      workerId: `recovery-worker-${suffix}`,
      documentRepo: docRepo,
      storage,
      embeddingProvider: flakyProvider,
      leaseDurationMs: 20_000,
    });
    const recoveryWorker = new DocumentIngestionQueueWorker({
      queueName: recoveryQueueName,
      connection: recConn,
      processor: recoveryProcessor,
      concurrency: 1,
      leaseDurationMs: 20_000,
    });
    await recoveryWorker.waitUntilReady();

    try {
      // Concurrent recovery sweeps submit the exact same deterministic BullMQ jobId;
      // BullMQ atomically deduplicates them into a single Redis job.
      const [sched1, sched2] = await Promise.all([
        scheduleExpiredDocumentRecovery({
          queue: recoveryQueue,
          documentRepo: docRepo,
          documentId: created.document.id,
          workerId: `recovery-sweep-${suffix}`,
          leaseDurationMs: 20_000,
          jobOptions: { attempts: 3, backoff: { type: 'fixed', delay: 30 } },
        }),
        scheduleExpiredDocumentRecovery({
          queue: recoveryQueue,
          documentRepo: docRepo,
          documentId: created.document.id,
          workerId: `recovery-sweep-${suffix}`,
          leaseDurationMs: 20_000,
          jobOptions: { attempts: 3, backoff: { type: 'fixed', delay: 30 } },
        }),
      ]);
      expect(sched1.action).toBe('scheduled');
      expect(sched2.action).toBe('scheduled');
      if (sched1.action === 'scheduled' && sched2.action === 'scheduled') {
        expect(sched1.jobId).toBe(sched2.jobId);
        const sched3 = await scheduleExpiredDocumentRecovery({
          queue: recoveryQueue,
          documentRepo: docRepo,
          documentId: created.document.id,
          workerId: `recovery-sweep-${suffix}`,
          leaseDurationMs: 20_000,
          jobOptions: { attempts: 3, backoff: { type: 'fixed', delay: 30 } },
        });
        expect(['already_scheduled', 'skipped_active_lease', 'skipped_ready']).toContain(
          sched3.action,
        );
      }
      const counts = await recoveryQueue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'completed',
        'failed',
      );
      const totalJobs = Object.values(counts).reduce((sum, n) => sum + n, 0);
      expect(totalJobs).toBe(1);

      // Wait for BullMQ recovery job to survive transient attempt 1 and succeed on attempt 2
      let doc = await docRepo.getDocument(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        created.document.id,
      );
      for (let i = 0; i < 80 && doc.status !== DocumentStatus.READY; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        doc = await docRepo.getDocument(
          { actorUserId: ownerUserId, workspaceId: workspaceAId },
          created.document.id,
        );
      }
      expect(attempts).toBe(2);
      expect(doc.status).toBe(DocumentStatus.READY);
      expect(doc.chunkCount).toBe(1);
    } finally {
      await recoveryWorker.close();
      await recoveryQueue.obliterate({ force: true }).catch(() => undefined);
      await recoveryQueue.close().catch(() => undefined);
    }
  });

  it('prevents recovery stranding across retained completed/failed jobs, handles DB outage recovery, and eliminates sweep starvation (Fixes A, B, C)', async () => {
    const conn = createBullMqConnectionOptions(redisUrl);
    const fixQueueName = `flowforge-doc-fixab-${suffix}`;
    const unusedExecQueueName = `flowforge-exec-fixab-${suffix}`;
    const fixQueue = new Queue(fixQueueName, { connection: conn });
    await fixQueue.waitUntilReady();

    const makeExpiredDoc = async (label: string, fixedExpiredAt?: Date) => {
      const stored = await storage.put(Buffer.from(`Recovery body for ${label}.`, 'utf8'));
      const created = await docRepo.createDocumentWithOutbox(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        {
          displayName: label,
          originalFilename: `${label.toLowerCase().replace(/\s+/g, '-')}.txt`,
          mimeType: 'text/plain',
          fileSizeBytes: stored.fileSizeBytes,
          sha256: stored.sha256,
          storageKey: stored.storageKey,
        },
      );
      createdDocumentIds.add(created.document.id);
      createdOutboxIds.add(created.outboxEventId);
      await docRepo.claimDocumentForIngestion('dead-w', created.document.id, 20_000);
      if (fixedExpiredAt) {
        await prisma.document.update({
          where: { id: created.document.id },
          data: { leaseExpiresAt: fixedExpiredAt },
        });
      } else {
        await prisma.$executeRaw(
          Prisma.sql`UPDATE "Document" SET "leaseExpiresAt" = NOW() - INTERVAL '10 seconds' WHERE "id" = ${created.document.id}`,
        );
      }
      return created.document.id;
    };

    try {
      // --- Fix A: Retained completed + retained failed recovery jobs with expired PROCESSING -> cycle 2 -> cycle 3 -> RECOVERY_EXHAUSTED ---
      const stuckDocId = await makeExpiredDoc('Stuck Doc FixA');
      const failWorker = new DocumentIngestionQueueWorker({
        queueName: fixQueueName,
        connection: conn,
        processor: {
          processDocument: async () => {
            throw new Error(
              'postgresql://dbuser:LiveSanitizeSecret42@db.internal:5432/flowforge_test',
            );
          },
        },
        concurrency: 1,
        leaseDurationMs: 20_000,
      });
      await failWorker.waitUntilReady();

      try {
        // Cycle 1 fails with sanitized BullMQ failedReason (Fix C live check!)
        const c1 = await scheduleExpiredDocumentRecovery({
          queue: fixQueue,
          documentRepo: docRepo,
          documentId: stuckDocId,
          workerId: 'sweep-fixa',
          jobOptions: { attempts: 1 },
        });
        expect(c1).toMatchObject({ action: 'scheduled', cycle: 1 });
        const j1Id = buildDocumentRecoveryBullMqJobId(stuckDocId, 1);
        let j1State = await (await fixQueue.getJob(j1Id))?.getState();
        for (let i = 0; i < 60 && j1State !== 'failed'; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          j1State = await (await fixQueue.getJob(j1Id))?.getState();
        }
        const j1Refreshed = await fixQueue.getJob(j1Id);
        expect(j1State).toBe('failed');
        expect(j1Refreshed?.failedReason ?? '').not.toContain('LiveSanitizeSecret42');
        expect(j1Refreshed?.failedReason ?? '').not.toContain('db.internal');

        // Retained failed cycle 1 MUST advance to cycle 2 (not already_scheduled!)
        const c2 = await scheduleExpiredDocumentRecovery({
          queue: fixQueue,
          documentRepo: docRepo,
          documentId: stuckDocId,
          workerId: 'sweep-fixa',
          jobOptions: { attempts: 1 },
        });
        expect(c2).toMatchObject({ action: 'scheduled', cycle: 2 });
        const j2Id = buildDocumentRecoveryBullMqJobId(stuckDocId, 2);
        let j2State = await (await fixQueue.getJob(j2Id))?.getState();
        for (let i = 0; i < 60 && j2State !== 'failed'; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          j2State = await (await fixQueue.getJob(j2Id))?.getState();
        }
        expect(j2State).toBe('failed');

        // Cycle 3 scheduled & fails
        const c3 = await scheduleExpiredDocumentRecovery({
          queue: fixQueue,
          documentRepo: docRepo,
          documentId: stuckDocId,
          workerId: 'sweep-fixa',
          jobOptions: { attempts: 1 },
        });
        expect(c3).toMatchObject({ action: 'scheduled', cycle: DEFAULT_MAX_RECOVERY_CYCLES });
        const j3Id = buildDocumentRecoveryBullMqJobId(stuckDocId, 3);
        let j3State = await (await fixQueue.getJob(j3Id))?.getState();
        for (let i = 0; i < 60 && j3State !== 'failed'; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          j3State = await (await fixQueue.getJob(j3Id))?.getState();
        }
        expect(j3State).toBe('failed');
      } finally {
        await failWorker.close();
      }

      // All 3 recovery cycles retained as failed while DB is still expired PROCESSING -> RECOVERY_EXHAUSTED
      const exh = await scheduleExpiredDocumentRecovery({
        queue: fixQueue,
        documentRepo: docRepo,
        documentId: stuckDocId,
        workerId: 'sweep-fixa',
        leaseDurationMs: 20_000,
      });
      expect(exh).toEqual({
        action: 'exhausted_marked_failed',
        documentId: stuckDocId,
        cycles: 3,
      });
      const exhDoc = await docRepo.getDocument(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        stuckDocId,
      );
      expect(exhDoc.status).toBe(DocumentStatus.FAILED);
      expect(exhDoc.failureCode).toBe('RECOVERY_EXHAUSTED');

      // Retained completed cycle 1 job with expired PROCESSING MUST advance to cycle 2
      const completedRetainDocId = await makeExpiredDoc('Retained Completed FixA');
      const completeStubWorker = new DocumentIngestionQueueWorker({
        queueName: fixQueueName,
        connection: conn,
        processor: {
          processDocument: async () => ({
            action: 'skipped',
            reason: 'simulated_premature_completion',
            documentId: completedRetainDocId,
          }),
        },
        concurrency: 1,
        leaseDurationMs: 20_000,
      });
      await completeStubWorker.waitUntilReady();
      try {
        await fixQueue.add(
          DOCUMENT_INGESTION_JOB_NAME,
          buildDocumentRecoveryJobData(completedRetainDocId, 1),
          { jobId: buildDocumentRecoveryBullMqJobId(completedRetainDocId, 1), attempts: 1 },
        );
        const cj1Id = buildDocumentRecoveryBullMqJobId(completedRetainDocId, 1);
        let cj1State = await (await fixQueue.getJob(cj1Id))?.getState();
        for (let i = 0; i < 60 && cj1State !== 'completed'; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          cj1State = await (await fixQueue.getJob(cj1Id))?.getState();
        }
        expect(cj1State).toBe('completed');
      } finally {
        await completeStubWorker.close();
      }

      const advanceAfterCompleted = await scheduleExpiredDocumentRecovery({
        queue: fixQueue,
        documentRepo: docRepo,
        documentId: completedRetainDocId,
        workerId: 'sweep-fixa',
        jobOptions: { attempts: 1 },
      });
      expect(advanceAfterCompleted).toMatchObject({ action: 'scheduled', cycle: 2 });

      // --- Fix 1: Missing cycle 1 with retained delayed cycle 2 MUST NOT recreate cycle 1 in Redis ---
      const gapDocId = await makeExpiredDoc('Gap Cycle Fix1');
      await fixQueue.add(DOCUMENT_INGESTION_JOB_NAME, buildDocumentRecoveryJobData(gapDocId, 2), {
        jobId: buildDocumentRecoveryBullMqJobId(gapDocId, 2),
        delay: 60_000,
      });
      const gapResult = await scheduleExpiredDocumentRecovery({
        queue: fixQueue,
        documentRepo: docRepo,
        documentId: gapDocId,
        workerId: 'sweep-fix1',
      });
      expect(gapResult).toEqual({
        action: 'already_scheduled',
        documentId: gapDocId,
        jobId: buildDocumentRecoveryBullMqJobId(gapDocId, 2),
        cycle: 2,
        state: 'delayed',
      });
      expect(await fixQueue.getJob(buildDocumentRecoveryBullMqJobId(gapDocId, 1))).toBeUndefined();
      expect(await fixQueue.getJob(buildDocumentRecoveryBullMqJobId(gapDocId, 3))).toBeUndefined();

      // Missing cycle 1 with terminal cycle 2 MUST schedule cycle 3 (never cycle 1)
      const gapTermDocId = await makeExpiredDoc('Gap Terminal Fix1');
      const termWorker = new DocumentIngestionQueueWorker({
        queueName: fixQueueName,
        connection: conn,
        processor: {
          processDocument: async () => {
            throw new Error('simulated terminal failure');
          },
        },
        concurrency: 1,
        leaseDurationMs: 20_000,
      });
      await termWorker.waitUntilReady();
      try {
        await fixQueue.add(
          DOCUMENT_INGESTION_JOB_NAME,
          buildDocumentRecoveryJobData(gapTermDocId, 2),
          { jobId: buildDocumentRecoveryBullMqJobId(gapTermDocId, 2), attempts: 1 },
        );
        const gt2Id = buildDocumentRecoveryBullMqJobId(gapTermDocId, 2);
        let gt2State = await (await fixQueue.getJob(gt2Id))?.getState();
        for (let i = 0; i < 60 && gt2State !== 'failed'; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          gt2State = await (await fixQueue.getJob(gt2Id))?.getState();
        }
        expect(gt2State).toBe('failed');
      } finally {
        await termWorker.close();
      }
      const gtNext = await scheduleExpiredDocumentRecovery({
        queue: fixQueue,
        documentRepo: docRepo,
        documentId: gapTermDocId,
        workerId: 'sweep-fix1',
        jobOptions: { attempts: 1 },
      });
      expect(gtNext).toMatchObject({ action: 'scheduled', cycle: 3 });
      expect(
        await fixQueue.getJob(buildDocumentRecoveryBullMqJobId(gapTermDocId, 1)),
      ).toBeUndefined();
      expect(
        await fixQueue.getJob(buildDocumentRecoveryBullMqJobId(gapTermDocId, 2)),
      ).toBeDefined();
      expect(
        await fixQueue.getJob(buildDocumentRecoveryBullMqJobId(gapTermDocId, 3)),
      ).toBeDefined();

      // Clean up Fix A / Fix 1 docs before starvation test
      await fixQueue.obliterate({ force: true });
      await prisma.document.deleteMany({
        where: { id: { in: [stuckDocId, completedRetainDocId, gapDocId, gapTermDocId] } },
      });
      createdDocumentIds.delete(stuckDocId);
      createdDocumentIds.delete(completedRetainDocId);
      createdDocumentIds.delete(gapDocId);
      createdDocumentIds.delete(gapTermDocId);

      // --- Fix B: Fair keyset cursor prevents starvation across 11+ equal-timestamp expired docs ---
      const identicalExpiry = new Date(Date.now() - 60_000);
      const batchDocIds: string[] = [];
      for (let i = 0; i < 23; i += 1) {
        batchDocIds.push(await makeExpiredDoc(`Starve ${i}`, identicalExpiry));
      }
      // Verify strict deterministic keyset pagination across 3 batches (10 + 10 + 3) with equal timestamps
      const p1 = await docRepo.findExpiredProcessingDocuments(10, null);
      const p2 = await docRepo.findExpiredProcessingDocuments(10, {
        leaseExpiresAt: p1[p1.length - 1]!.leaseExpiresAt,
        id: p1[p1.length - 1]!.id,
      });
      const p3 = await docRepo.findExpiredProcessingDocuments(10, {
        leaseExpiresAt: p2[p2.length - 1]!.leaseExpiresAt,
        id: p2[p2.length - 1]!.id,
      });
      const seen = new Set([...p1, ...p2, ...p3].map((r) => r.id));
      expect(p1).toHaveLength(10);
      expect(p2).toHaveLength(10);
      expect(p3.length).toBeGreaterThanOrEqual(3);
      for (const id of batchDocIds) {
        expect(seen.has(id)).toBe(true);
      }

      // Block the oldest 10 docs with delayed (non-terminal) cycle-1 recovery jobs
      const sortedFirst10 = p1.map((r) => r.id);
      for (const id of sortedFirst10) {
        await fixQueue.add(DOCUMENT_INGESTION_JOB_NAME, buildDocumentRecoveryJobData(id, 1), {
          jobId: buildDocumentRecoveryBullMqJobId(id, 1),
          delay: 60_000,
        });
      }

      // Run FlowForgeWorkerService sweeps consecutively (never call start(), so no background worker consumes delayed jobs)
      const sweepService = new FlowForgeWorkerService({
        nodeEnv: 'test',
        databaseUrl: dbUrl,
        redisUrl,
        queueName: unusedExecQueueName,
        ingestionQueueName: fixQueueName,
        storageRoot: storageDir,
        documentMaxPdfPages: 200,
        workerId: `sweep-starve-${suffix}`,
        concurrency: 1,
        outboxPollIntervalMs: 1_000,
        outboxBatchSize: 5,
        outboxLeaseDurationMs: 30_000,
        outboxMaxAttempts: 5,
        executionLeaseDurationMs: 30_000,
        executionHeartbeatIntervalMs: 10_000,
        executionSweepIntervalMs: 15_000,
        llm: null,
        embedding: null,
      });
      try {
        // Sweep 1 inspects oldest 10 (all blocked as delayed -> 0 newly scheduled), advances cursor
        const s1 = await sweepService.sweepExpiredRunningExecutions();
        expect(s1).toBe(0);
        // Sweep 2 inspects next 10 (schedules docs 11..20!)
        const s2 = await sweepService.sweepExpiredRunningExecutions();
        expect(s2).toBe(10);
        // Sweep 3 inspects final batch (schedules remaining 3+)
        const s3 = await sweepService.sweepExpiredRunningExecutions();
        expect(s3).toBeGreaterThanOrEqual(3);
      } finally {
        await sweepService.stop();
        const unusedExecQueue = new Queue(unusedExecQueueName, { connection: conn });
        try {
          await unusedExecQueue.obliterate({ force: true }).catch(() => undefined);
        } finally {
          await unusedExecQueue.close().catch(() => undefined);
        }
      }
    } finally {
      await fixQueue.obliterate({ force: true }).catch(() => undefined);
      await fixQueue.close().catch(() => undefined);
    }
  });

  it('ingests a real PDF end-to-end into pgvector, transitions final-attempt retries to FAILED, and succeeds after transient retry', async () => {
    const buildPdf = (text: string): Buffer => {
      const content = `BT\n/F1 12 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
      const objs = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
        '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
        `5 0 obj\n<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}endstream\nendobj\n`,
      ];
      let body = '%PDF-1.4\n';
      const offsets: number[] = [0];
      for (const o of objs) {
        offsets.push(Buffer.byteLength(body, 'ascii'));
        body += o;
      }
      const xref = Buffer.byteLength(body, 'ascii');
      body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
      for (let i = 1; i < offsets.length; i += 1) {
        body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return Buffer.from(body, 'ascii');
    };

    // 1. Real PDF -> extraction -> chunking -> fake embeddings -> pgvector -> retrieval
    const pdfStored = await storage.put(buildPdf('Credential rotation policy PDF fixture'));
    const pdfCreated = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'PDF Policy',
        originalFilename: 'policy.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: pdfStored.fileSizeBytes,
        sha256: pdfStored.sha256,
        storageKey: pdfStored.storageKey,
      },
    );
    createdDocumentIds.add(pdfCreated.document.id);
    createdOutboxIds.add(pdfCreated.outboxEventId);

    const pdfProcessor = new DocumentIngestionProcessor({
      workerId: `pdf-worker-${suffix}`,
      documentRepo: docRepo,
      storage,
      embeddingProvider: fakeEmbeddingProvider,
      leaseDurationMs: 20_000,
    });
    const pdfOutcome = await pdfProcessor.processDocument(pdfCreated.document.id);
    expect(pdfOutcome.action).toBe('completed');
    if (pdfOutcome.action === 'completed') {
      expect(pdfOutcome.document.pageCount).toBe(1);
      expect(pdfOutcome.document.chunkCount).toBe(1);
    }
    const pdfHits = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      queryEmbedding: await fakeEmbeddingProvider.embedQuery('rotation'),
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      documentIds: [pdfCreated.document.id],
      topK: 1,
    });
    expect(pdfHits[0]?.pageNumber).toBe(1);
    expect(pdfHits[0]?.content).toContain('Credential rotation policy PDF fixture');

    // 2. Real BullMQ retry exhaustion (attempts: 3) -> DB Document FAILED + BullMQ job failed + skipped_failed
    const exStored = await storage.put(Buffer.from('Always rate-limited document body.', 'utf8'));
    const exCreated = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Exhausted Retry Doc',
        originalFilename: 'exhaust.txt',
        mimeType: 'text/plain',
        fileSizeBytes: exStored.fileSizeBytes,
        sha256: exStored.sha256,
        storageKey: exStored.storageKey,
      },
    );
    createdDocumentIds.add(exCreated.document.id);
    createdOutboxIds.add(exCreated.outboxEventId);

    const retryQueueName = `flowforge-doc-retry-it-${suffix}`;
    const conn = createBullMqConnectionOptions(redisUrl);
    const retryQueue = new Queue(retryQueueName, { connection: conn });
    await retryQueue.waitUntilReady();

    let retrySuccessAttempts = 0;
    const mixedProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      async embedDocumentChunks(chunks) {
        if (chunks[0]?.content.includes('rate-limited')) {
          throw new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', 'HTTP 429 rate limited', {
            retryable: true,
            httpStatus: 429,
          });
        }
        retrySuccessAttempts += 1;
        if (retrySuccessAttempts === 1) {
          throw new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', 'Transient 429', {
            retryable: true,
            httpStatus: 429,
          });
        }
        return chunks.map((c) => deterministicKeywordVector(c.content));
      },
      async embedQuery(query) {
        return deterministicKeywordVector(query);
      },
    };

    const mixedProcessor = new DocumentIngestionProcessor({
      workerId: `retry-worker-${suffix}`,
      documentRepo: docRepo,
      storage,
      embeddingProvider: mixedProvider,
      leaseDurationMs: 20_000,
    });
    const retryWorker = new DocumentIngestionQueueWorker({
      queueName: retryQueueName,
      connection: conn,
      processor: mixedProcessor,
      concurrency: 1,
      leaseDurationMs: 20_000,
    });
    await retryWorker.waitUntilReady();

    try {
      const exhaustJob = await retryQueue.add(
        'ingest-document',
        {
          schemaVersion: 1,
          outboxEventId: exCreated.outboxEventId,
          documentId: exCreated.document.id,
        },
        {
          jobId: `doc-ex-${suffix}`,
          attempts: 3,
          backoff: { type: 'fixed', delay: 30 },
        },
      );
      let exState = await exhaustJob.getState();
      for (let i = 0; i < 80 && exState !== 'failed'; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        exState = await exhaustJob.getState();
      }
      const exRefreshed = await retryQueue.getJob(exhaustJob.id!);
      expect(exState).toBe('failed');
      expect(exRefreshed?.attemptsMade).toBe(3);

      const dbExhausted = await docRepo.getDocument(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        exCreated.document.id,
      );
      expect(dbExhausted.status).toBe(DocumentStatus.FAILED);
      expect(dbExhausted.failureCode).toBe('EMBEDDING_RATE_LIMITED');
      expect(dbExhausted.chunkCount).toBe(0);
      expect(
        (await docRepo.claimDocumentForIngestion('late-worker', exCreated.document.id, 20_000))
          .outcome,
      ).toBe('skipped_failed');

      // 3. Successful ingestion after 1 transient retryable failure
      const recStored = await storage.put(Buffer.from('Recovered backup document text.', 'utf8'));
      const recCreated = await docRepo.createDocumentWithOutbox(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        {
          displayName: 'Transient Recovery Doc',
          originalFilename: 'recover.txt',
          mimeType: 'text/plain',
          fileSizeBytes: recStored.fileSizeBytes,
          sha256: recStored.sha256,
          storageKey: recStored.storageKey,
        },
      );
      createdDocumentIds.add(recCreated.document.id);
      createdOutboxIds.add(recCreated.outboxEventId);

      const recJob = await retryQueue.add(
        'ingest-document',
        {
          schemaVersion: 1,
          outboxEventId: recCreated.outboxEventId,
          documentId: recCreated.document.id,
        },
        {
          jobId: `doc-rec-${suffix}`,
          attempts: 3,
          backoff: { type: 'fixed', delay: 30 },
        },
      );
      let recState = await recJob.getState();
      for (let i = 0; i < 80 && recState !== 'completed'; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        recState = await recJob.getState();
      }
      expect(recState).toBe('completed');
      expect(retrySuccessAttempts).toBe(2);
      const dbRecovered = await docRepo.getDocument(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        recCreated.document.id,
      );
      expect(dbRecovered.status).toBe(DocumentStatus.READY);
      expect(dbRecovered.chunkCount).toBe(1);

      // 4. Synthetic secret thrown by provider never appears in BullMQ failedReason or DB failureMessage (R5)
      const secSecret = 'AIzaSyBullMqLiveSecretLeakCheck1234567890';
      const secStored = await storage.put(Buffer.from('Secret failure leak check doc.', 'utf8'));
      const secCreated = await docRepo.createDocumentWithOutbox(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        {
          displayName: 'Secret Redaction Doc',
          originalFilename: 'secret.txt',
          mimeType: 'text/plain',
          fileSizeBytes: secStored.fileSizeBytes,
          sha256: secStored.sha256,
          storageKey: secStored.storageKey,
        },
      );
      createdDocumentIds.add(secCreated.document.id);
      createdOutboxIds.add(secCreated.outboxEventId);

      const secretQueueName = `flowforge-doc-sec-it-${suffix}`;
      const secConn = createBullMqConnectionOptions(redisUrl);
      const secretQueue = new Queue(secretQueueName, { connection: secConn });
      await secretQueue.waitUntilReady();
      const secretWorker = new DocumentIngestionQueueWorker({
        queueName: secretQueueName,
        connection: secConn,
        processor: new DocumentIngestionProcessor({
          workerId: `sec-worker-${suffix}`,
          documentRepo: docRepo,
          storage,
          embeddingProvider: {
            model: DEFAULT_GEMINI_EMBEDDING_MODEL,
            dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedDocumentChunks: async () => {
              throw Object.assign(new Error(`Boom ${secSecret}`), {
                cause: new Error(`x-goog-api-key=${secSecret}`),
              });
            },
            embedQuery: async () => deterministicKeywordVector('q'),
          },
          leaseDurationMs: 20_000,
        }),
        concurrency: 1,
        leaseDurationMs: 20_000,
      });
      await secretWorker.waitUntilReady();
      try {
        const secJob = await secretQueue.add(
          'ingest-document',
          {
            schemaVersion: 1,
            outboxEventId: secCreated.outboxEventId,
            documentId: secCreated.document.id,
          },
          { jobId: `doc-sec-${suffix}`, attempts: 1 },
        );
        let secState = await secJob.getState();
        for (let i = 0; i < 60 && secState !== 'failed'; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          secState = await secJob.getState();
        }
        const refreshedSecJob = await secretQueue.getJob(secJob.id!);
        expect(secState).toBe('failed');
        expect(refreshedSecJob?.failedReason ?? '').not.toContain(secSecret);

        const dbSec = await docRepo.getDocument(
          { actorUserId: ownerUserId, workspaceId: workspaceAId },
          secCreated.document.id,
        );
        expect(dbSec.status).toBe(DocumentStatus.FAILED);
        expect(dbSec.failureMessage ?? '').not.toContain(secSecret);
      } finally {
        await secretWorker.close();
        await secretQueue.obliterate({ force: true }).catch(() => undefined);
        await secretQueue.close().catch(() => undefined);
      }
    } finally {
      await retryWorker.close();
      await retryQueue.obliterate({ force: true }).catch(() => undefined);
      await retryQueue.close().catch(() => undefined);
    }
  });
});
