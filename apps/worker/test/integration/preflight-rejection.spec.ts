import { randomUUID } from 'node:crypto';
import { Queue, UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  ExecutionLifecycleRepository,
  ExecutionStatus,
  getTestDatabaseUrl,
  verifyLiveTestDatabaseIdentity,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRole,
  type PrismaClient,
} from '@flowforge/database';
import {
  ExecutionQueueWorker,
  processExecutionQueueJob,
} from '../../src/consumer/execution-job-processor.js';
import type { LlmProvider } from '../../src/llm/llm-provider-types.js';
import { createBullMqConnectionOptions } from '../../src/queue/execution-queue-contracts.js';
import { assertTestRedisUrl, getTestRedisUrl } from '../../src/queue/redis-test-safety.js';
import {
  DeterministicWorkflowRunner,
  RuntimePersistenceError,
  UnsupportedWorkflowShapeError,
} from '../../src/runtime/index.js';

function makeDoubleTransformGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'n', type: 'number', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 180, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'a',
              operator: 'add',
              left: { type: 'reference', reference: { source: 'input', field: 'n', path: [] } },
              right: { type: 'literal', value: 1 },
            },
          ],
        },
      },
      {
        id: 'tx-2',
        type: 'TRANSFORM',
        position: { x: 360, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'b',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: ['a'] },
              },
              right: { type: 'literal', value: 2 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 540, y: 0 },
        config: {
          payloadMapping: {
            b: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-2', path: ['b'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'tx-2' },
      { id: 'e3', source: 'tx-2', target: 'output-1' },
    ],
  };
}

describe('Phase 3D-B.1 Worker Defensive Preflight Failure Persistence (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const suffix = randomUUID().slice(0, 8);

  let prisma: PrismaClient;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;

  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();

  let workspaceId: string;
  let workflowId: string;
  let unsupportedVersionId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    prisma = createPrismaClient({ connectionString: connectionUrl });
    await prisma.$connect();
    await verifyLiveTestDatabaseIdentity(prisma);

    lifecycleRepo = new ExecutionLifecycleRepository(prisma);
    workflowRepo = new WorkflowRepository(prisma);
    pubRepo = new WorkflowPublicationRepository(prisma);

    const owner = await prisma.user.create({
      data: { email: `preflight-owner-${suffix}@flowforge.local`, name: 'Preflight Owner' },
    });
    createdUserIds.add(owner.id);

    const ws = await prisma.workspace.create({
      data: { name: `Preflight WS ${suffix}`, slug: `preflight-ws-${suffix}` },
    });
    workspaceId = ws.id;
    createdWorkspaceIds.add(ws.id);

    await prisma.workspaceMember.create({
      data: { workspaceId, userId: owner.id, role: WorkspaceRole.OWNER },
    });

    const wf = await workflowRepo.createWorkflowDraft(
      { actorUserId: owner.id, workspaceId },
      { name: `Preflight WF ${suffix}`, draftGraph: makeDoubleTransformGraph() },
    );
    workflowId = wf.id;
    createdWorkflowIds.add(wf.id);

    const pub = await pubRepo.publishWorkflow({ actorUserId: owner.id, workspaceId }, workflowId);
    unsupportedVersionId = pub.workflowVersionId;
  });

  afterAll(async () => {
    try {
      if (createdWorkflowIds.size > 0) {
        await prisma.execution.deleteMany({
          where: { workflowId: { in: [...createdWorkflowIds] } },
        });
        await prisma.workflowVersion.deleteMany({
          where: { workflowId: { in: [...createdWorkflowIds] } },
        });
        await prisma.workflow.deleteMany({
          where: { id: { in: [...createdWorkflowIds] } },
        });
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
    }
  });

  it('transitions a legacy unsupported PENDING execution to FAILED via processExecutionQueueJob with 1 audit event, 0 nodes, 0 LLM calls, and duplicate-delivery safety', async () => {
    const legacy = await prisma.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: unsupportedVersionId,
        status: ExecutionStatus.PENDING,
        triggerType: 'MANUAL',
        input: { n: 3 },
        startedAt: null,
        completedAt: null,
      },
    });

    const llmSpy = {
      provider: 'gemini' as const,
      model: 'mock-gemini',
      generateText: vi.fn(),
    } as unknown as LlmProvider;

    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `preflight-worker-${suffix}`,
      lifecycleRepo,
      llmProvider: llmSpy,
    });

    await expect(
      processExecutionQueueJob(
        {
          schemaVersion: 1,
          outboxEventId: `evt-legacy-${suffix}`,
          executionId: legacy.id,
        },
        { runner, executionLeaseDurationMs: 20_000 },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(llmSpy.generateText).not.toHaveBeenCalled();

    const updated = await lifecycleRepo.getExecutionLifecycleState(legacy.id);
    expect(updated?.status).toBe(ExecutionStatus.FAILED);
    expect(updated?.startedAt).toBeNull();
    expect(updated?.completedAt).not.toBeNull();
    expect(updated?.error).toMatchObject({ code: 'UNSUPPORTED_WORKFLOW_SHAPE', retryable: false });

    const events = await prisma.executionEvent.findMany({ where: { executionId: legacy.id } });
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('EXECUTION_FAILED');
    expect(events[0]?.payload).toMatchObject({
      fromStatus: 'PENDING',
      toStatus: 'FAILED',
      rejectionPhase: 'preflight',
    });
    expect(await prisma.nodeExecution.count({ where: { executionId: legacy.id } })).toBe(0);

    // Duplicate delivery skips cleanly without adding extra failure events
    const dup = await processExecutionQueueJob(
      {
        schemaVersion: 1,
        outboxEventId: `evt-legacy-${suffix}`,
        executionId: legacy.id,
      },
      { runner, executionLeaseDurationMs: 20_000 },
    );
    expect(dup.action).toBe('skipped_duplicate');
    expect(await prisma.executionEvent.count({ where: { executionId: legacy.id } })).toBe(1);
  });

  it('serializes concurrent preflight rejection races cleanly and protects COMPLETED, FAILED, and RUNNING executions', async () => {
    const raceExec = await prisma.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: unsupportedVersionId,
        status: ExecutionStatus.PENDING,
        triggerType: 'MANUAL',
        input: { n: 1 },
        startedAt: null,
        completedAt: null,
      },
    });

    const llmSpy = {
      provider: 'gemini' as const,
      model: 'mock-gemini',
      generateText: vi.fn(),
    } as unknown as LlmProvider;

    const runners = Array.from(
      { length: 4 },
      (_, i) =>
        new DeterministicWorkflowRunner({
          prisma,
          workerId: `preflight-race-${i}-${suffix}`,
          lifecycleRepo,
          llmProvider: llmSpy,
        }),
    );

    const settled = await Promise.allSettled(runners.map((r) => r.runExecution(raceExec.id)));
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    const skipped = settled.filter(
      (s) => s.status === 'fulfilled' && s.value.outcome === 'rejected_admission',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(UnsupportedWorkflowShapeError);
    expect((rejected[0]?.reason as UnsupportedWorkflowShapeError).code).toBe(
      'UNSUPPORTED_WORKFLOW_SHAPE',
    );
    expect(skipped).toHaveLength(3);
    for (const outcome of skipped) {
      expect(outcome.status).toBe('fulfilled');
      if (outcome.status === 'fulfilled') {
        expect(outcome.value).toMatchObject({
          outcome: 'rejected_admission',
          reason: 'ALREADY_TERMINAL',
          executionId: raceExec.id,
          currentStatus: ExecutionStatus.FAILED,
        });
      }
    }
    expect(rejected.length + skipped.length).toBe(4);
    expect(llmSpy.generateText).not.toHaveBeenCalled();

    const raceFinal = await lifecycleRepo.getExecutionLifecycleState(raceExec.id);
    expect(raceFinal?.status).toBe(ExecutionStatus.FAILED);
    expect(raceFinal?.startedAt).toBeNull();
    expect(raceFinal?.completedAt).not.toBeNull();
    expect(raceFinal?.error).toMatchObject({
      code: 'UNSUPPORTED_WORKFLOW_SHAPE',
      retryable: false,
    });
    const raceEvents = await prisma.executionEvent.findMany({
      where: { executionId: raceExec.id },
    });
    expect(raceEvents).toHaveLength(1);
    expect(raceEvents[0]?.type).toBe('EXECUTION_FAILED');
    expect(raceEvents[0]?.payload).toMatchObject({
      fromStatus: 'PENDING',
      toStatus: 'FAILED',
      rejectionPhase: 'preflight',
    });
    expect(await prisma.nodeExecution.count({ where: { executionId: raceExec.id } })).toBe(0);

    // COMPLETED execution remains untouched
    const completedExec = await prisma.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: unsupportedVersionId,
        status: ExecutionStatus.COMPLETED,
        triggerType: 'MANUAL',
        input: {},
        output: { done: true },
        startedAt: new Date(),
        completedAt: new Date(),
      },
    });
    const completedCheck = await runners[0]!.runExecution(completedExec.id);
    expect(completedCheck).toMatchObject({
      outcome: 'rejected_admission',
      reason: 'ALREADY_TERMINAL',
      currentStatus: ExecutionStatus.COMPLETED,
    });
    expect(await prisma.executionEvent.count({ where: { executionId: completedExec.id } })).toBe(0);

    // Active RUNNING execution remains protected (never overwritten via rejectPendingExecutionPreflight)
    const runningExec = await prisma.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: unsupportedVersionId,
        status: ExecutionStatus.RUNNING,
        triggerType: 'MANUAL',
        input: {},
        startedAt: new Date(),
        leaseOwner: 'active-worker',
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    await expect(
      lifecycleRepo.rejectPendingExecutionPreflight(
        { workerId: 'rogue-worker' },
        { executionId: runningExec.id, error: { code: 'TEST', message: 'should not overwrite' } },
      ),
    ).rejects.toMatchObject({ reason: 'ALREADY_RUNNING' });
    const stillRunning = await lifecycleRepo.getExecutionLifecycleState(runningExec.id);
    expect(stillRunning?.status).toBe(ExecutionStatus.RUNNING);
  });

  it('keeps transient persistence failures retryable (not UnrecoverableError) and sanitizes raw DB errors', async () => {
    const legacy = await prisma.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: unsupportedVersionId,
        status: ExecutionStatus.PENDING,
        triggerType: 'MANUAL',
        input: { n: 2 },
        startedAt: null,
        completedAt: null,
      },
    });

    const syntheticSecret = 'SYNTHETIC_PG_SECRET_31842';
    const spy = vi
      .spyOn(lifecycleRepo, 'rejectPendingExecutionPreflight')
      .mockRejectedValueOnce(
        new Error(
          `temporary postgres reset postgres://fake_user:${syntheticSecret}@internal.db:5432/prod`,
        ),
      );
    const logs: { level: string; message: string; context?: Record<string, unknown> }[] = [];
    const logger = {
      info: (message: string, context?: Record<string, unknown>) =>
        logs.push({ level: 'info', message, ...(context ? { context } : {}) }),
      error: (message: string, context?: Record<string, unknown>) =>
        logs.push({ level: 'error', message, ...(context ? { context } : {}) }),
    };

    try {
      const runner = new DeterministicWorkflowRunner({
        prisma,
        workerId: `preflight-retry-${suffix}`,
        lifecycleRepo,
        logger,
      });

      const caught = await processExecutionQueueJob(
        {
          schemaVersion: 1,
          outboxEventId: `evt-retry-${suffix}`,
          executionId: legacy.id,
        },
        { runner, executionLeaseDurationMs: 20_000, logger },
      ).catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(RuntimePersistenceError);
      expect(caught).not.toBeInstanceOf(UnrecoverableError);
      expect((caught as RuntimePersistenceError).code).toBe('RUNTIME_PERSISTENCE_FAILED');
      expect((caught as RuntimePersistenceError).message).toContain(legacy.id);
      expect((caught as RuntimePersistenceError).message).toContain('UNSUPPORTED_WORKFLOW_SHAPE');
      expect((caught as RuntimePersistenceError).message).not.toContain(syntheticSecret);
      expect((caught as RuntimePersistenceError).message).not.toContain('fake_user');
      expect((caught as RuntimePersistenceError).message).not.toContain('internal.db');
      expect(JSON.stringify(logs)).not.toContain(syntheticSecret);
      expect(JSON.stringify(logs)).not.toContain('fake_user');
      expect(JSON.stringify(logs)).not.toContain('internal.db');
    } finally {
      spy.mockRestore();
    }

    const stillPending = await lifecycleRepo.getExecutionLifecycleState(legacy.id);
    expect(stillPending?.status).toBe(ExecutionStatus.PENDING);
    expect(stillPending?.error).toBeNull();
    expect(await prisma.executionEvent.count({ where: { executionId: legacy.id } })).toBe(0);
  });

  it('processes legacy unsupported PENDING execution through real BullMQ/Redis DB /1 and records exhaustion behavior on repeated DB failures', async () => {
    const redisUrl = getTestRedisUrl();
    assertTestRedisUrl(redisUrl);
    const connection = createBullMqConnectionOptions(redisUrl);
    const queueName = `flowforge-preflight-it-${suffix}`;
    const queue = new Queue(queueName, { connection });
    await queue.waitUntilReady();

    try {
      // A. Unsupported job through real BullMQ fails unrecoverably on attempt 1 and transitions DB -> FAILED
      const legacyOk = await prisma.execution.create({
        data: {
          workspaceId,
          workflowId,
          workflowVersionId: unsupportedVersionId,
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          input: { n: 4 },
          startedAt: null,
          completedAt: null,
        },
      });

      const runner = new DeterministicWorkflowRunner({
        prisma,
        workerId: `preflight-bullmq-${suffix}`,
        lifecycleRepo,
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
        const job = await queue.add(
          'execute-workflow',
          {
            schemaVersion: 1,
            outboxEventId: `evt-bmq-${suffix}`,
            executionId: legacyOk.id,
          },
          { jobId: `preflight-ok-${suffix}`, attempts: 3 },
        );

        let state = await job.getState();
        for (let i = 0; i < 60 && state !== 'failed'; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          state = await job.getState();
        }
        const refreshed = await queue.getJob(job.id!);
        expect(state).toBe('failed');
        expect(refreshed?.attemptsMade).toBe(1);

        const dbExec = await lifecycleRepo.getExecutionLifecycleState(legacyOk.id);
        expect(dbExec?.status).toBe(ExecutionStatus.FAILED);
        expect(dbExec?.startedAt).toBeNull();
        expect(dbExec?.completedAt).not.toBeNull();
        expect(await prisma.executionEvent.count({ where: { executionId: legacyOk.id } })).toBe(1);

        // B. Repeated transient DB failure exhausts configured BullMQ retries (attempts: 2) -> job failed, row stays PENDING (documented residual gap)
        const legacyExhausted = await prisma.execution.create({
          data: {
            workspaceId,
            workflowId,
            workflowVersionId: unsupportedVersionId,
            status: ExecutionStatus.PENDING,
            triggerType: 'MANUAL',
            input: { n: 5 },
            startedAt: null,
            completedAt: null,
          },
        });
        const syntheticExhaustSecret = 'SYNTHETIC_EXHAUST_TOKEN_77219';
        const spy = vi
          .spyOn(lifecycleRepo, 'rejectPendingExecutionPreflight')
          .mockRejectedValue(
            new Error(
              `persistent postgres outage postgres://fake_ro:${syntheticExhaustSecret}@private-pg.test:5432/db`,
            ),
          );
        try {
          const exhaustJob = await queue.add(
            'execute-workflow',
            {
              schemaVersion: 1,
              outboxEventId: `evt-bmq-ex-${suffix}`,
              executionId: legacyExhausted.id,
            },
            {
              jobId: `preflight-ex-${suffix}`,
              attempts: 2,
              backoff: { type: 'fixed', delay: 50 },
            },
          );
          let exState = await exhaustJob.getState();
          for (let i = 0; i < 80 && exState !== 'failed'; i += 1) {
            await new Promise((r) => setTimeout(r, 100));
            exState = await exhaustJob.getState();
          }
          const exRefreshed = await queue.getJob(exhaustJob.id!);
          expect(exState).toBe('failed');
          expect(exRefreshed?.attemptsMade).toBe(2);
          expect(exRefreshed?.failedReason).toContain(legacyExhausted.id);
          expect(exRefreshed?.failedReason).toContain('UNSUPPORTED_WORKFLOW_SHAPE');
          expect(exRefreshed?.failedReason).not.toContain(syntheticExhaustSecret);
          expect(exRefreshed?.failedReason).not.toContain('fake_ro');
          expect(exRefreshed?.failedReason).not.toContain('private-pg.test');
        } finally {
          spy.mockRestore();
        }
        const exhaustedExec = await lifecycleRepo.getExecutionLifecycleState(legacyExhausted.id);
        expect(exhaustedExec?.status).toBe(ExecutionStatus.PENDING);
        expect(exhaustedExec?.error).toBeNull();
      } finally {
        await worker.close();
      }
    } finally {
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close().catch(() => undefined);
    }
  });
});
