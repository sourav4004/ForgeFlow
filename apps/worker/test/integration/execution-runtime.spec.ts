import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  ApprovalRepository,
  assertTestDatabaseUrl,
  createPrismaClient,
  EXECUTION_AGGREGATE_TYPE,
  ExecutionEventRepository,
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
  WorkflowRuntimeUnsupportedError,
  WorkspaceRole,
  type PrismaClient,
} from '@flowforge/database';
import {
  DeterministicWorkflowRunner,
  InvalidNodeInputError,
  MissingDataReferenceError,
  RuntimePersistenceError,
  TransformExecutionError,
  UnsupportedNodeOperationError,
  UnsupportedWorkflowShapeError,
} from '../../src/runtime/index.js';

function createPrScoreWorkflowGraph(multiplier: number, tag: string): WorkflowGraph {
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
            {
              operation: 'json_set',
              targetKey: 'pipelineTag',
              value: { type: 'literal', value: tag },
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
            pipelineTag: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['pipelineTag'] },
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

describe('Phase 3A Deterministic Execution Runtime E2E (Live PostgreSQL 17)', () => {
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
  let runner: DeterministicWorkflowRunner;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let userOwnerId: string;
  let userMemberId: string;
  let workspaceId: string;
  let workflowId: string;
  let version1Id: string;
  let version2FourNodeId: string;
  let version3ApprovalId: string;
  let version4OutputRefFailId: string;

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
    runner = new DeterministicWorkflowRunner({
      prisma: client,
      workerId: 'phase3a-live-worker',
      lifecycleRepo,
      nodeRepo,
    });

    const owner = await client.user.create({
      data: { email: `p3a-owner-${runSuffix}@test.flowforge.internal`, name: 'Phase3A Owner' },
    });
    const member = await client.user.create({
      data: { email: `p3a-member-${runSuffix}@test.flowforge.internal`, name: 'Phase3A Member' },
    });
    createdUserIds.add(owner.id);
    createdUserIds.add(member.id);
    userOwnerId = owner.id;
    userMemberId = member.id;

    const ws = await client.workspace.create({
      data: { name: `Phase 3A WS ${runSuffix}`, slug: `phase3a-ws-${runSuffix}` },
    });
    createdWorkspaceIds.add(ws.id);
    workspaceId = ws.id;

    await client.workspaceMember.createMany({
      data: [
        { workspaceId, userId: userOwnerId, role: WorkspaceRole.OWNER },
        { workspaceId, userId: userMemberId, role: WorkspaceRole.MEMBER },
      ],
    });

    // v1: supported INPUT -> TRANSFORM -> OUTPUT with multiplier=10
    const wf = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerId, workspaceId },
      {
        name: `Phase 3A PR Scorer ${runSuffix}`,
        draftGraph: createPrScoreWorkflowGraph(10, 'v1'),
      },
    );
    createdWorkflowIds.add(wf.id);
    workflowId = wf.id;

    const pub1 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
    );
    version1Id = pub1.workflowVersionId;

    // v2: publish-ready 4-node linear graph (rejected by Phase 3A shape guard)
    const fourNodeGraph: WorkflowGraph = {
      nodes: [
        { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
        {
          id: 'tx-1',
          type: 'TRANSFORM',
          position: { x: 100, y: 0 },
          config: {
            rules: [
              { operation: 'json_set', targetKey: 'a', value: { type: 'literal', value: 1 } },
            ],
          },
        },
        {
          id: 'tx-2',
          type: 'TRANSFORM',
          position: { x: 200, y: 0 },
          config: {
            rules: [
              { operation: 'json_set', targetKey: 'b', value: { type: 'literal', value: 2 } },
            ],
          },
        },
        {
          id: 'out-1',
          type: 'OUTPUT',
          position: { x: 300, y: 0 },
          config: {
            payloadMapping: {
              a: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: [] },
              },
            },
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'in-1', target: 'tx-1' },
        { id: 'e2', source: 'tx-1', target: 'tx-2' },
        { id: 'e3', source: 'tx-2', target: 'out-1' },
      ],
    };
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
      { draftGraph: fourNodeGraph },
    );
    const pub2 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
    );
    version2FourNodeId = pub2.workflowVersionId;

    // v3: includes APPROVAL node (rejected by Phase 3A unsupported node kind guard)
    const approvalGraph: WorkflowGraph = {
      nodes: [
        { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
        {
          id: 'appr-1',
          type: 'APPROVAL',
          position: { x: 150, y: 0 },
          config: {
            title: 'Manual Gate',
            policy: { roles: ['OWNER'] },
            timeoutMinutes: 60,
            timeoutAction: 'EXPIRE',
          },
        },
        {
          id: 'out-1',
          type: 'OUTPUT',
          position: { x: 300, y: 0 },
          config: { payloadMapping: { ok: { type: 'literal', value: true } } },
        },
      ],
      edges: [
        { id: 'e1', source: 'in-1', target: 'appr-1' },
        { id: 'e2', source: 'appr-1', target: 'out-1' },
      ],
    };
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
      { draftGraph: approvalGraph },
    );
    const pub3 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
    );
    version3ApprovalId = pub3.workflowVersionId;

    // v4: valid published graph whose OUTPUT nested path does not exist at runtime unless input contains nested key
    const outputRefFailGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'in-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'payload', type: 'json', required: true }] },
        },
        {
          id: 'tx-1',
          type: 'TRANSFORM',
          position: { x: 150, y: 0 },
          config: {
            rules: [
              {
                operation: 'json_pick',
                targetKey: 'copied',
                source: { source: 'input', field: 'payload', path: [] },
              },
            ],
          },
        },
        {
          id: 'out-1',
          type: 'OUTPUT',
          position: { x: 300, y: 0 },
          config: {
            payloadMapping: {
              requiredNested: {
                type: 'reference',
                reference: {
                  source: 'node_output',
                  nodeId: 'tx-1',
                  path: ['copied', 'missingField'],
                },
              },
            },
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'in-1', target: 'tx-1' },
        { id: 'e2', source: 'tx-1', target: 'out-1' },
      ],
    };
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
      { draftGraph: outputRefFailGraph },
    );
    const pub4 = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
    );
    version4OutputRefFailId = pub4.workflowVersionId;

    // Subsequent draft edit mutates Workflow.draftGraph WITHOUT altering v1
    await workflowRepo.updateWorkflowDraftGraph(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
      { draftGraph: createPrScoreWorkflowGraph(999, 'draft-mutated') },
    );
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

  it('executes INPUT -> TRANSFORM -> OUTPUT E2E for two distinct inputs using pinned WorkflowVersion despite later draft edits', async () => {
    const req1 = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'flowforge', changedFiles: 4, divisor: 2, meta: { author: 'alex' } },
        idempotencyKey: `p3a-run-1-${runSuffix}`,
      },
    );
    createdOutboxIds.add(req1.outboxEventId);

    const req2 = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'billing-core', changedFiles: 9, divisor: 3 },
        idempotencyKey: `p3a-run-2-${runSuffix}`,
      },
    );
    createdOutboxIds.add(req2.outboxEventId);

    const res1 = await runner.runExecution(req1.execution.id);
    const res2 = await runner.runExecution(req2.execution.id);

    expect(res1.outcome).toBe('completed');
    expect(res2.outcome).toBe('completed');
    if (res1.outcome !== 'completed' || res2.outcome !== 'completed') {
      throw new Error('Expected completed workflow results');
    }

    // Real computed outputs derive strictly from v1 definition (multiplier=10, tag='v1') and distinct inputs
    expect(res1.output).toEqual({
      repoName: 'flowforge',
      weightedFiles: 40,
      riskRatio: 2,
      summaryText: '[v1] Review for flowforge files=4',
      authorLogin: 'alex',
      pipelineTag: 'v1',
    });
    expect(res2.output).toEqual({
      repoName: 'billing-core',
      weightedFiles: 90,
      riskRatio: 3,
      summaryText: '[v1] Review for billing-core files=9',
      authorLogin: 'unknown-author',
      pipelineTag: 'v1',
    });

    // Verify PostgreSQL Execution, NodeExecution checkpoints, and ordered ExecutionEvent history
    const persistedExec1 = await executionRepo.getExecutionById(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
    );
    expect(persistedExec1.status).toBe(ExecutionStatus.COMPLETED);
    expect(persistedExec1.startedAt).toBeInstanceOf(Date);
    expect(persistedExec1.completedAt).toBeInstanceOf(Date);
    expect(persistedExec1.output).toEqual(res1.output);

    const checkpoints1 = await nodeRepo.listNodeExecutionCheckpoints(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
    );
    expect(checkpoints1.items).toHaveLength(3);
    expect(checkpoints1.items.every((c) => c.status === NodeExecutionStatus.COMPLETED)).toBe(true);
    expect(checkpoints1.items.every((c) => c.attempt === 1)).toBe(true);
    expect(checkpoints1.items.map((c) => [c.nodeId, c.nodeType])).toEqual([
      ['input-1', 'INPUT'],
      ['tx-score', 'TRANSFORM'],
      ['output-1', 'OUTPUT'],
    ]);

    const inputCheckpoint = await nodeRepo.getNodeExecutionCheckpoint(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
      'input-1',
    );
    expect(inputCheckpoint.output).toEqual({
      repoName: 'flowforge',
      changedFiles: 4,
      divisor: 2,
      meta: { author: 'alex' },
    });

    const txCheckpoint = await nodeRepo.getNodeExecutionCheckpoint(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
      'tx-score',
    );
    expect(txCheckpoint.output).toEqual({
      weightedFiles: 40,
      riskRatio: 2,
      summaryText: '[v1] Review for flowforge files=4',
      authorLogin: 'alex',
      pipelineTag: 'v1',
    });

    const outputCheckpoint = await nodeRepo.getNodeExecutionCheckpoint(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
      'output-1',
    );
    expect(persistedExec1.output).toEqual(outputCheckpoint.output);

    const events1 = await eventRepo.listExecutionEvents(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
    );
    expect(events1.items.map((e) => [e.sequence, e.type])).toEqual([
      [1, 'EXECUTION_STARTED'],
      [2, 'NODE_ATTEMPT_STARTED'],
      [3, 'NODE_ATTEMPT_COMPLETED'],
      [4, 'NODE_ATTEMPT_STARTED'],
      [5, 'NODE_ATTEMPT_COMPLETED'],
      [6, 'NODE_ATTEMPT_STARTED'],
      [7, 'NODE_ATTEMPT_COMPLETED'],
      [8, 'EXECUTION_COMPLETED'],
    ]);

    // Verify no duplicate Execution or OutboxEvent rows and direct runner leaves OutboxEvent PENDING
    expect(await client.execution.count({ where: { id: req1.execution.id } })).toBe(1);
    expect(
      await client.outboxEvent.count({
        where: { aggregateType: EXECUTION_AGGREGATE_TYPE, aggregateId: req1.execution.id },
      }),
    ).toBe(1);
    const outboxAfterDirectRun = await client.outboxEvent.findUnique({
      where: { id: req1.outboxEventId },
      select: { status: true },
    });
    expect(outboxAfterDirectRun?.status).toBe(OutboxStatus.PENDING);

    // Terminal Execution cannot run again
    const rerunResult = await runner.runExecution(req1.execution.id);
    expect(rerunResult).toEqual({
      outcome: 'rejected_admission',
      reason: 'ALREADY_TERMINAL',
      executionId: req1.execution.id,
      currentStatus: ExecutionStatus.COMPLETED,
    });
    expect(await client.executionEvent.count({ where: { executionId: req1.execution.id } })).toBe(
      8,
    );

    // Compatibility checks: C3A idempotency, C3B outbox, C4C approval boundaries, WorkflowVersion immutability
    const c3aReplay = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'flowforge', changedFiles: 4, divisor: 2, meta: { author: 'alex' } },
        idempotencyKey: `p3a-run-1-${runSuffix}`,
      },
    );
    expect(c3aReplay.status).toBe('reused_existing');
    expect(c3aReplay.outboxEventId).toBe(req1.outboxEventId);

    const outboxClaim = await outboxRepo.claimDueOutboxEvents({
      leaseOwner: 'p3a-compat-worker',
      batchSize: 10,
    });
    for (const c of outboxClaim.claimed) {
      await outboxRepo.markOutboxDeliverySucceeded({
        eventId: c.id,
        leaseOwner: 'p3a-compat-worker',
        leaseToken: c.leaseToken,
      });
    }
    await client.outboxEvent.updateMany({
      where: { id: { in: Array.from(createdOutboxIds) }, status: OutboxStatus.PENDING },
      data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
    });

    const approvals = await approvalRepo.listExecutionApprovals(
      { actorUserId: userMemberId, workspaceId },
      req1.execution.id,
    );
    expect(approvals.items).toHaveLength(0);
    await expect(
      approvalRepo.approveRequest(
        { actorUserId: userMemberId, workspaceId },
        { approvalRequestId: randomUUID() },
      ),
    ).rejects.toThrow(AccessDeniedError);

    const v1Snapshot = await pubRepo.getPublishedVersion(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
      version1Id,
    );
    expect((v1Snapshot.definition as WorkflowGraph).nodes.map((n) => n.id)).toEqual([
      'input-1',
      'tx-score',
      'output-1',
    ]);
  });

  it('computes differential outputs for distinct valid inputs across equivalent published TRANSFORM workflow definitions', async () => {
    const wfEqA = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerId, workspaceId },
      {
        name: `Phase 3A Differential Workflow A ${runSuffix}`,
        draftGraph: createPrScoreWorkflowGraph(10, 'eq'),
      },
    );
    const wfEqB = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerId, workspaceId },
      {
        name: `Phase 3A Differential Workflow B ${runSuffix}`,
        draftGraph: createPrScoreWorkflowGraph(10, 'eq'),
      },
    );
    createdWorkflowIds.add(wfEqA.id);
    createdWorkflowIds.add(wfEqB.id);

    const pubEqA = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      wfEqA.id,
    );
    const pubEqB = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      wfEqB.id,
    );

    const reqA = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId: wfEqA.id,
        workflowVersionId: pubEqA.workflowVersionId,
        input: {
          repoName: 'api-gateway',
          changedFiles: 8,
          divisor: 4,
          meta: { author: 'grace' },
        },
        idempotencyKey: `p3a-diff-a-${runSuffix}`,
      },
    );
    const reqB = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId: wfEqB.id,
        workflowVersionId: pubEqB.workflowVersionId,
        input: {
          repoName: 'billing-worker',
          changedFiles: 12,
          divisor: 3,
        },
        idempotencyKey: `p3a-diff-b-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqA.outboxEventId);
    createdOutboxIds.add(reqB.outboxEventId);

    const runA = await runner.runExecution(reqA.execution.id);
    const runB = await runner.runExecution(reqB.execution.id);

    expect(runA.outcome).toBe('completed');
    expect(runB.outcome).toBe('completed');
    if (runA.outcome !== 'completed' || runB.outcome !== 'completed') {
      throw new Error('Expected completed results for differential transform test.');
    }

    const expectedOutA = {
      repoName: 'api-gateway',
      weightedFiles: 80,
      riskRatio: 2,
      summaryText: '[eq] Review for api-gateway files=8',
      authorLogin: 'grace',
      pipelineTag: 'eq',
    };
    const expectedOutB = {
      repoName: 'billing-worker',
      weightedFiles: 120,
      riskRatio: 4,
      summaryText: '[eq] Review for billing-worker files=12',
      authorLogin: 'unknown-author',
      pipelineTag: 'eq',
    };

    expect(runA.output).toEqual(expectedOutA);
    expect(runB.output).toEqual(expectedOutB);
    expect(runA.output).not.toEqual(runB.output);

    const persistedA = await executionRepo.getExecutionById(
      { actorUserId: userMemberId, workspaceId },
      reqA.execution.id,
    );
    const persistedB = await executionRepo.getExecutionById(
      { actorUserId: userMemberId, workspaceId },
      reqB.execution.id,
    );
    expect(persistedA.output).toEqual(expectedOutA);
    expect(persistedB.output).toEqual(expectedOutB);
  });

  it('rejects unsupported shapes/node kinds at admission and transitions legacy PENDING rows to FAILED in worker preflight', async () => {
    // 1. New execution requests for unsupported shapes/node kinds are rejected at admission (no Execution/Outbox created)
    await expect(
      executionRepo.createExecutionRequest(
        { actorUserId: userOwnerId, workspaceId },
        {
          workflowId,
          workflowVersionId: version2FourNodeId,
          input: {},
          idempotencyKey: `p3a-shape-adm-${runSuffix}`,
        },
      ),
    ).rejects.toThrow(WorkflowRuntimeUnsupportedError);

    await expect(
      executionRepo.createExecutionRequest(
        { actorUserId: userOwnerId, workspaceId },
        {
          workflowId,
          workflowVersionId: version3ApprovalId,
          input: {},
          idempotencyKey: `p3a-appr-adm-${runSuffix}`,
        },
      ),
    ).rejects.toThrow(WorkflowRuntimeUnsupportedError);

    // 2. Legacy pre-existing PENDING 4-node graph -> worker preflight transitions PENDING -> FAILED with 1 audit event and 0 nodes
    const legacyShapeExec = await client.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: version2FourNodeId,
        status: ExecutionStatus.PENDING,
        triggerType: 'MANUAL',
        input: {},
        startedAt: null,
        completedAt: null,
      },
    });
    await expect(runner.runExecution(legacyShapeExec.id)).rejects.toThrow(
      UnsupportedWorkflowShapeError,
    );
    const execShape = await lifecycleRepo.getExecutionLifecycleState(legacyShapeExec.id);
    expect(execShape?.status).toBe(ExecutionStatus.FAILED);
    expect(execShape?.startedAt).toBeNull();
    expect(execShape?.completedAt).not.toBeNull();
    expect(execShape?.error).toMatchObject({
      code: 'UNSUPPORTED_WORKFLOW_SHAPE',
      retryable: false,
    });
    const shapeEvents = await client.executionEvent.findMany({
      where: { executionId: legacyShapeExec.id },
    });
    expect(shapeEvents).toHaveLength(1);
    expect(shapeEvents[0]?.type).toBe('EXECUTION_FAILED');
    expect(await client.nodeExecution.count({ where: { executionId: legacyShapeExec.id } })).toBe(
      0,
    );

    // Duplicate delivery on already-FAILED legacy row is skipped cleanly with zero extra events
    const dupShape = await runner.runExecution(legacyShapeExec.id);
    expect(dupShape).toMatchObject({
      outcome: 'rejected_admission',
      reason: 'ALREADY_TERMINAL',
      currentStatus: ExecutionStatus.FAILED,
    });
    expect(await client.executionEvent.count({ where: { executionId: legacyShapeExec.id } })).toBe(
      1,
    );

    // 3. Legacy pre-existing PENDING APPROVAL graph -> worker preflight transitions PENDING -> FAILED with 1 audit event and 0 nodes
    const legacyApprExec = await client.execution.create({
      data: {
        workspaceId,
        workflowId,
        workflowVersionId: version3ApprovalId,
        status: ExecutionStatus.PENDING,
        triggerType: 'MANUAL',
        input: {},
        startedAt: null,
        completedAt: null,
      },
    });
    await expect(runner.runExecution(legacyApprExec.id)).rejects.toThrow(
      UnsupportedNodeOperationError,
    );
    const execAppr = await lifecycleRepo.getExecutionLifecycleState(legacyApprExec.id);
    expect(execAppr?.status).toBe(ExecutionStatus.FAILED);
    expect(execAppr?.startedAt).toBeNull();
    expect(execAppr?.completedAt).not.toBeNull();
    expect(execAppr?.error).toMatchObject({ code: 'UNSUPPORTED_NODE_OPERATION', retryable: false });
    expect(await client.executionEvent.count({ where: { executionId: legacyApprExec.id } })).toBe(
      1,
    );
    expect(await client.nodeExecution.count({ where: { executionId: legacyApprExec.id } })).toBe(0);

    // 3. Input validation failure (bad field type + null input when fields are declared) -> INPUT FAILED
    const reqBadInput = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'broken', changedFiles: 'not-a-number' },
        idempotencyKey: `p3a-bad-input-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqBadInput.outboxEventId);
    await expect(runner.runExecution(reqBadInput.execution.id)).rejects.toThrow(
      InvalidNodeInputError,
    );
    const badInputNodes = await nodeRepo.listNodeExecutionCheckpoints(
      { actorUserId: userMemberId, workspaceId },
      reqBadInput.execution.id,
    );
    expect(badInputNodes.items).toHaveLength(1);
    expect(badInputNodes.items[0]?.nodeId).toBe('input-1');
    expect(badInputNodes.items[0]?.status).toBe(NodeExecutionStatus.FAILED);

    const reqNullInput = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: null,
        idempotencyKey: `p3a-null-input-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqNullInput.outboxEventId);
    await expect(runner.runExecution(reqNullInput.execution.id)).rejects.toThrow(
      InvalidNodeInputError,
    );
    const nullInputExec = await lifecycleRepo.getExecutionLifecycleState(reqNullInput.execution.id);
    expect(nullInputExec?.status).toBe(ExecutionStatus.FAILED);
    const nullInputNodes = await nodeRepo.listNodeExecutionCheckpoints(
      { actorUserId: userMemberId, workspaceId },
      reqNullInput.execution.id,
    );
    expect(nullInputNodes.items).toHaveLength(1);
    expect(nullInputNodes.items[0]?.nodeId).toBe('input-1');
    expect(nullInputNodes.items[0]?.status).toBe(NodeExecutionStatus.FAILED);

    // 4. Runtime division by zero in TRANSFORM -> INPUT COMPLETED, tx-score FAILED, output-1 never started
    const reqDivZero = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'zero-div', changedFiles: 10, divisor: 0 },
        idempotencyKey: `p3a-div-zero-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqDivZero.outboxEventId);
    await expect(runner.runExecution(reqDivZero.execution.id)).rejects.toThrow(
      TransformExecutionError,
    );
    const divZeroNodes = await nodeRepo.listNodeExecutionCheckpoints(
      { actorUserId: userMemberId, workspaceId },
      reqDivZero.execution.id,
    );
    expect(divZeroNodes.items.map((n) => [n.nodeId, n.status])).toEqual([
      ['input-1', NodeExecutionStatus.COMPLETED],
      ['tx-score', NodeExecutionStatus.FAILED],
    ]);
    const divZeroEvents = await eventRepo.listExecutionEvents(
      { actorUserId: userMemberId, workspaceId },
      reqDivZero.execution.id,
    );
    expect(divZeroEvents.items.map((e) => [e.sequence, e.type])).toEqual([
      [1, 'EXECUTION_STARTED'],
      [2, 'NODE_ATTEMPT_STARTED'],
      [3, 'NODE_ATTEMPT_COMPLETED'],
      [4, 'NODE_ATTEMPT_STARTED'],
      [5, 'NODE_ATTEMPT_FAILED'],
      [6, 'EXECUTION_FAILED'],
    ]);
    const divZeroExec = await lifecycleRepo.getExecutionLifecycleState(reqDivZero.execution.id);
    expect(divZeroExec?.status).toBe(ExecutionStatus.FAILED);
    expect(divZeroExec?.output).toBeNull();
    const divZeroErr = divZeroExec?.error as Record<string, unknown>;
    expect(String(divZeroErr.code)).toBe('TRANSFORM_EXECUTION_FAILED');
    expect(divZeroErr.retryable).toBe(false);
    expect(divZeroErr.stack).toBeUndefined();
    expect(String(divZeroErr.message)).toMatch(/division by zero/i);
    expect(String(divZeroErr.message)).not.toMatch(/postgresql:\/\/|password/i);

    const outputNeverStarted = await client.nodeExecution.findUnique({
      where: {
        executionId_nodeId: {
          executionId: reqDivZero.execution.id,
          nodeId: 'output-1',
        },
      },
    });
    expect(outputNeverStarted).toBeNull();

    const secondDivZeroAttempt = await runner.runExecution(reqDivZero.execution.id);
    expect(secondDivZeroAttempt).toEqual({
      outcome: 'rejected_admission',
      reason: 'ALREADY_TERMINAL',
      executionId: reqDivZero.execution.id,
      currentStatus: ExecutionStatus.FAILED,
    });
    expect(
      await client.executionEvent.count({ where: { executionId: reqDivZero.execution.id } }),
    ).toBe(6);

    // 5. Output mapping failure -> INPUT & TRANSFORM COMPLETED, OUTPUT FAILED, parent Execution FAILED
    const reqOutFail = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version4OutputRefFailId,
        input: { payload: { existing: 1 } },
        idempotencyKey: `p3a-out-fail-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqOutFail.outboxEventId);
    await expect(runner.runExecution(reqOutFail.execution.id)).rejects.toThrow(
      MissingDataReferenceError,
    );
    const outFailNodes = await nodeRepo.listNodeExecutionCheckpoints(
      { actorUserId: userMemberId, workspaceId },
      reqOutFail.execution.id,
    );
    expect(outFailNodes.items.map((n) => [n.nodeId, n.status])).toEqual([
      ['in-1', NodeExecutionStatus.COMPLETED],
      ['tx-1', NodeExecutionStatus.COMPLETED],
      ['out-1', NodeExecutionStatus.FAILED],
    ]);
    const outFailExec = await lifecycleRepo.getExecutionLifecycleState(reqOutFail.execution.id);
    expect(outFailExec?.status).toBe(ExecutionStatus.FAILED);
    expect(String((outFailExec?.error as Record<string, unknown>).code)).toBe(
      'MISSING_DATA_REFERENCE',
    );
  });

  it('prevents concurrent duplicate execution across 5 Prisma clients and fails cleanly on checkpoint persistence errors', async () => {
    // 1. Five concurrent independent runners target one PENDING Execution
    const reqRace = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'race-repo', changedFiles: 6, divisor: 2 },
        idempotencyKey: `p3a-5client-race-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqRace.outboxEventId);

    const raceRunners = await Promise.all(
      Array.from({ length: 5 }, async (_, idx) => {
        const c = createPrismaClient({ connectionString: connectionUrl });
        await c.$connect();
        extraClients.push(c);
        return new DeterministicWorkflowRunner({
          prisma: c,
          workerId: `p3a-racer-${idx}`,
        });
      }),
    );

    const results = await Promise.all(raceRunners.map((r) => r.runExecution(reqRace.execution.id)));
    const completed = results.filter((r) => r.outcome === 'completed');
    const rejected = results.filter((r) => r.outcome === 'rejected_admission');

    expect(completed).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    expect(completed[0]?.output).toEqual({
      repoName: 'race-repo',
      weightedFiles: 60,
      riskRatio: 3,
      summaryText: '[v1] Review for race-repo files=6',
      authorLogin: 'unknown-author',
      pipelineTag: 'v1',
    });

    expect(await client.nodeExecution.count({ where: { executionId: reqRace.execution.id } })).toBe(
      3,
    );
    const raceEvents = await eventRepo.listExecutionEvents(
      { actorUserId: userMemberId, workspaceId },
      reqRace.execution.id,
    );
    expect(raceEvents.items.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // 2. Checkpoint persistence error is never silently treated as success
    const reqCpFail = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId: version1Id,
        input: { repoName: 'cp-fail', changedFiles: 2, divisor: 1 },
        idempotencyKey: `p3a-cp-fail-${runSuffix}`,
      },
    );
    createdOutboxIds.add(reqCpFail.outboxEventId);

    const failingNodeRepo = new NodeExecutionRepository(client);
    failingNodeRepo.completeNodeAttempt = async () => {
      throw new NodeExecutionConflictError(
        'STALE_ATTEMPT',
        'Injected checkpoint persistence conflict',
      );
    };
    const faultyRunner = new DeterministicWorkflowRunner({
      prisma: client,
      workerId: 'p3a-faulty-cp-worker',
      lifecycleRepo,
      nodeRepo: failingNodeRepo,
    });

    await expect(faultyRunner.runExecution(reqCpFail.execution.id)).rejects.toThrow(
      RuntimePersistenceError,
    );
    const cpFailedExec = await lifecycleRepo.getExecutionLifecycleState(reqCpFail.execution.id);
    expect(cpFailedExec?.status).toBe(ExecutionStatus.FAILED);
    expect(
      await client.nodeExecution.count({ where: { executionId: reqCpFail.execution.id } }),
    ).toBe(1);
  });
});
