import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  assertTestDatabaseUrl,
  ConflictError,
  createPrismaClient,
  deriveNamespacedOutboxIdempotencyKey,
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  EXECUTION_REQUESTED_PAYLOAD_VERSION,
  ExecutionRepository,
  ExecutionStatus,
  getTestDatabaseUrl,
  OutboxStatus,
  ResourceNotFoundError,
  ValidationFailedError,
  verifyLiveTestDatabaseIdentity,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRole,
  type CreateExecutionRequestInput,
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

describe('Execution Persistence & Transactional Outbox (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let executionRepo: ExecutionRepository;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();

  let userOwnerAId: string;
  let userAdminAId: string;
  let userMemberAId: string;
  let userOwnerBId: string;
  let userUnrelatedId: string;

  let workspaceAId: string;
  let workspaceBId: string;

  let workflowAId: string;
  let versionA1Id: string;
  let versionA2Id: string;
  let workflowAOtherId: string;
  let versionAOtherId: string;
  let workflowBId: string;
  let versionB1Id: string;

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

    const ownerA = await client.user.create({
      data: { email: `exec-owner-a-${runSuffix}@test.flowforge.internal`, name: 'Exec Owner A' },
    });
    createdUserIds.add(ownerA.id);
    userOwnerAId = ownerA.id;

    const adminA = await client.user.create({
      data: { email: `exec-admin-a-${runSuffix}@test.flowforge.internal`, name: 'Exec Admin A' },
    });
    createdUserIds.add(adminA.id);
    userAdminAId = adminA.id;

    const memberA = await client.user.create({
      data: { email: `exec-member-a-${runSuffix}@test.flowforge.internal`, name: 'Exec Member A' },
    });
    createdUserIds.add(memberA.id);
    userMemberAId = memberA.id;

    const ownerB = await client.user.create({
      data: { email: `exec-owner-b-${runSuffix}@test.flowforge.internal`, name: 'Exec Owner B' },
    });
    createdUserIds.add(ownerB.id);
    userOwnerBId = ownerB.id;

    const unrelated = await client.user.create({
      data: {
        email: `exec-unrelated-${runSuffix}@test.flowforge.internal`,
        name: 'Exec Unrelated',
      },
    });
    createdUserIds.add(unrelated.id);
    userUnrelatedId = unrelated.id;

    const wsA = await client.workspace.create({
      data: { name: `Exec WS A ${runSuffix}`, slug: `exec-ws-a-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsA.id);
    workspaceAId = wsA.id;

    const wsB = await client.workspace.create({
      data: { name: `Exec WS B ${runSuffix}`, slug: `exec-ws-b-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsB.id);
    workspaceBId = wsB.id;

    await client.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: userOwnerAId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceAId, userId: userAdminAId, role: WorkspaceRole.ADMIN },
        { workspaceId: workspaceAId, userId: userMemberAId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceBId, userId: userOwnerBId, role: WorkspaceRole.OWNER },
      ],
    });

    const wfA = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      { name: `Exec WF A ${runSuffix}`, draftGraph: createPublishReadyGraph('a-v1') },
    );
    createdWorkflowIds.add(wfA.id);
    workflowAId = wfA.id;

    const pubA1 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA1Id = pubA1.workflowVersionId;

    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
      { draftGraph: createPublishReadyGraph('a-v2') },
    );
    const pubA2 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAId,
    );
    versionA2Id = pubA2.workflowVersionId;

    const wfAOther = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      { name: `Exec WF A Other ${runSuffix}`, draftGraph: createPublishReadyGraph('a-other') },
    );
    createdWorkflowIds.add(wfAOther.id);
    workflowAOtherId = wfAOther.id;

    const pubAOther = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerAId, workspaceId: workspaceAId },
      workflowAOtherId,
    );
    versionAOtherId = pubAOther.workflowVersionId;

    const wfB = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      { name: `Exec WF B ${runSuffix}`, draftGraph: createPublishReadyGraph('b-v1') },
    );
    createdWorkflowIds.add(wfB.id);
    workflowBId = wfB.id;

    const pubB1 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      workflowBId,
    );
    versionB1Id = pubB1.workflowVersionId;
  });

  afterAll(async () => {
    try {
      await Promise.all(extraClients.map((c) => c.$disconnect().catch(() => undefined)));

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

  describe('Authorization & Tenant Consistency', () => {
    it('allows OWNER and ADMIN to start executions while denying MEMBER and non-members', async () => {
      const memberRes = executionRepo.createExecutionRequest(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          idempotencyKey: `auth-member-${runSuffix}`,
        },
      );
      await expect(memberRes).rejects.toThrow(AccessDeniedError);

      const nonMemberRes = executionRepo.createExecutionRequest(
        { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          idempotencyKey: `auth-nonmember-${runSuffix}`,
        },
      );
      await expect(nonMemberRes).rejects.toThrow(AccessDeniedError);

      const ownerCreated = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { by: 'owner' },
          idempotencyKey: `auth-owner-${runSuffix}`,
        },
      );
      const adminCreated = await executionRepo.createExecutionRequest(
        { actorUserId: userAdminAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { by: 'admin' },
          idempotencyKey: `auth-admin-${runSuffix}`,
        },
      );

      expect(ownerCreated.status).toBe('created');
      expect(adminCreated.status).toBe('created');
      const ownerOutbox = await client.outboxEvent.findUnique({
        where: { id: ownerCreated.outboxEventId },
      });
      const adminOutbox = await client.outboxEvent.findUnique({
        where: { id: adminCreated.outboxEventId },
      });
      expect((ownerOutbox?.payload as Record<string, unknown>)?.requestedByUserId).toBe(
        userOwnerAId,
      );
      expect((adminOutbox?.payload as Record<string, unknown>)?.requestedByUserId).toBe(
        userAdminAId,
      );
    });

    it('rejects cross-workspace workflows, mismatched workflow/version pairs, and missing IDs without leaking or persisting rows', async () => {
      const beforeCount = await client.execution.count({
        where: { workspaceId: { in: [workspaceAId, workspaceBId] } },
      });

      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            workflowId: workflowBId,
            workflowVersionId: versionB1Id,
            idempotencyKey: `hier-1-${runSuffix}`,
          },
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionB1Id,
            idempotencyKey: `hier-2-${runSuffix}`,
          },
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionAOtherId,
            idempotencyKey: `hier-3-${runSuffix}`,
          },
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: 'nonexistent-ver-id',
            idempotencyKey: `hier-4-${runSuffix}`,
          },
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      const afterCount = await client.execution.count({
        where: { workspaceId: { in: [workspaceAId, workspaceBId] } },
      });
      expect(afterCount).toBe(beforeCount);
    });

    it('rejects missing or invalid idempotencyKey before creating Execution or OutboxEvent rows', async () => {
      const beforeExecCount = await client.execution.count({
        where: { workspaceId: workspaceAId },
      });
      const beforeOutboxCount = await client.outboxEvent.count({
        where: { aggregateType: EXECUTION_AGGREGATE_TYPE },
      });

      const invalidKeys: unknown[] = [
        undefined,
        null,
        '',
        '   ',
        'has whitespace',
        'k'.repeat(129),
      ];

      for (const badKey of invalidKeys) {
        const badPayload = {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { topic: 'bad-key' },
          ...(badKey !== undefined ? { idempotencyKey: badKey } : {}),
        } as unknown as CreateExecutionRequestInput;

        await expect(
          executionRepo.createExecutionRequest(
            { actorUserId: userOwnerAId, workspaceId: workspaceAId },
            badPayload,
          ),
        ).rejects.toThrow(ValidationFailedError);
      }

      const afterExecCount = await client.execution.count({
        where: { workspaceId: workspaceAId },
      });
      const afterOutboxCount = await client.outboxEvent.count({
        where: { aggregateType: EXECUTION_AGGREGATE_TYPE },
      });

      expect(afterExecCount).toBe(beforeExecCount);
      expect(afterOutboxCount).toBe(beforeOutboxCount);
    });
  });

  describe('Atomic Execution + Outbox Creation, Rollback & JSON Input Semantics', () => {
    it('atomically creates PENDING Execution and due EXECUTION_REQUESTED OutboxEvent in the same transaction', async () => {
      const key = `atomic-create-${runSuffix}`;
      const res = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          triggerType: 'MANUAL',
          input: { topic: 'quarterly-report', nested: { flag: true } },
          idempotencyKey: key,
        },
      );

      expect(res.status).toBe('created');
      expect(res.execution.status).toBe(ExecutionStatus.PENDING);
      expect(res.execution.startedAt).toBeNull();
      expect(res.execution.completedAt).toBeNull();
      expect(res.execution.triggerType).toBe('MANUAL');
      expect(res.execution.output).toBeNull();
      expect(res.execution.error).toBeNull();
      expect(res.execution.input).toEqual({ topic: 'quarterly-report', nested: { flag: true } });

      const outboxRow = await client.outboxEvent.findUnique({
        where: { id: res.outboxEventId },
      });

      expect(outboxRow).not.toBeNull();
      expect(outboxRow?.aggregateType).toBe(EXECUTION_AGGREGATE_TYPE);
      expect(outboxRow?.aggregateId).toBe(res.execution.id);
      expect(outboxRow?.eventType).toBe(EXECUTION_REQUESTED_EVENT_TYPE);
      expect(outboxRow?.status).toBe(OutboxStatus.PENDING);
      expect(outboxRow?.retryCount).toBe(0);
      expect(outboxRow?.idempotencyKey).toBe(
        deriveNamespacedOutboxIdempotencyKey(workspaceAId, key),
      );
      expect(outboxRow?.nextRetryAt).toEqual(res.execution.createdAt);

      const payload = outboxRow?.payload as Record<string, unknown>;
      expect(payload.schemaVersion).toBe(EXECUTION_REQUESTED_PAYLOAD_VERSION);
      expect(payload.executionId).toBe(res.execution.id);
      expect(payload.workspaceId).toBe(workspaceAId);
      expect(payload.workflowId).toBe(workflowAId);
      expect(payload.workflowVersionId).toBe(versionA1Id);
      expect(payload.triggerType).toBe('MANUAL');
      expect(payload.requestedByUserId).toBe(userOwnerAId);
      expect(typeof payload.requestFingerprint).toBe('string');
      expect('input' in payload).toBe(false);

      // Verify C3B due-polling query matches this outbox record directly via nextRetryAt <= now
      const dueMatch = await client.outboxEvent.findFirst({
        where: {
          id: res.outboxEventId,
          status: OutboxStatus.PENDING,
          nextRetryAt: { lte: new Date() },
        },
      });
      expect(dueMatch?.id).toBe(res.outboxEventId);
    });

    it('preserves SQL NULL (DbNull), JSON null (JsonNull), and empty object ({}) distinctly in PostgreSQL', async () => {
      const omitted = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          idempotencyKey: `json-omitted-${runSuffix}`,
        },
      );
      const explicitNull = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: null,
          idempotencyKey: `json-null-${runSuffix}`,
        },
      );
      const emptyObj = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: {},
          idempotencyKey: `json-empty-${runSuffix}`,
        },
      );

      expect(omitted.execution.input).toBeNull();
      expect(explicitNull.execution.input).toBeNull();
      expect(emptyObj.execution.input).toEqual({});

      const sqlTypes = await client.$queryRaw<
        Array<{ id: string; is_sql_null: boolean; json_type: string | null }>
      >`
        SELECT
          id,
          (input IS NULL) AS is_sql_null,
          jsonb_typeof(input) AS json_type
        FROM "Execution"
        WHERE id IN (${omitted.execution.id}, ${explicitNull.execution.id}, ${emptyObj.execution.id})
      `;

      const byId = new Map(sqlTypes.map((r) => [r.id, r]));
      expect(byId.get(omitted.execution.id)).toEqual({
        id: omitted.execution.id,
        is_sql_null: true,
        json_type: null,
      });
      expect(byId.get(explicitNull.execution.id)).toEqual({
        id: explicitNull.execution.id,
        is_sql_null: false,
        json_type: 'null',
      });
      expect(byId.get(emptyObj.execution.id)).toEqual({
        id: emptyObj.execution.id,
        is_sql_null: false,
        json_type: 'object',
      });
    });

    it('rolls back Execution insertion when a transaction step fails inside PostgreSQL', async () => {
      const sentinelExecutionId = randomUUID();
      await expect(
        client.$transaction(async (tx) => {
          await tx.execution.create({
            data: {
              id: sentinelExecutionId,
              workspaceId: workspaceAId,
              workflowId: workflowAId,
              workflowVersionId: versionA1Id,
              status: ExecutionStatus.PENDING,
              triggerType: 'MANUAL',
            },
          });
          throw new Error('simulated outbox failure after execution insert');
        }),
      ).rejects.toThrow('simulated outbox failure');

      const rolledBack = await client.execution.findUnique({ where: { id: sentinelExecutionId } });
      expect(rolledBack).toBeNull();
    });
  });

  describe('Idempotency Semantics & Cross-Workspace Key Isolation', () => {
    it('reuses existing execution for canonical equivalent payloads and rejects fingerprint mismatches', async () => {
      const key = `seq-idem-${runSuffix}`;

      const first = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { b: 2, a: { y: true, x: 'ok' } },
          idempotencyKey: key,
        },
      );
      expect(first.status).toBe('created');

      const retry = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          input: { a: { x: 'ok', y: true }, b: 2 },
          idempotencyKey: key,
        },
      );
      expect(retry.status).toBe('reused_existing');
      expect(retry.execution.id).toBe(first.execution.id);
      expect(retry.outboxEventId).toBe(first.outboxEventId);

      // Different input with same idempotencyKey -> ConflictError
      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionA1Id,
            input: { a: { x: 'changed', y: true }, b: 2 },
            idempotencyKey: key,
          },
        ),
      ).rejects.toThrow(ConflictError);

      // Different version with same idempotencyKey -> ConflictError
      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionA2Id,
            input: { b: 2, a: { y: true, x: 'ok' } },
            idempotencyKey: key,
          },
        ),
      ).rejects.toThrow(ConflictError);

      // Different actor in same workspace with same idempotencyKey -> ConflictError
      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userAdminAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionA1Id,
            input: { b: 2, a: { y: true, x: 'ok' } },
            idempotencyKey: key,
          },
        ),
      ).rejects.toThrow(ConflictError);

      // Unauthorized MEMBER or unrelated actor with owner's idempotencyKey -> AccessDeniedError (cannot replay)
      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionA1Id,
            input: { b: 2, a: { y: true, x: 'ok' } },
            idempotencyKey: key,
          },
        ),
      ).rejects.toThrow(AccessDeniedError);

      await expect(
        executionRepo.createExecutionRequest(
          { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
          {
            workflowId: workflowAId,
            workflowVersionId: versionA1Id,
            input: { b: 2, a: { y: true, x: 'ok' } },
            idempotencyKey: key,
          },
        ),
      ).rejects.toThrow(AccessDeniedError);
    });

    it('isolates identical client idempotency keys across different workspaces', async () => {
      const sharedClientKey = `shared-client-key-${runSuffix}`;

      const resA = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAId,
          workflowVersionId: versionA1Id,
          idempotencyKey: sharedClientKey,
        },
      );
      const resB = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerBId, workspaceId: workspaceBId },
        {
          workflowId: workflowBId,
          workflowVersionId: versionB1Id,
          idempotencyKey: sharedClientKey,
        },
      );

      expect(resA.status).toBe('created');
      expect(resB.status).toBe('created');
      expect(resA.execution.id).not.toBe(resB.execution.id);
      expect(resA.outboxEventId).not.toBe(resB.outboxEventId);

      const outboxA = await client.outboxEvent.findUnique({ where: { id: resA.outboxEventId } });
      const outboxB = await client.outboxEvent.findUnique({ where: { id: resB.outboxEventId } });
      expect(outboxA?.idempotencyKey).toBe(
        deriveNamespacedOutboxIdempotencyKey(workspaceAId, sharedClientKey),
      );
      expect(outboxB?.idempotencyKey).toBe(
        deriveNamespacedOutboxIdempotencyKey(workspaceBId, sharedClientKey),
      );
      expect(outboxA?.idempotencyKey).not.toBe(outboxB?.idempotencyKey);
    });
  });

  describe('Tenant-Safe Reads & Bounded Pagination', () => {
    it('allows MEMBER to read and list own-workspace executions while hiding cross-workspace records and cursors', async () => {
      const execA = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          workflowId: workflowAOtherId,
          workflowVersionId: versionAOtherId,
          input: { marker: 'read-a' },
          idempotencyKey: `read-exec-a-${runSuffix}`,
        },
      );
      const execB = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerBId, workspaceId: workspaceBId },
        {
          workflowId: workflowBId,
          workflowVersionId: versionB1Id,
          input: { marker: 'secret-b' },
          idempotencyKey: `read-exec-b-${runSuffix}`,
        },
      );

      const readOwn = await executionRepo.getExecutionById(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        execA.execution.id,
      );
      expect(readOwn.id).toBe(execA.execution.id);
      expect(readOwn.input).toEqual({ marker: 'read-a' });

      await expect(
        executionRepo.getExecutionById(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          execB.execution.id,
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        executionRepo.listExecutions(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          { cursor: execB.execution.id },
        ),
      ).rejects.toThrow(ValidationFailedError);

      const page1 = await executionRepo.listExecutions(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        { workflowId: workflowAId, limit: 2 },
      );
      expect(page1.items.length).toBeGreaterThan(0);
      expect(
        page1.items.every(
          (item) => item.workspaceId === workspaceAId && item.workflowId === workflowAId,
        ),
      ).toBe(true);
      expect(page1.items.every((item) => item.status === ExecutionStatus.PENDING)).toBe(true);

      if (page1.hasMore && page1.nextCursor) {
        const page2 = await executionRepo.listExecutions(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          { workflowId: workflowAId, limit: 2, cursor: page1.nextCursor },
        );
        const page1Ids = new Set(page1.items.map((item) => item.id));
        expect(page2.items.some((item) => page1Ids.has(item.id))).toBe(false);
      }

      const filteredOther = await executionRepo.listExecutions(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        { workflowVersionId: versionAOtherId, status: ExecutionStatus.PENDING },
      );
      expect(filteredOther.items.some((item) => item.id === execA.execution.id)).toBe(true);
      expect(filteredOther.items.every((item) => item.workflowVersionId === versionAOtherId)).toBe(
        true,
      );
    });
  });

  describe('Live PostgreSQL 17 Concurrency Safety', () => {
    it('creates 5 distinct execution+outbox pairs concurrently when distinct idempotencyKeys are supplied', async () => {
      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new ExecutionRepository(c);
        }),
      );

      const results = await Promise.all(
        repos.map((repo, idx) =>
          repo.createExecutionRequest(
            { actorUserId: userOwnerAId, workspaceId: workspaceAId },
            {
              workflowId: workflowAId,
              workflowVersionId: versionA1Id,
              input: { parallelDistinctKey: idx },
              idempotencyKey: `parallel-distinct-${idx}-${runSuffix}`,
            },
          ),
        ),
      );

      expect(results.every((r) => r.status === 'created')).toBe(true);
      const uniqueExecutionIds = new Set(results.map((r) => r.execution.id));
      const uniqueOutboxIds = new Set(results.map((r) => r.outboxEventId));
      expect(uniqueExecutionIds.size).toBe(5);
      expect(uniqueOutboxIds.size).toBe(5);
    });

    it('collapses 5 concurrent identical idempotent requests into 1 created + 4 reused_existing and 1 DB row each', async () => {
      const concurrentKey = `parallel-idem-${runSuffix}`;
      const namespacedKey = deriveNamespacedOutboxIdempotencyKey(workspaceAId, concurrentKey);

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new ExecutionRepository(c);
        }),
      );

      const results = await Promise.all(
        repos.map((repo) =>
          repo.createExecutionRequest(
            { actorUserId: userOwnerAId, workspaceId: workspaceAId },
            {
              workflowId: workflowAId,
              workflowVersionId: versionA1Id,
              input: { concurrent: true, items: [1, 2, 3] },
              idempotencyKey: concurrentKey,
            },
          ),
        ),
      );

      const createdCount = results.filter((r) => r.status === 'created').length;
      const reusedCount = results.filter((r) => r.status === 'reused_existing').length;

      expect(createdCount).toBe(1);
      expect(reusedCount).toBe(4);
      expect(new Set(results.map((r) => r.execution.id)).size).toBe(1);
      expect(new Set(results.map((r) => r.outboxEventId)).size).toBe(1);

      const outboxRows = await client.outboxEvent.findMany({
        where: { idempotencyKey: namespacedKey },
      });
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.aggregateId).toBe(results[0]?.execution.id);
    });

    it('enforces ConflictError on concurrent differing payloads sharing one idempotencyKey and rolls back loser executions', async () => {
      const conflictKey = `parallel-conflict-${runSuffix}`;
      const namespacedKey = deriveNamespacedOutboxIdempotencyKey(workspaceAId, conflictKey);

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new ExecutionRepository(c);
        }),
      );

      const settled = await Promise.allSettled(
        repos.map((repo, idx) =>
          repo.createExecutionRequest(
            { actorUserId: userOwnerAId, workspaceId: workspaceAId },
            {
              workflowId: workflowAId,
              workflowVersionId: versionA1Id,
              input: { variant: idx },
              idempotencyKey: conflictKey,
            },
          ),
        ),
      );

      const fulfilled = settled.filter(
        (
          s,
        ): s is PromiseFulfilledResult<
          Awaited<ReturnType<ExecutionRepository['createExecutionRequest']>>
        > => s.status === 'fulfilled',
      );
      const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(fulfilled[0]?.value.status).toBe('created');
      expect(rejected).toHaveLength(4);
      for (const rej of rejected) {
        expect(rej.reason).toBeInstanceOf(ConflictError);
      }

      const winnerExecutionId = fulfilled[0]?.value.execution.id;
      const outboxRows = await client.outboxEvent.findMany({
        where: { idempotencyKey: namespacedKey },
      });
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.aggregateId).toBe(winnerExecutionId);

      // Verify zero orphan Execution rows committed by the 4 rolled-back competing transactions
      const executionsWithoutOutbox = await client.$queryRaw<Array<{ id: string }>>`
        SELECT e.id
        FROM "Execution" e
        LEFT JOIN "OutboxEvent" o
          ON o."aggregateType" = 'Execution'
         AND o."aggregateId" = e.id
        WHERE e."workspaceId" = ${workspaceAId}
          AND o.id IS NULL
      `;
      expect(executionsWithoutOutbox).toHaveLength(0);
    });
  });
});
