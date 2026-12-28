import { randomUUID } from 'node:crypto';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  DOCUMENT_PARSER_VERSION,
} from '@flowforge/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AccessDeniedError,
  assertTestDatabaseUrl,
  CHUNK_INSERT_BATCH_SIZE,
  createPrismaClient,
  DOCUMENT_AGGREGATE_TYPE,
  DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
  DocumentLeaseConflictError,
  DocumentRepository,
  DocumentRetrievalRepository,
  DocumentStatus,
  getTestDatabaseUrl,
  OutboxStatus,
  Prisma,
  ResourceNotFoundError,
  ValidationFailedError,
  verifyLiveTestDatabaseIdentity,
  WorkspaceRole,
  type PrismaClient,
} from '../../src/index.js';

function makeBasisVector(
  primaryIndex: number,
  secondaryIndex?: number,
  secondaryWeight = 0,
): number[] {
  const vec = new Array<number>(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0);
  vec[primaryIndex] = 1;
  if (secondaryIndex !== undefined && secondaryWeight !== 0) {
    vec[secondaryIndex] = secondaryWeight;
  }
  return vec;
}

describe('@flowforge/database - Live PostgreSQL + pgvector Document Persistence & Retrieval', () => {
  const connectionUrl = getTestDatabaseUrl();
  const suffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let docRepo: DocumentRepository;
  let retrievalRepo: DocumentRetrievalRepository;

  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdDocumentIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let ownerUserId: string;
  let memberUserId: string;
  let outsiderUserId: string;
  let workspaceAId: string;
  let workspaceBId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    client = createPrismaClient({ connectionString: connectionUrl });
    await client.$connect();
    await verifyLiveTestDatabaseIdentity(client);

    docRepo = new DocumentRepository(client);
    retrievalRepo = new DocumentRetrievalRepository(client);

    const owner = await client.user.create({
      data: { email: `pgv-owner-${suffix}@flowforge.local`, name: 'PGV Owner' },
      select: { id: true },
    });
    ownerUserId = owner.id;
    createdUserIds.add(owner.id);

    const member = await client.user.create({
      data: { email: `pgv-member-${suffix}@flowforge.local`, name: 'PGV Member' },
      select: { id: true },
    });
    memberUserId = member.id;
    createdUserIds.add(member.id);

    const outsider = await client.user.create({
      data: { email: `pgv-outsider-${suffix}@flowforge.local`, name: 'PGV Outsider' },
      select: { id: true },
    });
    outsiderUserId = outsider.id;
    createdUserIds.add(outsider.id);

    const wsA = await client.workspace.create({
      data: { name: `PGV A ${suffix}`, slug: `pgv-a-${suffix}` },
      select: { id: true },
    });
    workspaceAId = wsA.id;
    createdWorkspaceIds.add(wsA.id);

    const wsB = await client.workspace.create({
      data: { name: `PGV B ${suffix}`, slug: `pgv-b-${suffix}` },
      select: { id: true },
    });
    workspaceBId = wsB.id;
    createdWorkspaceIds.add(wsB.id);

    await client.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: ownerUserId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceAId, userId: memberUserId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceBId, userId: outsiderUserId, role: WorkspaceRole.OWNER },
      ],
    });
  });

  afterAll(async () => {
    if (!client) return;
    try {
      if (createdOutboxIds.size > 0) {
        await client.outboxEvent.deleteMany({
          where: { id: { in: [...createdOutboxIds] } },
        });
      }
      if (createdDocumentIds.size > 0) {
        await client.document.deleteMany({
          where: { id: { in: [...createdDocumentIds] } },
        });
      }
      if (createdWorkspaceIds.size > 0) {
        await client.workspaceMember.deleteMany({
          where: { workspaceId: { in: [...createdWorkspaceIds] } },
        });
        await client.workspace.deleteMany({
          where: { id: { in: [...createdWorkspaceIds] } },
        });
      }
      if (createdUserIds.size > 0) {
        await client.user.deleteMany({
          where: { id: { in: [...createdUserIds] } },
        });
      }
    } finally {
      await client.$disconnect();
    }
  });

  it('verifies pgvector extension 1.0.0 is installed in flowforge_test', async () => {
    const rows = await client.$queryRaw<Array<{ extname: string; extversion: string }>>(
      Prisma.sql`SELECT extname, extversion FROM pg_extension WHERE extname = 'vector'`,
    );
    expect(rows).toEqual([{ extname: 'vector', extversion: '1.0.0' }]);
  });

  it('creates Document and identifier-only OutboxEvent atomically and enforces permissions', async () => {
    await expect(
      docRepo.createDocumentWithOutbox(
        { actorUserId: memberUserId, workspaceId: workspaceAId },
        {
          displayName: 'Denied Doc',
          originalFilename: 'denied.txt',
          mimeType: 'text/plain',
          fileSizeBytes: 12,
          sha256: 'a'.repeat(64),
          storageKey: `${randomUUID()}.bin`,
        },
      ),
    ).rejects.toThrow(AccessDeniedError);

    const result = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Atomicity Doc',
        originalFilename: 'atomic.txt',
        mimeType: 'text/plain',
        fileSizeBytes: 128,
        sha256: 'b'.repeat(64),
        storageKey: `${randomUUID()}.bin`,
      },
    );
    createdDocumentIds.add(result.document.id);
    createdOutboxIds.add(result.outboxEventId);

    expect(result.document.status).toBe(DocumentStatus.PENDING_INGESTION);
    expect('storageKey' in result.document).toBe(false);

    const outboxRow = await client.outboxEvent.findUniqueOrThrow({
      where: { id: result.outboxEventId },
    });
    expect(outboxRow.aggregateType).toBe(DOCUMENT_AGGREGATE_TYPE);
    expect(outboxRow.aggregateId).toBe(result.document.id);
    expect(outboxRow.eventType).toBe(DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE);
    expect(outboxRow.status).toBe(OutboxStatus.PENDING);
    expect(outboxRow.payload).toEqual({
      schemaVersion: 1,
      documentId: result.document.id,
    });

    // Member can read; outsider cannot read or list
    const memberRead = await docRepo.getDocument(
      { actorUserId: memberUserId, workspaceId: workspaceAId },
      result.document.id,
    );
    expect(memberRead.id).toBe(result.document.id);

    await expect(
      docRepo.getDocument(
        { actorUserId: outsiderUserId, workspaceId: workspaceAId },
        result.document.id,
      ),
    ).rejects.toThrow(AccessDeniedError);

    await expect(
      docRepo.getDocument(
        { actorUserId: outsiderUserId, workspaceId: workspaceBId },
        result.document.id,
      ),
    ).rejects.toThrow(ResourceNotFoundError);
  });

  it('rejects invalid embedding dimensions and enforces lease-fenced READY finalization and cosine retrieval isolation', async () => {
    const docA1 = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Workspace A Policy',
        originalFilename: 'policy-a.md',
        mimeType: 'text/markdown',
        fileSizeBytes: 256,
        sha256: 'c'.repeat(64),
        storageKey: `${randomUUID()}.bin`,
      },
    );
    createdDocumentIds.add(docA1.document.id);
    createdOutboxIds.add(docA1.outboxEventId);

    const docA2Unready = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Workspace A Processing',
        originalFilename: 'processing-a.txt',
        mimeType: 'text/plain',
        fileSizeBytes: 64,
        sha256: 'd'.repeat(64),
        storageKey: `${randomUUID()}.bin`,
      },
    );
    createdDocumentIds.add(docA2Unready.document.id);
    createdOutboxIds.add(docA2Unready.outboxEventId);

    const docB1 = await docRepo.createDocumentWithOutbox(
      { actorUserId: outsiderUserId, workspaceId: workspaceBId },
      {
        displayName: 'Workspace B Secret',
        originalFilename: 'secret-b.txt',
        mimeType: 'text/plain',
        fileSizeBytes: 128,
        sha256: 'e'.repeat(64),
        storageKey: `${randomUUID()}.bin`,
      },
    );
    createdDocumentIds.add(docB1.document.id);
    createdOutboxIds.add(docB1.outboxEventId);

    // Concurrent claim test: 2 workers race to claim docA1 -> exactly 1 winner
    const [claim1, claim2] = await Promise.all([
      docRepo.claimDocumentForIngestion('worker-1', docA1.document.id, 30_000),
      docRepo.claimDocumentForIngestion('worker-2', docA1.document.id, 30_000),
    ]);
    const winners = [claim1, claim2].filter((c) => c.outcome === 'claimed');
    const skipped = [claim1, claim2].filter((c) => c.outcome === 'skipped_active_lease');
    expect(winners).toHaveLength(1);
    expect(skipped).toHaveLength(1);

    const winClaim = winners[0]!;
    const winnerId = winClaim.document!.leaseOwner!;
    const loserId = winnerId === 'worker-1' ? 'worker-2' : 'worker-1';

    // Invalid dimension vector rejected before DB write
    await expect(
      docRepo.finalizeDocumentReadyWithChunks(winnerId, {
        documentId: docA1.document.id,
        expectedLeaseToken: winClaim.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: 50,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: [
          {
            id: `chunk_bad_${suffix}`,
            chunkIndex: 0,
            content: 'Wrong dims',
            pageNumber: 1,
            startOffset: 0,
            endOffset: 10,
            heading: null,
            contentHash: '1'.repeat(64),
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: [1, 2, 3],
          },
        ],
      }),
    ).rejects.toThrow(ValidationFailedError);

    // Stale worker cannot finalize
    await expect(
      docRepo.finalizeDocumentReadyWithChunks(loserId, {
        documentId: docA1.document.id,
        expectedLeaseToken: randomUUID(),
        pageCount: 1,
        extractedCharacterCount: 50,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: [
          {
            id: `chunk_stale_${suffix}`,
            chunkIndex: 0,
            content: 'Stale write',
            pageNumber: 1,
            startOffset: 0,
            endOffset: 11,
            heading: null,
            contentHash: '2'.repeat(64),
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: makeBasisVector(0),
          },
        ],
      }),
    ).rejects.toThrow(DocumentLeaseConflictError);

    // Partial/invalid second chunk rolls back first chunk inside finalize transaction
    await expect(
      docRepo.finalizeDocumentReadyWithChunks(winnerId, {
        documentId: docA1.document.id,
        expectedLeaseToken: winClaim.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: 100,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: [
          {
            id: `chunk_rb_0_${suffix}`,
            chunkIndex: 0,
            content: 'Should roll back',
            pageNumber: 1,
            startOffset: 0,
            endOffset: 16,
            heading: null,
            contentHash: '3'.repeat(64),
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: makeBasisVector(0),
          },
          {
            id: `chunk_rb_1_${suffix}`,
            chunkIndex: 1,
            content: 'Invalid NaN vector',
            pageNumber: 1,
            startOffset: 17,
            endOffset: 35,
            heading: null,
            contentHash: '4'.repeat(64),
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: makeBasisVector(1).map((v, i) => (i === 1 ? Number.NaN : v)),
          },
        ],
      }),
    ).rejects.toThrow(ValidationFailedError);

    expect(await client.documentChunk.count({ where: { documentId: docA1.document.id } })).toBe(0);

    // Valid finalize of docA1 with 2 chunks (chunk 0 near axis 0, chunk 1 near axis 1)
    const readyA1 = await docRepo.finalizeDocumentReadyWithChunks(winnerId, {
      documentId: docA1.document.id,
      expectedLeaseToken: winClaim.leaseToken!,
      pageCount: null,
      extractedCharacterCount: 90,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      parserVersion: DOCUMENT_PARSER_VERSION,
      chunks: [
        {
          id: `chunk_a1_0_${suffix}`,
          chunkIndex: 0,
          content: 'Rotation policy mandates 90-day keys.',
          pageNumber: null,
          startOffset: 0,
          endOffset: 37,
          heading: 'Security',
          contentHash: '5'.repeat(64),
          embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
          embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
          embedding: makeBasisVector(0, 1, 0.2),
        },
        {
          id: `chunk_a1_1_${suffix}`,
          chunkIndex: 1,
          content: 'Lunch menu is tacos on Tuesday.',
          pageNumber: null,
          startOffset: 38,
          endOffset: 69,
          heading: 'Office',
          contentHash: '6'.repeat(64),
          embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
          embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
          embedding: makeBasisVector(1),
        },
      ],
    });
    expect(readyA1.status).toBe(DocumentStatus.READY);
    expect(readyA1.chunkCount).toBe(2);

    // Re-claiming a READY document skips it
    const reclaimReady = await docRepo.claimDocumentForIngestion(
      'worker-3',
      docA1.document.id,
      30_000,
    );
    expect(reclaimReady.outcome).toBe('skipped_ready');

    // Finalize workspace B doc with exact match on axis 0 (must NEVER leak into workspace A)
    const claimB = await docRepo.claimDocumentForIngestion('worker-b', docB1.document.id, 30_000);
    expect(claimB.outcome).toBe('claimed');
    await docRepo.finalizeDocumentReadyWithChunks('worker-b', {
      documentId: docB1.document.id,
      expectedLeaseToken: claimB.leaseToken!,
      pageCount: null,
      extractedCharacterCount: 25,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      parserVersion: DOCUMENT_PARSER_VERSION,
      chunks: [
        {
          id: `chunk_b1_0_${suffix}`,
          chunkIndex: 0,
          content: 'TOP SECRET WORKSPACE B DATA',
          pageNumber: null,
          startOffset: 0,
          endOffset: 27,
          heading: 'Secret',
          contentHash: '7'.repeat(64),
          embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
          embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
          embedding: makeBasisVector(0),
        },
      ],
    });

    // Claim docA2 and leave it in PROCESSING with an expired lease -> verify unsearchable & reclaimable
    const claimA2 = await docRepo.claimDocumentForIngestion(
      'worker-dead',
      docA2Unready.document.id,
      30_000,
    );
    expect(claimA2.outcome).toBe('claimed');
    await client.$executeRaw(
      Prisma.sql`
        INSERT INTO "DocumentChunk" (
          "id", "workspaceId", "documentId", "chunkIndex", "content",
          "contentHash", "embeddingModel", "embeddingDimensions", "embedding"
        ) VALUES (
          ${`chunk_unready_${suffix}`},
          ${workspaceAId},
          ${docA2Unready.document.id},
          0,
          'PROCESSING UNREADY CHUNK',
          ${'8'.repeat(64)},
          ${DEFAULT_GEMINI_EMBEDDING_MODEL},
          ${DOCUMENT_EMBEDDING_DIMENSIONS},
          ${`[${makeBasisVector(0).join(',')}]`}::vector(768)
        )
      `,
    );

    // Search workspace A along axis 0: must return ONLY READY docA1 chunk 0 first, never docA2 or workspace B
    const hitsA = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      queryEmbedding: makeBasisVector(0),
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      topK: 5,
    });
    expect(hitsA.length).toBe(2);
    expect(hitsA[0]!.documentId).toBe(docA1.document.id);
    expect(hitsA[0]!.chunkIndex).toBe(0);
    expect(hitsA[0]!.similarity).toBeGreaterThan(hitsA[1]!.similarity);
    expect(hitsA.some((h) => h.documentId === docB1.document.id)).toBe(false);
    expect(hitsA.some((h) => h.documentId === docA2Unready.document.id)).toBe(false);
    expect('embedding' in hitsA[0]!).toBe(false);

    // documentIds filter scoped to workspace A excludes foreign document IDs
    const filteredForeign = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      queryEmbedding: makeBasisVector(0),
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      documentIds: [docB1.document.id],
      topK: 5,
    });
    expect(filteredForeign).toEqual([]);

    // Incompatible embedding model returns zero hits
    const wrongModelHits = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      queryEmbedding: makeBasisVector(0),
      embeddingModel: 'gemini-embedding-001',
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      topK: 5,
    });
    expect(wrongModelHits).toEqual([]);

    // Force-expire docA2 lease in PostgreSQL clock and verify reclaim + lease fencing
    await client.$executeRaw(
      Prisma.sql`
        UPDATE "Document"
        SET "leaseExpiresAt" = NOW() - INTERVAL '5 seconds'
        WHERE "id" = ${docA2Unready.document.id}
      `,
    );
    const expiredIds = await docRepo.findExpiredProcessingDocumentIds(20);
    expect(expiredIds).toContain(docA2Unready.document.id);

    const reclaimed = await docRepo.claimDocumentForIngestion(
      'worker-recovery',
      docA2Unready.document.id,
      30_000,
    );
    expect(reclaimed.outcome).toBe('claimed');
    expect(reclaimed.leaseToken).not.toBe(claimA2.leaseToken);

    // Old worker cannot finalize or fail after lease reclamation
    await expect(
      docRepo.markDocumentFailed('worker-dead', {
        documentId: docA2Unready.document.id,
        expectedLeaseToken: claimA2.leaseToken!,
        failureCode: 'STALE',
        failureMessage: 'Should be rejected',
      }),
    ).rejects.toThrow(DocumentLeaseConflictError);

    // New worker marks docA2 FAILED and clears stale partial chunk
    const failedA2 = await docRepo.markDocumentFailed('worker-recovery', {
      documentId: docA2Unready.document.id,
      expectedLeaseToken: reclaimed.leaseToken!,
      failureCode: 'EXTRACTION_ERROR',
      failureMessage: 'Simulated permanent failure.',
    });
    expect(failedA2.status).toBe(DocumentStatus.FAILED);
    expect(
      await client.documentChunk.count({ where: { documentId: docA2Unready.document.id } }),
    ).toBe(0);

    // Terminal FAILED document is skipped with distinct skipped_failed outcome
    expect(
      (await docRepo.claimDocumentForIngestion('worker-late', docA2Unready.document.id, 30_000))
        .outcome,
    ).toBe('skipped_failed');
  });

  it('persists single-chunk, exact-batch-boundary, and 225-chunk multi-batch documents atomically with rollback and cascade delete', async () => {
    const createDoc = async (name: string) => {
      const created = await docRepo.createDocumentWithOutbox(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        {
          displayName: name,
          originalFilename: `${name.toLowerCase().replace(/\s+/g, '-')}.txt`,
          mimeType: 'text/plain',
          fileSizeBytes: 512,
          sha256: '1'.repeat(64),
          storageKey: `${randomUUID()}.bin`,
        },
      );
      createdDocumentIds.add(created.document.id);
      createdOutboxIds.add(created.outboxEventId);
      return created.document;
    };

    const makeChunks = (docId: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `chunk_${docId}_${idx}_${suffix}`,
        chunkIndex: idx,
        content: `Batch chunk ${idx} content for ${docId}.`,
        pageNumber: Math.floor(idx / 5) + 1,
        startOffset: idx * 20,
        endOffset: idx * 20 + 18,
        heading: `Section ${Math.floor(idx / 10)}`,
        contentHash: String(idx).padStart(64, '0'),
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        embedding: makeBasisVector(idx % DOCUMENT_EMBEDDING_DIMENSIONS),
      }));

    // 1. Exact single chunk
    const singleDoc = await createDoc('Single Chunk');
    const singleClaim = await docRepo.claimDocumentForIngestion('w-single', singleDoc.id, 30_000);
    const singleReady = await docRepo.finalizeDocumentReadyWithChunks('w-single', {
      documentId: singleDoc.id,
      expectedLeaseToken: singleClaim.leaseToken!,
      pageCount: 1,
      extractedCharacterCount: 25,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      parserVersion: DOCUMENT_PARSER_VERSION,
      chunks: makeChunks(singleDoc.id, 1),
    });
    expect(singleReady.chunkCount).toBe(1);

    // 2. Exact batch boundary (CHUNK_INSERT_BATCH_SIZE = 50)
    const boundaryDoc = await createDoc('Boundary Chunk');
    const boundaryClaim = await docRepo.claimDocumentForIngestion(
      'w-boundary',
      boundaryDoc.id,
      30_000,
    );
    const boundaryReady = await docRepo.finalizeDocumentReadyWithChunks('w-boundary', {
      documentId: boundaryDoc.id,
      expectedLeaseToken: boundaryClaim.leaseToken!,
      pageCount: 10,
      extractedCharacterCount: 1_000,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      parserVersion: DOCUMENT_PARSER_VERSION,
      chunks: makeChunks(boundaryDoc.id, CHUNK_INSERT_BATCH_SIZE),
    });
    expect(boundaryReady.chunkCount).toBe(CHUNK_INSERT_BATCH_SIZE);

    // 3. Multi-batch 225 chunks -> verify batching query count (1 DELETE + 5 INSERTs = 6) & timing
    const multiDoc = await createDoc('Multi Batch');
    const multiClaim = await docRepo.claimDocumentForIngestion('w-multi', multiDoc.id, 30_000);
    const multiChunks = makeChunks(multiDoc.id, 225);

    const origTransaction = client.$transaction.bind(client);
    let batchExecRawCalls = 0;
    const txSpy = vi
      .spyOn(client, '$transaction')
      .mockImplementationOnce(async (fn: unknown, opts?: unknown) => {
        return origTransaction(
          async (tx) => {
            // Wrap via Proxy instead of mutating `tx.$executeRaw`, which in Prisma 7 can
            // affect the underlying client delegate across subsequent transactions.
            const wrappedTx = new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop === '$executeRaw') {
                  const origExec = target.$executeRaw.bind(target);
                  return (...args: Parameters<typeof tx.$executeRaw>) => {
                    batchExecRawCalls += 1;
                    return origExec(...args);
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
            return (fn as (t: typeof tx) => Promise<unknown>)(wrappedTx);
          },
          opts as { maxWait?: number; timeout?: number },
        );
      });

    const startMs = Date.now();
    const multiReady = await docRepo.finalizeDocumentReadyWithChunks('w-multi', {
      documentId: multiDoc.id,
      expectedLeaseToken: multiClaim.leaseToken!,
      pageCount: 45,
      extractedCharacterCount: 4_500,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      parserVersion: DOCUMENT_PARSER_VERSION,
      chunks: multiChunks,
    });
    const elapsedMs = Date.now() - startMs;
    txSpy.mockRestore();

    expect(multiReady.chunkCount).toBe(225);
    expect(batchExecRawCalls).toBe(1 + Math.ceil(225 / CHUNK_INSERT_BATCH_SIZE)); // 1 DELETE + 5 INSERT batches = 6
    expect(elapsedMs).toBeLessThan(15_000);
    expect(await client.documentChunk.count({ where: { documentId: multiDoc.id } })).toBe(225);
    console.info(
      JSON.stringify({
        metric: 'multi_batch_vector_finalize',
        chunks: 225,
        batchSize: CHUNK_INSERT_BATCH_SIZE,
        executeRawStatements: batchExecRawCalls,
        elapsedMs,
      }),
    );

    const retrieved = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      queryEmbedding: makeBasisVector(123),
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      documentIds: [multiDoc.id],
      topK: 1,
    });
    expect(retrieved[0]?.chunkIndex).toBe(123);

    // 4. Duplicate chunk input rejection (chunkIndex, id, embeddingDimensions mismatch)
    const dupInputDoc = await createDoc('Duplicate Chunk Input');
    const dupClaim = await docRepo.claimDocumentForIngestion('w-dup', dupInputDoc.id, 30_000);
    const dupChunks = makeChunks(dupInputDoc.id, 3);

    await expect(
      docRepo.finalizeDocumentReadyWithChunks('w-dup', {
        documentId: dupInputDoc.id,
        expectedLeaseToken: dupClaim.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: 90,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: dupChunks.map((c, i) => (i === 2 ? { ...c, chunkIndex: 0 } : c)),
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(
      docRepo.finalizeDocumentReadyWithChunks('w-dup', {
        documentId: dupInputDoc.id,
        expectedLeaseToken: dupClaim.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: 90,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: dupChunks.map((c, i) => (i === 2 ? { ...c, id: dupChunks[0]!.id } : c)),
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(
      docRepo.finalizeDocumentReadyWithChunks('w-dup', {
        documentId: dupInputDoc.id,
        expectedLeaseToken: dupClaim.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: 90,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: dupChunks.map((c, i) => (i === 1 ? { ...c, embeddingDimensions: 1536 } : c)),
      }),
    ).rejects.toThrow(ValidationFailedError);

    expect(await client.documentChunk.count({ where: { documentId: dupInputDoc.id } })).toBe(0);
    const dupAfter = await client.document.findUniqueOrThrow({ where: { id: dupInputDoc.id } });
    expect(dupAfter.status).toBe(DocumentStatus.PROCESSING);
    expect(dupAfter.chunkCount).toBe(0);

    // 5. Genuine PostgreSQL constraint failure during batch 2 AFTER batch 1 (50 rows) was inserted
    // Collide row 50's primary key id with an already-committed row owned by `singleDoc`
    const existingOtherChunk = await client.documentChunk.findFirstOrThrow({
      where: { documentId: singleDoc.id },
      select: { id: true },
    });
    const rbDoc = await createDoc('Mid Batch Rollback');
    const rbClaim = await docRepo.claimDocumentForIngestion('w-rb', rbDoc.id, 30_000);
    const rbChunks = makeChunks(rbDoc.id, CHUNK_INSERT_BATCH_SIZE + 5).map((c, i) =>
      i === CHUNK_INSERT_BATCH_SIZE ? { ...c, id: existingOtherChunk.id } : c,
    );

    await expect(
      docRepo.finalizeDocumentReadyWithChunks('w-rb', {
        documentId: rbDoc.id,
        expectedLeaseToken: rbClaim.leaseToken!,
        pageCount: 2,
        extractedCharacterCount: 200,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: rbChunks,
      }),
    ).rejects.toThrow(/Unique constraint|duplicate key|23505|DocumentChunk_pkey/i);

    expect(await client.documentChunk.count({ where: { documentId: rbDoc.id } })).toBe(0);
    const stillProcessing = await client.document.findUniqueOrThrow({ where: { id: rbDoc.id } });
    expect(stillProcessing.status).toBe(DocumentStatus.PROCESSING);
    expect(stillProcessing.chunkCount).toBe(0);
    const rbHits = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      queryEmbedding: makeBasisVector(0),
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      documentIds: [rbDoc.id],
      topK: 5,
    });
    expect(rbHits).toEqual([]);
    // Existing owner of colliding chunk remains completely untouched
    expect(await client.documentChunk.count({ where: { documentId: singleDoc.id } })).toBe(1);

    // 6. Cascade delete removes all persisted DocumentChunk rows
    await client.document.delete({ where: { id: singleDoc.id } });
    createdDocumentIds.delete(singleDoc.id);
    expect(await client.documentChunk.count({ where: { documentId: singleDoc.id } })).toBe(0);
  });

  it('enforces CHECK constraint on DocumentChunk.embeddingDimensions = 768', async () => {
    const doc = await docRepo.createDocumentWithOutbox(
      { actorUserId: ownerUserId, workspaceId: workspaceAId },
      {
        displayName: 'Dim Check',
        originalFilename: 'dim.txt',
        mimeType: 'text/plain',
        fileSizeBytes: 16,
        sha256: 'f'.repeat(64),
        storageKey: `${randomUUID()}.bin`,
      },
    );
    createdDocumentIds.add(doc.document.id);
    createdOutboxIds.add(doc.outboxEventId);

    await expect(
      client.$executeRaw(
        Prisma.sql`
          INSERT INTO "DocumentChunk" (
            "id", "workspaceId", "documentId", "chunkIndex", "content",
            "contentHash", "embeddingModel", "embeddingDimensions", "embedding"
          ) VALUES (
            ${`chunk_dimcheck_${suffix}`},
            ${workspaceAId},
            ${doc.document.id},
            0,
            'bad dim metadata',
            ${'9'.repeat(64)},
            ${DEFAULT_GEMINI_EMBEDDING_MODEL},
            1536,
            ${`[${makeBasisVector(0).join(',')}]`}::vector(768)
          )
        `,
      ),
    ).rejects.toThrow();
  });

  it('fences markExpiredDocumentRecoveryExhausted atomically against state transitions, lease renewals, replacements, concurrency, and DB rollback (Fix 2)', async () => {
    const createExpiredDoc = async (label: string) => {
      const created = await docRepo.createDocumentWithOutbox(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        {
          displayName: label,
          originalFilename: `${label.toLowerCase().replace(/\s+/g, '-')}.txt`,
          mimeType: 'text/plain',
          fileSizeBytes: 64,
          sha256: 'a'.repeat(64),
          storageKey: `${randomUUID()}.bin`,
        },
      );
      createdDocumentIds.add(created.document.id);
      createdOutboxIds.add(created.outboxEventId);
      const claim = await docRepo.claimDocumentForIngestion(
        'obs-worker',
        created.document.id,
        30_000,
      );
      await client.$executeRaw(
        Prisma.sql`
          UPDATE "Document"
          SET "leaseExpiresAt" = NOW() - INTERVAL '15 seconds'
          WHERE "id" = ${created.document.id}
        `,
      );
      return { id: created.document.id, leaseToken: claim.leaseToken! };
    };

    // 1. Expired PROCESSING -> PENDING_INGESTION race -> NEVER overwritten!
    const dPending = await createExpiredDoc('Exhaust Pending Race');
    await client.document.update({
      where: { id: dPending.id },
      data: {
        status: DocumentStatus.PENDING_INGESTION,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
    expect(
      await docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dPending.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dPending.leaseToken,
      }),
    ).toEqual({
      outcome: 'skipped_not_processing',
      currentStatus: DocumentStatus.PENDING_INGESTION,
    });
    expect((await client.document.findUniqueOrThrow({ where: { id: dPending.id } })).status).toBe(
      DocumentStatus.PENDING_INGESTION,
    );

    // 2. Expired PROCESSING -> READY race -> NEVER overwritten!
    const dReady = await createExpiredDoc('Exhaust Ready Race');
    await client.document.update({
      where: { id: dReady.id },
      data: {
        status: DocumentStatus.READY,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt: new Date(),
      },
    });
    expect(
      await docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dReady.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dReady.leaseToken,
      }),
    ).toEqual({ outcome: 'skipped_not_processing', currentStatus: DocumentStatus.READY });

    // 3. Expired PROCESSING -> FAILED race -> NEVER overwritten!
    const dFailed = await createExpiredDoc('Exhaust Failed Race');
    await client.document.update({
      where: { id: dFailed.id },
      data: {
        status: DocumentStatus.FAILED,
        failureCode: 'ORIGINAL_ERROR',
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt: new Date(),
      },
    });
    expect(
      await docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dFailed.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dFailed.leaseToken,
      }),
    ).toEqual({ outcome: 'skipped_not_processing', currentStatus: DocumentStatus.FAILED });
    expect(
      (await client.document.findUniqueOrThrow({ where: { id: dFailed.id } })).failureCode,
    ).toBe('ORIGINAL_ERROR');

    // 4. Lease renewed between observation and exhaustion tx -> skipped_lease_active
    const dRenewed = await createExpiredDoc('Exhaust Renewed Race');
    await client.$executeRaw(
      Prisma.sql`
        UPDATE "Document"
        SET "leaseExpiresAt" = NOW() + INTERVAL '60 seconds'
        WHERE "id" = ${dRenewed.id}
      `,
    );
    expect(
      await docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dRenewed.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dRenewed.leaseToken,
      }),
    ).toEqual({ outcome: 'skipped_lease_active', currentStatus: DocumentStatus.PROCESSING });

    // 5. Lease token replaced (both active and newer-also-expired) -> skipped_lease_active / skipped_lease_changed
    const dReplaced = await createExpiredDoc('Exhaust Replaced Lease');
    const newClaim = await docRepo.claimDocumentForIngestion('newer-worker', dReplaced.id, 30_000);
    expect(newClaim.outcome).toBe('claimed');
    expect(
      await docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dReplaced.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dReplaced.leaseToken,
      }),
    ).toEqual({ outcome: 'skipped_lease_active', currentStatus: DocumentStatus.PROCESSING });

    // Expire the newer lease too -> still rejected as skipped_lease_changed!
    await client.$executeRaw(
      Prisma.sql`
        UPDATE "Document"
        SET "leaseExpiresAt" = NOW() - INTERVAL '5 seconds'
        WHERE "id" = ${dReplaced.id}
      `,
    );
    expect(
      await docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dReplaced.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dReplaced.leaseToken,
      }),
    ).toEqual({ outcome: 'skipped_lease_changed', currentStatus: DocumentStatus.PROCESSING });
    expect(
      (await client.document.findUniqueOrThrow({ where: { id: dReplaced.id } })).leaseToken,
    ).toBe(newClaim.leaseToken);

    // 6. Two concurrent exhaustion calls on genuinely exhausted doc with stale partial chunk
    const dExhaust = await createExpiredDoc('Exhaust Concurrent');
    await client.$executeRaw(
      Prisma.sql`
        INSERT INTO "DocumentChunk" (
          "id", "workspaceId", "documentId", "chunkIndex", "content",
          "contentHash", "embeddingModel", "embeddingDimensions", "embedding"
        ) VALUES (
          ${`chunk_exh_${suffix}`},
          ${workspaceAId},
          ${dExhaust.id},
          0,
          'stale partial chunk',
          ${'8'.repeat(64)},
          ${DEFAULT_GEMINI_EMBEDDING_MODEL},
          ${DOCUMENT_EMBEDDING_DIMENSIONS},
          ${`[${makeBasisVector(0).join(',')}]`}::vector(768)
        )
      `,
    );
    const [e1, e2] = await Promise.all([
      docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dExhaust.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dExhaust.leaseToken,
      }),
      docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dExhaust.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dExhaust.leaseToken,
      }),
    ]);
    const marked = [e1, e2].filter((r) => r.outcome === 'marked_failed');
    const skipped = [e1, e2].filter((r) => r.outcome === 'skipped_not_processing');
    expect(marked).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    if (marked[0]?.outcome === 'marked_failed') {
      expect(marked[0].document.status).toBe(DocumentStatus.FAILED);
      expect(marked[0].document.failureCode).toBe('RECOVERY_EXHAUSTED');
      expect(marked[0].document.chunkCount).toBe(0);
      expect(marked[0].document.completedAt).not.toBeNull();
      expect('storageKey' in marked[0].document).toBe(false);
      expect('leaseToken' in marked[0].document).toBe(false);
    }
    expect(await client.documentChunk.count({ where: { documentId: dExhaust.id } })).toBe(0);
    const exhRow = await client.document.findUniqueOrThrow({ where: { id: dExhaust.id } });
    expect(exhRow.leaseOwner).toBeNull();
    expect(exhRow.leaseToken).toBeNull();
    expect(exhRow.leaseExpiresAt).toBeNull();

    // 7. DB failure during exhaustion rolls back stale chunk DELETE and preserves PROCESSING + lease
    const dRollback = await createExpiredDoc('Exhaust Rollback');
    await client.$executeRaw(
      Prisma.sql`
        INSERT INTO "DocumentChunk" (
          "id", "workspaceId", "documentId", "chunkIndex", "content",
          "contentHash", "embeddingModel", "embeddingDimensions", "embedding"
        ) VALUES (
          ${`chunk_exh_rb_${suffix}`},
          ${workspaceAId},
          ${dRollback.id},
          0,
          'must survive rollback',
          ${'7'.repeat(64)},
          ${DEFAULT_GEMINI_EMBEDDING_MODEL},
          ${DOCUMENT_EMBEDDING_DIMENSIONS},
          ${`[${makeBasisVector(0).join(',')}]`}::vector(768)
        )
      `,
    );
    const origTx = client.$transaction.bind(client);
    const rbSpy = vi
      .spyOn(client, '$transaction')
      .mockImplementationOnce(async (fn: unknown, opts?: unknown) =>
        origTx(
          async (tx) => {
            const wrappedTx = new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop === 'document') {
                  return new Proxy(target.document, {
                    get(docTarget, docProp, docReceiver) {
                      if (docProp === 'update') {
                        return async () => {
                          throw new Error('Simulated DB failure during exhaustion update');
                        };
                      }
                      const value: unknown = Reflect.get(docTarget, docProp, docReceiver);
                      return typeof value === 'function'
                        ? (value as (...args: unknown[]) => unknown).bind(docTarget)
                        : value;
                    },
                  });
                }
                const value: unknown = Reflect.get(target, prop, receiver);
                return typeof value === 'function'
                  ? (value as (...args: unknown[]) => unknown).bind(target)
                  : value;
              },
            });
            return (fn as (t: typeof tx) => Promise<unknown>)(wrappedTx);
          },
          opts as { maxWait?: number; timeout?: number },
        ),
      );
    await expect(
      docRepo.markExpiredDocumentRecoveryExhausted({
        documentId: dRollback.id,
        expectedLeaseOwner: 'obs-worker',
        expectedLeaseToken: dRollback.leaseToken,
      }),
    ).rejects.toThrow('Simulated DB failure during exhaustion update');
    rbSpy.mockRestore();

    expect(await client.documentChunk.count({ where: { documentId: dRollback.id } })).toBe(1);
    const rbAfter = await client.document.findUniqueOrThrow({ where: { id: dRollback.id } });
    expect(rbAfter.status).toBe(DocumentStatus.PROCESSING);
    expect(rbAfter.leaseOwner).toBe('obs-worker');
    expect(rbAfter.leaseToken).toBe(dRollback.leaseToken);
  });

  it('orders tied cosine distances and equal chunkIndex values deterministically by chunk id ASC', async () => {
    const tieVector = makeBasisVector(19);
    const createReadyDocWithChunk = async (label: string, chunkId: string) => {
      const created = await docRepo.createDocumentWithOutbox(
        { actorUserId: ownerUserId, workspaceId: workspaceAId },
        {
          displayName: label,
          originalFilename: `${label.toLowerCase().replace(/\s+/g, '-')}.md`,
          mimeType: 'text/markdown',
          fileSizeBytes: 64,
          sha256: randomUUID().replace(/-/g, '').repeat(2),
          storageKey: `${randomUUID()}.bin`,
        },
      );
      createdDocumentIds.add(created.document.id);
      createdOutboxIds.add(created.outboxEventId);

      const claimed = await docRepo.claimDocumentForIngestion(
        'tie-worker',
        created.document.id,
        30_000,
      );
      expect(claimed.outcome).toBe('claimed');
      await docRepo.finalizeDocumentReadyWithChunks('tie-worker', {
        documentId: created.document.id,
        expectedLeaseToken: claimed.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: 24,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: [
          {
            id: chunkId,
            chunkIndex: 0,
            content: `tie payload for ${label}`,
            pageNumber: 1,
            startOffset: 0,
            endOffset: 24,
            heading: null,
            contentHash: '9'.repeat(64),
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: tieVector,
          },
        ],
      });
      return created.document.id;
    };

    const chunkIdHigh = `tie_z_${suffix}`;
    const chunkIdLow = `tie_a_${suffix}`;
    const docHighId = await createReadyDocWithChunk('Tie High', chunkIdHigh);
    const docLowId = await createReadyDocWithChunk('Tie Low', chunkIdLow);

    const hits = await retrievalRepo.searchSimilarChunks({
      workspaceId: workspaceAId,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      queryEmbedding: tieVector,
      documentIds: [docHighId, docLowId],
      topK: 2,
    });

    expect(hits.map((h) => h.id)).toEqual([chunkIdLow, chunkIdHigh]);
    expect(hits[0]!.distance).toBe(hits[1]!.distance);
    expect(hits[0]!.chunkIndex).toBe(0);
    expect(hits[1]!.chunkIndex).toBe(0);
  });
});
