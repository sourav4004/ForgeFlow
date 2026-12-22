import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  assertTestDatabaseUrl,
  createPrismaClient,
  EXECUTION_AGGREGATE_TYPE,
  ExecutionEventRepository,
  ExecutionLifecycleRepository,
  ExecutionRepository,
  ExecutionStatus,
  ExecutionTransitionConflictError,
  getTestDatabaseUrl,
  OutboxDeliveryRepository,
  OutboxStatus,
  ResourceNotFoundError,
  ValidationFailedError,
  verifyLiveTestDatabaseIdentity,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRole,
  type PrismaClient,
} from '../../src/index.js';

function createPublishReadyGraph(outputLiteral: string): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [{ name: 'topic', type: 'string', required: true }],
        },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 150, y: 0 },
        config: {
          rules: [
            {
              operation: 'json_set',
              targetKey: 'summary',
              value: { type: 'literal', value: outputLiteral },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 300, y: 0 },
        config: {
          payloadMapping: {
            summary: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['summary'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'tx-1' },
      { id: 'edge-2', source: 'tx-1', target: 'output-1' },
    ],
  };
}

describe('Execution Lifecycle Transitions & Durable Event History (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let executionRepo: ExecutionRepository;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let eventRepo: ExecutionEventRepository;
  let outboxRepo: OutboxDeliveryRepository;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let userOwnerAId: string;
  let userMemberAId: string;
  let userOwnerBId: string;
  let userUnrelatedId: string;

  let workspaceAId: string;
  let workspaceBId: string;

  let workflowAId: string;
  let versionA1Id: string;
  let workflowBId: string;
  let versionB1Id: string;

  async function createPendingExecutionInA(tag: string, input: unknown = { topic: tag }) {
    const res = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      {
        workflowId: workflowAId,
        workflowVersionId: versionA1Id,
        input,
        idempotencyKey: `c4a-${tag}-${runSuffix}`,
      },
    );
    createdOutboxIds.add(res.outboxEventId);
    return res;
  }

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    client = createPrismaClient({
      connectionString: connectionUrl,
      log: ['error', 'warn'],
    });
    await client.$connect();
    await verifyLiveTestDatabaseIdentity(client);

    workflowRepo = new WorkflowRepository(client);
    pubRepo = new WorkflowPublicationRepository(client);
    executionRepo = new ExecutionRepository(client);
    lifecycleRepo = new ExecutionLifecycleRepository(client);
    eventRepo = new ExecutionEventRepository(client);
    outboxRepo = new OutboxDeliveryRepository(client);

    const ownerA = await client.user.create({
      data: { email: `lc-owner-a-${runSuffix}@test.flowforge.internal`, name: 'LC Owner A' },
    });
    createdUserIds.add(ownerA.id);
    userOwnerAId = ownerA.id;

    const memberA = await client.user.create({
      data: { email: `lc-member-a-${runSuffix}@test.flowforge.internal`, name: 'LC Member A' },
    });
    createdUserIds.add(memberA.id);
    userMemberAId = memberA.id;

    const ownerB = await client.user.create({
      data: { email: `lc-owner-b-${runSuffix}@test.flowforge.internal`, name: 'LC Owner B' },
    });
    createdUserIds.add(ownerB.id);
    userOwnerBId = ownerB.id;

    const unrelated = await client.user.create({
      data: {
        email: `lc-unrelated-${runSuffix}@test.flowforge.internal`,
        name: 'LC Unrelated',
      },
    });
    createdUserIds.add(unrelated.id);
    userUnrelatedId = unrelated.id;

    const wsA = await client.workspace.create({
      data: { name: `LC WS A ${runSuffix}`, slug: `lc-ws-a-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsA.id);
    workspaceAId = wsA.id;

    const wsB = await client.workspace.create({
      data: { name: `LC WS B ${runSuffix}`, slug: `lc-ws-b-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsB.id);
    workspaceBId = wsB.id;

    await client.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: userOwnerAId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceAId, userId: userMemberAId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceBId, userId: userOwnerBId, role: WorkspaceRole.OWNER },
      ],
    });

    const wfA = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      { name: `LC WF A ${runSuffix}`, draftGraph: createPublishReadyGraph('lc-a') },
    );
    createdWorkflowIds.add(wfA.id);
    workflowAId = wfA.id;

    const pubA = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA1Id = pubA.workflowVersionId;

    const wfB = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      { name: `LC WF B ${runSuffix}`, draftGraph: createPublishReadyGraph('lc-b') },
    );
    createdWorkflowIds.add(wfB.id);
    workflowBId = wfB.id;

    const pubB = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      workflowBId,
    );
    versionB1Id = pubB.workflowVersionId;
  });

  afterAll(async () => {
    try {
      await Promise.all(extraClients.map((c) => c.$disconnect().catch(() => undefined)));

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
      if (client) {
        await client.$disconnect();
      }
    }
  });

  describe('A & B. Execution Lifecycle Transitions, Timestamps & Atomic Event History', () => {
    it('transitions PENDING -> RUNNING -> COMPLETED with DB timestamps, JSON output semantics, immutable events, and preserves version identity', async () => {
      const runtime = { workerId: 'worker-c4a-1' };
      const req = await createPendingExecutionInA('happy-complete', { query: 'hello' });

      // Invalid direct PENDING -> COMPLETED rejected cleanly without modifying DB or writing events
      await expect(
        lifecycleRepo.completeExecution(runtime, {
          executionId: req.execution.id,
          expectedLeaseToken: '11111111-1111-4111-8111-111111111111',
        }),
      ).rejects.toThrow(ExecutionTransitionConflictError);
      expect(await client.executionEvent.count({ where: { executionId: req.execution.id } })).toBe(
        0,
      );

      // Start execution: PENDING -> RUNNING
      const started = await lifecycleRepo.startExecution(runtime, {
        executionId: req.execution.id,
      });
      const leaseToken = started.leaseToken!;

      expect(started.execution.status).toBe(ExecutionStatus.RUNNING);
      expect(started.execution.startedAt).toBeInstanceOf(Date);
      expect(started.execution.completedAt).toBeNull();
      expect(started.execution.input).toEqual({ query: 'hello' });
      expect(started.execution.output).toBeNull();
      expect(started.execution.workflowVersionId).toBe(versionA1Id);
      expect(started.event.type).toBe('EXECUTION_STARTED');
      expect(started.event.sequence).toBe(1);

      const startedEventSnapshot = { ...started.event };

      // Repeated start rejected without creating duplicate events
      await expect(
        lifecycleRepo.startExecution(runtime, { executionId: req.execution.id }),
      ).rejects.toThrow(ExecutionTransitionConflictError);

      // Complete execution: RUNNING -> COMPLETED
      const completed = await lifecycleRepo.completeExecution(runtime, {
        executionId: req.execution.id,
        expectedLeaseToken: leaseToken,
        output: { summary: 'done', metrics: { tokens: 120 } },
      });

      expect(completed.execution.status).toBe(ExecutionStatus.COMPLETED);
      expect(completed.execution.startedAt).toEqual(started.execution.startedAt);
      expect(completed.execution.completedAt).toBeInstanceOf(Date);
      expect(completed.execution.output).toEqual({ summary: 'done', metrics: { tokens: 120 } });
      expect(completed.execution.error).toBeNull();
      expect(completed.execution.workflowVersionId).toBe(versionA1Id);
      expect(completed.event.type).toBe('EXECUTION_COMPLETED');
      expect(completed.event.sequence).toBe(2);

      // Historical started event was not modified by subsequent transition
      const persistedStartEvent = await client.executionEvent.findUniqueOrThrow({
        where: { id: started.event.id },
      });
      expect(persistedStartEvent).toEqual(startedEventSnapshot);

      // Terminal execution rejects delayed fail or duplicate complete
      await expect(
        lifecycleRepo.failExecution(runtime, {
          executionId: req.execution.id,
          expectedLeaseToken: leaseToken,
          error: 'late failure',
        }),
      ).rejects.toThrow(ExecutionTransitionConflictError);
      await expect(
        lifecycleRepo.completeExecution(runtime, {
          executionId: req.execution.id,
          expectedLeaseToken: leaseToken,
          output: { summary: 'conflicting overwrite' },
        }),
      ).rejects.toThrow(ExecutionTransitionConflictError);

      const persistedEvents = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      expect(persistedEvents.map((e) => [e.sequence, e.type])).toEqual([
        [1, 'EXECUTION_STARTED'],
        [2, 'EXECUTION_COMPLETED'],
      ]);
    });

    it('preserves omitted output (DbNull) vs explicit null output (JsonNull) in PostgreSQL', async () => {
      const runtime = { workerId: 'worker-c4a-nulls' };
      const omittedReq = await createPendingExecutionInA('out-omitted');
      const jsonNullReq = await createPendingExecutionInA('out-jsonnull');

      const startedOmitted = await lifecycleRepo.startExecution(runtime, {
        executionId: omittedReq.execution.id,
      });
      const startedJsonNull = await lifecycleRepo.startExecution(runtime, {
        executionId: jsonNullReq.execution.id,
      });

      await lifecycleRepo.completeExecution(runtime, {
        executionId: omittedReq.execution.id,
        expectedLeaseToken: startedOmitted.leaseToken!,
      });
      await lifecycleRepo.completeExecution(runtime, {
        executionId: jsonNullReq.execution.id,
        expectedLeaseToken: startedJsonNull.leaseToken!,
        output: null,
      });

      const sqlTypes = await client.$queryRaw<
        Array<{ id: string; is_sql_null: boolean; json_type: string | null }>
      >`
        SELECT
          id,
          (output IS NULL) AS is_sql_null,
          jsonb_typeof(output) AS json_type
        FROM "Execution"
        WHERE id IN (${omittedReq.execution.id}, ${jsonNullReq.execution.id})
      `;

      const byId = new Map(sqlTypes.map((r) => [r.id, r]));
      expect(byId.get(omittedReq.execution.id)).toEqual({
        id: omittedReq.execution.id,
        is_sql_null: true,
        json_type: null,
      });
      expect(byId.get(jsonNullReq.execution.id)).toEqual({
        id: jsonNullReq.execution.id,
        is_sql_null: false,
        json_type: 'null',
      });
    });

    it('transitions RUNNING -> FAILED with sanitized structured error and rejects subsequent completion', async () => {
      const runtime = { workerId: 'worker-c4a-fail' };
      const req = await createPendingExecutionInA('fail-flow');

      const startedFail = await lifecycleRepo.startExecution(runtime, {
        executionId: req.execution.id,
      });
      const failed = await lifecycleRepo.failExecution(runtime, {
        executionId: req.execution.id,
        expectedLeaseToken: startedFail.leaseToken!,
        error: {
          code: 'MCP_TOOL_FAILED',
          message:
            'Upstream call failed https://user:topsecret@api.example.com/hook Bearer xyz.token\n at invoke (/app/tool.ts:9)',
          retryable: false,
          details: { step: 'github_comment' },
        },
      });

      expect(failed.execution.status).toBe(ExecutionStatus.FAILED);
      expect(failed.execution.completedAt).toBeInstanceOf(Date);
      const storedError = failed.execution.error as Record<string, unknown>;
      expect(storedError.code).toBe('MCP_TOOL_FAILED');
      expect(storedError.retryable).toBe(false);
      expect(storedError.details).toEqual({ step: 'github_comment' });
      expect(String(storedError.message)).not.toContain('topsecret');
      expect(String(storedError.message)).not.toContain('xyz.token');
      expect(String(storedError.message)).not.toContain('tool.ts');

      expect(failed.event.type).toBe('EXECUTION_FAILED');
      expect(failed.event.sequence).toBe(2);

      // Delayed complete after failure cannot flip FAILED -> COMPLETED
      await expect(
        lifecycleRepo.completeExecution(runtime, {
          executionId: req.execution.id,
          expectedLeaseToken: startedFail.leaseToken!,
          output: { delayed: true },
        }),
      ).rejects.toThrow(ExecutionTransitionConflictError);

      const finalRow = await lifecycleRepo.getExecutionLifecycleState(req.execution.id);
      expect(finalRow?.status).toBe(ExecutionStatus.FAILED);
    });

    it('rolls back Execution transition cleanly if ExecutionEvent insertion fails and isolates sequences per execution', async () => {
      const runtime = { workerId: 'worker-c4a-rollback' };
      const exec1 = await createPendingExecutionInA('seq-exec-1');
      const exec2 = await createPendingExecutionInA('seq-exec-2');

      const s1 = await lifecycleRepo.startExecution(runtime, { executionId: exec1.execution.id });
      const s2 = await lifecycleRepo.startExecution(runtime, { executionId: exec2.execution.id });

      expect(s1.event.sequence).toBe(1);
      expect(s2.event.sequence).toBe(1);

      // Simulated duplicate sequence collision inside a transaction rolls back status update cleanly
      await expect(
        client.$transaction(async (tx) => {
          await tx.execution.update({
            where: { id: exec1.execution.id },
            data: { status: ExecutionStatus.COMPLETED, completedAt: new Date() },
          });
          // Collide deliberately on existing sequence 1
          await tx.executionEvent.create({
            data: {
              executionId: exec1.execution.id,
              type: 'EXECUTION_COMPLETED',
              payload: {},
              sequence: 1,
            },
          });
        }),
      ).rejects.toThrow();

      const reloaded = await lifecycleRepo.getExecutionLifecycleState(exec1.execution.id);
      expect(reloaded?.status).toBe(ExecutionStatus.RUNNING);
      expect(reloaded?.completedAt).toBeNull();
      expect(
        await client.executionEvent.count({ where: { executionId: exec1.execution.id } }),
      ).toBe(1);
    });
  });

  describe('C. Multi-Client Live PostgreSQL 17 Concurrency', () => {
    it('allows only 1 of 5 concurrent clients to start a PENDING execution and emits only 1 EXECUTION_STARTED event', async () => {
      const req = await createPendingExecutionInA('concurrent-start');

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new ExecutionLifecycleRepository(c);
        }),
      );

      const settled = await Promise.allSettled(
        repos.map((repo, idx) =>
          repo.startExecution(
            { workerId: `race-starter-${idx}` },
            { executionId: req.execution.id },
          ),
        ),
      );

      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(4);
      for (const rej of rejected) {
        expect((rej as PromiseRejectedResult).reason).toBeInstanceOf(
          ExecutionTransitionConflictError,
        );
      }

      const events = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.sequence).toBe(1);
      expect(events[0]?.type).toBe('EXECUTION_STARTED');
    });

    it('ensures competing concurrent complete and fail requests produce strictly one terminal state and event', async () => {
      const req = await createPendingExecutionInA('concurrent-terminal');
      const ownerRuntime = { workerId: 'setup-starter' };
      const startedRace = await lifecycleRepo.startExecution(ownerRuntime, {
        executionId: req.execution.id,
      });
      const raceLeaseToken = startedRace.leaseToken!;

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new ExecutionLifecycleRepository(c);
        }),
      );

      const settled = await Promise.allSettled([
        repos[0]!.completeExecution(ownerRuntime, {
          executionId: req.execution.id,
          expectedLeaseToken: raceLeaseToken,
          output: { winner: 0 },
        }),
        repos[1]!.failExecution(ownerRuntime, {
          executionId: req.execution.id,
          expectedLeaseToken: raceLeaseToken,
          error: 'race fail 1',
        }),
        repos[2]!.completeExecution(ownerRuntime, {
          executionId: req.execution.id,
          expectedLeaseToken: raceLeaseToken,
          output: { winner: 2 },
        }),
        repos[3]!.failExecution(ownerRuntime, {
          executionId: req.execution.id,
          expectedLeaseToken: raceLeaseToken,
          error: 'race fail 3',
        }),
        repos[4]!.completeExecution(ownerRuntime, {
          executionId: req.execution.id,
          expectedLeaseToken: raceLeaseToken,
          output: { winner: 4 },
        }),
      ]);

      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(4);
      for (const rej of rejected) {
        expect((rej as PromiseRejectedResult).reason).toBeInstanceOf(
          ExecutionTransitionConflictError,
        );
        expect(
          ((rej as PromiseRejectedResult).reason as ExecutionTransitionConflictError).reason,
        ).toBe('ALREADY_TERMINAL');
      }

      const events = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      expect(events).toHaveLength(2);
      expect(events.map((e) => e.sequence)).toEqual([1, 2]);

      const winnerStatus = (
        fulfilled[0] as PromiseFulfilledResult<{ execution: { status: ExecutionStatus } }>
      ).value.execution.status;
      const persisted = await lifecycleRepo.getExecutionLifecycleState(req.execution.id);
      expect(persisted?.status).toBe(winnerStatus);
      expect([ExecutionStatus.COMPLETED, ExecutionStatus.FAILED]).toContain(persisted?.status);
    });
  });

  describe('D & E. Tenant-Safe Event Reads, Cross-Tenant Isolation & C3A/C3B Compatibility', () => {
    it('enforces execution:read permissions, stable sequence pagination, cross-tenant/cross-execution blocking, and outbox/idempotency preservation', async () => {
      const runtime = { workerId: 'worker-c4a-compat' };

      // Create one execution in WS A and one in WS B
      const reqA1 = await createPendingExecutionInA('reads-a1', { key: 'a1' });
      const reqA2 = await createPendingExecutionInA('reads-a2', { key: 'a2' });
      const reqB1 = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerBId, workspaceId: workspaceBId },
        {
          workflowId: workflowBId,
          workflowVersionId: versionB1Id,
          input: { secret: 'b1' },
          idempotencyKey: `c4a-reads-b1-${runSuffix}`,
        },
      );
      createdOutboxIds.add(reqB1.outboxEventId);

      // Verify C3B outbox ack of reqA1 does NOT change Execution.status from PENDING
      const claimRes = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'compat-relay-1',
        batchSize: 10,
      });
      const outboxA1Claim = claimRes.claimed.find((c) => c.id === reqA1.outboxEventId);
      expect(outboxA1Claim).toBeDefined();
      await outboxRepo.markOutboxDeliverySucceeded({
        eventId: reqA1.outboxEventId,
        leaseOwner: 'compat-relay-1',
        leaseToken: outboxA1Claim!.leaseToken,
      });

      const pendingAfterOutboxAck = await executionRepo.getExecutionById(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA1.execution.id,
      );
      expect(pendingAfterOutboxAck.status).toBe(ExecutionStatus.PENDING);

      // Transition reqA1 -> RUNNING -> COMPLETED, reqA2 -> RUNNING, reqB1 -> RUNNING
      const startA1 = await lifecycleRepo.startExecution(runtime, {
        executionId: reqA1.execution.id,
      });
      const doneA1 = await lifecycleRepo.completeExecution(runtime, {
        executionId: reqA1.execution.id,
        expectedLeaseToken: startA1.leaseToken!,
        output: { done: true },
      });
      const startA2 = await lifecycleRepo.startExecution(runtime, {
        executionId: reqA2.execution.id,
      });
      const startB1 = await lifecycleRepo.startExecution(runtime, {
        executionId: reqB1.execution.id,
      });

      // MEMBER in WS A reads WS A events paginated cleanly in sequence order (1 then 2)
      const page1 = await eventRepo.listExecutionEvents(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA1.execution.id,
        { limit: 1 },
      );
      expect(page1.items).toHaveLength(1);
      expect(page1.items[0]?.sequence).toBe(1);
      expect(page1.items[0]?.type).toBe('EXECUTION_STARTED');
      expect(page1.hasMore).toBe(true);

      const page2 = await eventRepo.listExecutionEvents(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA1.execution.id,
        { limit: 1, cursor: page1.nextCursor! },
      );
      expect(page2.items).toHaveLength(1);
      expect(page2.items[0]?.sequence).toBe(2);
      expect(page2.items[0]?.type).toBe('EXECUTION_COMPLETED');
      expect(page2.hasMore).toBe(false);

      const singleEvt = await eventRepo.getExecutionEvent(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA1.execution.id,
        doneA1.event.id,
      );
      expect(singleEvt.id).toBe(doneA1.event.id);

      // Unrelated user denied AccessDeniedError
      await expect(
        eventRepo.listExecutionEvents(
          { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
          reqA1.execution.id,
        ),
      ).rejects.toThrow(AccessDeniedError);

      // Cross-tenant execution ID denied with ResourceNotFoundError
      await expect(
        eventRepo.listExecutionEvents(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          reqB1.execution.id,
        ),
      ).rejects.toThrow(ResourceNotFoundError);
      await expect(
        eventRepo.getExecutionEvent(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqB1.execution.id,
          startB1.event.id,
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      // Event ID belonging to Execution A2 cannot bypass scope on Execution A1
      await expect(
        eventRepo.getExecutionEvent(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA1.execution.id,
          startA2.event.id,
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      // Cross-tenant & cross-execution pagination cursors rejected
      await expect(
        eventRepo.listExecutionEvents(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA1.execution.id,
          { cursor: startB1.event.id },
        ),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        eventRepo.listExecutionEvents(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA1.execution.id,
          { cursor: startA2.event.id },
        ),
      ).rejects.toThrow(ValidationFailedError);

      // ExecutionRepository read + C3A idempotency replay remain functional after COMPLETED
      const listedCompleted = await executionRepo.listExecutions(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        { status: ExecutionStatus.COMPLETED },
      );
      expect(listedCompleted.items.some((i) => i.id === reqA1.execution.id)).toBe(true);

      const replayedAfterComplete = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { key: 'a1' },
          idempotencyKey: `c4a-reads-a1-${runSuffix}`,
        },
      );
      expect(replayedAfterComplete.status).toBe('reused_existing');
      expect(replayedAfterComplete.execution.id).toBe(reqA1.execution.id);
      expect(replayedAfterComplete.execution.status).toBe(ExecutionStatus.COMPLETED);

      // Verify zero NodeExecution or ApprovalRequest rows created prematurely
      const executionIds = [reqA1.execution.id, reqA2.execution.id, reqB1.execution.id];
      expect(
        await client.nodeExecution.count({ where: { executionId: { in: executionIds } } }),
      ).toBe(0);
      expect(
        await client.approvalRequest.count({ where: { executionId: { in: executionIds } } }),
      ).toBe(0);

      // Clean remaining claimed/pending outbox rows from reqA2 / reqB1 cleanly to PROCESSED
      for (const id of [reqA2.outboxEventId, reqB1.outboxEventId]) {
        const claimedRow = claimRes.claimed.find((c) => c.id === id);
        if (claimedRow) {
          await outboxRepo.markOutboxDeliverySucceeded({
            eventId: id,
            leaseOwner: 'compat-relay-1',
            leaseToken: claimedRow.leaseToken,
          });
        } else {
          await client.outboxEvent.update({
            where: { id },
            data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
          });
        }
      }
    });

    it('acquires, fences, and recovers expired RUNNING execution leases cleanly under PostgreSQL clock', async () => {
      const req = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { leaseTest: true },
          idempotencyKey: `c4a-exec-lease-${runSuffix}`,
        },
      );
      createdOutboxIds.add(req.outboxEventId);

      // Mark outbox PROCESSED for cleanup parity
      await client.outboxEvent.update({
        where: { id: req.outboxEventId },
        data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
      });

      const workerA = { workerId: 'lease-worker-a' };
      const workerB = { workerId: 'lease-worker-b' };

      const started = await lifecycleRepo.startExecution(workerA, {
        executionId: req.execution.id,
        leaseDurationMs: 10_000,
      });
      expect(started.execution.status).toBe(ExecutionStatus.RUNNING);
      expect(started.leaseToken).toMatch(/^[0-9a-f-]{36}$/i);

      // Unexpired active lease cannot be reclaimed by Worker B
      const activeReclaimErr = await lifecycleRepo
        .reclaimExpiredExecutionLease(workerB, {
          executionId: req.execution.id,
          leaseDurationMs: 10_000,
        })
        .catch((e: unknown) => e);
      expect(activeReclaimErr).toBeInstanceOf(ExecutionTransitionConflictError);
      expect((activeReclaimErr as ExecutionTransitionConflictError).reason).toBe('ALREADY_RUNNING');

      // Simulate Worker A crash via expired leaseExpiresAt
      await client.execution.update({
        where: { id: req.execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });

      const expiredList = await lifecycleRepo.findExpiredRunningExecutionIds(20);
      expect(expiredList).toContain(req.execution.id);

      const reclaimed = await lifecycleRepo.reclaimExpiredExecutionLease(workerB, {
        executionId: req.execution.id,
        leaseDurationMs: 10_000,
      });
      expect(reclaimed.event.type).toBe('EXECUTION_LEASE_RECLAIMED');
      expect(reclaimed.leaseToken).not.toBe(started.leaseToken);

      // Stale Worker A cannot complete with old token
      const staleErr = await lifecycleRepo
        .completeExecution(workerA, {
          executionId: req.execution.id,
          expectedLeaseToken: started.leaseToken!,
          output: { stolen: true },
        })
        .catch((e: unknown) => e);
      expect(staleErr).toBeInstanceOf(ExecutionTransitionConflictError);
      expect((staleErr as ExecutionTransitionConflictError).reason).toBe('LEASE_CONFLICT');

      // Missing expectedLeaseToken at runtime cannot bypass lease check on leased RUNNING execution
      const omittedErr = await lifecycleRepo
        .completeExecution(workerB, {
          executionId: req.execution.id,
          expectedLeaseToken: undefined as unknown as string,
          output: { bypassed: true },
        })
        .catch((e: unknown) => e);
      expect(omittedErr).toBeInstanceOf(ValidationFailedError);

      // Worker B cannot renew stale token A; Worker B CAN renew its own active lease B
      const staleRenewErr = await lifecycleRepo
        .renewExecutionLease(workerA, {
          executionId: req.execution.id,
          leaseToken: started.leaseToken!,
          leaseDurationMs: 15_000,
        })
        .catch((e: unknown) => e);
      expect(staleRenewErr).toBeInstanceOf(ExecutionTransitionConflictError);
      expect((staleRenewErr as ExecutionTransitionConflictError).reason).toBe('LEASE_CONFLICT');

      const renewed = await lifecycleRepo.renewExecutionLease(workerB, {
        executionId: req.execution.id,
        leaseToken: reclaimed.leaseToken!,
        leaseDurationMs: 25_000,
      });
      expect(renewed.leaseOwner).toBe(workerB.workerId);
      expect(renewed.leaseToken).toBe(reclaimed.leaseToken);
      expect(renewed.leaseExpiresAt.getTime()).toBeGreaterThan(reclaimed.leaseExpiresAt!.getTime());

      // Worker B completes cleanly with its active lease token
      const done = await lifecycleRepo.completeExecution(workerB, {
        executionId: req.execution.id,
        expectedLeaseToken: reclaimed.leaseToken!,
        output: { recovered: true },
      });
      expect(done.execution.status).toBe(ExecutionStatus.COMPLETED);
      expect(done.execution.output).toEqual({ recovered: true });

      // Cannot renew an already-expired or terminal lease
      const expiredReq = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { expiredRenew: true },
          idempotencyKey: `c4a-expired-renew-${runSuffix}`,
        },
      );
      createdOutboxIds.add(expiredReq.outboxEventId);
      await client.outboxEvent.update({
        where: { id: expiredReq.outboxEventId },
        data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
      });
      const expiredStart = await lifecycleRepo.startExecution(workerA, {
        executionId: expiredReq.execution.id,
        leaseDurationMs: 10_000,
      });
      await client.execution.update({
        where: { id: expiredReq.execution.id },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });
      const expiredRenewErr = await lifecycleRepo
        .renewExecutionLease(workerA, {
          executionId: expiredReq.execution.id,
          leaseToken: expiredStart.leaseToken!,
          leaseDurationMs: 10_000,
        })
        .catch((e: unknown) => e);
      expect(expiredRenewErr).toBeInstanceOf(ExecutionTransitionConflictError);
      expect((expiredRenewErr as ExecutionTransitionConflictError).reason).toBe('LEASE_CONFLICT');
    });
  });
});
