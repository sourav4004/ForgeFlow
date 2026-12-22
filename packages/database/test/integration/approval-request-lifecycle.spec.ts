import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApproverRole, WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  ApprovalConflictError,
  ApprovalRepository,
  ApprovalStatus,
  assertTestDatabaseUrl,
  computeExecutionRequestFingerprint,
  createPrismaClient,
  deriveNamespacedOutboxIdempotencyKey,
  EXECUTION_AGGREGATE_TYPE,
  ExecutionEventRepository,
  ExecutionLifecycleRepository,
  ExecutionRepository,
  ExecutionStatus,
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

function createPublishReadyApprovalGraph(
  outputLiteral: string,
  roles: readonly ApproverRole[] = ['OWNER', 'ADMIN'],
  approvalNodeId = 'appr-1',
  extraApprovalNodeIds: readonly string[] = [],
): WorkflowGraph {
  const approvalNodes = [approvalNodeId, ...extraApprovalNodeIds].map((id, idx) => ({
    id,
    type: 'APPROVAL' as const,
    position: { x: 160 + idx * 120, y: 0 },
    config: {
      title: `Gate ${id} (${outputLiteral})`,
      description: `Authorize ${outputLiteral}`,
      policy: { roles: [...roles] },
      timeoutMinutes: 120,
      timeoutAction: 'EXPIRE' as const,
    },
  }));

  const chainIds = ['input-1', ...approvalNodes.map((n) => n.id), 'output-1'];
  const edges = chainIds.slice(0, -1).map((sourceId, idx) => ({
    id: `edge-${idx + 1}`,
    source: sourceId,
    target: chainIds[idx + 1]!,
  }));

  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [{ name: 'prUrl', type: 'string', required: true }],
        },
      },
      ...approvalNodes,
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 450, y: 0 },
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

describe('ApprovalRequest Lifecycle, Authorization, Concurrency & History (Live PostgreSQL 17)', () => {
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
  let approvalRepo: ApprovalRepository;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let userOwnerAId: string;
  let userAdminAId: string;
  let userMemberAId: string;
  let userOwnerBId: string;
  let userUnrelatedId: string;

  let workspaceAId: string;
  let workspaceBId: string;

  let workflowAId: string;
  let versionA1Id: string;
  let versionA2OwnerOnlyId: string;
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

  async function createStartedApprovalExecution(
    tag: string,
    nodeId = 'appr-1',
    versionId: string = versionA1Id,
  ) {
    const req = await insertLegacyExecutionWithOutbox({
      actorUserId: userOwnerAId,
      workspaceId: workspaceAId,
      workflowId: workflowAId,
      workflowVersionId: versionId,
      input: { prUrl: `https://github.com/flowforge/repo/pull/${tag}` },
      idempotencyKey: `c4c-${tag}-${runSuffix}`,
    });
    createdOutboxIds.add(req.outboxEventId);

    const execRuntime = { workerId: 'c4c-exec-worker' };
    const startedExec = await lifecycleRepo.startExecution(execRuntime, {
      executionId: req.execution.id,
    });
    const leaseToken = startedExec.leaseToken!;

    const startedNode = await nodeRepo.startNodeAttempt(execRuntime, {
      executionId: req.execution.id,
      expectedExecutionLeaseToken: leaseToken,
      nodeId,
    });

    return { req, startedNode, execRuntime, leaseToken };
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
    approvalRepo = new ApprovalRepository(client);

    const ownerA = await client.user.create({
      data: { email: `appr-owner-a-${runSuffix}@test.flowforge.internal`, name: 'Appr Owner A' },
    });
    const adminA = await client.user.create({
      data: { email: `appr-admin-a-${runSuffix}@test.flowforge.internal`, name: 'Appr Admin A' },
    });
    const memberA = await client.user.create({
      data: { email: `appr-member-a-${runSuffix}@test.flowforge.internal`, name: 'Appr Member A' },
    });
    const ownerB = await client.user.create({
      data: { email: `appr-owner-b-${runSuffix}@test.flowforge.internal`, name: 'Appr Owner B' },
    });
    const unrelated = await client.user.create({
      data: {
        email: `appr-unrelated-${runSuffix}@test.flowforge.internal`,
        name: 'Appr Unrelated',
      },
    });
    for (const u of [ownerA, adminA, memberA, ownerB, unrelated]) {
      createdUserIds.add(u.id);
    }
    userOwnerAId = ownerA.id;
    userAdminAId = adminA.id;
    userMemberAId = memberA.id;
    userOwnerBId = ownerB.id;
    userUnrelatedId = unrelated.id;

    const wsA = await client.workspace.create({
      data: { name: `Appr WS A ${runSuffix}`, slug: `appr-ws-a-${runSuffix}` },
    });
    const wsB = await client.workspace.create({
      data: { name: `Appr WS B ${runSuffix}`, slug: `appr-ws-b-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsA.id);
    createdWorkspaceIds.add(wsB.id);
    workspaceAId = wsA.id;
    workspaceBId = wsB.id;

    await client.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: userOwnerAId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceAId, userId: userAdminAId, role: WorkspaceRole.ADMIN },
        { workspaceId: workspaceAId, userId: userMemberAId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceBId, userId: userOwnerBId, role: WorkspaceRole.OWNER },
      ],
    });

    // Workflow A v1: appr-1 permits ['OWNER', 'ADMIN', 'MEMBER'] at node level (MEMBER must still be denied by workspace policy)
    const wfA = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      {
        name: `Appr WF A ${runSuffix}`,
        draftGraph: createPublishReadyApprovalGraph('v1', ['OWNER', 'ADMIN', 'MEMBER'], 'appr-1'),
      },
    );
    createdWorkflowIds.add(wfA.id);
    workflowAId = wfA.id;

    const pubA1 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA1Id = pubA1.workflowVersionId;

    // Workflow A v2: appr-1 is OWNER-only, plus appr-v2-only
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
      {
        draftGraph: createPublishReadyApprovalGraph('v2-owner-only', ['OWNER'], 'appr-1', [
          'appr-v2-only',
        ]),
      },
    );
    const pubA2 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA2OwnerOnlyId = pubA2.workflowVersionId;

    // Mutable draft adds appr-draft-only (unpublished; must NEVER authorize approval requests)
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
      {
        draftGraph: createPublishReadyApprovalGraph('draft', ['OWNER'], 'appr-1', [
          'appr-v2-only',
          'appr-draft-only',
        ]),
      },
    );

    const wfB = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      {
        name: `Appr WF B ${runSuffix}`,
        draftGraph: createPublishReadyApprovalGraph('ws-b', ['OWNER'], 'appr-1'),
      },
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
      if (client) {
        await client.$disconnect();
      }
    }
  });

  describe('A. Request Creation, Published Graph & Attempt Identity', () => {
    it('creates ApprovalRequest from published APPROVAL node, enforces idempotency/conflicts, and rejects non-published/invalid states', async () => {
      const runtime = { workerId: 'worker-create-test' };
      const { req, startedNode, execRuntime, leaseToken } =
        await createStartedApprovalExecution('create-a');

      // 1-3. Valid creation writes ApprovalRequest + APPROVAL_REQUESTED event
      const created = await approvalRepo.createApprovalRequest(runtime, {
        executionId: req.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        prompt: 'Publish review comment to GitHub PR?',
      });
      expect(created.outcome).toBe('created');
      expect(created.approvalRequest.executionId).toBe(req.execution.id);
      expect(created.approvalRequest.nodeExecutionId).toBe(startedNode.nodeExecution.id);
      expect(created.approvalRequest.nodeId).toBe('appr-1');
      expect(created.approvalRequest.nodeAttempt).toBe(1);
      expect(created.approvalRequest.status).toBe(ApprovalStatus.PENDING);
      expect(created.approvalRequest.expiresAt).toBeInstanceOf(Date);
      expect(created.event?.type).toBe('APPROVAL_REQUESTED');
      expect(created.event?.sequence).toBe(3);

      // 4a. Identical retry reuses existing PENDING request without inserting extra audit event
      const reused = await approvalRepo.createApprovalRequest(runtime, {
        executionId: req.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        prompt: 'Publish review comment to GitHub PR?',
      });
      expect(reused.outcome).toBe('reused_existing');
      expect(reused.approvalRequest.id).toBe(created.approvalRequest.id);
      expect(reused.event).toBeNull();
      expect(await client.approvalRequest.count({ where: { executionId: req.execution.id } })).toBe(
        1,
      );
      expect(
        await client.executionEvent.count({
          where: { executionId: req.execution.id, type: 'APPROVAL_REQUESTED' },
        }),
      ).toBe(1);

      // 4b. Conflicting prompt for same attempt is rejected
      const conflictErr = await approvalRepo
        .createApprovalRequest(runtime, {
          executionId: req.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 1,
          prompt: 'Different conflicting prompt',
        })
        .catch((e: unknown) => e);
      expect(conflictErr).toBeInstanceOf(ApprovalConflictError);
      expect((conflictErr as ApprovalConflictError).reason).toBe('DUPLICATE_REQUEST_CONFLICT');

      // 10. Wrong expectedAttempt rejected
      const wrongAttemptErr = await approvalRepo
        .createApprovalRequest(runtime, {
          executionId: req.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 2,
        })
        .catch((e: unknown) => e);
      expect(wrongAttemptErr).toBeInstanceOf(ApprovalConflictError);
      expect((wrongAttemptErr as ApprovalConflictError).reason).toBe('OBSOLETE_ATTEMPT');

      // 6-8. Nonexistent, v2-only, draft-only, and non-APPROVAL nodes are rejected
      for (const badMissing of ['missing-node', 'appr-v2-only', 'appr-draft-only']) {
        await expect(
          approvalRepo.createApprovalRequest(runtime, {
            executionId: req.execution.id,
            nodeId: badMissing,
            expectedAttempt: 1,
          }),
        ).rejects.toThrow(ResourceNotFoundError);
      }

      const nonApprovalErr = await approvalRepo
        .createApprovalRequest(runtime, {
          executionId: req.execution.id,
          nodeId: 'input-1',
          expectedAttempt: 1,
        })
        .catch((e: unknown) => e);
      expect(nonApprovalErr).toBeInstanceOf(ApprovalConflictError);
      expect((nonApprovalErr as ApprovalConflictError).reason).toBe('UNSUPPORTED_APPROVAL_GATE');

      // 9. PENDING parent execution and terminal/failed NodeExecution are rejected
      const pendingReq = await insertLegacyExecutionWithOutbox({
        actorUserId: userOwnerAId,
        workspaceId: workspaceAId,
        workflowId: workflowAId,
        workflowVersionId: versionA1Id,
        input: { prUrl: 'pending' },
        idempotencyKey: `c4c-pending-${runSuffix}`,
      });
      createdOutboxIds.add(pendingReq.outboxEventId);
      const pendingParentErr = await approvalRepo
        .createApprovalRequest(runtime, {
          executionId: pendingReq.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 1,
        })
        .catch((e: unknown) => e);
      expect(pendingParentErr).toBeInstanceOf(ApprovalConflictError);
      expect((pendingParentErr as ApprovalConflictError).reason).toBe('EXECUTION_NOT_RUNNING');

      // Fail node attempt 1 -> approval creation on FAILED node rejected (NODE_NOT_RUNNING)
      await nodeRepo.failNodeAttempt(execRuntime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        error: 'transient failure',
      });
      const failedNodeErr = await approvalRepo
        .createApprovalRequest(runtime, {
          executionId: req.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 1,
        })
        .catch((e: unknown) => e);
      expect(failedNodeErr).toBeInstanceOf(ApprovalConflictError);
      expect((failedNodeErr as ApprovalConflictError).reason).toBe('NODE_NOT_RUNNING');

      // Begin attempt 2 while attempt 1's ApprovalRequest is still PENDING -> blocked as DUPLICATE_PENDING_REQUEST
      await nodeRepo.beginNextNodeAttempt(execRuntime, {
        executionId: req.execution.id,
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'appr-1',
        expectedFailedAttempt: 1,
      });
      const pendingOtherAttemptErr = await approvalRepo
        .createApprovalRequest(runtime, {
          executionId: req.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 2,
        })
        .catch((e: unknown) => e);
      expect(pendingOtherAttemptErr).toBeInstanceOf(ApprovalConflictError);
      expect((pendingOtherAttemptErr as ApprovalConflictError).reason).toBe(
        'DUPLICATE_PENDING_REQUEST',
      );
    });

    it('enforces 5-client concurrent creation safety (idempotent reuse vs conflicting prompt)', async () => {
      const { req } = await createStartedApprovalExecution('create-race');

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new ApprovalRepository(c);
        }),
      );

      // 5 identical concurrent creation calls -> 1 created + 4 reused_existing
      const settled = await Promise.all(
        repos.map((r, idx) =>
          r.createApprovalRequest(
            { workerId: `creator-${idx}` },
            {
              executionId: req.execution.id,
              nodeId: 'appr-1',
              expectedAttempt: 1,
              prompt: 'Concurrent identical approval gate',
            },
          ),
        ),
      );
      expect(settled.filter((s) => s.outcome === 'created')).toHaveLength(1);
      expect(settled.filter((s) => s.outcome === 'reused_existing')).toHaveLength(4);
      expect(new Set(settled.map((s) => s.approvalRequest.id)).size).toBe(1);
      expect(await client.approvalRequest.count({ where: { executionId: req.execution.id } })).toBe(
        1,
      );
      expect(
        await client.executionEvent.count({
          where: { executionId: req.execution.id, type: 'APPROVAL_REQUESTED' },
        }),
      ).toBe(1);

      // 5 competing creation calls with differing prompts on a second execution -> 1 created + 4 DUPLICATE_REQUEST_CONFLICT
      const { req: conflictReq } = await createStartedApprovalExecution('create-race-conflict');
      const conflictSettled = await Promise.allSettled(
        repos.map((r, idx) =>
          r.createApprovalRequest(
            { workerId: `creator-conflict-${idx}` },
            {
              executionId: conflictReq.execution.id,
              nodeId: 'appr-1',
              expectedAttempt: 1,
              prompt: `Conflicting prompt #${idx}`,
            },
          ),
        ),
      );
      expect(conflictSettled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      expect(conflictSettled.filter((s) => s.status === 'rejected')).toHaveLength(4);
      for (const rejected of conflictSettled.filter(
        (s): s is PromiseRejectedResult => s.status === 'rejected',
      )) {
        expect(rejected.reason).toBeInstanceOf(ApprovalConflictError);
        expect((rejected.reason as ApprovalConflictError).reason).toBe(
          'DUPLICATE_REQUEST_CONFLICT',
        );
      }
      expect(
        await client.approvalRequest.count({ where: { executionId: conflictReq.execution.id } }),
      ).toBe(1);
    });
  });

  describe('B & C. Authorization, Assignments, Terminal States, Expiration & Obsolete Attempts', () => {
    it('enforces role policy, gate policy, assignment restrictions, member revocation, and trusted actor provenance', async () => {
      const runtime = { workerId: 'worker-auth' };

      // 1. Assigned to userAdminA on v1: MEMBER, nonmember, and even OWNER are denied; ADMIN succeeds
      const { req } = await createStartedApprovalExecution('auth-assign');
      const created = await approvalRepo.createApprovalRequest(runtime, {
        executionId: req.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        assignedToUserId: userAdminAId,
      });

      await expect(
        approvalRepo.approveRequest(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id },
        ),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        approvalRepo.approveRequest(
          { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id },
        ),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        approvalRepo.approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id },
        ),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        approvalRepo.approveRequest(
          { actorUserId: userOwnerBId, workspaceId: workspaceBId },
          { approvalRequestId: created.approvalRequest.id },
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      // Zero audit events emitted by failed authorization attempts
      expect(
        await client.executionEvent.count({
          where: {
            executionId: req.execution.id,
            type: { in: ['APPROVAL_APPROVED', 'APPROVAL_REJECTED'] },
          },
        }),
      ).toBe(0);

      // Extra forged actionedByUserId property cannot override actorUserId
      const spoofedInput = {
        approvalRequestId: created.approvalRequest.id,
        reason: 'Verified Bearer tok_abc and checks passed',
        actionedByUserId: userOwnerBId,
      } as unknown as { approvalRequestId: string; reason: string };
      const approved = await approvalRepo.approveRequest(
        { actorUserId: userAdminAId, workspaceId: workspaceAId },
        spoofedInput,
      );
      expect(approved.approvalRequest.status).toBe(ApprovalStatus.APPROVED);
      expect(approved.approvalRequest.actionedByUserId).toBe(userAdminAId);
      expect(
        String((approved.approvalRequest.actionPayload as Record<string, unknown>).reason),
      ).not.toContain('tok_abc');

      // 2. Assigning to MEMBER or foreign user fails creation
      const { req: badAssignReq } = await createStartedApprovalExecution('auth-bad-assign');
      await expect(
        approvalRepo.createApprovalRequest(runtime, {
          executionId: badAssignReq.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 1,
          assignedToUserId: userMemberAId,
        }),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        approvalRepo.createApprovalRequest(runtime, {
          executionId: badAssignReq.execution.id,
          nodeId: 'appr-1',
          expectedAttempt: 1,
          assignedToUserId: userOwnerBId,
        }),
      ).rejects.toThrow(ValidationFailedError);

      // 3. OWNER-only gate denies ADMIN and revoked membership denies subsequent decisions
      const { req: ownerOnlyReq } = await createStartedApprovalExecution(
        'auth-owner-only',
        'appr-1',
        versionA2OwnerOnlyId,
      );
      const ownerOnlyAppr = await approvalRepo.createApprovalRequest(runtime, {
        executionId: ownerOnlyReq.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });
      await expect(
        approvalRepo.rejectRequest(
          { actorUserId: userAdminAId, workspaceId: workspaceAId },
          { approvalRequestId: ownerOnlyAppr.approvalRequest.id, reason: 'admin blocked' },
        ),
      ).rejects.toThrow(AccessDeniedError);

      // Ephemeral user added as OWNER then removed -> revoked user is denied immediately
      const tempUser = await client.user.create({
        data: { email: `appr-temp-${runSuffix}@test.flowforge.internal`, name: 'Temp Owner' },
      });
      createdUserIds.add(tempUser.id);
      await client.workspaceMember.create({
        data: { workspaceId: workspaceAId, userId: tempUser.id, role: WorkspaceRole.OWNER },
      });
      await client.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId: workspaceAId, userId: tempUser.id } },
      });
      await expect(
        approvalRepo.approveRequest(
          { actorUserId: tempUser.id, workspaceId: workspaceAId },
          { approvalRequestId: ownerOnlyAppr.approvalRequest.id },
        ),
      ).rejects.toThrow(AccessDeniedError);

      // Original workflow creator who is workspace OWNER CAN resolve when not assigned elsewhere
      const rejected = await approvalRepo.rejectRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          approvalRequestId: ownerOnlyAppr.approvalRequest.id,
          reason: 'Needs test updates',
          metadata: { prNumber: 77 },
        },
      );
      expect(rejected.approvalRequest.status).toBe(ApprovalStatus.REJECTED);
      expect(rejected.approvalRequest.actionedByUserId).toBe(userOwnerAId);
    });

    it('enforces terminal immutability, DB-clock expiration rejection, and obsolete-attempt rejection', async () => {
      const runtime = { workerId: 'worker-terminal' };
      const { req } = await createStartedApprovalExecution('terminal-rules');
      const reqCreated = await approvalRepo.createApprovalRequest(runtime, {
        executionId: req.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });

      const approved = await approvalRepo.approveRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { approvalRequestId: reqCreated.approvalRequest.id, reason: 'Ship' },
      );

      // Approved request cannot transition to REJECTED or duplicate APPROVED
      const flipToRejectErr = await approvalRepo
        .rejectRequest(
          { actorUserId: userAdminAId, workspaceId: workspaceAId },
          { approvalRequestId: reqCreated.approvalRequest.id, reason: 'Too late' },
        )
        .catch((e: unknown) => e);
      expect(flipToRejectErr).toBeInstanceOf(ApprovalConflictError);
      expect((flipToRejectErr as ApprovalConflictError).reason).toBe('ALREADY_APPROVED');

      const dupApproveErr = await approvalRepo
        .approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: reqCreated.approvalRequest.id, reason: 'Ship' },
        )
        .catch((e: unknown) => e);
      expect(dupApproveErr).toBeInstanceOf(ApprovalConflictError);
      expect((dupApproveErr as ApprovalConflictError).reason).toBe('ALREADY_APPROVED');

      const currentAfter = await approvalRepo.getApprovalRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        reqCreated.approvalRequest.id,
      );
      expect(currentAfter.actionedByUserId).toBe(userOwnerAId);
      expect(currentAfter.actionedAt?.toISOString()).toBe(
        approved.approvalRequest.actionedAt?.toISOString(),
      );
      expect(
        await client.executionEvent.count({
          where: { executionId: req.execution.id, type: 'APPROVAL_APPROVED' },
        }),
      ).toBe(1);

      // Obsolete attempt: fail attempt 1 -> start attempt 2 -> stale decision on attempt 1 request rejected; attempt 2 creates distinct ApprovalRequest
      const {
        req: retryReq,
        execRuntime: retryRuntime,
        leaseToken: retryLeaseToken,
      } = await createStartedApprovalExecution('obsolete-attempt');
      const appr1 = await approvalRepo.createApprovalRequest(runtime, {
        executionId: retryReq.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });
      await nodeRepo.failNodeAttempt(retryRuntime, {
        executionId: retryReq.execution.id,
        expectedExecutionLeaseToken: retryLeaseToken,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        error: 'worker lost connection',
      });
      await nodeRepo.beginNextNodeAttempt(retryRuntime, {
        executionId: retryReq.execution.id,
        expectedExecutionLeaseToken: retryLeaseToken,
        nodeId: 'appr-1',
        expectedFailedAttempt: 1,
      });

      const obsoleteErr = await approvalRepo
        .approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: appr1.approvalRequest.id },
        )
        .catch((e: unknown) => e);
      expect(obsoleteErr).toBeInstanceOf(ApprovalConflictError);
      expect((obsoleteErr as ApprovalConflictError).reason).toBe('OBSOLETE_ATTEMPT');

      // Mark obsolete attempt 1 ApprovalRequest EXPIRED cleanly in setup then verify attempt 2 creates separate ApprovalRequest(nodeAttempt: 2)
      await client.approvalRequest.update({
        where: { id: appr1.approvalRequest.id },
        data: { status: ApprovalStatus.EXPIRED },
      });
      const appr2 = await approvalRepo.createApprovalRequest(runtime, {
        executionId: retryReq.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 2,
      });
      expect(appr2.approvalRequest.id).not.toBe(appr1.approvalRequest.id);
      expect(appr2.approvalRequest.nodeAttempt).toBe(2);

      // Expired PENDING request (expiresAt in past relative to PostgreSQL NOW()) cannot be approved
      await client.approvalRequest.update({
        where: { id: appr2.approvalRequest.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const expiredErr = await approvalRepo
        .approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: appr2.approvalRequest.id },
        )
        .catch((e: unknown) => e);
      expect(expiredErr).toBeInstanceOf(ApprovalConflictError);
      expect((expiredErr as ApprovalConflictError).reason).toBe('APPROVAL_EXPIRED');
    });
  });

  describe('D & E. Multi-Client Concurrency & Transaction Rollback', () => {
    it('ensures 5 concurrent mixed APPROVE/REJECT decisions yield 1 winner, zero overwrites, and monotonic C4A/C4B/C4C history', async () => {
      const runtime = { workerId: 'worker-race' };
      const { req } = await createStartedApprovalExecution('decision-race');
      const created = await approvalRepo.createApprovalRequest(runtime, {
        executionId: req.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return { client: c, repo: new ApprovalRepository(c) };
        }),
      );

      // 5 concurrent mixed decisions (3 approve, 2 reject)
      const raceSettled = await Promise.allSettled([
        repos[0]!.repo.approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id, reason: 'win-approve-0' },
        ),
        repos[1]!.repo.rejectRequest(
          { actorUserId: userAdminAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id, reason: 'win-reject-1' },
        ),
        repos[2]!.repo.approveRequest(
          { actorUserId: userAdminAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id, reason: 'win-approve-2' },
        ),
        repos[3]!.repo.rejectRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id, reason: 'win-reject-3' },
        ),
        repos[4]!.repo.approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: created.approvalRequest.id, reason: 'win-approve-4' },
        ),
      ]);

      const winners = raceSettled.filter(
        (
          s,
        ): s is PromiseFulfilledResult<Awaited<ReturnType<ApprovalRepository['approveRequest']>>> =>
          s.status === 'fulfilled',
      );
      const losers = raceSettled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(4);
      for (const loser of losers) {
        expect(loser.reason).toBeInstanceOf(ApprovalConflictError);
      }

      const winner = winners[0]!.value;
      const persisted = await approvalRepo.getApprovalRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        created.approvalRequest.id,
      );
      expect(persisted.status).toBe(winner.approvalRequest.status);
      expect(persisted.actionedByUserId).toBe(winner.approvalRequest.actionedByUserId);
      expect(persisted.actionedAt?.toISOString()).toBe(
        winner.approvalRequest.actionedAt?.toISOString(),
      );
      expect(persisted.actionPayload).toEqual(winner.approvalRequest.actionPayload);

      const eventsAfterDecisionRace = await client.executionEvent.findMany({
        where: { executionId: req.execution.id },
        orderBy: { sequence: 'asc' },
      });
      expect(eventsAfterDecisionRace.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
      expect(eventsAfterDecisionRace[3]?.id).toBe(winner.event.id);

      // Concurrent C4A + C4B + C4C writers on a single Execution preserve sequence ordering
      const {
        req: sharedReq,
        execRuntime: sharedRuntime,
        leaseToken: sharedLeaseToken,
      } = await createStartedApprovalExecution('c4a-c4b-c4c-race');
      const sharedAppr = await approvalRepo.createApprovalRequest(runtime, {
        executionId: sharedReq.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });

      const nodeConcurrentRepo = new NodeExecutionRepository(repos[0]!.client);
      const lifecycleConcurrentRepo = new ExecutionLifecycleRepository(repos[1]!.client);
      const [c4cRes, c4bRes, c4aRes] = await Promise.allSettled([
        repos[2]!.repo.approveRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { approvalRequestId: sharedAppr.approvalRequest.id, reason: 'concurrent approve' },
        ),
        nodeConcurrentRepo.startNodeAttempt(sharedRuntime, {
          executionId: sharedReq.execution.id,
          expectedExecutionLeaseToken: sharedLeaseToken,
          nodeId: 'input-1',
        }),
        lifecycleConcurrentRepo.completeExecution(sharedRuntime, {
          executionId: sharedReq.execution.id,
          expectedLeaseToken: sharedLeaseToken,
          output: { concurrent: true },
        }),
      ]);
      expect(c4aRes.status).toBe('fulfilled');

      const sharedEvents = await client.executionEvent.findMany({
        where: { executionId: sharedReq.execution.id },
        orderBy: { sequence: 'asc' },
      });
      const expectedSeqs = Array.from({ length: sharedEvents.length }, (_, i) => i + 1);
      expect(sharedEvents.map((e) => e.sequence)).toEqual(expectedSeqs);
      expect(sharedEvents[sharedEvents.length - 1]?.type).toBe('EXECUTION_COMPLETED');
      if (c4cRes.status === 'rejected') {
        expect(c4cRes.reason).toBeInstanceOf(ApprovalConflictError);
      }
      if (c4bRes.status === 'rejected') {
        expect(c4bRes.reason).toBeInstanceOf(NodeExecutionConflictError);
      }
    });

    it('rolls back ApprovalRequest creation and decision mutations when ExecutionEvent insertion fails', async () => {
      const runtime = { workerId: 'worker-rollback' };
      const { req, startedNode } = await createStartedApprovalExecution('rollback-appr');

      // 1. Rollback creation
      await expect(
        client.$transaction(async (tx) => {
          await tx.approvalRequest.create({
            data: {
              executionId: req.execution.id,
              nodeExecutionId: startedNode.nodeExecution.id,
              nodeAttempt: 1,
              status: ApprovalStatus.PENDING,
              prompt: 'Should roll back',
            },
          });
          await tx.executionEvent.create({
            data: {
              executionId: req.execution.id,
              type: 'APPROVAL_REQUESTED',
              payload: {},
              sequence: 1,
            },
          });
        }),
      ).rejects.toThrow();

      expect(await client.approvalRequest.count({ where: { executionId: req.execution.id } })).toBe(
        0,
      );

      // 2. Rollback decision
      const created = await approvalRepo.createApprovalRequest(runtime, {
        executionId: req.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });

      await expect(
        client.$transaction(async (tx) => {
          await tx.approvalRequest.update({
            where: { id: created.approvalRequest.id },
            data: {
              status: ApprovalStatus.APPROVED,
              actionedByUserId: userOwnerAId,
              actionPayload: { reason: 'rolled back' },
              actionedAt: new Date(),
            },
          });
          await tx.executionEvent.create({
            data: {
              executionId: req.execution.id,
              type: 'APPROVAL_APPROVED',
              payload: {},
              sequence: 1,
            },
          });
        }),
      ).rejects.toThrow();

      const intact = await approvalRepo.getApprovalRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        created.approvalRequest.id,
      );
      expect(intact.status).toBe(ApprovalStatus.PENDING);
      expect(intact.actionedByUserId).toBeNull();
      expect(intact.actionPayload).toBeNull();
      expect(intact.actionedAt).toBeNull();
      expect(await client.executionEvent.count({ where: { executionId: req.execution.id } })).toBe(
        3,
      );
    });
  });

  describe('F & G. Tenant-Safe Reads, Pagination & System Compatibility', () => {
    it('enforces approval:read, safe list projections, cross-tenant/cross-execution blocking, and C3A/C3B/C4A/C4B isolation', async () => {
      const runtime = { workerId: 'worker-reads' };
      const { req: reqA1 } = await createStartedApprovalExecution('reads-1');
      const { req: reqA2 } = await createStartedApprovalExecution('reads-2');

      const reqB = await insertLegacyExecutionWithOutbox({
        actorUserId: userOwnerBId,
        workspaceId: workspaceBId,
        workflowId: workflowBId,
        workflowVersionId: versionB1Id,
        input: { prUrl: 'https://github.com/org/repo/pull/999' },
        idempotencyKey: `c4c-reads-b-${runSuffix}`,
      });
      createdOutboxIds.add(reqB.outboxEventId);
      const startedB = await lifecycleRepo.startExecution(runtime, {
        executionId: reqB.execution.id,
      });
      await nodeRepo.startNodeAttempt(runtime, {
        executionId: reqB.execution.id,
        expectedExecutionLeaseToken: startedB.leaseToken!,
        nodeId: 'appr-1',
      });
      const apprB = await approvalRepo.createApprovalRequest(runtime, {
        executionId: reqB.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
      });

      const a1 = await approvalRepo.createApprovalRequest(runtime, {
        executionId: reqA1.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        assignedToUserId: userOwnerAId,
      });
      const a2 = await approvalRepo.createApprovalRequest(runtime, {
        executionId: reqA2.execution.id,
        nodeId: 'appr-1',
        expectedAttempt: 1,
        assignedToUserId: userAdminAId,
      });
      await approvalRepo.approveRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { approvalRequestId: a1.approvalRequest.id, reason: 'Approved read item 1' },
      );

      // MEMBER can list/read workspace A approvals, excluding actionPayload from summary list items
      const pendingPage = await approvalRepo.listApprovalRequests(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        { status: ApprovalStatus.PENDING, limit: 10 },
      );
      expect(pendingPage.items.some((i) => i.id === a2.approvalRequest.id)).toBe(true);
      expect(pendingPage.items.some((i) => i.id === a1.approvalRequest.id)).toBe(false);
      expect(pendingPage.items.some((i) => i.id === apprB.approvalRequest.id)).toBe(false);
      expect('actionPayload' in (pendingPage.items[0] ?? {})).toBe(false);

      const execPage = await approvalRepo.listExecutionApprovals(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA1.execution.id,
      );
      expect(execPage.items).toHaveLength(1);
      expect(execPage.items[0]?.id).toBe(a1.approvalRequest.id);

      const detail = await approvalRepo.getApprovalRequest(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        a1.approvalRequest.id,
      );
      expect(detail.actionPayload).toEqual({ reason: 'Approved read item 1' });

      // ExecutionEventRepository nodeId filter reads shared C4B + C4C audit trail in sequence order
      const nodeScopedEvents = await eventRepo.listExecutionEvents(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        reqA1.execution.id,
        { nodeId: 'appr-1' },
      );
      expect(nodeScopedEvents.items.map((e) => [e.sequence, e.type])).toEqual([
        [2, 'NODE_ATTEMPT_STARTED'],
        [3, 'APPROVAL_REQUESTED'],
        [4, 'APPROVAL_APPROVED'],
      ]);

      // Nonmember & cross-tenant isolation
      await expect(
        approvalRepo.getApprovalRequest(
          { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
          a1.approvalRequest.id,
        ),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        approvalRepo.getApprovalRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          apprB.approvalRequest.id,
        ),
      ).rejects.toThrow(ResourceNotFoundError);
      await expect(
        approvalRepo.listExecutionApprovals(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          reqA1.execution.id,
          { cursor: a2.approvalRequest.id },
        ),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        approvalRepo.listApprovalRequests(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { cursor: apprB.approvalRequest.id },
        ),
      ).rejects.toThrow(ValidationFailedError);

      // Compatibility: Execution and NodeExecution remain RUNNING (no auto-resumption), C3A idempotency, C3B outbox, WorkflowVersion immutable
      const execState = await lifecycleRepo.getExecutionLifecycleState(reqA1.execution.id);
      const nodeState = await nodeRepo.getNodeExecutionCheckpoint(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        reqA1.execution.id,
        'appr-1',
      );
      expect(execState?.status).toBe(ExecutionStatus.RUNNING);
      expect(nodeState.status).toBe(NodeExecutionStatus.RUNNING);

      const c3aReplay = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { prUrl: 'https://github.com/flowforge/repo/pull/reads-1' },
          idempotencyKey: `c4c-reads-1-${runSuffix}`,
        },
      );
      expect(c3aReplay.status).toBe('reused_existing');

      const outboxClaim = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'c4c-compat-worker',
        batchSize: 20,
      });
      for (const claimed of outboxClaim.claimed) {
        await outboxRepo.markOutboxDeliverySucceeded({
          eventId: claimed.id,
          leaseOwner: 'c4c-compat-worker',
          leaseToken: claimed.leaseToken,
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
        'appr-1',
        'output-1',
      ]);
    });
  });
});
