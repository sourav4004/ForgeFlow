import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  DOCUMENT_PARSER_VERSION,
  GROUNDED_ANSWER_JSON_SCHEMA,
  GROUNDED_EMPTY_RETRIEVAL_MODEL_TAG,
  GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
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
  LlmInvocationRepository,
  LlmInvocationStatus,
  NodeExecutionRepository,
  NodeExecutionStatus,
  OutboxDeliveryRepository,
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
import type { EmbeddingProvider } from '../../src/llm/gemini-embedding-provider.js';
import type { LlmProvider } from '../../src/llm/llm-provider-types.js';
import {
  buildExecutionBullMqJobId,
  createBullMqConnectionOptions,
  DEFAULT_EXECUTION_JOB_OPTIONS,
  EXECUTION_JOB_NAME,
} from '../../src/queue/execution-queue-contracts.js';
import { assertTestRedisUrl, getTestRedisUrl } from '../../src/queue/redis-test-safety.js';
import { ExecutionOutboxRelay } from '../../src/relay/outbox-relay.js';
import {
  assembleRagContextFromChunks,
  computeLlmRequestFingerprint,
  DeterministicWorkflowRunner,
  type RuntimeLogger,
} from '../../src/runtime/index.js';

function makeBasisVector(index: number): number[] {
  const vec = new Array<number>(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0);
  vec[index] = 1;
  return vec;
}

function buildGroundedAnswerGraph(options?: {
  readonly minSimilarity?: number;
  readonly topK?: number;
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
              segments: [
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
          responseMode: 'grounded_rag_answer',
          systemInstruction: 'Stay concise.',
          prompt: {
            type: 'reference',
            reference: { source: 'node_output', nodeId: 'tx-1', path: ['groundedPrompt'] },
          },
          maxTokens: 256,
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
            grounded: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['grounded'] },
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
  throw new Error(`Timed out after ${timeoutMs}ms waiting for BullMQ grounded RAG condition.`);
}

async function waitForJobStateWithFreshSnapshot(
  queue: Queue,
  jobId: string,
  targetState: 'completed' | 'failed',
) {
  return waitFor(async () => {
    const snapshot = await queue.getJob(jobId);
    if (!snapshot || (await snapshot.getState()) !== targetState) {
      return null;
    }
    return queue.getJob(jobId);
  });
}

describe('Phase 3E-B.3A Grounded Answers & Citations over Real PostgreSQL 17 + BullMQ', () => {
  const databaseUrl = getTestDatabaseUrl();
  const redisUrl = getTestRedisUrl();
  const suffix = randomUUID().slice(0, 8);
  const queueName = `flowforge-grounded-it-${suffix}`;
  const docTokenA1 = `GROUNDED_SECRET_A1_${randomUUID()}`;
  const docTokenA2 = `GROUNDED_SECRET_A2_${randomUUID()}`;
  const docTokenB = `GROUNDED_SECRET_B_${randomUUID()}`;
  const groundedAnswerText = `GROUNDED_SYNTHETIC_ANSWER_${randomUUID()}`;

  let prisma: PrismaClient;
  let workspaceRepo: WorkspaceRepository;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let execRepo: ExecutionRepository;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let nodeRepo: NodeExecutionRepository;
  let invocationRepo: LlmInvocationRepository;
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
  let docA1Id: string;
  let docA2Id: string;
  let docBId: string;
  let docA1ContentHash: string;
  let docBContentHash: string;
  let chunkA1Id: string;
  let chunkA2Id: string;
  let chunkBId: string;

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
    invocationRepo = new LlmInvocationRepository(prisma);
    outboxRepo = new OutboxDeliveryRepository(prisma);
    docRepo = new DocumentRepository(prisma);
    retrievalRepo = new DocumentRetrievalRepository(prisma);

    const userA = await prisma.user.create({
      data: { email: `gr-a-${suffix}@flowforge.local`, name: 'Grounded A' },
      select: { id: true },
    });
    userAId = userA.id;
    createdUserIds.add(userAId);

    const userB = await prisma.user.create({
      data: { email: `gr-b-${suffix}@flowforge.local`, name: 'Grounded B' },
      select: { id: true },
    });
    userBId = userB.id;
    createdUserIds.add(userBId);

    const wsA = await workspaceRepo.createWorkspace(
      { actorUserId: userAId },
      { name: `Grounded WS A ${suffix}`, slug: `grounded-ws-a-${suffix}` },
    );
    workspaceAId = wsA.id;
    createdWorkspaceIds.add(workspaceAId);

    const wsB = await workspaceRepo.createWorkspace(
      { actorUserId: userBId },
      { name: `Grounded WS B ${suffix}`, slug: `grounded-ws-b-${suffix}` },
    );
    workspaceBId = wsB.id;
    createdWorkspaceIds.add(workspaceBId);

    const seedDoc = async (params: {
      userId: string;
      workspaceId: string;
      displayName: string;
      chunkId: string;
      content: string;
      pageNumber: number | null;
      vecIndex: number;
    }) => {
      const created = await docRepo.createDocumentWithOutbox(
        { actorUserId: params.userId, workspaceId: params.workspaceId },
        {
          displayName: params.displayName,
          originalFilename: `${params.chunkId}.md`,
          mimeType: 'text/markdown',
          fileSizeBytes: params.content.length,
          sha256: randomUUID().replace(/-/g, '').repeat(2),
          storageKey: `${randomUUID()}.bin`,
        },
      );
      createdOutboxIds.add(created.outboxEventId);
      const claimed = await docRepo.claimDocumentForIngestion(
        'grounded-seed',
        created.document.id,
        30_000,
      );
      expect(claimed.outcome).toBe('claimed');
      const contentHash = randomUUID().replace(/-/g, '').repeat(2);
      await docRepo.finalizeDocumentReadyWithChunks('grounded-seed', {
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
            pageNumber: params.pageNumber,
            startOffset: 0,
            endOffset: params.content.length,
            heading: 'Section',
            contentHash,
            embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
            embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
            embedding: makeBasisVector(params.vecIndex),
          },
        ],
      });
      return { documentId: created.document.id, contentHash };
    };

    chunkA1Id = `gr_chunk_a_01_${suffix}`;
    chunkA2Id = `gr_chunk_a_02_${suffix}`;
    chunkBId = `gr_chunk_b_01_${suffix}`;
    const seededA1 = await seedDoc({
      userId: userAId,
      workspaceId: workspaceAId,
      displayName: 'WS-A Doc One',
      chunkId: chunkA1Id,
      content: `Primary fact: ${docTokenA1}`,
      pageNumber: 2,
      vecIndex: 11,
    });
    docA1Id = seededA1.documentId;
    docA1ContentHash = seededA1.contentHash;
    const seededA2 = await seedDoc({
      userId: userAId,
      workspaceId: workspaceAId,
      displayName: 'WS-A Doc Two',
      chunkId: chunkA2Id,
      content: `Secondary fact: ${docTokenA2}`,
      pageNumber: null,
      vecIndex: 11,
    });
    docA2Id = seededA2.documentId;
    const seededB = await seedDoc({
      userId: userBId,
      workspaceId: workspaceBId,
      displayName: 'WS-B Secret',
      chunkId: chunkBId,
      content: `Tenant B secret: ${docTokenB}`,
      pageNumber: 1,
      vecIndex: 11,
    });
    docBId = seededB.documentId;
    docBContentHash = seededB.contentHash;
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

  async function publishAndCreate(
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
      idempotencyKey: `gr-${randomUUID()}`,
      input,
    });
    createdOutboxIds.add(req.outboxEventId);
    return { executionId: req.execution.id, outboxEventId: req.outboxEventId };
  }

  function makeLogger() {
    const entries: string[] = [];
    const logger: RuntimeLogger = {
      info: (msg, meta) => {
        entries.push(JSON.stringify({ level: 'info', msg, meta }));
      },
      error: (msg, meta) => {
        entries.push(JSON.stringify({ level: 'error', msg, meta }));
      },
    };
    return { logger, entries };
  }

  it('persists verified multi-doc deduplicated citations via real BullMQ, minimizes Redis/events/logs, skips duplicates, and short-circuits empty retrieval', async () => {
    const okRun = await publishAndCreate(
      buildGroundedAnswerGraph({ topK: 5 }),
      { question: 'Summarize WS-A facts', workspaceId: workspaceBId },
      `Grounded OK ${suffix}`,
    );
    const emptyRun = await publishAndCreate(
      buildGroundedAnswerGraph({ topK: 5, minSimilarity: 0.95 }),
      { question: 'Unmatched question' },
      `Grounded Empty ${suffix}`,
    );

    const { logger, entries } = makeLogger();
    const embedQuery = vi
      .fn()
      .mockResolvedValueOnce(makeBasisVector(11))
      .mockResolvedValueOnce(makeBasisVector(77));
    const embeddingProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([]),
      embedQuery,
    };
    const generateText = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        status: 'ANSWERED',
        answer: groundedAnswerText,
        citations: [{ sourceId: 'source-2' }, { sourceId: 'source-1' }, { sourceId: 'source-2' }],
      }),
      provider: 'gemini' as const,
      model: 'gemini-test-model',
      interactionId: `int-${randomUUID()}`,
    });
    const llmProvider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-test-model',
      generateText,
    };

    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `grounded-worker-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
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

    const events: Array<{ jobId: string; returnvalue: unknown }> = [];
    const onCompleted = (args: { jobId: string; returnvalue: string }) => {
      events.push({ jobId: args.jobId, returnvalue: args.returnvalue });
    };
    queueEvents.on('completed', onCompleted);

    try {
      const relay = new ExecutionOutboxRelay({
        outboxRepo,
        queue,
        leaseOwner: `grounded-relay-${suffix}`,
        batchSize: 10,
        logger,
      });
      await relay.runOnce();

      const okRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: okRun.executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(okRow.output).toEqual({
        answer: groundedAnswerText,
        grounded: {
          answer: groundedAnswerText,
          status: 'ANSWERED',
          insufficientEvidence: false,
          citations: [
            {
              sourceId: 'source-1',
              documentId: docA1Id,
              chunkId: chunkA1Id,
              documentDisplayName: 'WS-A Doc One',
              pageNumber: 2,
              chunkIndex: 0,
            },
            {
              sourceId: 'source-2',
              documentId: docA2Id,
              chunkId: chunkA2Id,
              documentDisplayName: 'WS-A Doc Two',
              pageNumber: null,
              chunkIndex: 0,
            },
          ],
          sources: [
            {
              sourceId: 'source-1',
              documentId: docA1Id,
              chunkId: chunkA1Id,
              documentDisplayName: 'WS-A Doc One',
              pageNumber: 2,
              chunkIndex: 0,
            },
            {
              sourceId: 'source-2',
              documentId: docA2Id,
              chunkId: chunkA2Id,
              documentDisplayName: 'WS-A Doc Two',
              pageNumber: null,
              chunkIndex: 0,
            },
          ],
        },
      });
      expect(generateText.mock.calls[0]![0].responseFormat).toEqual({
        type: 'json_schema',
        schema: GROUNDED_ANSWER_JSON_SCHEMA,
      });
      expect(generateText.mock.calls[0]![0].systemInstruction).not.toContain(docTokenA1);
      expect(generateText.mock.calls[0]![0].prompt).not.toContain(docTokenB);

      // Verify Redis/events/logs contain zero document content or answer text.
      const okJobId = buildExecutionBullMqJobId(okRun.outboxEventId);
      const completedEv = await waitFor(async () => events.find((e) => e.jobId === okJobId));
      const okJob = await waitForJobStateWithFreshSnapshot(queue, okJobId, 'completed');
      expect(okJob!.returnvalue).toEqual({
        action: 'completed',
        executionId: okRun.executionId,
        outboxEventId: okRun.outboxEventId,
        status: ExecutionStatus.COMPLETED,
      });
      const redisClient = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
      let rawHash: Record<string, string>;
      try {
        rawHash = await redisClient.hgetall(`bull:${queueName}:${okJobId}`);
      } finally {
        await redisClient.quit();
      }
      const blobs = [
        JSON.stringify(completedEv),
        JSON.stringify(okJob!.returnvalue as ExecutionJobOutcome),
        JSON.stringify(rawHash),
        entries.join('\n'),
      ];
      for (const secret of [docTokenA1, docTokenA2, docTokenB, groundedAnswerText]) {
        for (const blob of blobs) {
          expect(blob).not.toContain(secret);
        }
      }

      // Duplicate delivery makes 0 extra calls.
      const dupOutboxId = `dup-gr-${randomUUID()}`;
      const dupJobId = buildExecutionBullMqJobId(dupOutboxId);
      await queue.add(
        EXECUTION_JOB_NAME,
        { schemaVersion: 1, outboxEventId: dupOutboxId, executionId: okRun.executionId },
        { ...DEFAULT_EXECUTION_JOB_OPTIONS, jobId: dupJobId },
      );
      await waitFor(async () => events.find((e) => e.jobId === dupJobId));

      // Empty retrieval completes with deterministic INSUFFICIENT_EVIDENCE and 0 LlmInvocation rows.
      const emptyRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: emptyRun.executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(emptyRow.output).toEqual({
        answer: GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
        grounded: {
          answer: GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
          status: 'INSUFFICIENT_EVIDENCE',
          insufficientEvidence: true,
          citations: [],
          sources: [],
        },
      });
      expect(
        await prisma.llmInvocation.count({ where: { executionId: emptyRun.executionId } }),
      ).toBe(0);
      expect(embedQuery).toHaveBeenCalledTimes(2);
      expect(generateText).toHaveBeenCalledTimes(1);
    } finally {
      queueEvents.off('completed', onCompleted);
      await worker.close();
    }
  });

  it('recovers RESPONSE_STORED with 0 LLM calls, rejects tampered cross-workspace citations, and fails invalid model citations terminally', async () => {
    const recoveryRun = await publishAndCreate(
      buildGroundedAnswerGraph({ topK: 2 }),
      { question: 'Recover grounded?' },
      `Grounded Recover ${suffix}`,
    );
    const crossWsRun = await publishAndCreate(
      buildGroundedAnswerGraph({ topK: 2 }),
      { question: 'Cross ws attempt' },
      `Grounded CrossWS ${suffix}`,
    );
    const invalidCiteRun = await publishAndCreate(
      buildGroundedAnswerGraph({ topK: 2 }),
      { question: 'Bad cite' },
      `Grounded BadCite ${suffix}`,
    );

    // Seed RESPONSE_STORED recovery run with completed input-1 + rag-1 + expired lease.
    const l1 = await lifecycleRepo.startExecution(
      { workerId: 'crashed-gr' },
      { executionId: recoveryRun.executionId, leaseDurationMs: 5_000 },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'input-1',
      },
    );
    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'input-1',
        expectedAttempt: 1,
        output: { question: 'Recover grounded?' },
      },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'rag-1',
      },
    );
    const recoveryChunk = {
      chunkId: chunkA1Id,
      documentId: docA1Id,
      documentDisplayName: 'WS-A Doc One',
      originalFilename: `${chunkA1Id}.md`,
      mimeType: 'text/markdown',
      chunkIndex: 0,
      content: `Primary fact: ${docTokenA1}`,
      pageNumber: 2,
      startOffset: 0,
      endOffset: 14 + docTokenA1.length,
      heading: 'Section',
      contentHash: docA1ContentHash,
      distance: 0,
      similarity: 1,
    };
    const recoveryContext = assembleRagContextFromChunks([recoveryChunk]);
    const recoveryGroundedPrompt = `<retrieved_context>\n${recoveryContext}\n</retrieved_context>\nQuestion: Recover grounded?`;

    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'rag-1',
        expectedAttempt: 1,
        output: {
          context: recoveryContext,
          chunks: [recoveryChunk],
          retrievedCount: 1,
          isEmpty: false,
          truncated: false,
          embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
          embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        },
      },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'tx-1',
      },
    );
    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'tx-1',
        expectedAttempt: 1,
        output: { groundedPrompt: recoveryGroundedPrompt },
      },
    );
    const llmNodeStart = await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'llm-1',
      },
    );
    await invocationRepo.beginInvocation(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeExecutionId: llmNodeStart.nodeExecution.id,
        nodeId: 'llm-1',
        nodeAttempt: 1,
        provider: 'gemini',
        model: 'gemini-test-model',
        requestFingerprint: computeLlmRequestFingerprint({
          provider: 'gemini',
          model: 'gemini-test-model',
          prompt: recoveryGroundedPrompt,
          maxOutputTokens: 256,
        }),
      },
    );
    await invocationRepo.recordInvocationResponse(
      { workerId: 'crashed-gr' },
      {
        executionId: recoveryRun.executionId,
        expectedExecutionLeaseToken: l1.leaseToken!,
        nodeId: 'llm-1',
        providerResponseId: 'int-stored',
        response: {
          text: JSON.stringify({
            status: 'ANSWERED',
            answer: 'Recovered from RESPONSE_STORED.',
            citations: [{ sourceId: 'source-1' }],
          }),
          provider: 'gemini',
          model: 'gemini-test-model',
          interactionId: 'int-stored',
        },
      },
    );
    await prisma.execution.update({
      where: { id: recoveryRun.executionId },
      data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
    });

    // Seed tampered cross-workspace rag-1 checkpoint referencing real WS-B chunkId/documentId.
    const l2 = await lifecycleRepo.startExecution(
      { workerId: 'crashed-cw' },
      { executionId: crossWsRun.executionId, leaseDurationMs: 5_000 },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-cw' },
      {
        executionId: crossWsRun.executionId,
        expectedExecutionLeaseToken: l2.leaseToken!,
        nodeId: 'input-1',
      },
    );
    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-cw' },
      {
        executionId: crossWsRun.executionId,
        expectedExecutionLeaseToken: l2.leaseToken!,
        nodeId: 'input-1',
        expectedAttempt: 1,
        output: { question: 'Cross ws attempt' },
      },
    );
    await nodeRepo.startNodeAttempt(
      { workerId: 'crashed-cw' },
      {
        executionId: crossWsRun.executionId,
        expectedExecutionLeaseToken: l2.leaseToken!,
        nodeId: 'rag-1',
      },
    );
    await nodeRepo.completeNodeAttempt(
      { workerId: 'crashed-cw' },
      {
        executionId: crossWsRun.executionId,
        expectedExecutionLeaseToken: l2.leaseToken!,
        nodeId: 'rag-1',
        expectedAttempt: 1,
        output: {
          context: `[Source 1 | WS-B Secret | p.1 | chunk 0]\n${docTokenB}`,
          chunks: [
            {
              chunkId: chunkBId,
              documentId: docBId,
              documentDisplayName: 'WS-B Secret',
              originalFilename: `${chunkBId}.md`,
              mimeType: 'text/markdown',
              chunkIndex: 0,
              content: `Tenant B secret: ${docTokenB}`,
              pageNumber: 1,
              startOffset: 0,
              endOffset: 17 + docTokenB.length,
              heading: 'Section',
              contentHash: docBContentHash,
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
      where: { id: crossWsRun.executionId },
      data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
    });

    const embedQuery = vi.fn().mockResolvedValue(makeBasisVector(11));
    const embeddingProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([]),
      embedQuery,
    };
    const generateText = vi
      .fn()
      // Only invalidCiteRun calls generateText; crossWsRun is rejected BEFORE provider invocation!
      .mockResolvedValueOnce({
        text: JSON.stringify({
          status: 'ANSWERED',
          answer: `Bad ${docTokenA1}`,
          citations: [{ sourceId: 'source-99' }],
        }),
        provider: 'gemini' as const,
        model: 'gemini-test-model',
      });
    const llmProvider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-test-model',
      generateText,
    };

    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `grounded-rec-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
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
      for (const item of [recoveryRun, crossWsRun, invalidCiteRun]) {
        await queue.add(
          EXECUTION_JOB_NAME,
          {
            schemaVersion: 1,
            outboxEventId: item.outboxEventId,
            executionId: item.executionId,
          },
          {
            ...DEFAULT_EXECUTION_JOB_OPTIONS,
            jobId: buildExecutionBullMqJobId(item.outboxEventId),
          },
        );
      }

      const recExec = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: recoveryRun.executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(recExec.output).toMatchObject({
        answer: 'Recovered from RESPONSE_STORED.',
        grounded: { status: 'ANSWERED', insufficientEvidence: false },
      });
      const recInv = await invocationRepo.getInvocationForNode(recoveryRun.executionId, 'llm-1');
      expect(recInv?.status).toBe(LlmInvocationStatus.COMPLETED);

      const cwExec = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: crossWsRun.executionId } });
        return row?.status === ExecutionStatus.FAILED ? row : null;
      });
      expect(cwExec.error).toMatchObject({
        code: 'GROUNDED_ANSWER_INVALID',
        retryable: false,
        details: { reasonCode: 'CROSS_WORKSPACE_REFERENCE' },
      });
      expect(JSON.stringify(cwExec.error)).not.toContain(docTokenB);
      const cwInv = await invocationRepo.getInvocationForNode(crossWsRun.executionId, 'llm-1');
      expect(cwInv).toBeNull();
      const cwJob = await waitForJobStateWithFreshSnapshot(
        queue,
        buildExecutionBullMqJobId(crossWsRun.outboxEventId),
        'failed',
      );
      expect(cwJob!.attemptsMade).toBe(1);

      const badExec = await waitFor(async () => {
        const row = await prisma.execution.findUnique({
          where: { id: invalidCiteRun.executionId },
        });
        return row?.status === ExecutionStatus.FAILED ? row : null;
      });
      expect(badExec.error).toMatchObject({
        code: 'GROUNDED_ANSWER_INVALID',
        retryable: false,
        details: { reasonCode: 'INVALID_SOURCE_ID' },
      });
      expect(JSON.stringify(badExec.error)).not.toContain(docTokenA1);
      const badInv = await invocationRepo.getInvocationForNode(invalidCiteRun.executionId, 'llm-1');
      expect(badInv?.status).toBe(LlmInvocationStatus.FAILED);
      const badJob = await waitForJobStateWithFreshSnapshot(
        queue,
        buildExecutionBullMqJobId(invalidCiteRun.outboxEventId),
        'failed',
      );
      expect(badJob!.attemptsMade).toBe(1);
      const badNode = await prisma.nodeExecution.findFirstOrThrow({
        where: { executionId: invalidCiteRun.executionId, nodeId: 'llm-1' },
      });
      expect(badNode.status).toBe(NodeExecutionStatus.FAILED);

      // Exactly 1 call: invalidCiteRun only; crossWsRun and recoveryRun made 0 provider calls.
      expect(generateText).toHaveBeenCalledTimes(1);
    } finally {
      await worker.close();
    }
  });

  it('rejects tampered content, context, TRANSFORM prompt, uncited foreign chunks, non-READY docs, and tampered COMPLETED LLM checkpoints with 0 provider calls', async () => {
    const validChunkA1 = {
      chunkId: chunkA1Id,
      documentId: docA1Id,
      documentDisplayName: 'WS-A Doc One',
      originalFilename: `${chunkA1Id}.md`,
      mimeType: 'text/markdown',
      chunkIndex: 0,
      content: `Primary fact: ${docTokenA1}`,
      pageNumber: 2,
      startOffset: 0,
      endOffset: 14 + docTokenA1.length,
      heading: 'Section',
      contentHash: docA1ContentHash,
      distance: 0,
      similarity: 1,
    };
    const validContextA1 = assembleRagContextFromChunks([validChunkA1]);
    const validChunkB = {
      chunkId: chunkBId,
      documentId: docBId,
      documentDisplayName: 'WS-B Secret',
      originalFilename: `${chunkBId}.md`,
      mimeType: 'text/markdown',
      chunkIndex: 0,
      content: `Tenant B secret: ${docTokenB}`,
      pageNumber: 1,
      startOffset: 0,
      endOffset: 17 + docTokenB.length,
      heading: 'Section',
      contentHash: docBContentHash,
      distance: 0.1,
      similarity: 0.9,
    };

    const seedExpiredCheckpoints = async (params: {
      name: string;
      question: string;
      ragOutput: Record<string, unknown>;
      txOutput?: Record<string, unknown>;
      llmOutput?: Record<string, unknown>;
    }) => {
      const run = await publishAndCreate(
        buildGroundedAnswerGraph({ topK: 2 }),
        { question: params.question },
        params.name,
      );
      const lease = await lifecycleRepo.startExecution(
        { workerId: 'crashed-tamper' },
        { executionId: run.executionId, leaseDurationMs: 5_000 },
      );
      await nodeRepo.startNodeAttempt(
        { workerId: 'crashed-tamper' },
        {
          executionId: run.executionId,
          expectedExecutionLeaseToken: lease.leaseToken!,
          nodeId: 'input-1',
        },
      );
      await nodeRepo.completeNodeAttempt(
        { workerId: 'crashed-tamper' },
        {
          executionId: run.executionId,
          expectedExecutionLeaseToken: lease.leaseToken!,
          nodeId: 'input-1',
          expectedAttempt: 1,
          output: { question: params.question },
        },
      );
      await nodeRepo.startNodeAttempt(
        { workerId: 'crashed-tamper' },
        {
          executionId: run.executionId,
          expectedExecutionLeaseToken: lease.leaseToken!,
          nodeId: 'rag-1',
        },
      );
      await nodeRepo.completeNodeAttempt(
        { workerId: 'crashed-tamper' },
        {
          executionId: run.executionId,
          expectedExecutionLeaseToken: lease.leaseToken!,
          nodeId: 'rag-1',
          expectedAttempt: 1,
          output: params.ragOutput as never,
        },
      );
      if (params.txOutput !== undefined) {
        await nodeRepo.startNodeAttempt(
          { workerId: 'crashed-tamper' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeId: 'tx-1',
          },
        );
        await nodeRepo.completeNodeAttempt(
          { workerId: 'crashed-tamper' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeId: 'tx-1',
            expectedAttempt: 1,
            output: params.txOutput as never,
          },
        );
      }
      if (params.llmOutput !== undefined) {
        await nodeRepo.startNodeAttempt(
          { workerId: 'crashed-tamper' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeId: 'llm-1',
          },
        );
        await nodeRepo.completeNodeAttempt(
          { workerId: 'crashed-tamper' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeId: 'llm-1',
            expectedAttempt: 1,
            output: params.llmOutput as never,
          },
        );
      }
      await prisma.execution.update({
        where: { id: run.executionId },
        data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
      });
      return run;
    };

    const alteredContentChunk = {
      ...validChunkA1,
      content: 'Tampered content body not matching PostgreSQL.',
    };
    const alteredContentRun = await seedExpiredCheckpoints({
      name: `Tampered Content ${suffix}`,
      question: 'Check altered content',
      ragOutput: {
        context: assembleRagContextFromChunks([alteredContentChunk]),
        chunks: [alteredContentChunk],
        retrievedCount: 1,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      },
    });
    const alteredContextRun = await seedExpiredCheckpoints({
      name: `Tampered Context ${suffix}`,
      question: 'Check altered context',
      ragOutput: {
        context: `${validContextA1}\nInjected spoofed line.`,
        chunks: [validChunkA1],
        retrievedCount: 1,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      },
    });
    const alteredTransformRun = await seedExpiredCheckpoints({
      name: `Tampered Transform ${suffix}`,
      question: 'Check altered transform',
      ragOutput: {
        context: validContextA1,
        chunks: [validChunkA1],
        retrievedCount: 1,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      },
      txOutput: {
        groundedPrompt: 'Spoofed prompt omitting verified context.',
      },
    });
    const uncitedForeignRun = await seedExpiredCheckpoints({
      name: `Uncited Foreign ${suffix}`,
      question: 'Check uncited foreign chunk',
      ragOutput: {
        context: assembleRagContextFromChunks([validChunkA1, validChunkB]),
        chunks: [validChunkA1, validChunkB],
        retrievedCount: 2,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      },
    });
    const tamperedLlmOutputRun = await seedExpiredCheckpoints({
      name: `Tampered LLM ${suffix}`,
      question: 'Check tampered llm checkpoint',
      ragOutput: {
        context: validContextA1,
        chunks: [validChunkA1],
        retrievedCount: 1,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      },
      txOutput: {
        groundedPrompt: `<retrieved_context>\n${validContextA1}\n</retrieved_context>\nQuestion: Check tampered llm checkpoint`,
      },
      llmOutput: {
        text: 'Mismatched top-level text',
        provider: 'gemini',
        model: 'gemini-test-model',
        grounded: {
          answer: 'Inner grounded answer',
          status: 'ANSWERED',
          insufficientEvidence: false,
          citations: [
            {
              sourceId: 'source-1',
              documentId: docA1Id,
              chunkId: chunkA1Id,
              documentDisplayName: 'WS-A Doc One',
              pageNumber: 2,
              chunkIndex: 0,
            },
          ],
          sources: [
            {
              sourceId: 'source-1',
              documentId: docA1Id,
              chunkId: chunkA1Id,
              documentDisplayName: 'WS-A Doc One',
              pageNumber: 2,
              chunkIndex: 0,
            },
          ],
        },
      },
    });

    // Also verify non-READY document chunk is rejected before provider call.
    const nonReadyChunkId = `gr_chunk_nr_${suffix}`;
    const nonReadyDoc = await docRepo.createDocumentWithOutbox(
      { actorUserId: userAId, workspaceId: workspaceAId },
      {
        displayName: 'WS-A Non-Ready Doc',
        originalFilename: `${nonReadyChunkId}.md`,
        mimeType: 'text/markdown',
        fileSizeBytes: 24,
        sha256: randomUUID().replace(/-/g, '').repeat(2),
        storageKey: `${randomUUID()}.bin`,
      },
    );
    createdOutboxIds.add(nonReadyDoc.outboxEventId);
    const nonReadyClaim = await docRepo.claimDocumentForIngestion(
      'grounded-seed',
      nonReadyDoc.document.id,
      30_000,
    );
    const nonReadyContent = `Non-ready body ${suffix}`;
    const nonReadyHash = randomUUID().replace(/-/g, '').repeat(2);
    await docRepo.finalizeDocumentReadyWithChunks('grounded-seed', {
      documentId: nonReadyDoc.document.id,
      expectedLeaseToken: nonReadyClaim.leaseToken!,
      pageCount: 1,
      extractedCharacterCount: nonReadyContent.length,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      parserVersion: DOCUMENT_PARSER_VERSION,
      chunks: [
        {
          id: nonReadyChunkId,
          chunkIndex: 0,
          content: nonReadyContent,
          pageNumber: 1,
          startOffset: 0,
          endOffset: nonReadyContent.length,
          heading: 'Draft',
          contentHash: nonReadyHash,
          embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
          embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
          embedding: makeBasisVector(12),
        },
      ],
    });
    await prisma.document.update({
      where: { id: nonReadyDoc.document.id },
      data: { status: 'PROCESSING' },
    });
    const nonReadyChunk = {
      chunkId: nonReadyChunkId,
      documentId: nonReadyDoc.document.id,
      documentDisplayName: 'WS-A Non-Ready Doc',
      originalFilename: `${nonReadyChunkId}.md`,
      mimeType: 'text/markdown',
      chunkIndex: 0,
      content: nonReadyContent,
      pageNumber: 1,
      startOffset: 0,
      endOffset: nonReadyContent.length,
      heading: 'Draft',
      contentHash: nonReadyHash,
      distance: 0,
      similarity: 1,
    };
    const nonReadyRun = await seedExpiredCheckpoints({
      name: `Non-Ready Doc ${suffix}`,
      question: 'Check non-ready document',
      ragOutput: {
        context: assembleRagContextFromChunks([nonReadyChunk]),
        chunks: [nonReadyChunk],
        retrievedCount: 1,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      },
    });

    const generateText = vi.fn();
    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `grounded-hard-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      retrievalRepo,
      embeddingProvider: {
        model: DEFAULT_GEMINI_EMBEDDING_MODEL,
        dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        embedDocumentChunks: vi.fn().mockResolvedValue([]),
        embedQuery: vi.fn(),
      },
      llmProvider: {
        provider: 'gemini',
        model: 'gemini-test-model',
        generateText,
      },
    });
    const worker = new ExecutionQueueWorker({
      queueName,
      connection,
      runner,
      concurrency: 1,
      executionLeaseDurationMs: 20_000,
    });
    await worker.waitUntilReady();

    const cases = [
      { run: alteredContentRun, expectedReason: 'SOURCE_INTEGRITY_MISMATCH' },
      { run: alteredContextRun, expectedReason: 'CONTEXT_INTEGRITY_MISMATCH' },
      { run: alteredTransformRun, expectedReason: 'TRANSFORM_INTEGRITY_MISMATCH' },
      { run: uncitedForeignRun, expectedReason: 'CROSS_WORKSPACE_REFERENCE' },
      { run: nonReadyRun, expectedReason: 'CROSS_WORKSPACE_REFERENCE' },
      { run: tamperedLlmOutputRun, expectedReason: 'SCHEMA_INVALID' },
    ];

    try {
      for (const testCase of cases) {
        await queue.add(
          EXECUTION_JOB_NAME,
          {
            schemaVersion: 1,
            outboxEventId: testCase.run.outboxEventId,
            executionId: testCase.run.executionId,
          },
          {
            ...DEFAULT_EXECUTION_JOB_OPTIONS,
            jobId: buildExecutionBullMqJobId(testCase.run.outboxEventId),
          },
        );
      }

      for (const testCase of cases) {
        const failedExec = await waitFor(async () => {
          const row = await prisma.execution.findUnique({
            where: { id: testCase.run.executionId },
          });
          return row?.status === ExecutionStatus.FAILED ? row : null;
        });
        expect(failedExec.error).toMatchObject({
          code: 'GROUNDED_ANSWER_INVALID',
          retryable: false,
          details: { reasonCode: testCase.expectedReason },
        });
        const inv = await invocationRepo.getInvocationForNode(testCase.run.executionId, 'llm-1');
        expect(inv).toBeNull();
        const job = await waitForJobStateWithFreshSnapshot(
          queue,
          buildExecutionBullMqJobId(testCase.run.outboxEventId),
          'failed',
        );
        expect(job!.attemptsMade).toBe(1);
      }

      expect(generateText).not.toHaveBeenCalled();
    } finally {
      await worker.close();
    }
  });

  it('enforces COMPLETED OUTPUT verification and durable LlmInvocation consistency over real PostgreSQL 17 + BullMQ with 0 provider calls', async () => {
    const validChunkA1 = {
      chunkId: chunkA1Id,
      documentId: docA1Id,
      documentDisplayName: 'WS-A Doc One',
      originalFilename: `${chunkA1Id}.md`,
      mimeType: 'text/markdown',
      chunkIndex: 0,
      content: `Primary fact: ${docTokenA1}`,
      pageNumber: 2,
      startOffset: 0,
      endOffset: 14 + docTokenA1.length,
      heading: 'Section',
      contentHash: docA1ContentHash,
      distance: 0,
      similarity: 1,
    };
    const validContextA1 = assembleRagContextFromChunks([validChunkA1]);
    const validCiteA1 = {
      sourceId: 'source-1',
      documentId: docA1Id,
      chunkId: chunkA1Id,
      documentDisplayName: 'WS-A Doc One',
      pageNumber: 2,
      chunkIndex: 0,
    };
    const validLlmOutput = {
      text: 'Verified durable answer.',
      provider: 'gemini',
      model: 'gemini-test-model',
      interactionId: 'int-rec-ok',
      grounded: {
        answer: 'Verified durable answer.',
        status: 'ANSWERED',
        insufficientEvidence: false,
        citations: [validCiteA1],
        sources: [validCiteA1],
      },
    };
    const validFinalOutput = {
      answer: validLlmOutput.text,
      grounded: validLlmOutput.grounded,
    };
    const validRawStored = {
      text: JSON.stringify({
        status: 'ANSWERED',
        answer: 'Verified durable answer.',
        citations: [{ sourceId: 'source-1' }],
      }),
      provider: 'gemini',
      model: 'gemini-test-model',
      interactionId: 'int-rec-ok',
    };
    const validEmptyRag = {
      context: '',
      chunks: [],
      retrievedCount: 0,
      isEmpty: true,
      truncated: false,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
    };
    const validEmptyLlm = {
      text: GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
      provider: 'gemini',
      model: GROUNDED_EMPTY_RETRIEVAL_MODEL_TAG,
      grounded: {
        answer: GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
        status: 'INSUFFICIENT_EVIDENCE',
        insufficientEvidence: true,
        citations: [],
        sources: [],
      },
    };
    const validEmptyOutput = {
      answer: validEmptyLlm.text,
      grounded: validEmptyLlm.grounded,
    };

    const seedRecoveryRun = async (params: {
      name: string;
      question: string;
      ragOutput: Record<string, unknown>;
      txPrompt: string;
      llmOutput: Record<string, unknown>;
      outputNode?: Record<string, unknown>;
      invocationMode?:
        'none' | 'completed' | 'completed_null' | 'failed' | 'response_stored' | 'request_started';
    }) => {
      const run = await publishAndCreate(
        buildGroundedAnswerGraph({ topK: 2 }),
        { question: params.question },
        params.name,
      );
      const lease = await lifecycleRepo.startExecution(
        { workerId: 'crashed-p3eb3a2' },
        { executionId: run.executionId, leaseDurationMs: 5_000 },
      );
      const completeStep = async (nodeId: string, output: Record<string, unknown>) => {
        const started = await nodeRepo.startNodeAttempt(
          { workerId: 'crashed-p3eb3a2' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeId,
          },
        );
        await nodeRepo.completeNodeAttempt(
          { workerId: 'crashed-p3eb3a2' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeId,
            expectedAttempt: 1,
            output: output as never,
          },
        );
        return started.nodeExecution.id;
      };

      await completeStep('input-1', { question: params.question });
      await completeStep('rag-1', params.ragOutput);
      await completeStep('tx-1', { groundedPrompt: params.txPrompt });
      const llmNodeExecId = await completeStep('llm-1', params.llmOutput);
      if (params.outputNode !== undefined) {
        await completeStep('output-1', params.outputNode);
      }

      if (params.invocationMode && params.invocationMode !== 'none') {
        await invocationRepo.beginInvocation(
          { workerId: 'crashed-p3eb3a2' },
          {
            executionId: run.executionId,
            expectedExecutionLeaseToken: lease.leaseToken!,
            nodeExecutionId: llmNodeExecId,
            nodeId: 'llm-1',
            nodeAttempt: 1,
            provider: 'gemini',
            model: 'gemini-test-model',
            requestFingerprint: computeLlmRequestFingerprint({
              provider: 'gemini',
              model: 'gemini-test-model',
              prompt: params.txPrompt,
              maxOutputTokens: 256,
            }),
          },
        );
        if (params.invocationMode === 'failed') {
          await invocationRepo.markInvocationFailed(
            { workerId: 'crashed-p3eb3a2' },
            {
              executionId: run.executionId,
              expectedExecutionLeaseToken: lease.leaseToken!,
              nodeId: 'llm-1',
              error: {
                code: 'LLM_PROVIDER_FAILED',
                message: 'Confirmed failure',
                retryable: false,
              },
            },
          );
        } else if (
          params.invocationMode === 'response_stored' ||
          params.invocationMode === 'completed' ||
          params.invocationMode === 'completed_null'
        ) {
          await invocationRepo.recordInvocationResponse(
            { workerId: 'crashed-p3eb3a2' },
            {
              executionId: run.executionId,
              expectedExecutionLeaseToken: lease.leaseToken!,
              nodeId: 'llm-1',
              providerResponseId: 'int-rec-ok',
              response: validRawStored,
            },
          );
          if (params.invocationMode === 'completed' || params.invocationMode === 'completed_null') {
            await invocationRepo.completeInvocation(
              { workerId: 'crashed-p3eb3a2' },
              {
                executionId: run.executionId,
                expectedExecutionLeaseToken: lease.leaseToken!,
                nodeId: 'llm-1',
              },
            );
            if (params.invocationMode === 'completed_null') {
              await prisma.$executeRaw`
                UPDATE "LlmInvocation"
                SET "response" = NULL
                WHERE "executionId" = ${run.executionId} AND "nodeId" = 'llm-1'
              `;
            }
          }
        }
      }

      await prisma.execution.update({
        where: { id: run.executionId },
        data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
      });
      return run;
    };

    const nonEmptyRag = {
      context: validContextA1,
      chunks: [validChunkA1],
      retrievedCount: 1,
      isEmpty: false,
      truncated: false,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
    };
    const mkTx = (ctx: string, q: string) =>
      `<retrieved_context>\n${ctx}\n</retrieved_context>\nQuestion: ${q}`;

    const okCompletedOutRun = await seedRecoveryRun({
      name: `Valid Output Rec ${suffix}`,
      question: 'Valid output rec',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Valid output rec'),
      llmOutput: validLlmOutput,
      outputNode: validFinalOutput,
      invocationMode: 'completed',
    });
    const okEmptyOutRun = await seedRecoveryRun({
      name: `Valid Empty Rec ${suffix}`,
      question: 'Valid empty rec',
      ragOutput: validEmptyRag,
      txPrompt: mkTx('', 'Valid empty rec'),
      llmOutput: validEmptyLlm,
      outputNode: validEmptyOutput,
      invocationMode: 'none',
    });

    const tamperedOutputPayload = {
      answer: 'Corrupted persisted output.',
      grounded: validLlmOutput.grounded,
    };
    const tamperedOutRun = await seedRecoveryRun({
      name: `Tampered Out ${suffix}`,
      question: 'Tampered out',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Tampered out'),
      llmOutput: validLlmOutput,
      outputNode: tamperedOutputPayload,
      invocationMode: 'completed',
    });
    const missingInvRun = await seedRecoveryRun({
      name: `Missing Inv ${suffix}`,
      question: 'Missing inv',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Missing inv'),
      llmOutput: validLlmOutput,
      invocationMode: 'none',
    });
    const failedInvRun = await seedRecoveryRun({
      name: `Failed Inv ${suffix}`,
      question: 'Failed inv',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Failed inv'),
      llmOutput: validLlmOutput,
      invocationMode: 'failed',
    });
    const nullRespInvRun = await seedRecoveryRun({
      name: `Null Resp Inv ${suffix}`,
      question: 'Null resp inv',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Null resp inv'),
      llmOutput: validLlmOutput,
      invocationMode: 'completed_null',
    });
    const alteredProviderMetaRun = await seedRecoveryRun({
      name: `Altered Meta ${suffix}`,
      question: 'Altered meta',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Altered meta'),
      llmOutput: { ...validLlmOutput, model: 'gemini-spoofed-model' },
      invocationMode: 'completed',
    });
    const responseStoredInvRun = await seedRecoveryRun({
      name: `Resp Stored Inv ${suffix}`,
      question: 'Resp stored inv',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Resp stored inv'),
      llmOutput: validLlmOutput,
      invocationMode: 'response_stored',
    });
    const forgedEmptyRun = await seedRecoveryRun({
      name: `Forged Empty ${suffix}`,
      question: 'Forged empty',
      ragOutput: validEmptyRag,
      txPrompt: mkTx('', 'Forged empty'),
      llmOutput: {
        ...validEmptyLlm,
        text: 'Forged answer without docs.',
        grounded: { ...validEmptyLlm.grounded, answer: 'Forged answer without docs.' },
      },
      invocationMode: 'none',
    });
    const uncertainInvRun = await seedRecoveryRun({
      name: `Uncertain Inv ${suffix}`,
      question: 'Uncertain inv',
      ragOutput: nonEmptyRag,
      txPrompt: mkTx(validContextA1, 'Uncertain inv'),
      llmOutput: validLlmOutput,
      invocationMode: 'request_started',
    });

    const embedQuery = vi.fn();
    const generateText = vi.fn();
    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `grounded-p3eb3a2-${suffix}`,
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      retrievalRepo,
      embeddingProvider: {
        model: DEFAULT_GEMINI_EMBEDDING_MODEL,
        dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        embedDocumentChunks: vi.fn().mockResolvedValue([]),
        embedQuery,
      },
      llmProvider: {
        provider: 'gemini',
        model: 'gemini-test-model',
        generateText,
      },
    });
    const worker = new ExecutionQueueWorker({
      queueName,
      connection,
      runner,
      concurrency: 1,
      executionLeaseDurationMs: 20_000,
    });
    await worker.waitUntilReady();

    const allRuns = [
      okCompletedOutRun,
      okEmptyOutRun,
      tamperedOutRun,
      missingInvRun,
      failedInvRun,
      nullRespInvRun,
      alteredProviderMetaRun,
      responseStoredInvRun,
      forgedEmptyRun,
      uncertainInvRun,
    ];

    try {
      for (const run of allRuns) {
        await queue.add(
          EXECUTION_JOB_NAME,
          {
            schemaVersion: 1,
            outboxEventId: run.outboxEventId,
            executionId: run.executionId,
          },
          {
            ...DEFAULT_EXECUTION_JOB_OPTIONS,
            jobId: buildExecutionBullMqJobId(run.outboxEventId),
          },
        );
      }

      const okRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({
          where: { id: okCompletedOutRun.executionId },
        });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(okRow.output).toEqual(validFinalOutput);

      const okEmptyRow = await waitFor(async () => {
        const row = await prisma.execution.findUnique({ where: { id: okEmptyOutRun.executionId } });
        return row?.status === ExecutionStatus.COMPLETED ? row : null;
      });
      expect(okEmptyRow.output).toEqual(validEmptyOutput);
      expect(
        await invocationRepo.getInvocationForNode(okEmptyOutRun.executionId, 'llm-1'),
      ).toBeNull();

      const expectedFailures = [
        {
          run: tamperedOutRun,
          code: 'GROUNDED_ANSWER_INVALID',
          reasonCode: 'OUTPUT_INTEGRITY_MISMATCH',
        },
        {
          run: missingInvRun,
          code: 'GROUNDED_ANSWER_INVALID',
          reasonCode: 'SOURCE_INTEGRITY_MISMATCH',
        },
        {
          run: failedInvRun,
          code: 'GROUNDED_ANSWER_INVALID',
          reasonCode: 'SOURCE_INTEGRITY_MISMATCH',
        },
        { run: nullRespInvRun, code: 'GROUNDED_ANSWER_INVALID', reasonCode: 'SCHEMA_INVALID' },
        {
          run: alteredProviderMetaRun,
          code: 'GROUNDED_ANSWER_INVALID',
          reasonCode: 'SOURCE_INTEGRITY_MISMATCH',
        },
        {
          run: responseStoredInvRun,
          code: 'GROUNDED_ANSWER_INVALID',
          reasonCode: 'SOURCE_INTEGRITY_MISMATCH',
        },
        {
          run: forgedEmptyRun,
          code: 'GROUNDED_ANSWER_INVALID',
          reasonCode: 'SOURCE_INTEGRITY_MISMATCH',
        },
      ];

      for (const tc of expectedFailures) {
        const failedExec = await waitFor(async () => {
          const row = await prisma.execution.findUnique({ where: { id: tc.run.executionId } });
          return row?.status === ExecutionStatus.FAILED ? row : null;
        });
        expect(failedExec.output).toBeNull();
        expect(failedExec.error).toMatchObject({
          code: tc.code,
          retryable: false,
          details: { reasonCode: tc.reasonCode },
        });
        const job = await waitForJobStateWithFreshSnapshot(
          queue,
          buildExecutionBullMqJobId(tc.run.outboxEventId),
          'failed',
        );
        expect(job!.attemptsMade).toBe(1);
      }

      // Ensure corrupted OUTPUT checkpoint was NOT silently replaced.
      const persistedTamperedOut = await prisma.nodeExecution.findFirstOrThrow({
        where: { executionId: tamperedOutRun.executionId, nodeId: 'output-1' },
      });
      expect(persistedTamperedOut.output).toEqual(tamperedOutputPayload);
      expect(persistedTamperedOut.status).toBe(NodeExecutionStatus.COMPLETED);

      // Ensure REQUEST_STARTED transitioned to OUTCOME_UNKNOWN without replay or completion.
      const uncertainExec = await waitFor(async () => {
        const row = await prisma.execution.findUnique({
          where: { id: uncertainInvRun.executionId },
        });
        return row?.status === ExecutionStatus.FAILED ? row : null;
      });
      expect(uncertainExec.output).toBeNull();
      expect(uncertainExec.error).toMatchObject({
        code: 'LLM_OUTCOME_UNKNOWN',
        retryable: false,
      });
      const uncertainInv = await invocationRepo.getInvocationForNode(
        uncertainInvRun.executionId,
        'llm-1',
      );
      expect(uncertainInv?.status).toBe(LlmInvocationStatus.OUTCOME_UNKNOWN);

      expect(embedQuery).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
    } finally {
      await worker.close();
    }
  });
});
