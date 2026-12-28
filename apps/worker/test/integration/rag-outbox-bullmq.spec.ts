import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  DOCUMENT_PARSER_VERSION,
  RagRetrievalResultSchema,
  type WorkflowGraph,
} from '@flowforge/contracts';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  DocumentRepository,
  DocumentRetrievalRepository,
  EXECUTION_AGGREGATE_TYPE,
  ExecutionLifecycleRepository,
  ExecutionRepository,
  ExecutionStatus,
  getTestDatabaseUrl,
  NodeExecutionRepository,
  NodeExecutionStatus,
  OutboxDeliveryRepository,
  OutboxStatus,
  verifyLiveTestDatabaseIdentity,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRepository,
  type PrismaClient,
} from '@flowforge/database';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ExecutionQueueWorker,
  type ExecutionJobOutcome,
} from '../../src/consumer/execution-job-processor.js';
import {
  EmbeddingProviderError,
  type EmbeddingProvider,
} from '../../src/llm/gemini-embedding-provider.js';
import type { LlmProvider } from '../../src/llm/llm-provider-types.js';
import {
  buildExecutionBullMqJobId,
  createBullMqConnectionOptions,
  DEFAULT_EXECUTION_JOB_OPTIONS,
  EXECUTION_JOB_NAME,
} from '../../src/queue/execution-queue-contracts.js';
import { assertTestRedisUrl, getTestRedisUrl } from '../../src/queue/redis-test-safety.js';
import { ExecutionOutboxRelay } from '../../src/relay/outbox-relay.js';
import { DeterministicWorkflowRunner, type RuntimeLogger } from '../../src/runtime/index.js';

function makeBasisVector(index: number): number[] {
  const vec = new Array<number>(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0);
  vec[index] = 1;
  return vec;
}

function buildGroundedRagGraph(options?: {
  readonly minSimilarity?: number;
  readonly topK?: number;
  readonly ungroundedDropContext?: boolean;
}): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'question', type: 'string', required: true }] },
      },
      {
        id: 'rag-1',
        type: 'RAG',
        position: { x: 180, y: 0 },
        config: {
          query: {
            type: 'reference',
            reference: { source: 'input', field: 'question', path: [] },
          },
          ...(options?.topK !== undefined ? { topK: options.topK } : {}),
          ...(options?.minSimilarity !== undefined ? { minSimilarity: options.minSimilarity } : {}),
        },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 360, y: 0 },
        config: {
          rules: [
            {
              operation: 'template_string',
              targetKey: 'groundedPrompt',
              segments: options?.ungroundedDropContext
                ? [
                    { type: 'text', text: 'Question only: ' },
                    {
                      type: 'reference',
                      reference: { source: 'input', field: 'question', path: [] },
                    },
                  ]
                : [
                    { type: 'text', text: '<retrieved_context>\n' },
                    {
                      type: 'reference',
                      reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
                    },
                    { type: 'text', text: '\n</retrieved_context>\nQuestion: ' },
                    {
                      type: 'reference',
                      reference: { source: 'input', field: 'question', path: [] },
                    },
                  ],
            },
          ],
        },
      },
      {
        id: 'llm-1',
        type: 'LLM',
        position: { x: 540, y: 0 },
        config: {
          provider: 'gemini',
          systemInstruction: 'Answer strictly from the supplied context and question.',
          prompt: {
            type: 'reference',
            reference: { source: 'node_output', nodeId: 'tx-1', path: ['groundedPrompt'] },
          },
          maxTokens: 128,
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 720, y: 0 },
        config: {
          payloadMapping: {
            answer: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
            },
            retrievedCount: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'rag-1', path: ['retrievedCount'] },
            },
            isEmpty: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'rag-1', path: ['isEmpty'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'rag-1' },
      { id: 'e2', source: 'rag-1', target: 'tx-1' },
      { id: 'e3', source: 'tx-1', target: 'llm-1' },
      { id: 'e4', source: 'llm-1', target: 'output-1' },
    ],
  };
}

async function waitFor<T>(
  predicate: () => Promise<T | null | undefined>,
  timeoutMs = 20_000,
  intervalMs = 75,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val !== null && val !== undefined) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for BullMQ RAG condition.`);
}

describe('Phase 3E-B.2.1 RAG Outbox + Real BullMQ Integration (PostgreSQL 17 + pgvector + Redis)', () => {
  const databaseUrl = getTestDatabaseUrl();
  const redisUrl = getTestRedisUrl();
  const suffix = randomUUID().slice(0, 8);
  const queueName = `flowforge-rag-bullmq-${suffix}`;
  const privateDocTokenA = `PRIVATE_DOC_TOKEN_A_${randomUUID()}`;
  const privateDocTokenB = `PRIVATE_DOC_TOKEN_B_${randomUUID()}`;
  const privateAnswerText = `PRIVATE_LLM_ANSWER_${randomUUID()}`;

  let prisma: PrismaClient;
  let workspaceRepo: WorkspaceRepository;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let execRepo: ExecutionRepository;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let nodeRepo: NodeExecutionRepository;
  let outboxRepo: OutboxDeliveryRepository;
  let docRepo: DocumentRepository;
  let retrievalRepo: DocumentRetrievalRepository;
  let queue: Queue;
  let queueEvents: QueueEvents;

  const connection = createBullMqConnectionOptions(redisUrl);
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let userAId: string;
  let userBId: string;
  let workspaceAId: string;
  let workspaceBId: string;
  let docAId: string;
  let chunkAId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(databaseUrl);
    assertTestRedisUrl(redisUrl);

    prisma = createPrismaClient({ connectionString: databaseUrl });
    await prisma.$connect();
    await verifyLiveTestDatabaseIdentity(prisma);

    queue = new Queue(queueName, { connection });
    queueEvents = new QueueEvents(queueName, { connection });
    await queue.waitUntilReady();
    await queueEvents.waitUntilReady();

    workspaceRepo = new WorkspaceRepository(prisma);
    workflowRepo = new WorkflowRepository(prisma);
    pubRepo = new WorkflowPublicationRepository(prisma);
    execRepo = new ExecutionRepository(prisma);
    lifecycleRepo = new ExecutionLifecycleRepository(prisma);
    nodeRepo = new NodeExecutionRepository(prisma);
    outboxRepo = new OutboxDeliveryRepository(prisma);
    docRepo = new DocumentRepository(prisma);
    retrievalRepo = new DocumentRetrievalRepository(prisma);

    const userA = await prisma.user.create({
      data: { email: `rag-bq-a-${suffix}@flowforge.local`, name: 'RAG BQ A' },
      select: { id: true },
    });
    userAId = userA.id;
    createdUserIds.add(userAId);

    const userB = await prisma.user.create({
      data: { email: `rag-bq-b-${suffix}@flowforge.local`, name: 'RAG BQ B' },
      select: { id: true },
    });
    userBId = userB.id;
    createdUserIds.add(userBId);

    const wsA = await workspaceRepo.createWorkspace(
      { actorUserId: userAId },
      { name: `RAG BQ WS A ${suffix}`, slug: `rag-bq-ws-a-${suffix}` },
    );
    workspaceAId = wsA.id;
    createdWorkspaceIds.add(workspaceAId);

    const wsB = await workspaceRepo.createWorkspace(
      { actorUserId: userBId },
      { name: `RAG BQ WS B ${suffix}`, slug: `rag-bq-ws-b-${suffix}` },
    );
    workspaceBId = wsB.id;
    createdWorkspaceIds.add(workspaceBId);

    const seedDoc = async (params: {
      userId: string;
      workspaceId: string;
      content: string;
      chunkId: string;
      vecIndex: number;
    }) => {
      const created = await docRepo.createDocumentWithOutbox(
        { actorUserId: params.userId, workspaceId: params.workspaceId },
        {
          displayName: `Doc ${params.chunkId}`,
          originalFilename: `${params.chunkId}.md`,
          mimeType: 'text/markdown',
          fileSizeBytes: params.content.length,
          sha256: randomUUID().replace(/-/g, '').repeat(2),
          storageKey: `${randomUUID()}.bin`,
        },
      );
      createdOutboxIds.add(created.outboxEventId);
      const claimed = await docRepo.claimDocumentForIngestion(
        'rag-bq-seed',
        created.document.id,
        30_000,
      );
      expect(claimed.outcome).toBe('claimed');
      await docRepo.finalizeDocumentReadyWithChunks('rag-bq-seed', {
        documentId: created.document.id,
        expectedLeaseToken: claimed.leaseToken!,
        pageCount: 1,
        extractedCharacterCount: params.content.length,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        parserVersion: DOCUMENT_PARSER_VERSION,
        chunks: [
          {
            id: params.chunkId,
            chunkIndex: 0,
            content: params.content,
            pageNumber: 1,
            startOffset: 0,
            endOffset: params.content.length,
            heading: 'Private Section',
            contentHash: randomUUID().replace(/-/g, '').repeat(2),
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: makeBasisVector(params.vecIndex),
          },
        ],
      });
      return created.document.id;
    };

    chunkAId = `rag_bq_chunk_a_${suffix}`;
    docAId = await seedDoc({
      userId: userAId,
      workspaceId: workspaceAId,
      content: `Confidential runbook entry containing ${privateDocTokenA}.`,
      chunkId: chunkAId,
      vecIndex: 7,
    });
    await seedDoc({
      userId: userBId,
      workspaceId: workspaceBId,
      content: `Other tenant secret containing ${privateDocTokenB}.`,
      chunkId: `rag_bq_chunk_b_${suffix}`,
      vecIndex: 7,
    });
  });

  afterAll(async () => {
    try {
      await queueEvents?.close().catch(() => undefined);
      await queue?.obliterate({ force: true }).catch(() => undefined);
      await queue?.close().catch(() => undefined);

      if (createdOutboxIds.size > 0) {
        await prisma.outboxEvent.deleteMany({ where: { id: { in: [...createdOutboxIds] } } });
      }
      for (const wsId of createdWorkspaceIds) {
        const execRows = await prisma.execution.findMany({
          where: { workspaceId: wsId },
          select: { id: true },
        });
        if (execRows.length > 0) {
          await prisma.outboxEvent.deleteMany({
            where: {
              aggregateType: EXECUTION_AGGREGATE_TYPE,
              aggregateId: { in: execRows.map((e) => e.id) },
            },
          });
        }
        await prisma.execution.deleteMany({ where: { workspaceId: wsId } });
        await prisma.workflowVersion.deleteMany({ where: { workflow: { workspaceId: wsId } } });
        await prisma.workflow.deleteMany({ where: { workspaceId: wsId } });
        await prisma.documentChunk.deleteMany({ where: { workspaceId: wsId } });
        await prisma.document.deleteMany({ where: { workspaceId: wsId } });
        await prisma.workspace.deleteMany({ where: { id: wsId } });
      }
      if (createdUserIds.size > 0) {
        await prisma.user.deleteMany({ where: { id: { in: [...createdUserIds] } } });
      }
    } finally {
      await prisma?.$disconnect();
    }
  });

  async function publishAndEnqueueExecution(
    graph: WorkflowGraph,
    input: Record<string, unknown>,
    name: string,
  ) {
    const actor = { actorUserId: userAId, workspaceId: workspaceAId };
    const wf = await workflowRepo.createWorkflowDraft(actor, { name, draftGraph: graph });
    const pub = await pubRepo.publishWorkflow(actor, wf.id);
    const req = await execRepo.createExecutionRequest(actor, {
      workflowId: wf.id,
      workflowVersionId: pub.workflowVersionId,
      triggerType: 'MANUAL',
      idempotencyKey: `rag-bq-${randomUUID()}`,
      input,
    });
    createdOutboxIds.add(req.outboxEventId);
    return {
      workflowId: wf.id,
      workflowVersionId: pub.workflowVersionId,
      executionId: req.execution.id,
      outboxEventId: req.outboxEventId,
    };
  }

  function makeCaptureLogger(): {
    readonly logger: RuntimeLogger;
    readonly entries: string[];
  } {
    const entries: string[] = [];
    return {
      entries,
      logger: {
        info: (message, meta) => {
          entries.push(JSON.stringify({ level: 'info', message, meta }));
        },
        error: (message, meta) => {
          entries.push(JSON.stringify({ level: 'error', message, meta }));
        },
      },
    };
  }

  function makeFakeProviders(vecIndex = 7) {
    const embedQuery = vi.fn().mockResolvedValue(makeBasisVector(vecIndex));
    const embeddingProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([]),
      embedQuery,
    };
    const generateText = vi.fn().mockResolvedValue({
      provider: 'gemini' as const,
      model: 'gemini-test-model',
      text: privateAnswerText,
      interactionId: `int-${randomUUID()}`,
    });
    const llmProvider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-test-model',
      generateText,
    };
    return { embeddingProvider, embedQuery, llmProvider, generateText };
  }

  it('runs OutboxRelay -> real BullMQ -> ExecutionQueueWorker with tenant isolation, minimizes Redis returnvalue/events/logs, and safely skips duplicate delivery', async () => {
    const { executionId, outboxEventId } = await publishAndEnqueueExecution(
      buildGroundedRagGraph({ topK: 5 }),
      {
        question: 'Where is the secret runbook entry?',
        workspaceId: workspaceBId, // spoofed tenant must be ignored
      },
      `RAG BullMQ E2E ${suffix}`,
    );

    const { logger, entries } = makeCaptureLogger();
    const { embeddingProvider, embedQuery, llmProvider, generateText } = makeFakeProviders(7);
    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `rag-bq-worker-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      retrievalRepo,
      embeddingProvider,
      llmProvider,
      logger,
    });
    const worker = new ExecutionQueueWorker({
      queueName,
      connection,
      runner,
      concurrency: 1,
      executionLeaseDurationMs: 20_000,
      logger,
    });
    await worker.waitUntilReady();

    const completedEvents: Array<{ jobId: string; returnvalue: unknown }> = [];
    const onCompleted = (args: { jobId: string; returnvalue: string }) => {
      completedEvents.push({ jobId: args.jobId, returnvalue: args.returnvalue });
    };
    queueEvents.on('completed', onCompleted);

    try {
      const relay = new ExecutionOutboxRelay({
        outboxRepo,
        queue,
        leaseOwner: `rag-bq-relay-${suffix}`,
        batchSize: 10,
        logger,
      });
      const summary = await relay.runOnce();
      expect(summary.dispatchedCount).toBeGreaterThanOrEqual(1);

      const expectedJobId = buildExecutionBullMqJobId(outboxEventId);
      const completedExec = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(completedExec.output).toEqual({
        answer: privateAnswerText,
        retrievedCount: 1,
        isEmpty: false,
      });

      const outboxRow = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: outboxEventId },
      });
      expect(outboxRow.status).toBe(OutboxStatus.PROCESSED);

      // Authoritative PostgreSQL checkpoint contains the private WS-A token (and never WS-B).
      const ragNode = await prisma.nodeExecution.findFirstOrThrow({
        where: { executionId, nodeId: 'rag-1' },
      });
      expect(ragNode.status).toBe(NodeExecutionStatus.COMPLETED);
      const parsedRag = RagRetrievalResultSchema.parse(ragNode.output);
      expect(parsedRag.context).toContain(privateDocTokenA);
      expect(parsedRag.context).not.toContain(privateDocTokenB);
      expect(generateText.mock.calls[0]![0].prompt).toContain(privateDocTokenA);
      expect(generateText.mock.calls[0]![0].prompt).not.toContain(privateDocTokenB);

      // Wait for BullMQ completion event and inspect stored job returnvalue + raw Redis hash.
      const completionEvent = await waitFor(async () =>
        completedEvents.find((ev) => ev.jobId === expectedJobId),
      );
      const job = await queue.getJob(expectedJobId);
      expect(job).toBeDefined();
      const returnValue = job!.returnvalue as ExecutionJobOutcome;
      expect(returnValue).toEqual({
        action: 'completed',
        executionId,
        outboxEventId,
        status: ExecutionStatus.COMPLETED,
      });
      expect(Object.keys(returnValue).sort()).toEqual([
        'action',
        'executionId',
        'outboxEventId',
        'status',
      ]);

      const redisClient = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
      let rawHash: Record<string, string>;
      try {
        rawHash = await redisClient.hgetall(`bull:${queueName}:${expectedJobId}`);
      } finally {
        await redisClient.quit();
      }
      expect(Object.keys(rawHash).length).toBeGreaterThan(0);
      const serializedEvent = JSON.stringify(completionEvent);
      const serializedReturn = JSON.stringify(returnValue);
      const serializedRedisHash = JSON.stringify(rawHash);
      const serializedLogs = entries.join('\n');

      for (const secret of [privateDocTokenA, privateDocTokenB, privateAnswerText]) {
        expect(serializedEvent).not.toContain(secret);
        expect(serializedReturn).not.toContain(secret);
        expect(serializedRedisHash).not.toContain(secret);
        expect(serializedLogs).not.toContain(secret);
      }

      // Duplicate delivery returns minimal skipped_duplicate with zero extra provider calls or events.
      const eventsBeforeDup = await prisma.executionEvent.count({ where: { executionId } });
      const dupOutboxId = `dup-${randomUUID()}`;
      const dupJobId = buildExecutionBullMqJobId(dupOutboxId);
      await queue.add(
        EXECUTION_JOB_NAME,
        { schemaVersion: 1, outboxEventId: dupOutboxId, executionId },
        { ...DEFAULT_EXECUTION_JOB_OPTIONS, jobId: dupJobId },
      );
      const dupEvent = await waitFor(async () =>
        completedEvents.find((ev) => ev.jobId === dupJobId),
      );
      const dupJob = await queue.getJob(dupJobId);
      expect(dupJob!.returnvalue).toEqual({
        action: 'skipped_duplicate',
        executionId,
        outboxEventId: dupOutboxId,
        status: ExecutionStatus.COMPLETED,
        reason: 'ALREADY_TERMINAL',
      });
      expect(JSON.stringify(dupEvent)).not.toContain(privateDocTokenA);
      expect(embedQuery).toHaveBeenCalledTimes(1);
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(await prisma.executionEvent.count({ where: { executionId } })).toBe(eventsBeforeDup);
    } finally {
      queueEvents.off('completed', onCompleted);
      await worker.close();
    }
  });

  it('supports completed checkpoint reuse and empty retrieval over real BullMQ delivery', async () => {
    // 1. Completed RAG checkpoint reuse after lease expiry (0 embedQuery calls).
    const recoverRun = await publishAndEnqueueExecution(
      buildGroundedRagGraph({ topK: 3 }),
      { question: 'Recover cached RAG?' },
      `RAG BullMQ Recover ${suffix}`,
    );
    const lease1 = await lifecycleRepo.startExecution(
      { workerId: 'crashed-bq-worker' },
      { executionId: recoverRun.executionId, leaseDurationMs: 5_000 },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-bq-worker' },
      {
        executionId: recoverRun.executionId,
        expectedExecutionLeaseToken: lease1.leaseToken!,
        nodeId: 'input-1',
      },
    );
    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-bq-worker' },
      {
        executionId: recoverRun.executionId,
        expectedExecutionLeaseToken: lease1.leaseToken!,
        nodeId: 'input-1',
        expectedAttempt: 1,
        output: { question: 'Recover cached RAG?' },
      },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-bq-worker' },
      {
        executionId: recoverRun.executionId,
        expectedExecutionLeaseToken: lease1.leaseToken!,
        nodeId: 'rag-1',
      },
    );
    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-bq-worker' },
      {
        executionId: recoverRun.executionId,
        expectedExecutionLeaseToken: lease1.leaseToken!,
        nodeId: 'rag-1',
        expectedAttempt: 1,
        output: {
          context: `[Source 1 | Cached | chunk 0]\n${privateDocTokenA}`,
          chunks: [
            {
              chunkId: chunkAId,
              documentId: docAId,
              documentDisplayName: 'Cached',
              originalFilename: 'cached.md',
              mimeType: 'text/markdown',
              chunkIndex: 0,
              content: privateDocTokenA,
              pageNumber: 1,
              startOffset: 0,
              endOffset: privateDocTokenA.length,
              heading: null,
              contentHash: 'd'.repeat(64),
              distance: 0,
              similarity: 1,
            },
          ],
          retrievedCount: 1,
          isEmpty: false,
          truncated: false,
          embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
          embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        },
      },
    );
    await prisma.execution.update({
      where: { id: recoverRun.executionId },
      data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
    });

    // 2. Empty retrieval (orthogonal query vector with minSimilarity: 0.9).
    const emptyRun = await publishAndEnqueueExecution(
      buildGroundedRagGraph({ minSimilarity: 0.9, topK: 5 }),
      { question: 'Unmatched question?' },
      `RAG BullMQ Empty ${suffix}`,
    );

    const { embeddingProvider, embedQuery, llmProvider, generateText } = makeFakeProviders(42);
    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `rag-bq-rec-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      retrievalRepo,
      embeddingProvider,
      llmProvider,
    });
    const worker = new ExecutionQueueWorker({
      queueName,
      connection,
      runner,
      concurrency: 1,
      executionLeaseDurationMs: 20_000,
    });
    await worker.waitUntilReady();

    try {
      await queue.add(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: 1,
          outboxEventId: recoverRun.outboxEventId,
          executionId: recoverRun.executionId,
        },
        {
          ...DEFAULT_EXECUTION_JOB_OPTIONS,
          jobId: buildExecutionBullMqJobId(recoverRun.outboxEventId),
        },
      );
      const recoveredRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: recoverRun.executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(recoveredRow.output).toEqual({
        answer: privateAnswerText,
        retrievedCount: 1,
        isEmpty: false,
      });
      expect(embedQuery).not.toHaveBeenCalled();
      expect(generateText).toHaveBeenCalledTimes(1);

      await queue.add(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: 1,
          outboxEventId: emptyRun.outboxEventId,
          executionId: emptyRun.executionId,
        },
        {
          ...DEFAULT_EXECUTION_JOB_OPTIONS,
          jobId: buildExecutionBullMqJobId(emptyRun.outboxEventId),
        },
      );
      const emptyRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: emptyRun.executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(emptyRow.output).toEqual({
        answer: privateAnswerText,
        retrievedCount: 0,
        isEmpty: true,
      });
      expect(embedQuery).toHaveBeenCalledTimes(1);
      expect(generateText).toHaveBeenCalledTimes(2);
    } finally {
      await worker.close();
    }
  });

  it('handles permanent RAG provider failures and ungrounded preflight rejections terminally without retry loops', async () => {
    // 1. Permanent auth error -> single embedQuery call -> terminal FAILED (UnrecoverableError).
    const authFailRun = await publishAndEnqueueExecution(
      buildGroundedRagGraph({ topK: 3 }),
      { question: 'Will fail auth' },
      `RAG BullMQ Auth Fail ${suffix}`,
    );

    // 2. Ungrounded 5-node graph persisted directly as legacy PENDING -> preflight rejection.
    const actor = { actorUserId: userAId, workspaceId: workspaceAId };
    const ungroundedWf = await workflowRepo.createWorkflowDraft(actor, {
      name: `RAG BullMQ Ungrounded ${suffix}`,
      draftGraph: buildGroundedRagGraph({ ungroundedDropContext: true }),
    });
    const ungroundedPub = await pubRepo.publishWorkflow(actor, ungroundedWf.id);
    const ungroundedExec = await prisma.execution.create({
      data: {
        workspaceId: workspaceAId,
        workflowId: ungroundedWf.id,
        workflowVersionId: ungroundedPub.workflowVersionId,
        triggerType: 'MANUAL',
        status: ExecutionStatus.PENDING,
        input: { question: 'Dropped context' },
      },
      select: { id: true },
    });
    const ungroundedOutboxId = `ungrounded-${randomUUID()}`;

    const embedQuery = vi.fn().mockRejectedValue(
      new EmbeddingProviderError('EMBEDDING_AUTH_FAILED', 'Invalid key', {
        retryable: false,
        httpStatus: 401,
      }),
    );
    const embeddingProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([]),
      embedQuery,
    };
    const generateText = vi.fn();
    const llmProvider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-test-model',
      generateText,
    };

    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `rag-bq-fail-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      retrievalRepo,
      embeddingProvider,
      llmProvider,
    });
    const worker = new ExecutionQueueWorker({
      queueName,
      connection,
      runner,
      concurrency: 1,
      executionLeaseDurationMs: 20_000,
    });
    await worker.waitUntilReady();

    try {
      const authJobId = buildExecutionBullMqJobId(authFailRun.outboxEventId);
      await queue.add(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: 1,
          outboxEventId: authFailRun.outboxEventId,
          executionId: authFailRun.executionId,
        },
        { ...DEFAULT_EXECUTION_JOB_OPTIONS, jobId: authJobId },
      );

      const failedRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: authFailRun.executionId } });
        return row?.status === ExecutionStatus.FAILED ? row : null;
      });
      expect(failedRow.error).toMatchObject({ code: 'RAG_PROVIDER_FAILED', retryable: false });
      const authJob = await queue.getJob(authJobId);
      await waitFor(async () => ((await authJob?.getState()) === 'failed' ? true : null));
      expect(authJob!.attemptsMade).toBe(1);
      expect(embedQuery).toHaveBeenCalledTimes(1);
      expect(generateText).not.toHaveBeenCalled();

      const ungroundedJobId = buildExecutionBullMqJobId(ungroundedOutboxId);
      await queue.add(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: 1,
          outboxEventId: ungroundedOutboxId,
          executionId: ungroundedExec.id,
        },
        { ...DEFAULT_EXECUTION_JOB_OPTIONS, jobId: ungroundedJobId },
      );
      const preflightRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: ungroundedExec.id } });
        return row?.status === ExecutionStatus.FAILED ? row : null;
      });
      expect(preflightRow.startedAt).toBeNull();
      expect(preflightRow.error).toMatchObject({
        code: 'UNSUPPORTED_WORKFLOW_SHAPE',
        retryable: false,
      });
      const ungroundedJob = await queue.getJob(ungroundedJobId);
      await waitFor(async () => ((await ungroundedJob?.getState()) === 'failed' ? true : null));
      expect(ungroundedJob!.attemptsMade).toBe(1);
      expect(embedQuery).toHaveBeenCalledTimes(1);
      expect(generateText).not.toHaveBeenCalled();
    } finally {
      await worker.close();
    }
  });
});
