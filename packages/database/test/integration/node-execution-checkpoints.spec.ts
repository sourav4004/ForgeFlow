import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  assertTestDatabaseUrl,
  computeExecutionRequestFingerprint,
  createPrismaClient,
  deriveNamespacedOutboxIdempotencyKey,
  EXECUTION_AGGREGATE_TYPE,
  ExecutionEventRepository,
  ExecutionLifecycleRepository,
  ExecutionRepository,
  ExecutionStatus,
  ExecutionTransitionConflictError,
  getTestDatabaseUrl,
  insertExecutionRequestedOutboxEvent,
  NodeExecutionConflictError,
  NodeExecutionRepository,
  NodeExecutionStatus,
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

function createPublishReadyMultiNodeGraph(
  outputLiteral: string,
  extraTransformIds: readonly string[] = [],
): WorkflowGraph {
  const transforms = extraTransformIds.map((id, idx) => ({
    id,
    type: 'TRANSFORM' as const,
    position: { x: 150 + idx * 80, y: 0 },
    config: {
      rules: [
        {
          operation: 'json_set' as const,
          targetKey: `step_${idx}`,
          value: { type: 'literal' as const, value: id },
        },
      ],
    },
  }));

  const chainNodeIds = ['input-1', ...extraTransformIds, 'output-1'];
  const edges = chainNodeIds.slice(0, -1).map((sourceId, idx) => ({
    id: `edge-${idx + 1}`,
    source: sourceId,
    target: chainNodeIds[idx + 1]!,
  }));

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
      ...transforms,
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 350, y: 0 },
        config: {
          payloadMapping: {
            summary: { type: 'literal', value: outputLiteral },
          },
        },
      },
    ],
    edges,
  };
}

describe('NodeExecution Checkpoints, Attempt Lifecycle & History (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let executionRepo: ExecutionRepository;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let eventRepo: ExecutionEventRepository;
  let outboxRepo: OutboxDeliveryRepository;
  let nodeRepo: NodeExecutionRepository;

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
  let versionA2Id: string;
  let workflowBId: string;
  let versionB1Id: string;

  async function insertLegacyExecutionWithOutbox(params: {
    readonly actorUserId: string;
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly workflowVersionId: string;
    readonly input: Record<string, unknown>;
    readonly idempotencyKey: string;
  }) {
    const namespacedKey = deriveNamespacedOutboxIdempotencyKey(
      params.workspaceId,
      params.idempotencyKey,
    );
    const fingerprint = computeExecutionRequestFingerprint({
      actorUserId: params.actorUserId,
      workspaceId: params.workspaceId,
      workflowId: params.workflowId,
      workflowVersionId: params.workflowVersionId,
      triggerType: 'MANUAL',
      inputDescriptor: { present: true, canonicalJson: JSON.stringify(params.input) },
    });
    return client.$transaction(async (tx) => {
      const execution = await tx.execution.create({
        data: {
          workspaceId: params.workspaceId,
          workflowId: params.workflowId,
          workflowVersionId: params.workflowVersionId,
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          input: params.input as never,
          startedAt: null,
          completedAt: null,
        },
      });
      const outboxEvent = await insertExecutionRequestedOutboxEvent(tx, {
        executionId: execution.id,
        workspaceId: params.workspaceId,
        workflowId: params.workflowId,
        workflowVersionId: params.workflowVersionId,
        triggerType: 'MANUAL',
        requestedByUserId: params.actorUserId,
        requestFingerprint: fingerprint,
        idempotencyKey: namespacedKey,
        nextRetryAt: execution.createdAt,
      });
      return { execution, outboxEventId: outboxEvent.id };
    });
  }

  async function createStartedExecutionInA(tag: string, versionId: string = versionA1Id) {
    const req = await insertLegacyExecutionWithOutbox({
      actorUserId: userOwnerAId,
      workspaceId: workspaceAId,
      workflowId: workflowAId,
      workflowVersionId: versionId,
      input: { tag },
      idempotencyKey: `c4b-${tag}-${runSuffix}`,
    });
    createdOutboxIds.add(req.outboxEventId);
    const execRuntime = { workerId: 'c4b-exec-starter' };
    const startedExec = await lifecycleRepo.startExecution(execRuntime, {
      executionId: req.execution.id,
    });
    return {
      ...req,
      execRuntime,
      leaseToken: startedExec.leaseToken!,
    };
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
    nodeRepo = new NodeExecutionRepository(client);

    const ownerA = await client.user.create({
      data: { email: `ne-owner-a-${runSuffix}@test.flowforge.internal`, name: 'NE Owner A' },
    });
    createdUserIds.add(ownerA.id);
    userOwnerAId = ownerA.id;

    const memberA = await client.user.create({
      data: { email: `ne-member-a-${runSuffix}@test.flowforge.internal`, name: 'NE Member A' },
    });
    createdUserIds.add(memberA.id);
    userMemberAId = memberA.id;

    const ownerB = await client.user.create({
      data: { email: `ne-owner-b-${runSuffix}@test.flowforge.internal`, name: 'NE Owner B' },
    });
    createdUserIds.add(ownerB.id);
    userOwnerBId = ownerB.id;

    const unrelated = await client.user.create({
      data: {
        email: `ne-unrelated-${runSuffix}@test.flowforge.internal`,
        name: 'NE Unrelated',
      },
    });
    createdUserIds.add(unrelated.id);
    userUnrelatedId = unrelated.id;

    const wsA = await client.workspace.create({
      data: { name: `NE WS A ${runSuffix}`, slug: `ne-ws-a-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsA.id);
    workspaceAId = wsA.id;

    const wsB = await client.workspace.create({
      data: { name: `NE WS B ${runSuffix}`, slug: `ne-ws-b-${runSuffix}` },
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

    // Workflow A v1 has input-1, tx-1, output-1
    const wfA = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      {
        name: `NE WF A ${runSuffix}`,
        draftGraph: createPublishReadyMultiNodeGraph('v1', ['tx-1']),
      },
    );
    createdWorkflowIds.add(wfA.id);
    workflowAId = wfA.id;

    const pubA1 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA1Id = pubA1.workflowVersionId;

    // Workflow A v2 adds tx-v2-only (must NOT authorize nodes on v1 executions)
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
      { draftGraph: createPublishReadyMultiNodeGraph('v2', ['tx-1', 'tx-v2-only']) },
    );
    const pubA2 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA2Id = pubA2.workflowVersionId;

    // Mutable draft now adds tx-draft-only (unpublished; must NEVER authorize nodes)
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
      {
        draftGraph: createPublishReadyMultiNodeGraph('draft', [
          'tx-1',
          'tx-v2-only',
          'tx-draft-only',
        ]),
      },
    );

    const wfB = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      { name: `NE WF B ${runSuffix}`, draftGraph: createPublishReadyMultiNodeGraph('ws-b') },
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
      if (client) {
        await client.$disconnect();
      }
    }
  });

  describe('A. Node Identity & Parent Execution Consistency', () => {
    it('authorizes nodes strictly from immutable WorkflowVersion definition and enforces parent Execution RUNNING state', async () => {
      const runtime = { workerId: 'worker-node-id' };

      // PENDING Execution cannot start node attempts prematurely
      const pendingReq = await insertLegacyExecutionWithOutbox({
        actorUserId: userOwnerAId,
        workspaceId: workspaceAId,
        workflowId: workflowAId,
        workflowVersionId: versionA1Id,
        input: { check: 'pending' },
        idempotencyKey: `c4b-pending-${runSuffix}`,
      });
      createdOutboxIds.add(pendingReq.outboxEventId);

      const pendingErr = await nodeRepo
        .startNodeAttempt(runtime, {
          executionId: pendingReq.execution.id,
          expectedExecutionLeaseToken: '11111111-1111-4111-8111-111111111111',
          nodeId: 'input-1',
        })
        .catch((e: unknown) => e);
      expect(pendingErr).toBeInstanceOf(NodeExecutionConflictError);
      expect((pendingErr as NodeExecutionConflictError).reason).toBe('EXECUTION_NOT_RUNNING');

      // Start execution on v1 -> RUNNING
      const startedPending = await lifecycleRepo.startExecution(runtime, {
        executionId: pendingReq.execution.id,
      });
      const pendingLeaseToken = startedPending.leaseToken!;

      // Arbitrary nonexistent nodeId, v2-only nodeId, and draft-only nodeId are all rejected on v1 execution
      for (const badNodeId of ['nonexistent-node', 'tx-v2-only', 'tx-draft-only']) {
        await expect(
          nodeRepo.startNodeAttempt(runtime, {
            executionId: pendingReq.execution.id,
            expectedExecutionLeaseToken: pendingLeaseToken,
            nodeId: badNodeId,
          }),
        ).rejects.toThrow(ResourceNotFoundError);
      }

      // Valid v1 node uses published nodeType ('TRANSFORM')
      const started = await nodeRepo.startNodeAttempt(runtime, {
        executionId: pendingReq.execution.id,
        expectedExecutionLeaseToken: pendingLeaseToken,
        nodeId: 'tx-1',
        input: { payload: 'from-parent' },
      });
      expect(started.nodeExecution.nodeType).toBe('TRANSFORM');
      expect(started.nodeExecution.status).toBe(NodeExecutionStatus.RUNNING);
      expect(started.nodeExecution.attempt).toBe(1);

      // Failing or completing parent Execution leaves node operations blocked cleanly
      await lifecycleRepo.failExecution(runtime, {
        executionId: pendingReq.execution.id,
        expectedLeaseToken: pendingLeaseToken,
        error: 'parent execution aborted',
      });
      const failedParentErr = await nodeRepo
        .completeNodeAttempt(runtime, {
          executionId: pendingReq.execution.id,
          expectedExecutionLeaseToken: pendingLeaseToken,
          nodeId: 'tx-1',
          expectedAttempt: 1,
          output: { ignored: true },
        })
        .catch((e: unknown) => e);
      expect(failedParentErr).toBeInstanceOf(NodeExecutionConflictError);
      expect((failedParentErr as NodeExecutionConflictError).reason).toBe('EXECUTION_NOT_RUNNING');

      // v2 execution CAN start tx-v2-only (and still rejects tx-draft-only)
      const v2Req = await createStartedExecutionInA('v2-node', versionA2Id);
      const v2Node = await nodeRepo.startNodeAttempt(v2Req.execRuntime, {
        executionId: v2Req.execution.id,
        expectedExecutionLeaseToken: v2Req.leaseToken,
        nodeId: 'tx-v2-only',
      });
      expect(v2Node.nodeExecution.nodeType).toBe('TRANSFORM');
      await expect(
        nodeRepo.startNodeAttempt(v2Req.execRuntime, {
          executionId: v2Req.execution.id,
          expectedExecutionLeaseToken: v2Req.leaseToken,
          nodeId: 'tx-draft-only',
        }),
      ).rejects.toThrow(ResourceNotFoundError);
    });
  });

  describe('B, C & D. Attempt Lifecycle, Stale-Attempt Fencing & Shared Sequence History', () => {
    it('tracks fail -> explicit retry -> complete cleanly, fences stale attempts, and preserves monotonic shared ExecutionEvent history', async () => {
      const req = await createStartedExecutionInA('attempt-cycle');
      const runtime = req.execRuntime;
      const leaseToken = req.leaseToken;

      // Attempt 1 starts at attempt=1 (sequence=2 after EXECUTION_STARTED sequence=1)
      const a1Start = await nodeRepo.startNodeAttempt(runtime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        input: { query: 'hello' },
      });
      expect(a1Start.nodeExecution.attempt).toBe(1);
      expect(a1Start.event.sequence).toBe(2);
      expect(a1Start.event.type).toBe('NODE_ATTEMPT_STARTED');

      // Cannot startNodeAttempt twice cleanly while RUNNING
      const dupStart = await nodeRepo
        .startNodeAttempt(runtime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: leaseToken,
          nodeId: 'input-1',
        })
        .catch((e: unknown) => e);
      expect(dupStart).toBeInstanceOf(NodeExecutionConflictError);
      expect((dupStart as NodeExecutionConflictError).reason).toBe('ALREADY_RUNNING');

      // Attempt 1 fails with sanitized error (sequence=3)
      const a1Fail = await nodeRepo.failNodeAttempt(runtime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        expectedAttempt: 1,
        error: {
          code: 'TRANSIENT_RATE_LIMIT',
          message: '429 from https://user:secret@llm.example.com Bearer tok123\n at run (/x.ts:1)',
          retryable: true,
        },
      });
      expect(a1Fail.nodeExecution.status).toBe(NodeExecutionStatus.FAILED);
      expect(a1Fail.nodeExecution.attempt).toBe(1);
      expect(a1Fail.nodeExecution.output).toBeNull();
      expect(String((a1Fail.nodeExecution.error as Record<string, unknown>).message)).not.toContain(
        'secret',
      );
      expect(a1Fail.event.sequence).toBe(3);

      // Node failure alone does NOT mark parent Execution FAILED
      const execState = await lifecycleRepo.getExecutionLifecycleState(req.execution.id);
      expect(execState?.status).toBe(ExecutionStatus.RUNNING);

      // Explicit retry increments attempt 1 -> 2, clears prior error & completedAt (sequence=4)
      const a2Start = await nodeRepo.beginNextNodeAttempt(runtime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        expectedFailedAttempt: 1,
      });
      expect(a2Start.nodeExecution.status).toBe(NodeExecutionStatus.RUNNING);
      expect(a2Start.nodeExecution.attempt).toBe(2);
      expect(a2Start.nodeExecution.error).toBeNull();
      expect(a2Start.nodeExecution.output).toBeNull();
      expect(a2Start.nodeExecution.completedAt).toBeNull();
      expect(a2Start.event.sequence).toBe(4);
      expect(a2Start.event.type).toBe('NODE_ATTEMPT_STARTED');

      // Stale worker with expectedAttempt=1 CANNOT complete or fail attempt 2
      const staleComplete = await nodeRepo
        .completeNodeAttempt(runtime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: leaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          output: { stale: true },
        })
        .catch((e: unknown) => e);
      expect(staleComplete).toBeInstanceOf(NodeExecutionConflictError);
      expect((staleComplete as NodeExecutionConflictError).reason).toBe('STALE_ATTEMPT');

      const staleFail = await nodeRepo
        .failNodeAttempt(runtime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: leaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          error: 'stale fail',
        })
        .catch((e: unknown) => e);
      expect(staleFail).toBeInstanceOf(NodeExecutionConflictError);
      expect((staleFail as NodeExecutionConflictError).reason).toBe('STALE_ATTEMPT');

      // Attempt 2 state/timestamps and ExecutionEvent count remain untouched by stale operations
      const afterStaleCheckpoint = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        req.execution.id,
        'input-1',
      );
      expect(afterStaleCheckpoint.status).toBe(NodeExecutionStatus.RUNNING);
      expect(afterStaleCheckpoint.attempt).toBe(2);
      expect(afterStaleCheckpoint.input).toEqual({ query: 'hello' });
      expect(afterStaleCheckpoint.output).toBeNull();
      expect(afterStaleCheckpoint.error).toBeNull();
      expect(afterStaleCheckpoint.startedAt?.toISOString()).toBe(
        a2Start.nodeExecution.startedAt?.toISOString(),
      );
      expect(afterStaleCheckpoint.completedAt).toBeNull();
      expect(
        await client.executionEvent.count({
          where: { executionId: req.execution.id },
        }),
      ).toBe(4);

      // Attempt 2 completes cleanly (sequence=5) and leaves parent Execution RUNNING
      const a2Complete = await nodeRepo.completeNodeAttempt(runtime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        expectedAttempt: 2,
        output: { query: 'resolved-on-attempt-2' },
      });
      expect(a2Complete.nodeExecution.status).toBe(NodeExecutionStatus.COMPLETED);
      expect(a2Complete.nodeExecution.attempt).toBe(2);
      expect(a2Complete.nodeExecution.output).toEqual({ query: 'resolved-on-attempt-2' });
      expect(a2Complete.nodeExecution.error).toBeNull();
      expect(a2Complete.event.sequence).toBe(5);

      // Terminal COMPLETED node rejects silent restart, retry, fail, or duplicate completion
      for (const invokeRejectedOp of [
        () =>
          nodeRepo.startNodeAttempt(runtime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: leaseToken,
            nodeId: 'input-1',
          }),
        () =>
          nodeRepo.beginNextNodeAttempt(runtime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: leaseToken,
            nodeId: 'input-1',
          }),
        () =>
          nodeRepo.completeNodeAttempt(runtime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: leaseToken,
            nodeId: 'input-1',
            expectedAttempt: 2,
            output: { overwrite: true },
          }),
        () =>
          nodeRepo.failNodeAttempt(runtime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: leaseToken,
            nodeId: 'input-1',
            expectedAttempt: 2,
            error: 'late error',
          }),
      ]) {
        await expect(invokeRejectedOp()).rejects.toThrow(NodeExecutionConflictError);
      }

      // Single NodeExecution row exists in DB
      const rowCount = await client.nodeExecution.count({
        where: { executionId: req.execution.id, nodeId: 'input-1' },
      });
      expect(rowCount).toBe(1);

      // Complete parent execution (sequence=6) -> full shared ordered history across C4A & C4B
      await lifecycleRepo.completeExecution(runtime, {
        executionId: req.execution.id,
        expectedLeaseToken: leaseToken,
        output: { allDone: true },
      });

      const allEvents = await eventRepo.listExecutionEvents(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        req.execution.id,
      );
      expect(allEvents.items.map((e) => [e.sequence, e.type])).toEqual([
        [1, 'EXECUTION_STARTED'],
        [2, 'NODE_ATTEMPT_STARTED'],
        [3, 'NODE_ATTEMPT_FAILED'],
        [4, 'NODE_ATTEMPT_STARTED'],
        [5, 'NODE_ATTEMPT_COMPLETED'],
        [6, 'EXECUTION_COMPLETED'],
      ]);
      expect((allEvents.items[1]?.payload as Record<string, unknown>).attempt).toBe(1);
      expect((allEvents.items[2]?.payload as Record<string, unknown>).attempt).toBe(1);

      // Optional nodeId filter on ExecutionEventRepository retrieves node-specific history cleanly
      const nodeEvents = await eventRepo.listExecutionEvents(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        req.execution.id,
        { nodeId: 'input-1' },
      );
      expect(nodeEvents.items.map((e) => e.sequence)).toEqual([2, 3, 4, 5]);
    });

    it('rolls back NodeExecution checkpoint mutation when ExecutionEvent insertion fails inside a transaction', async () => {
      const req = await createStartedExecutionInA('rollback-node');

      const initialStart = await nodeRepo.startNodeAttempt(req.execRuntime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: req.leaseToken,
        nodeId: 'input-1',
        input: { initial: true },
      });

      // Attempt full checkpoint mutation + colliding ExecutionEvent sequence 1 inside tx -> full rollback
      await expect(
        client.$transaction(async (tx) => {
          await tx.nodeExecution.update({
            where: { executionId_nodeId: { executionId: req.execution.id, nodeId: 'input-1' } },
            data: {
              status: NodeExecutionStatus.COMPLETED,
              attempt: 2,
              output: { partial: true },
              error: { partial: true },
              startedAt: new Date(initialStart.nodeExecution.startedAt!.getTime() + 5000),
              completedAt: new Date(),
            },
          });
          await tx.executionEvent.create({
            data: {
              executionId: req.execution.id,
              type: 'NODE_ATTEMPT_COMPLETED',
              payload: {},
              sequence: 1,
            },
          });
        }),
      ).rejects.toThrow();

      const checkpoint = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        req.execution.id,
        'input-1',
      );
      expect(checkpoint.status).toBe(NodeExecutionStatus.RUNNING);
      expect(checkpoint.attempt).toBe(1);
      expect(checkpoint.input).toEqual({ initial: true });
      expect(checkpoint.output).toBeNull();
      expect(checkpoint.error).toBeNull();
      expect(checkpoint.startedAt?.toISOString()).toBe(
        initialStart.nodeExecution.startedAt?.toISOString(),
      );
      expect(checkpoint.completedAt).toBeNull();

      const eventsAfterRollback = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      expect(eventsAfterRollback.map((e) => [e.sequence, e.type])).toEqual([
        [1, 'EXECUTION_STARTED'],
        [2, 'NODE_ATTEMPT_STARTED'],
      ]);
    });
  });

  describe('E. Multi-Client Live PostgreSQL 17 Concurrency', () => {
    it('ensures only 1 of 5 concurrent clients starts a node, finishes a node, or initiates a retry', async () => {
      const req = await createStartedExecutionInA('concurrent-node-races');
      const ownerRuntime = req.execRuntime;
      const raceLeaseToken = req.leaseToken;

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new NodeExecutionRepository(c);
        }),
      );

      // 1. 5 clients race startNodeAttempt on input-1 (sharing the active lease token)
      const startSettled = await Promise.allSettled(
        repos.map((r) =>
          r.startNodeAttempt(ownerRuntime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: raceLeaseToken,
            nodeId: 'input-1',
          }),
        ),
      );
      const startWinners = startSettled.filter(
        (
          s,
        ): s is PromiseFulfilledResult<
          Awaited<ReturnType<NodeExecutionRepository['startNodeAttempt']>>
        > => s.status === 'fulfilled',
      );
      expect(startWinners).toHaveLength(1);
      expect(startWinners[0]?.value.nodeExecution.status).toBe(NodeExecutionStatus.RUNNING);
      expect(startWinners[0]?.value.nodeExecution.attempt).toBe(1);
      expect(startSettled.filter((s) => s.status === 'rejected')).toHaveLength(4);
      expect(
        await client.nodeExecution.count({
          where: { executionId: req.execution.id, nodeId: 'input-1' },
        }),
      ).toBe(1);
      expect(
        await client.executionEvent.count({
          where: { executionId: req.execution.id, type: 'NODE_ATTEMPT_STARTED' },
        }),
      ).toBe(1);

      // 2. 5 clients race fail vs complete on attempt 1 -> strictly 1 winner & losers cannot overwrite
      const terminalSettled = await Promise.allSettled([
        repos[0]!.completeNodeAttempt(ownerRuntime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: raceLeaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          output: { ok: 0 },
        }),
        repos[1]!.failNodeAttempt(ownerRuntime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: raceLeaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          error: 'race fail 1',
        }),
        repos[2]!.completeNodeAttempt(ownerRuntime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: raceLeaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          output: { ok: 2 },
        }),
        repos[3]!.failNodeAttempt(ownerRuntime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: raceLeaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          error: 'race fail 3',
        }),
        repos[4]!.completeNodeAttempt(ownerRuntime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: raceLeaseToken,
          nodeId: 'input-1',
          expectedAttempt: 1,
          output: { ok: 4 },
        }),
      ]);
      const terminalWinners = terminalSettled.filter(
        (
          s,
        ): s is PromiseFulfilledResult<
          Awaited<ReturnType<NodeExecutionRepository['completeNodeAttempt']>>
        > => s.status === 'fulfilled',
      );
      expect(terminalWinners).toHaveLength(1);
      expect(terminalSettled.filter((s) => s.status === 'rejected')).toHaveLength(4);

      const terminalWinner = terminalWinners[0]!.value;
      const persistedAfterRace = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        req.execution.id,
        'input-1',
      );
      expect(persistedAfterRace.status).toBe(terminalWinner.nodeExecution.status);
      expect(persistedAfterRace.attempt).toBe(terminalWinner.nodeExecution.attempt);
      expect(persistedAfterRace.output).toEqual(terminalWinner.nodeExecution.output);
      expect(persistedAfterRace.error).toEqual(terminalWinner.nodeExecution.error);
      expect(persistedAfterRace.completedAt?.toISOString()).toBe(
        terminalWinner.nodeExecution.completedAt?.toISOString(),
      );
      const raceEvents = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      expect(raceEvents.map((e) => e.sequence)).toEqual([1, 2, 3]);
      expect(raceEvents[2]?.id).toBe(terminalWinner.event.id);

      // 3. Dedicated node 'tx-1': fail attempt 1 then race 5 clients on beginNextNodeAttempt -> strictly 1 reaches attempt 2
      await nodeRepo.startNodeAttempt(ownerRuntime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: raceLeaseToken,
        nodeId: 'tx-1',
      });
      await nodeRepo.failNodeAttempt(ownerRuntime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: raceLeaseToken,
        nodeId: 'tx-1',
        expectedAttempt: 1,
        error: 'retry me',
      });

      const retrySettled = await Promise.allSettled(
        repos.map((r) =>
          r.beginNextNodeAttempt(ownerRuntime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: raceLeaseToken,
            nodeId: 'tx-1',
            expectedFailedAttempt: 1,
          }),
        ),
      );
      const retryWinners = retrySettled.filter(
        (
          s,
        ): s is PromiseFulfilledResult<
          Awaited<ReturnType<NodeExecutionRepository['beginNextNodeAttempt']>>
        > => s.status === 'fulfilled',
      );
      expect(retryWinners).toHaveLength(1);
      expect(retryWinners[0]?.value.nodeExecution.attempt).toBe(2);
      expect(retrySettled.filter((s) => s.status === 'rejected')).toHaveLength(4);
    });

    it('serializes distinct nodes and concurrent C4A/C4B event writers on one Execution without duplicate sequences', async () => {
      const req = await createStartedExecutionInA('concurrent-distinct-nodes', versionA2Id);

      const clients = await Promise.all(
        Array.from({ length: 4 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return c;
        }),
      );

      const nodeRepos = clients.map((c) => new NodeExecutionRepository(c));
      const nodes = ['input-1', 'tx-1', 'tx-v2-only', 'output-1'] as const;

      const results = await Promise.all(
        nodes.map((nodeId, idx) =>
          nodeRepos[idx]!.startNodeAttempt(req.execRuntime, {
            executionId: req.execution.id,
            expectedExecutionLeaseToken: req.leaseToken,
            nodeId,
          }),
        ),
      );

      expect(results).toHaveLength(4);
      const checkpointCount = await client.nodeExecution.count({
        where: { executionId: req.execution.id },
      });
      expect(checkpointCount).toBe(4);

      const events = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      // 1 (EXECUTION_STARTED) + 4 (NODE_ATTEMPT_STARTED) = 5 monotonic sequences
      expect(events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);

      // Concurrent C4A lifecycle completion vs C4B node completion on the same Execution
      const lifecycleConcurrentRepo = new ExecutionLifecycleRepository(clients[0]!);
      const [execRaceResult, nodeRaceResult] = await Promise.allSettled([
        lifecycleConcurrentRepo.completeExecution(req.execRuntime, {
          executionId: req.execution.id,
          expectedLeaseToken: req.leaseToken,
          output: { race: true },
        }),
        nodeRepos[1]!.completeNodeAttempt(req.execRuntime, {
          executionId: req.execution.id,
          expectedExecutionLeaseToken: req.leaseToken,
          nodeId: 'tx-1',
          expectedAttempt: 1,
          output: { step: 'done' },
        }),
      ]);

      expect(execRaceResult.status).toBe('fulfilled');
      const postRaceEvents = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      if (nodeRaceResult.status === 'fulfilled') {
        expect(postRaceEvents.map((e) => [e.sequence, e.type])).toEqual([
          [1, 'EXECUTION_STARTED'],
          [2, 'NODE_ATTEMPT_STARTED'],
          [3, 'NODE_ATTEMPT_STARTED'],
          [4, 'NODE_ATTEMPT_STARTED'],
          [5, 'NODE_ATTEMPT_STARTED'],
          [6, 'NODE_ATTEMPT_COMPLETED'],
          [7, 'EXECUTION_COMPLETED'],
        ]);
      } else {
        expect(nodeRaceResult.reason).toBeInstanceOf(NodeExecutionConflictError);
        expect((nodeRaceResult.reason as NodeExecutionConflictError).reason).toBe(
          'EXECUTION_NOT_RUNNING',
        );
        expect(postRaceEvents.map((e) => [e.sequence, e.type])).toEqual([
          [1, 'EXECUTION_STARTED'],
          [2, 'NODE_ATTEMPT_STARTED'],
          [3, 'NODE_ATTEMPT_STARTED'],
          [4, 'NODE_ATTEMPT_STARTED'],
          [5, 'NODE_ATTEMPT_STARTED'],
          [6, 'EXECUTION_COMPLETED'],
        ]);
      }
    });
  });

  describe('F & G. Tenant-Safe Checkpoint Reads, Cross-Tenant Isolation & Compatibility', () => {
    it('enforces execution:read, deterministic pagination, cross-tenant/cross-execution blocking, and C3A/C3B/WorkflowVersion compatibility', async () => {
      const runtime = { workerId: 'worker-c4b-reads' };
      const reqA = await createStartedExecutionInA('reads-a', versionA2Id);

      const reqB = await insertLegacyExecutionWithOutbox({
        actorUserId: userOwnerBId,
        workspaceId: workspaceBId,
        workflowId: workflowBId,
        workflowVersionId: versionB1Id,
        input: { secret: 'b' },
        idempotencyKey: `c4b-reads-b-${runSuffix}`,
      });
      createdOutboxIds.add(reqB.outboxEventId);
      const startedB = await lifecycleRepo.startExecution(runtime, {
        executionId: reqB.execution.id,
      });

      await nodeRepo.startNodeAttempt(reqA.execRuntime, {
        executionId: reqA.execution.id,
        expectedExecutionLeaseToken: reqA.leaseToken,
        nodeId: 'input-1',
      });
      const txA = await nodeRepo.startNodeAttempt(reqA.execRuntime, {
        executionId: reqA.execution.id,
        expectedExecutionLeaseToken: reqA.leaseToken,
        nodeId: 'tx-1',
      });
      await nodeRepo.startNodeAttempt(reqA.execRuntime, {
        executionId: reqA.execution.id,
        expectedExecutionLeaseToken: reqA.leaseToken,
        nodeId: 'output-1',
      });
      const nodeB = await nodeRepo.startNodeAttempt(runtime, {
        executionId: reqB.execution.id,
        expectedExecutionLeaseToken: startedB.leaseToken!,
        nodeId: 'input-1',
      });

      // Authorized MEMBER in WS A reads paginated checkpoints cleanly
      const page1 = await nodeRepo.listNodeExecutionCheckpoints(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA.execution.id,
        { limit: 2, status: NodeExecutionStatus.RUNNING },
      );
      expect(page1.items).toHaveLength(2);
      expect(page1.hasMore).toBe(true);

      const page2 = await nodeRepo.listNodeExecutionCheckpoints(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA.execution.id,
        { limit: 2, status: NodeExecutionStatus.RUNNING, cursor: page1.nextCursor! },
      );
      expect(page2.items).toHaveLength(1);
      expect(page2.hasMore).toBe(false);

      const single = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA.execution.id,
        'tx-1',
      );
      expect(single.nodeId).toBe('tx-1');

      // Non-member denied AccessDeniedError
      await expect(
        nodeRepo.listNodeExecutionCheckpoints(
          { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
          reqA.execution.id,
        ),
      ).rejects.toThrow(AccessDeniedError);

      // Cross-tenant Execution ID hidden with ResourceNotFoundError
      await expect(
        nodeRepo.listNodeExecutionCheckpoints(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          reqB.execution.id,
        ),
      ).rejects.toThrow(ResourceNotFoundError);
      await expect(
        nodeRepo.getNodeExecutionCheckpoint(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqB.execution.id,
          'input-1',
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      // Cross-execution cursor rejected on checkpoint & node-filtered event pagination
      await expect(
        nodeRepo.listNodeExecutionCheckpoints(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA.execution.id,
          { cursor: nodeB.nodeExecution.id },
        ),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        eventRepo.listExecutionEvents(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA.execution.id,
          { nodeId: 'input-1', cursor: txA.event.id },
        ),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        eventRepo.listExecutionEvents(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA.execution.id,
          { nodeId: 'input-1', cursor: nodeB.event.id },
        ),
      ).rejects.toThrow(ValidationFailedError);

      // C3A replay & C3B outbox + immutable WorkflowVersion & 0 ApprovalRequests preserved
      const c3aReplay = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA2Id,
          input: { tag: 'reads-a' },
          idempotencyKey: `c4b-reads-a-${runSuffix}`,
        },
      );
      expect(c3aReplay.status).toBe('reused_existing');

      const outboxClaim = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'c4b-compat-worker',
        batchSize: 20,
      });
      for (const c of outboxClaim.claimed) {
        await outboxRepo.markOutboxDeliverySucceeded({
          eventId: c.id,
          leaseOwner: 'c4b-compat-worker',
          leaseToken: c.leaseToken,
        });
      }
      await client.outboxEvent.updateMany({
        where: { id: { in: Array.from(createdOutboxIds) }, status: OutboxStatus.PENDING },
        data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
      });

      const v1Snapshot = await pubRepo.getPublishedVersion(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        workflowAId,
        versionA1Id,
      );
      expect((v1Snapshot.definition as WorkflowGraph).nodes.map((n) => n.id)).toEqual([
        'input-1',
        'tx-1',
        'output-1',
      ]);
      expect(
        await client.approvalRequest.count({
          where: { executionId: { in: [reqA.execution.id, reqB.execution.id] } },
        }),
      ).toBe(0);
    });
  });

  describe('H. Live Execution Lease Fencing (Stale Worker vs Reclaimed Owner)', () => {
    it('blocks stale Worker A from start/complete/fail/beginNextNodeAttempt, terminal transitions, and ExecutionEvent appends while Worker B holds reclaimed RUNNING lease', async () => {
      const workerA = { workerId: `stale-worker-a-${runSuffix}` };
      const workerB = { workerId: `reclaim-worker-b-${runSuffix}` };

      const createReclaimedExecution = async (tag: string) => {
        const req = await insertLegacyExecutionWithOutbox({
          actorUserId: userOwnerAId,
          workspaceId: workspaceAId,
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { tag },
          idempotencyKey: `c4b-lease-fence-${tag}-${runSuffix}`,
        });
        createdOutboxIds.add(req.outboxEventId);
        await client.outboxEvent.update({
          where: { id: req.outboxEventId },
          data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
        });
        const startA = await lifecycleRepo.startExecution(workerA, {
          executionId: req.execution.id,
          leaseDurationMs: 10_000,
        });
        return { req, tokenA: startA.leaseToken! };
      };

      const expireAndReclaim = async (executionId: string) => {
        await client.execution.update({
          where: { id: executionId },
          data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
        });
        const reclaimB = await lifecycleRepo.reclaimExpiredExecutionLease(workerB, {
          executionId,
          leaseDurationMs: 30_000,
        });
        expect(reclaimB.execution.status).toBe(ExecutionStatus.RUNNING);
        return reclaimB.leaseToken!;
      };

      // Fixture 1: Stale Worker A attempts startNodeAttempt on unstarted node 'tx-1' after Worker B reclaimed
      const fixStart = await createReclaimedExecution('start');
      const tokenBStart = await expireAndReclaim(fixStart.req.execution.id);
      const eventsBeforeStart = await client.executionEvent.count({
        where: { executionId: fixStart.req.execution.id },
      });

      const staleStartErr = await nodeRepo
        .startNodeAttempt(workerA, {
          executionId: fixStart.req.execution.id,
          expectedExecutionLeaseToken: fixStart.tokenA,
          nodeId: 'tx-1',
        })
        .catch((e: unknown) => e);
      expect(staleStartErr).toBeInstanceOf(NodeExecutionConflictError);
      expect((staleStartErr as NodeExecutionConflictError).reason).toBe('LEASE_CONFLICT');
      expect(
        await client.nodeExecution.findUnique({
          where: {
            executionId_nodeId: { executionId: fixStart.req.execution.id, nodeId: 'tx-1' },
          },
        }),
      ).toBeNull();
      expect(
        await client.executionEvent.count({ where: { executionId: fixStart.req.execution.id } }),
      ).toBe(eventsBeforeStart);

      // Missing token rejected at runtime too
      await expect(
        nodeRepo.startNodeAttempt(workerB, {
          executionId: fixStart.req.execution.id,
          expectedExecutionLeaseToken: undefined as unknown as string,
          nodeId: 'tx-1',
        }),
      ).rejects.toThrow(ValidationFailedError);

      // Worker B legitimate start succeeds
      const bStart = await nodeRepo.startNodeAttempt(workerB, {
        executionId: fixStart.req.execution.id,
        expectedExecutionLeaseToken: tokenBStart,
        nodeId: 'tx-1',
      });
      expect(bStart.nodeExecution.status).toBe(NodeExecutionStatus.RUNNING);

      // Fixture 2: Stale Worker A attempts completeNodeAttempt & failNodeAttempt on RUNNING node 'input-1' at attempt 1
      const fixRun = await createReclaimedExecution('run');
      await nodeRepo.startNodeAttempt(workerA, {
        executionId: fixRun.req.execution.id,
        expectedExecutionLeaseToken: fixRun.tokenA,
        nodeId: 'input-1',
      });
      const tokenBRun = await expireAndReclaim(fixRun.req.execution.id);
      const eventsBeforeRun = await client.executionEvent.count({
        where: { executionId: fixRun.req.execution.id },
      });

      const staleCompleteErr = await nodeRepo
        .completeNodeAttempt(workerA, {
          executionId: fixRun.req.execution.id,
          expectedExecutionLeaseToken: fixRun.tokenA,
          nodeId: 'input-1',
          expectedAttempt: 1,
          output: { spoofed: true },
        })
        .catch((e: unknown) => e);
      expect(staleCompleteErr).toBeInstanceOf(NodeExecutionConflictError);
      expect((staleCompleteErr as NodeExecutionConflictError).reason).toBe('LEASE_CONFLICT');

      const staleFailErr = await nodeRepo
        .failNodeAttempt(workerA, {
          executionId: fixRun.req.execution.id,
          expectedExecutionLeaseToken: fixRun.tokenA,
          nodeId: 'input-1',
          expectedAttempt: 1,
          error: 'stale failure',
        })
        .catch((e: unknown) => e);
      expect(staleFailErr).toBeInstanceOf(NodeExecutionConflictError);
      expect((staleFailErr as NodeExecutionConflictError).reason).toBe('LEASE_CONFLICT');

      // Stale terminal transitions also rejected while Worker B holds lease B
      const staleExecComplete = await lifecycleRepo
        .completeExecution(workerA, {
          executionId: fixRun.req.execution.id,
          expectedLeaseToken: fixRun.tokenA,
          output: { spoofed: true },
        })
        .catch((e: unknown) => e);
      expect(staleExecComplete).toBeInstanceOf(ExecutionTransitionConflictError);
      expect((staleExecComplete as ExecutionTransitionConflictError).reason).toBe('LEASE_CONFLICT');

      const staleExecFail = await lifecycleRepo
        .failExecution(workerA, {
          executionId: fixRun.req.execution.id,
          expectedLeaseToken: fixRun.tokenA,
          error: 'spoofed fail',
        })
        .catch((e: unknown) => e);
      expect(staleExecFail).toBeInstanceOf(ExecutionTransitionConflictError);
      expect((staleExecFail as ExecutionTransitionConflictError).reason).toBe('LEASE_CONFLICT');

      const inputAfterStale = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        fixRun.req.execution.id,
        'input-1',
      );
      expect(inputAfterStale.status).toBe(NodeExecutionStatus.RUNNING);
      expect(inputAfterStale.attempt).toBe(1);
      expect(inputAfterStale.output).toBeNull();
      expect(inputAfterStale.error).toBeNull();
      expect(
        await client.executionEvent.count({ where: { executionId: fixRun.req.execution.id } }),
      ).toBe(eventsBeforeRun);

      // Worker B's lease remains current and Worker B completes input-1 & execution cleanly
      const execRow = await client.execution.findUniqueOrThrow({
        where: { id: fixRun.req.execution.id },
      });
      expect(execRow.leaseOwner).toBe(workerB.workerId);
      expect(execRow.leaseToken).toBe(tokenBRun);
      expect(execRow.status).toBe(ExecutionStatus.RUNNING);

      const bComplete = await nodeRepo.completeNodeAttempt(workerB, {
        executionId: fixRun.req.execution.id,
        expectedExecutionLeaseToken: tokenBRun,
        nodeId: 'input-1',
        expectedAttempt: 1,
        output: { valid: true },
      });
      expect(bComplete.nodeExecution.status).toBe(NodeExecutionStatus.COMPLETED);

      // Fixture 3: Stale Worker A attempts beginNextNodeAttempt on FAILED node 'input-1' after Worker B reclaimed
      const fixRetry = await createReclaimedExecution('retry');
      await nodeRepo.startNodeAttempt(workerA, {
        executionId: fixRetry.req.execution.id,
        expectedExecutionLeaseToken: fixRetry.tokenA,
        nodeId: 'input-1',
      });
      await nodeRepo.failNodeAttempt(workerA, {
        executionId: fixRetry.req.execution.id,
        expectedExecutionLeaseToken: fixRetry.tokenA,
        nodeId: 'input-1',
        expectedAttempt: 1,
        error: 'first attempt failed',
      });
      const tokenBRetry = await expireAndReclaim(fixRetry.req.execution.id);
      const eventsBeforeRetry = await client.executionEvent.count({
        where: { executionId: fixRetry.req.execution.id },
      });

      const staleRetryErr = await nodeRepo
        .beginNextNodeAttempt(workerA, {
          executionId: fixRetry.req.execution.id,
          expectedExecutionLeaseToken: fixRetry.tokenA,
          nodeId: 'input-1',
          expectedFailedAttempt: 1,
        })
        .catch((e: unknown) => e);
      expect(staleRetryErr).toBeInstanceOf(NodeExecutionConflictError);
      expect((staleRetryErr as NodeExecutionConflictError).reason).toBe('LEASE_CONFLICT');
      const retryCheckpointAfterStale = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        fixRetry.req.execution.id,
        'input-1',
      );
      expect(retryCheckpointAfterStale.status).toBe(NodeExecutionStatus.FAILED);
      expect(retryCheckpointAfterStale.attempt).toBe(1);
      expect(
        await client.executionEvent.count({ where: { executionId: fixRetry.req.execution.id } }),
      ).toBe(eventsBeforeRetry);

      const bRetry = await nodeRepo.beginNextNodeAttempt(workerB, {
        executionId: fixRetry.req.execution.id,
        expectedExecutionLeaseToken: tokenBRetry,
        nodeId: 'input-1',
        expectedFailedAttempt: 1,
      });
      expect(bRetry.nodeExecution.status).toBe(NodeExecutionStatus.RUNNING);
      expect(bRetry.nodeExecution.attempt).toBe(2);
    });
  });
});
