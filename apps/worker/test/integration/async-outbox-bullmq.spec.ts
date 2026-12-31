import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TransformNodeConfig, WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  assertTestDatabaseUrl,
  createPrismaClient,
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_LEASE_RECLAIMED_EVENT_TYPE,
  ExecutionEventRepository,
  ExecutionTransitionConflictError,
  ExecutionLifecycleRepository,
  ExecutionRepository,
  ExecutionStatus,
  getTestDatabaseUrl,
  NodeExecutionConflictError,
  NodeExecutionRepository,
  NodeExecutionStatus,
  OutboxDeliveryRepository,
  OutboxStatus,
  verifyLiveTestDatabaseIdentity,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRole,
  type PrismaClient,
} from '@flowforge/database';
import { ExecutionQueueWorker } from '../../src/consumer/execution-job-processor.js';
import {
  buildExecutionBullMqJobId,
  createBullMqConnectionOptions,
  EXECUTION_JOB_NAME,
} from '../../src/queue/execution-queue-contracts.js';
import { assertTestRedisUrl, getTestRedisUrl } from '../../src/queue/redis-test-safety.js';
import {
  ExecutionOutboxRelay,
  type ExecutionQueueDispatcher,
} from '../../src/relay/outbox-relay.js';
import {
  DeterministicWorkflowRunner,
  ExecutionLeaseLostError,
  InputNodeExecutor,
  NodeExecutorRegistry,
  OutputNodeExecutor,
  TransformNodeExecutor,
} from '../../src/runtime/index.js';
import { FlowForgeWorkerService } from '../../src/worker-service.js';

function createPrScoreWorkflowGraph(multiplier = 10, tag = 'async-v1'): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [
            { name: 'repoName', type: 'string', required: true },
            { name: 'changedFiles', type: 'number', required: true },
            { name: 'divisor', type: 'number', required: false, defaultValue: 1 },
            { name: 'meta', type: 'json', required: false },
          ],
        },
      },
      {
        id: 'tx-score',
        type: 'TRANSFORM',
        position: { x: 200, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'weightedFiles',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'input', field: 'changedFiles', path: [] },
              },
              right: { type: 'literal', value: multiplier },
            },
            {
              operation: 'math_op',
              targetKey: 'riskRatio',
              operator: 'divide',
              left: {
                type: 'reference',
                reference: { source: 'input', field: 'changedFiles', path: [] },
              },
              right: {
                type: 'reference',
                reference: { source: 'input', field: 'divisor', path: [] },
              },
            },
            {
              operation: 'template_string',
              targetKey: 'summaryText',
              segments: [
                { type: 'text', text: `[${tag}] Review for ` },
                { type: 'reference', reference: { source: 'input', field: 'repoName', path: [] } },
                { type: 'text', text: ' files=' },
                {
                  type: 'reference',
                  reference: { source: 'input', field: 'changedFiles', path: [] },
                },
              ],
            },
            {
              operation: 'json_pick',
              targetKey: 'authorLogin',
              source: { source: 'input', field: 'meta', path: ['author'] },
              fallbackValue: 'unknown-author',
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 400, y: 0 },
        config: {
          payloadMapping: {
            repoName: {
              type: 'reference',
              reference: { source: 'input', field: 'repoName', path: [] },
            },
            weightedFiles: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['weightedFiles'] },
            },
            riskRatio: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['riskRatio'] },
            },
            summaryText: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['summaryText'] },
            },
            authorLogin: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['authorLogin'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-in-tx', source: 'input-1', target: 'tx-score' },
      { id: 'edge-tx-out', source: 'tx-score', target: 'output-1' },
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
    const result = await predicate();
    if (result !== null && result !== undefined) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for async worker condition.`);
}

describe('Phase 3D-A Async Execution Engine E2E (Live PostgreSQL 17 + Redis/BullMQ)', () => {
  const databaseUrl = getTestDatabaseUrl();
  const redisUrl = getTestRedisUrl();
  const runSuffix = randomUUID().slice(0, 8);
  const queueName = `flowforge-exec-it-${runSuffix}`;
  const crashQueueName = `flowforge-crash-it-${runSuffix}`;

  let client: PrismaClient;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let executionRepo: ExecutionRepository;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let eventRepo: ExecutionEventRepository;
  let outboxRepo: OutboxDeliveryRepository;
  let nodeRepo: NodeExecutionRepository;
  let testQueue: Queue;
  let crashQueue: Queue;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let userOwnerId: string;
  let userOutsiderId: string;
  let workspaceId: string;
  let workflowId: string;
  let version1Id: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(databaseUrl);
    assertTestRedisUrl(redisUrl);

    client = createPrismaClient({
      connectionString: databaseUrl,
      log: ['error', 'warn'],
    });
    await client.$connect();
    await verifyLiveTestDatabaseIdentity(client);

    const connection = createBullMqConnectionOptions(redisUrl);
    testQueue = new Queue(queueName, { connection });
    crashQueue = new Queue(crashQueueName, { connection });
    await testQueue.waitUntilReady();
    await crashQueue.waitUntilReady();

    workflowRepo = new WorkflowRepository(client);
    pubRepo = new WorkflowPublicationRepository(client);
    executionRepo = new ExecutionRepository(client);
    lifecycleRepo = new ExecutionLifecycleRepository(client);
    eventRepo = new ExecutionEventRepository(client);
    outboxRepo = new OutboxDeliveryRepository(client);
    nodeRepo = new NodeExecutionRepository(client);

    const owner = await client.user.create({
      data: {
        email: `p3da-owner-${runSuffix}@test.flowforge.internal`,
        name: 'Phase3DA Owner',
      },
    });
    const outsider = await client.user.create({
      data: {
        email: `p3da-outsider-${runSuffix}@test.flowforge.internal`,
        name: 'Phase3DA Outsider',
      },
    });
    createdUserIds.add(owner.id);
    createdUserIds.add(outsider.id);
    userOwnerId = owner.id;
    userOutsiderId = outsider.id;

    const ws = await client.workspace.create({
      data: {
        name: `Phase 3DA Async WS ${runSuffix}`,
        slug: `p3da-ws-${runSuffix}`,
      },
    });
    createdWorkspaceIds.add(ws.id);
    workspaceId = ws.id;

    await client.workspaceMember.create({
      data: {
        workspaceId,
        userId: userOwnerId,
        role: WorkspaceRole.OWNER,
      },
    });

    const wf = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerId, workspaceId },
      {
        name: `Async PR Pipeline ${runSuffix}`,
        draftGraph: createPrScoreWorkflowGraph(10, 'async-v1'),
      },
    );
    createdWorkflowIds.add(wf.id);
    workflowId = wf.id;

    const pub = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
    );
    version1Id = pub.workflowVersionId;

    // Modify draft AFTER publish so test proves worker executes immutable WorkflowVersion, not draftGraph
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
      { draftGraph: createPrScoreWorkflowGraph(999, 'mutable-draft') },
    );
  });

  afterAll(async () => {
    try {
      await Promise.all(extraClients.map((c) => c.$disconnect().catch(() => undefined)));

      if (testQueue) {
        await testQueue.obliterate({ force: true }).catch(() => undefined);
        await testQueue.close().catch(() => undefined);
      }
      if (crashQueue) {
        await crashQueue.obliterate({ force: true }).catch(() => undefined);
        await crashQueue.close().catch(() => undefined);
      }

      if (createdOutboxIds.size > 0) {
        await client.outboxEvent.deleteMany({
          where: { id: { in: Array.from(createdOutboxIds) } },
        });
      }

      if (createdWorkspaceIds.size > 0) {
        const wsIds = Array.from(createdWorkspaceIds);
        const executions = await client.execution.findMany({
          where: { workspaceId: { in: wsIds } },
          select: { id: true },
        });
        const executionIds = executions.map((row) => row.id);

        if (executionIds.length > 0) {
          await client.outboxEvent.deleteMany({
            where: {
              aggregateType: EXECUTION_AGGREGATE_TYPE,
              aggregateId: { in: executionIds },
            },
          });
          await client.approvalRequest.deleteMany({
            where: { executionId: { in: executionIds } },
          });
          await client.nodeExecution.deleteMany({
            where: { executionId: { in: executionIds } },
          });
          await client.executionEvent.deleteMany({
            where: { executionId: { in: executionIds } },
          });
          await client.execution.deleteMany({
            where: { id: { in: executionIds } },
          });
        }
      }

      if (createdWorkflowIds.size > 0) {
        const wfIds = Array.from(createdWorkflowIds);
        await client.workflowVersion.deleteMany({
          where: { workflowId: { in: wfIds } },
        });
        await client.workflow.deleteMany({
          where: { id: { in: wfIds } },
        });
      }

      if (createdWorkspaceIds.size > 0) {
        const wsIds = Array.from(createdWorkspaceIds);
        await client.workspaceMember.deleteMany({
          where: { workspaceId: { in: wsIds } },
        });
        await client.workspace.deleteMany({
          where: { id: { in: wsIds } },
        });
      }

      if (createdUserIds.size > 0) {
        await client.user.deleteMany({
          where: { id: { in: Array.from(createdUserIds) } },
        });
      }
    } finally {
      await client.$disconnect().catch(() => undefined);
    }
  });

  it('8C: executes PENDING request -> OutboxRelay -> BullMQ -> Worker -> PostgreSQL checkpoints & tenant-safe reads', async () => {
    const req = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: {
          repoName: 'FlowForge/async-e2e',
          changedFiles: 6,
          divisor: 2,
          meta: { author: 'ananya' },
        },
        idempotencyKey: `p3da-e2e-${runSuffix}`,
      },
    );
    createdOutboxIds.add(req.outboxEventId);

    // Immediately after creation, status is PENDING in DB and OutboxEvent is PENDING
    expect(req.execution.status).toBe(ExecutionStatus.PENDING);
    const initialOutbox = await client.outboxEvent.findUniqueOrThrow({
      where: { id: req.outboxEventId },
    });
    expect(initialOutbox.status).toBe(OutboxStatus.PENDING);

    const runner = new DeterministicWorkflowRunner({
      prisma: client,
      workerId: `p3da-consumer-${runSuffix}`,
      lifecycleRepo,
      nodeRepo,
    });
    const connection = createBullMqConnectionOptions(redisUrl);
    const consumer = new ExecutionQueueWorker({
      queueName,
      connection,
      runner,
      concurrency: 2,
      executionLeaseDurationMs: 30_000,
    });
    const relay = new ExecutionOutboxRelay({
      outboxRepo,
      queue: testQueue,
      leaseOwner: `p3da-relay-${runSuffix}`,
      batchSize: 10,
      leaseDurationMs: 15_000,
    });

    try {
      await consumer.waitUntilReady();
      const relaySummary = await relay.runOnce();
      expect(relaySummary.dispatchedCount).toBeGreaterThanOrEqual(1);

      const completedExec = await waitFor(async () => {
        const row = await executionRepo.getExecutionById(
          { actorUserId: userOwnerId, workspaceId },
          req.execution.id,
        );
        return row.status === ExecutionStatus.COMPLETED ? row : null;
      });

      expect(completedExec.output).toEqual({
        repoName: 'FlowForge/async-e2e',
        weightedFiles: 60,
        riskRatio: 3,
        summaryText: '[async-v1] Review for FlowForge/async-e2e files=6',
        authorLogin: 'ananya',
      });

      const outboxAfter = await client.outboxEvent.findUniqueOrThrow({
        where: { id: req.outboxEventId },
      });
      expect(outboxAfter.status).toBe(OutboxStatus.PROCESSED);
      expect(outboxAfter.leaseOwner).toBeNull();
      expect(outboxAfter.leaseToken).toBeNull();
      expect(outboxAfter.leaseExpiresAt).toBeNull();

      const jobInQueue = await testQueue.getJob(buildExecutionBullMqJobId(req.outboxEventId));
      expect(jobInQueue?.data).toEqual({
        schemaVersion: 1,
        outboxEventId: req.outboxEventId,
        executionId: req.execution.id,
      });

      const checkpoints = await nodeRepo.listNodeExecutionCheckpoints(
        { actorUserId: userOwnerId, workspaceId },
        req.execution.id,
      );
      expect(checkpoints.items.map((n) => [n.nodeId, n.nodeType, n.status, n.attempt])).toEqual([
        ['input-1', 'INPUT', NodeExecutionStatus.COMPLETED, 1],
        ['tx-score', 'TRANSFORM', NodeExecutionStatus.COMPLETED, 1],
        ['output-1', 'OUTPUT', NodeExecutionStatus.COMPLETED, 1],
      ]);

      const events = await eventRepo.listExecutionEvents(
        { actorUserId: userOwnerId, workspaceId },
        req.execution.id,
      );
      expect(events.items.map((e) => [e.sequence, e.type])).toEqual([
        [1, 'EXECUTION_STARTED'],
        [2, 'NODE_ATTEMPT_STARTED'],
        [3, 'NODE_ATTEMPT_COMPLETED'],
        [4, 'NODE_ATTEMPT_STARTED'],
        [5, 'NODE_ATTEMPT_COMPLETED'],
        [6, 'NODE_ATTEMPT_STARTED'],
        [7, 'NODE_ATTEMPT_COMPLETED'],
        [8, 'EXECUTION_COMPLETED'],
      ]);

      // Tenant isolation enforced across reads
      await expect(
        nodeRepo.listNodeExecutionCheckpoints(
          { actorUserId: userOutsiderId, workspaceId },
          req.execution.id,
        ),
      ).rejects.toThrow(AccessDeniedError);
    } finally {
      await relay.stop();
      await consumer.close();
    }
  });

  it('8A/8D: handles concurrent relays, Redis dispatch failure retry, and stale-ack lease conflict safely', async () => {
    // 1. Redis dispatch failure retains PENDING + schedules retry, then succeeds when Redis recovers
    const retryReq = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'retry-repo', changedFiles: 4, divisor: 2 },
        idempotencyKey: `p3da-retry-${runSuffix}`,
      },
    );
    createdOutboxIds.add(retryReq.outboxEventId);

    const failingQueue: ExecutionQueueDispatcher = {
      add: async () => {
        throw new Error('Simulated Redis outage');
      },
    };
    const failingRelay = new ExecutionOutboxRelay({
      outboxRepo,
      queue: failingQueue,
      leaseOwner: `failing-relay-${runSuffix}`,
      batchSize: 5,
      retryPolicy: { maxAttempts: 4, baseDelayMs: 5_000, maxDelayMs: 30_000, jitterRatio: 0 },
    });

    const failSummary = await failingRelay.runOnce();
    expect(failSummary.failedDispatchCount).toBe(1);

    const failedOutbox = await client.outboxEvent.findUniqueOrThrow({
      where: { id: retryReq.outboxEventId },
    });
    expect(failedOutbox.status).toBe(OutboxStatus.PENDING);
    expect(failedOutbox.retryCount).toBe(1);
    expect(failedOutbox.lastError).toContain('Simulated Redis outage');
    expect(failedOutbox.nextRetryAt).not.toBeNull();

    // Advance nextRetryAt on our own row so relay can retry immediately
    await client.outboxEvent.update({
      where: { id: retryReq.outboxEventId },
      data: { nextRetryAt: new Date(Date.now() - 1_000) },
    });

    // 2. Also create 4 more requests and race two concurrent relays + stale lease conflict check
    const batchReqs = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerId, workspaceId },
          {
            workflowId,
            workflowVersionId: version1Id,
            input: { repoName: `batch-${i}`, changedFiles: 2 + i, divisor: 1 },
            idempotencyKey: `p3da-batch-${i}-${runSuffix}`,
          },
        ),
      ),
    );
    for (const r of batchReqs) {
      createdOutboxIds.add(r.outboxEventId);
    }

    const clientB = createPrismaClient({ connectionString: databaseUrl });
    await clientB.$connect();
    extraClients.push(clientB);

    const relayA = new ExecutionOutboxRelay({
      outboxRepo,
      queue: testQueue,
      leaseOwner: `concurrent-relay-a-${runSuffix}`,
      batchSize: 3,
      leaseDurationMs: 15_000,
    });
    const relayB = new ExecutionOutboxRelay({
      outboxRepo: new OutboxDeliveryRepository(clientB),
      queue: testQueue,
      leaseOwner: `concurrent-relay-b-${runSuffix}`,
      batchSize: 3,
      leaseDurationMs: 15_000,
    });

    const consumer = new ExecutionQueueWorker({
      queueName,
      connection: createBullMqConnectionOptions(redisUrl),
      runner: new DeterministicWorkflowRunner({
        prisma: client,
        workerId: `p3da-batch-worker-${runSuffix}`,
        lifecycleRepo,
        nodeRepo,
      }),
      concurrency: 4,
      executionLeaseDurationMs: 30_000,
    });

    try {
      await consumer.waitUntilReady();

      const [sumA, sumB] = await Promise.all([relayA.runOnce(), relayB.runOnce()]);
      expect(sumA.dispatchedCount + sumB.dispatchedCount).toBe(5);
      expect(sumA.claimedCount + sumB.claimedCount).toBe(5);

      const allIds = [retryReq.execution.id, ...batchReqs.map((r) => r.execution.id)];
      await waitFor(async () => {
        const rows = await client.execution.findMany({
          where: { id: { in: allIds } },
          select: { id: true, status: true },
        });
        return rows.length === allIds.length &&
          rows.every((r) => r.status === ExecutionStatus.COMPLETED)
          ? rows
          : null;
      });

      const processedOutbox = await client.outboxEvent.findMany({
        where: { id: { in: [retryReq.outboxEventId, ...batchReqs.map((r) => r.outboxEventId)] } },
      });
      expect(processedOutbox.every((o) => o.status === OutboxStatus.PROCESSED)).toBe(true);

      // 3. Stale post-queue ack conflict: another relay steals an expired lease before slow relay acks
      const staleReq = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerId, workspaceId },
        {
          workflowId,
          workflowVersionId: version1Id,
          input: { repoName: 'stale-ack', changedFiles: 2, divisor: 1 },
          idempotencyKey: `p3da-stale-ack-${runSuffix}`,
        },
      );
      createdOutboxIds.add(staleReq.outboxEventId);

      const staleRelay = new ExecutionOutboxRelay({
        outboxRepo,
        queue: {
          add: async (name, data, opts) => {
            const added = await testQueue.add(name, data, opts);
            // Simulate slow relay whose DB lease expires and is reclaimed by another worker
            await client.outboxEvent.update({
              where: { id: staleReq.outboxEventId },
              data: {
                leaseExpiresAt: new Date(Date.now() - 5_000),
              },
            });
            await new OutboxDeliveryRepository(clientB).claimDueOutboxEvents({
              leaseOwner: `thief-relay-${runSuffix}`,
              batchSize: 5,
              leaseDurationMs: 15_000,
            });
            return added;
          },
        },
        leaseOwner: `slow-relay-${runSuffix}`,
        batchSize: 5,
        leaseDurationMs: 5_000,
      });

      const staleSummary = await staleRelay.runOnce();
      expect(staleSummary.leaseConflictCount).toBe(1);
      expect(staleSummary.dispatchedCount).toBe(0);

      await waitFor(async () => {
        const execRow = await client.execution.findUnique({ where: { id: staleReq.execution.id } });
        return execRow?.status === ExecutionStatus.COMPLETED ? execRow : null;
      });
    } finally {
      await relayA.stop();
      await relayB.stop();
      await consumer.close();
    }
  });

  it('8B/8D: handles workflow failure, duplicate/active delivery guards, malformed jobs, and expired-lease crash recovery', async () => {
    const runner = new DeterministicWorkflowRunner({
      prisma: client,
      workerId: `p3da-fault-worker-${runSuffix}`,
      lifecycleRepo,
      nodeRepo,
    });
    const consumer = new ExecutionQueueWorker({
      queueName,
      connection: createBullMqConnectionOptions(redisUrl),
      runner,
      concurrency: 2,
      executionLeaseDurationMs: 30_000,
    });
    const relay = new ExecutionOutboxRelay({
      outboxRepo,
      queue: testQueue,
      leaseOwner: `p3da-fault-relay-${runSuffix}`,
      batchSize: 10,
    });

    try {
      await consumer.waitUntilReady();

      // 1. Failing transform (division by zero) transitions Execution FAILED & fails job after 1 attempt
      const failReq = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerId, workspaceId },
        {
          workflowId,
          workflowVersionId: version1Id,
          input: { repoName: 'div-zero', changedFiles: 5, divisor: 0 },
          idempotencyKey: `p3da-divzero-${runSuffix}`,
        },
      );
      createdOutboxIds.add(failReq.outboxEventId);

      await relay.runOnce();

      const failedExec = await waitFor(async () => {
        const row = await client.execution.findUnique({ where: { id: failReq.execution.id } });
        return row?.status === ExecutionStatus.FAILED ? row : null;
      });
      expect(failedExec.output).toBeNull();
      expect((failedExec.error as Record<string, unknown>).code).toBe('TRANSFORM_EXECUTION_FAILED');

      const waitForJobTerminalSnapshot = async (
        jobId: string,
        targetState: 'completed' | 'failed',
      ) => {
        return waitFor(async () => {
          const snapshot = await testQueue.getJob(jobId);
          if (!snapshot || (await snapshot.getState()) !== targetState) {
            return null;
          }
          return testQueue.getJob(jobId);
        });
      };

      const failJob = await waitForJobTerminalSnapshot(
        buildExecutionBullMqJobId(failReq.outboxEventId),
        'failed',
      );
      expect(failJob.attemptsMade).toBe(1);

      // 2. Duplicate delivery targeting already-FAILED execution completes cleanly without mutation
      const eventsBeforeDup = await client.executionEvent.count({
        where: { executionId: failReq.execution.id },
      });
      const dupJob = await testQueue.add(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: 1,
          outboxEventId: `dup-evt-${runSuffix}`,
          executionId: failReq.execution.id,
        },
        { jobId: `dup-terminal-${runSuffix}`, attempts: 1 },
      );
      const dupWait = await waitForJobTerminalSnapshot(dupJob.id!, 'completed');
      expect(dupWait.returnvalue).toEqual(expect.objectContaining({ action: 'skipped_duplicate' }));
      expect(
        await client.executionEvent.count({ where: { executionId: failReq.execution.id } }),
      ).toBe(eventsBeforeDup);

      // 3. Malformed BullMQ job payload throws UnrecoverableError on attempt 1
      const badJob = await testQueue.add(
        'bad-job',
        { schemaVersion: 'bad', invalid: true } as never,
        { jobId: `malformed-${runSuffix}`, attempts: 3 },
      );
      const badFailed = await waitForJobTerminalSnapshot(badJob.id!, 'failed');
      expect(badFailed.attemptsMade).toBe(1);

      // 4. Duplicate delivery against active unexpired RUNNING execution skips safely
      const activeReq = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerId, workspaceId },
        {
          workflowId,
          workflowVersionId: version1Id,
          input: { repoName: 'active-lease', changedFiles: 3, divisor: 1 },
          idempotencyKey: `p3da-active-dup-${runSuffix}`,
        },
      );
      createdOutboxIds.add(activeReq.outboxEventId);
      // Mark outbox PROCESSED so relay doesn't touch it while we simulate an active running worker
      await client.outboxEvent.update({
        where: { id: activeReq.outboxEventId },
        data: { status: OutboxStatus.PROCESSED },
      });
      const activeStart = await lifecycleRepo.startExecution(
        { workerId: `active-holder-${runSuffix}` },
        { executionId: activeReq.execution.id, leaseDurationMs: 60_000 },
      );
      const activeDupJob = await testQueue.add(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: 1,
          outboxEventId: activeReq.outboxEventId,
          executionId: activeReq.execution.id,
        },
        { jobId: `active-dup-${runSuffix}`, attempts: 1 },
      );
      const activeDupDone = await waitForJobTerminalSnapshot(activeDupJob.id!, 'completed');
      expect(activeDupDone.returnvalue).toEqual({
        action: 'skipped_duplicate',
        executionId: activeReq.execution.id,
        outboxEventId: activeReq.outboxEventId,
        status: ExecutionStatus.RUNNING,
        reason: 'ALREADY_RUNNING',
      });
      expect('result' in (activeDupDone.returnvalue as object)).toBe(false);
      expect(activeStart.leaseToken).toBeDefined();
    } finally {
      await relay.stop();
      await consumer.close();
    }

    // 5. Crashed worker holding expired lease + completed INPUT + half-finished TRANSFORM attempt 1
    // Recovered cleanly via FlowForgeWorkerService.sweepExpiredRunningExecutions()
    const crashReq = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: {
          repoName: 'crash-recovery',
          changedFiles: 5,
          divisor: 2,
          meta: { author: 'recovery-user' },
        },
        idempotencyKey: `p3da-crash-${runSuffix}`,
      },
    );
    createdOutboxIds.add(crashReq.outboxEventId);
    await client.outboxEvent.update({
      where: { id: crashReq.outboxEventId },
      data: { status: OutboxStatus.PROCESSED },
    });

    const crashedRuntime = { workerId: `crashed-worker-${runSuffix}` };
    const crashedStart = await lifecycleRepo.startExecution(crashedRuntime, {
      executionId: crashReq.execution.id,
      leaseDurationMs: 60_000,
    });
    const staleLeaseToken = crashedStart.leaseToken!;

    await nodeRepo.startNodeAttempt(crashedRuntime, {
      executionId: crashReq.execution.id,
      expectedExecutionLeaseToken: staleLeaseToken,
      nodeId: 'input-1',
    });
    await nodeRepo.completeNodeAttempt(crashedRuntime, {
      executionId: crashReq.execution.id,
      expectedExecutionLeaseToken: staleLeaseToken,
      nodeId: 'input-1',
      expectedAttempt: 1,
      output: {
        repoName: 'crash-recovery',
        changedFiles: 5,
        divisor: 2,
        meta: { author: 'recovery-user' },
      },
    });
    await nodeRepo.startNodeAttempt(crashedRuntime, {
      executionId: crashReq.execution.id,
      expectedExecutionLeaseToken: staleLeaseToken,
      nodeId: 'tx-score',
    });

    // Simulate worker crash by expiring its DB lease
    await client.execution.update({
      where: { id: crashReq.execution.id },
      data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
    });

    const unusedIngestionQueueName = `flowforge-doc-unused-${runSuffix}`;
    const recoveryService = new FlowForgeWorkerService({
      nodeEnv: 'test',
      databaseUrl,
      redisUrl,
      queueName: crashQueueName,
      workerId: `recovery-worker-${runSuffix}`,
      concurrency: 1,
      outboxPollIntervalMs: 1_000,
      outboxBatchSize: 5,
      outboxLeaseDurationMs: 30_000,
      outboxMaxAttempts: 5,
      executionLeaseDurationMs: 30_000,
      executionHeartbeatIntervalMs: 10_000,
      executionSweepIntervalMs: 15_000,
      ingestionQueueName: unusedIngestionQueueName,
      storageRoot: null,
      documentMaxPdfPages: 200,
      llm: null,
      embedding: null,
    });

    try {
      const recoveredCount = await recoveryService.sweepExpiredRunningExecutions();
      expect(recoveredCount).toBeGreaterThanOrEqual(1);

      const recoveredExec = await executionRepo.getExecutionById(
        { actorUserId: userOwnerId, workspaceId },
        crashReq.execution.id,
      );
      expect(recoveredExec.status).toBe(ExecutionStatus.COMPLETED);
      expect(recoveredExec.output).toEqual({
        repoName: 'crash-recovery',
        weightedFiles: 50,
        riskRatio: 2.5,
        summaryText: '[async-v1] Review for crash-recovery files=5',
        authorLogin: 'recovery-user',
      });

      const checkpoints = await nodeRepo.listNodeExecutionCheckpoints(
        { actorUserId: userOwnerId, workspaceId },
        crashReq.execution.id,
      );
      // input-1 stayed on attempt 1 (reused); tx-score moved to attempt 2; output-1 ran on attempt 1
      expect(checkpoints.items.map((n) => [n.nodeId, n.status, n.attempt])).toEqual([
        ['input-1', NodeExecutionStatus.COMPLETED, 1],
        ['tx-score', NodeExecutionStatus.COMPLETED, 2],
        ['output-1', NodeExecutionStatus.COMPLETED, 1],
      ]);

      const events = await eventRepo.listExecutionEvents(
        { actorUserId: userOwnerId, workspaceId },
        crashReq.execution.id,
      );
      expect(events.items.some((e) => e.type === EXECUTION_LEASE_RECLAIMED_EVENT_TYPE)).toBe(true);
      expect(events.items.at(-1)?.type).toBe('EXECUTION_COMPLETED');

      // Stale crashed worker is strictly fenced from mutating either node attempt 1 or terminal execution
      await expect(
        nodeRepo.completeNodeAttempt(crashedRuntime, {
          executionId: crashReq.execution.id,
          expectedExecutionLeaseToken: staleLeaseToken,
          nodeId: 'tx-score',
          expectedAttempt: 1,
          output: { spoofed: true },
        }),
      ).rejects.toThrow(NodeExecutionConflictError);

      await expect(
        lifecycleRepo.completeExecution(crashedRuntime, {
          executionId: crashReq.execution.id,
          output: { spoofed: true },
          expectedLeaseToken: staleLeaseToken,
        }),
      ).rejects.toThrow(ExecutionTransitionConflictError);
    } finally {
      await recoveryService.stop();
      const cleanupQueue = new Queue(unusedIngestionQueueName, {
        connection: createBullMqConnectionOptions(redisUrl),
      });
      try {
        await cleanupQueue.obliterate({ force: true }).catch(() => undefined);
      } finally {
        await cleanupQueue.close().catch(() => undefined);
      }
    }
  });

  it('Part 7: renews active lease during long-running node without reclaim, and halts further writes on mid-node lease loss', async () => {
    // 1. Long-running async transform exceeds 1200ms lease duration while 250ms heartbeat keeps it alive
    const hbReq = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'long-hb', changedFiles: 4, divisor: 2, meta: { author: 'hb-dev' } },
        idempotencyKey: `p3da-hb-alive-${runSuffix}`,
      },
    );
    createdOutboxIds.add(hbReq.outboxEventId);
    await client.outboxEvent.update({
      where: { id: hbReq.outboxEventId },
      data: { status: OutboxStatus.PROCESSED },
    });

    const baseTransform = new TransformNodeExecutor();
    let seenSignalAborted = false;
    const slowRegistry = new NodeExecutorRegistry([
      new InputNodeExecutor(),
      {
        nodeType: 'TRANSFORM',
        execute: async (ctx, config, resolved) => {
          // Wait ~1800ms (> 1200ms leaseDurationMs) to prove heartbeat renews and blocks reclaim
          await new Promise((resolve) => setTimeout(resolve, 1_800));
          seenSignalAborted = ctx.signal?.aborted ?? false;
          return baseTransform.execute(ctx, config as TransformNodeConfig, resolved);
        },
      },
      new OutputNodeExecutor(),
    ]);

    const hbRunner = new DeterministicWorkflowRunner({
      prisma: client,
      workerId: `hb-owner-${runSuffix}`,
      lifecycleRepo,
      nodeRepo,
      executorRegistry: slowRegistry,
    });

    const runPromise = hbRunner.runExecution(hbReq.execution.id, {
      leaseDurationMs: 1_200,
      executionHeartbeatIntervalMs: 250,
    });

    // Wait past initial 1200ms lease window -> MUST still be leased & NOT reclaimable
    await new Promise((resolve) => setTimeout(resolve, 1_450));
    const expiredIds = await lifecycleRepo.findExpiredRunningExecutionIds(50);
    expect(expiredIds).not.toContain(hbReq.execution.id);

    const competingReclaim = await lifecycleRepo
      .reclaimExpiredExecutionLease(
        { workerId: `hb-thief-${runSuffix}` },
        { executionId: hbReq.execution.id, leaseDurationMs: 10_000 },
      )
      .catch((err: unknown) => err);
    expect(competingReclaim).toBeInstanceOf(ExecutionTransitionConflictError);
    expect((competingReclaim as ExecutionTransitionConflictError).reason).toBe('ALREADY_RUNNING');

    const hbResult = await runPromise;
    expect(seenSignalAborted).toBe(false);
    expect(hbResult.outcome).toBe('completed');
    if (hbResult.outcome === 'completed') {
      expect(hbResult.execution.status).toBe(ExecutionStatus.COMPLETED);
      expect(hbResult.output).toEqual({
        repoName: 'long-hb',
        weightedFiles: 40,
        riskRatio: 2,
        summaryText: '[async-v1] Review for long-hb files=4',
        authorLogin: 'hb-dev',
      });
    }

    // 2. Mid-node lease loss aborts execution context and prevents starting output-1 or calling failExecution
    const lostReq = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'hb-lost', changedFiles: 2, divisor: 1 },
        idempotencyKey: `p3da-hb-lost-${runSuffix}`,
      },
    );
    createdOutboxIds.add(lostReq.outboxEventId);
    await client.outboxEvent.update({
      where: { id: lostReq.outboxEventId },
      data: { status: OutboxStatus.PROCESSED },
    });

    const thiefRuntime = { workerId: `hb-reclaimer-${runSuffix}` };
    let thiefToken = '';
    const abortingRegistry = new NodeExecutorRegistry([
      new InputNodeExecutor(),
      {
        nodeType: 'TRANSFORM',
        execute: async (ctx, config, resolved) => {
          // Force expiry and let thief reclaim lease while original worker is inside TRANSFORM
          await client.execution.update({
            where: { id: lostReq.execution.id },
            data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
          });
          const reclaimed = await lifecycleRepo.reclaimExpiredExecutionLease(thiefRuntime, {
            executionId: lostReq.execution.id,
            leaseDurationMs: 20_000,
          });
          thiefToken = reclaimed.leaseToken!;

          // Wait briefly for heartbeat tick (200ms) to detect lease loss and abort ctx.signal
          await waitFor(async () => (ctx.signal?.aborted ? true : null), 3_000, 30);
          return baseTransform.execute(ctx, config as TransformNodeConfig, resolved);
        },
      },
      new OutputNodeExecutor(),
    ]);

    const doomedRunner = new DeterministicWorkflowRunner({
      prisma: client,
      workerId: `hb-doomed-${runSuffix}`,
      lifecycleRepo,
      nodeRepo,
      executorRegistry: abortingRegistry,
    });

    await expect(
      doomedRunner.runExecution(lostReq.execution.id, {
        leaseDurationMs: 1_500,
        executionHeartbeatIntervalMs: 200,
      }),
    ).rejects.toThrow(ExecutionLeaseLostError);

    // Thief lease and RUNNING state remain untouched; output-1 never started; no stale fail event appended
    const afterLossExec = await client.execution.findUniqueOrThrow({
      where: { id: lostReq.execution.id },
    });
    expect(afterLossExec.status).toBe(ExecutionStatus.RUNNING);
    expect(afterLossExec.leaseOwner).toBe(thiefRuntime.workerId);
    expect(afterLossExec.leaseToken).toBe(thiefToken);
    expect(
      await client.nodeExecution.findUnique({
        where: { executionId_nodeId: { executionId: lostReq.execution.id, nodeId: 'output-1' } },
      }),
    ).toBeNull();
    expect(
      await client.executionEvent.count({
        where: { executionId: lostReq.execution.id, type: 'EXECUTION_FAILED' },
      }),
    ).toBe(0);
  });
});
