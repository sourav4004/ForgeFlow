import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createPrismaClient,
  Prisma,
  WorkspaceRole,
  ExecutionStatus,
  NodeExecutionStatus,
  ApprovalStatus,
  OutboxStatus,
  assertTestDatabaseUrl,
  getTestDatabaseUrl,
  verifyLiveTestDatabaseIdentity,
  type PrismaClient,
} from '../../src/index.js';

async function expectPrismaErrorCode(
  promise: Promise<unknown>,
  codes: string | string[],
): Promise<Prisma.PrismaClientKnownRequestError> {
  const expectedCodes = Array.isArray(codes) ? codes : [codes];
  try {
    await promise;
    expect.fail(
      `Expected PrismaClientKnownRequestError with code ${expectedCodes.join(' or ')}, but operation succeeded.`,
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      expect(expectedCodes).toContain(error.code);
      return error;
    }
    throw error;
  }
}

describe('@flowforge/database - Live PostgreSQL Schema & Constraint Integration Tests', () => {
  const connectionUrl = getTestDatabaseUrl();

  let client: PrismaClient;

  // Track entity IDs for clean reverse-dependency teardown
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdWorkflowVersionIds = new Set<string>();
  const createdExecutionIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    client = createPrismaClient({
      connectionString: connectionUrl,
      log: ['error', 'warn'],
    });
    await client.$connect();
    await verifyLiveTestDatabaseIdentity(client);
  });

  afterAll(async () => {
    if (!client) return;

    try {
      // 1. Delete Outbox events
      if (createdOutboxIds.size > 0) {
        await client.outboxEvent.deleteMany({
          where: { id: { in: Array.from(createdOutboxIds) } },
        });
      }

      // 2. Delete Executions (cascades NodeExecution, ExecutionEvent, ApprovalRequest)
      if (createdExecutionIds.size > 0) {
        await client.execution.deleteMany({
          where: { id: { in: Array.from(createdExecutionIds) } },
        });
      }

      // 3. Delete WorkflowVersions
      if (createdWorkflowVersionIds.size > 0) {
        await client.workflowVersion.deleteMany({
          where: { id: { in: Array.from(createdWorkflowVersionIds) } },
        });
      }

      // 4. Delete Workflows
      if (createdWorkflowIds.size > 0) {
        await client.workflow.deleteMany({
          where: { id: { in: Array.from(createdWorkflowIds) } },
        });
      }

      // 5. Delete WorkspaceMembers
      if (createdWorkspaceIds.size > 0) {
        await client.workspaceMember.deleteMany({
          where: { workspaceId: { in: Array.from(createdWorkspaceIds) } },
        });
      }

      // 6. Delete Workspaces
      if (createdWorkspaceIds.size > 0) {
        await client.workspace.deleteMany({
          where: { id: { in: Array.from(createdWorkspaceIds) } },
        });
      }

      // 7. Delete Users
      if (createdUserIds.size > 0) {
        await client.user.deleteMany({
          where: { id: { in: Array.from(createdUserIds) } },
        });
      }
    } finally {
      await client.$disconnect();
    }
  });

  describe('Safety Guard and Connection Verification', () => {
    it('should verify active PostgreSQL connection and validate disposable database server identity', async () => {
      const identity = await verifyLiveTestDatabaseIdentity(client);
      expect(identity.currentDatabase).toBe('flowforge_test');
      expect(identity.currentUser).toBeDefined();
      expect(identity.version).toContain('PostgreSQL');

      const result = await client.$queryRaw<{ connected: number }[]>`SELECT 1 as connected;`;
      expect(result).toHaveLength(1);
      expect(result[0]?.connected).toBe(1);
    });

    it('should reject non-test or non-local database URLs in safety guard', () => {
      expect(() =>
        assertTestDatabaseUrl(
          'postgresql://postgres:secret@remote-prod-host.internal:5432/flowforge_test',
        ),
      ).toThrow('is not in approved test host list');

      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge_production'),
      ).toThrow('is not in approved test database list');
    });
  });

  describe('Workspace & WorkspaceMember Constraints', () => {
    it('should create users and workspaces with unique constraints', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const user = await client.user.create({
        data: {
          email: `alice_${uniqueSuffix}@flowforge.test`,
          name: 'Alice Developer',
        },
      });
      createdUserIds.add(user.id);
      expect(user.id).toBeDefined();
      expect(user.email).toBe(`alice_${uniqueSuffix}@flowforge.test`);

      // Duplicate user email should fail with P2002
      await expectPrismaErrorCode(
        client.user.create({
          data: {
            email: `alice_${uniqueSuffix}@flowforge.test`,
            name: 'Alice Duplicate',
          },
        }),
        'P2002',
      );

      const workspace = await client.workspace.create({
        data: {
          name: 'Engineering',
          slug: `eng-${uniqueSuffix}`,
        },
      });
      createdWorkspaceIds.add(workspace.id);
      expect(workspace.slug).toBe(`eng-${uniqueSuffix}`);

      // Duplicate workspace slug should fail with P2002
      await expectPrismaErrorCode(
        client.workspace.create({
          data: {
            name: 'Another Engineering',
            slug: `eng-${uniqueSuffix}`,
          },
        }),
        'P2002',
      );
    });

    it('should enforce unique compound [workspaceId, userId] on WorkspaceMember', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const user1 = await client.user.create({
        data: { email: `member1_${uniqueSuffix}@flowforge.test`, name: 'Member One' },
      });
      const user2 = await client.user.create({
        data: { email: `member2_${uniqueSuffix}@flowforge.test`, name: 'Member Two' },
      });
      createdUserIds.add(user1.id);
      createdUserIds.add(user2.id);

      const workspace1 = await client.workspace.create({
        data: { name: 'Workspace One', slug: `ws1-${uniqueSuffix}` },
      });
      const workspace2 = await client.workspace.create({
        data: { name: 'Workspace Two', slug: `ws2-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace1.id);
      createdWorkspaceIds.add(workspace2.id);

      // Add user1 to workspace1
      const member1 = await client.workspaceMember.create({
        data: {
          workspaceId: workspace1.id,
          userId: user1.id,
          role: WorkspaceRole.OWNER,
        },
      });
      expect(member1.role).toBe(WorkspaceRole.OWNER);

      // Duplicate (workspace1, user1) should fail with P2002
      await expectPrismaErrorCode(
        client.workspaceMember.create({
          data: {
            workspaceId: workspace1.id,
            userId: user1.id,
            role: WorkspaceRole.MEMBER,
          },
        }),
        'P2002',
      );

      // Same user in different workspace succeeds
      const memberCrossWorkspace = await client.workspaceMember.create({
        data: {
          workspaceId: workspace2.id,
          userId: user1.id,
          role: WorkspaceRole.ADMIN,
        },
      });
      expect(memberCrossWorkspace.workspaceId).toBe(workspace2.id);

      // Different user in same workspace succeeds
      const memberSameWorkspace = await client.workspaceMember.create({
        data: {
          workspaceId: workspace1.id,
          userId: user2.id,
          role: WorkspaceRole.MEMBER,
        },
      });
      expect(memberSameWorkspace.userId).toBe(user2.id);

      // Nonexistent foreign keys fail with P2003
      await expectPrismaErrorCode(
        client.workspaceMember.create({
          data: {
            workspaceId: '00000000-0000-0000-0000-000000000000',
            userId: user1.id,
          },
        }),
        'P2003',
      );

      await expectPrismaErrorCode(
        client.workspaceMember.create({
          data: {
            workspaceId: workspace1.id,
            userId: '00000000-0000-0000-0000-000000000000',
          },
        }),
        'P2003',
      );
    });
  });

  describe('Workflow & WorkflowVersion Invariants', () => {
    it('should support mutable draftGraph on Workflow and immutable versioning on WorkflowVersion', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const author = await client.user.create({
        data: { email: `author_${uniqueSuffix}@flowforge.test`, name: 'Author' },
      });
      createdUserIds.add(author.id);

      const workspace = await client.workspace.create({
        data: { name: 'Workflow Space', slug: `wfspace-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      // Initial workflow with mutable draftGraph JSONB
      const initialGraph = {
        nodes: [{ id: 'input-1', type: 'input' }],
        edges: [],
      };
      const workflow = await client.workflow.create({
        data: {
          workspaceId: workspace.id,
          name: 'Data Pipeline',
          description: 'ETL workflow',
          createdById: author.id,
          draftGraph: initialGraph,
        },
      });
      createdWorkflowIds.add(workflow.id);
      expect(workflow.draftGraph).toEqual(initialGraph);

      // Mutate draftGraph on Workflow
      const updatedGraph = {
        nodes: [
          { id: 'input-1', type: 'input' },
          { id: 'transform-1', type: 'transform' },
        ],
        edges: [{ id: 'e1', source: 'input-1', target: 'transform-1' }],
      };
      const updatedWorkflow = await client.workflow.update({
        where: { id: workflow.id },
        data: { draftGraph: updatedGraph },
      });
      expect(updatedWorkflow.draftGraph).toEqual(updatedGraph);

      // Create WorkflowVersion 1 (immutable snapshot)
      const v1 = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: updatedGraph,
        },
      });
      createdWorkflowVersionIds.add(v1.id);
      expect(v1.versionNumber).toBe(1);
      expect(v1.definition).toEqual(updatedGraph);

      // Create WorkflowVersion 2
      const v2Graph = {
        nodes: [
          { id: 'input-1', type: 'input' },
          { id: 'transform-1', type: 'transform' },
          { id: 'output-1', type: 'output' },
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'transform-1' },
          { id: 'e2', source: 'transform-1', target: 'output-1' },
        ],
      };
      const v2 = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 2,
          definition: v2Graph,
        },
      });
      createdWorkflowVersionIds.add(v2.id);
      expect(v2.versionNumber).toBe(2);

      // Duplicate versionNumber for same workflow fails with P2002
      await expectPrismaErrorCode(
        client.workflowVersion.create({
          data: {
            workflowId: workflow.id,
            versionNumber: 1,
            definition: v2Graph,
          },
        }),
        'P2002',
      );

      // Same versionNumber for different workflow succeeds
      const workflow2 = await client.workflow.create({
        data: {
          workspaceId: workspace.id,
          name: 'Second Pipeline',
          createdById: author.id,
        },
      });
      createdWorkflowIds.add(workflow2.id);

      const w2v1 = await client.workflowVersion.create({
        data: {
          workflowId: workflow2.id,
          versionNumber: 1,
          definition: initialGraph,
        },
      });
      createdWorkflowVersionIds.add(w2v1.id);
      expect(w2v1.versionNumber).toBe(1);
    });

    it('should restrict deletion of Workflow when WorkflowVersion records exist and restrict creator deletion', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const author = await client.user.create({
        data: { email: `restr_${uniqueSuffix}@flowforge.test` },
      });
      createdUserIds.add(author.id);

      const workspace = await client.workspace.create({
        data: { name: 'Restrict Space', slug: `restr-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      const workflow = await client.workflow.create({
        data: {
          workspaceId: workspace.id,
          name: 'Protected Workflow',
          createdById: author.id,
        },
      });
      createdWorkflowIds.add(workflow.id);

      const version = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: { nodes: [], edges: [] },
        },
      });
      createdWorkflowVersionIds.add(version.id);

      // Deleting workflow directly must be restricted (PostgreSQL RESTRICT violation: P2003 or P2039)
      await expectPrismaErrorCode(
        client.workflow.delete({
          where: { id: workflow.id },
        }),
        ['P2003', 'P2039'],
      );

      // Deleting workspace containing workflow must be restricted (P2003 or P2039)
      await expectPrismaErrorCode(
        client.workspace.delete({
          where: { id: workspace.id },
        }),
        ['P2003', 'P2039'],
      );

      // Deleting user who created workflow must be restricted (Workflow.createdBy onDelete: Restrict)
      await expectPrismaErrorCode(
        client.user.delete({
          where: { id: author.id },
        }),
        ['P2003', 'P2039'],
      );
    });
  });

  describe('Execution & Referential Retention', () => {
    it('should create execution with JSONB round-trip and enforce Restrict foreign keys', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const author = await client.user.create({
        data: { email: `execuser_${uniqueSuffix}@flowforge.test` },
      });
      createdUserIds.add(author.id);

      const workspace = await client.workspace.create({
        data: { name: 'Exec Space', slug: `execspace-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      const workflow = await client.workflow.create({
        data: {
          workspaceId: workspace.id,
          name: 'Exec Workflow',
          createdById: author.id,
        },
      });
      createdWorkflowIds.add(workflow.id);

      const version = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: { nodes: [{ id: 'n1', type: 'input' }], edges: [] },
        },
      });
      createdWorkflowVersionIds.add(version.id);

      // Complex JSONB structures
      const inputPayload = {
        userId: 'usr-42',
        parameters: { maxItems: 100, enabled: true, tags: ['alpha', 'beta'] },
        metadata: { env: 'integration-test', flags: null },
      };

      const execution = await client.execution.create({
        data: {
          workspaceId: workspace.id,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          input: inputPayload,
        },
      });
      createdExecutionIds.add(execution.id);
      expect(execution.id).toBeDefined();
      expect(execution.input).toEqual(inputPayload);

      // Update output and error JSONB
      const outputPayload = { summary: 'Job processed successfully', count: 100 };
      const updatedExec = await client.execution.update({
        where: { id: execution.id },
        data: {
          status: ExecutionStatus.COMPLETED,
          output: outputPayload,
          completedAt: new Date(),
        },
      });
      expect(updatedExec.status).toBe(ExecutionStatus.COMPLETED);
      expect(updatedExec.output).toEqual(outputPayload);

      // Invalid foreign keys must fail with P2003
      await expectPrismaErrorCode(
        client.execution.create({
          data: {
            workspaceId: workspace.id,
            workflowId: workflow.id,
            workflowVersionId: '00000000-0000-0000-0000-000000000000',
            status: ExecutionStatus.PENDING,
            triggerType: 'MANUAL',
          },
        }),
        'P2003',
      );

      // Attempting to delete WorkflowVersion referenced by Execution must be restricted (P2003 or P2039)
      await expectPrismaErrorCode(
        client.workflowVersion.delete({
          where: { id: version.id },
        }),
        ['P2003', 'P2039'],
      );

      // Attempting to delete Workflow referenced by Execution must be restricted (P2003 or P2039)
      await expectPrismaErrorCode(
        client.workflow.delete({
          where: { id: workflow.id },
        }),
        ['P2003', 'P2039'],
      );

      // Attempting to delete Workspace referenced by Execution must be restricted (P2003 or P2039)
      await expectPrismaErrorCode(
        client.workspace.delete({
          where: { id: workspace.id },
        }),
        ['P2003', 'P2039'],
      );
    });
  });

  describe('NodeExecution Behavior & Constraints', () => {
    it('should default attempt to 1 and enforce unique [executionId, nodeId]', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const author = await client.user.create({
        data: { email: `nex_${uniqueSuffix}@flowforge.test` },
      });
      createdUserIds.add(author.id);

      const workspace = await client.workspace.create({
        data: { name: 'Node Space', slug: `node-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      const workflow = await client.workflow.create({
        data: { workspaceId: workspace.id, name: 'Node Workflow', createdById: author.id },
      });
      createdWorkflowIds.add(workflow.id);

      const version = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: { nodes: [{ id: 'step-1', type: 'llm' }], edges: [] },
        },
      });
      createdWorkflowVersionIds.add(version.id);

      const execution = await client.execution.create({
        data: {
          workspaceId: workspace.id,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          status: ExecutionStatus.RUNNING,
          triggerType: 'WEBHOOK',
        },
      });
      createdExecutionIds.add(execution.id);

      // Insert NodeExecution omitting attempt — database must default attempt to 1
      const nodeExec = await client.nodeExecution.create({
        data: {
          executionId: execution.id,
          nodeId: 'step-1',
          nodeType: 'llm',
          status: NodeExecutionStatus.PENDING,
        },
      });
      expect(nodeExec.attempt).toBe(1);

      // Duplicate (executionId, nodeId) must fail with P2002
      await expectPrismaErrorCode(
        client.nodeExecution.create({
          data: {
            executionId: execution.id,
            nodeId: 'step-1',
            nodeType: 'llm',
            status: NodeExecutionStatus.RUNNING,
          },
        }),
        'P2002',
      );

      // Updating attempt from 1 to 2 and status succeeds
      const updatedNodeExec = await client.nodeExecution.update({
        where: { id: nodeExec.id },
        data: {
          attempt: 2,
          status: NodeExecutionStatus.COMPLETED,
          output: { tokens: 154, model: 'gpt-4o' },
        },
      });
      expect(updatedNodeExec.attempt).toBe(2);
      expect(updatedNodeExec.status).toBe(NodeExecutionStatus.COMPLETED);
    });
  });

  describe('ExecutionEvent Append Order & Sequence Uniqueness', () => {
    it('should enforce unique sequence per execution and preserve append order', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const author = await client.user.create({
        data: { email: `evtuser_${uniqueSuffix}@flowforge.test` },
      });
      createdUserIds.add(author.id);

      const workspace = await client.workspace.create({
        data: { name: 'Evt Space', slug: `evt-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      const workflow = await client.workflow.create({
        data: { workspaceId: workspace.id, name: 'Evt Workflow', createdById: author.id },
      });
      createdWorkflowIds.add(workflow.id);

      const version = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: { nodes: [], edges: [] },
        },
      });
      createdWorkflowVersionIds.add(version.id);

      const execution1 = await client.execution.create({
        data: {
          workspaceId: workspace.id,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          status: ExecutionStatus.RUNNING,
          triggerType: 'MANUAL',
        },
      });
      const execution2 = await client.execution.create({
        data: {
          workspaceId: workspace.id,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          status: ExecutionStatus.RUNNING,
          triggerType: 'MANUAL',
        },
      });
      createdExecutionIds.add(execution1.id);
      createdExecutionIds.add(execution2.id);

      // Append sequential events for execution1
      await client.executionEvent.create({
        data: {
          executionId: execution1.id,
          sequence: 1,
          type: 'EXECUTION_STARTED',
          payload: { timestamp: 1000 },
        },
      });
      await client.executionEvent.create({
        data: {
          executionId: execution1.id,
          sequence: 2,
          type: 'NODE_STARTED',
          payload: { nodeId: 'step-1' },
        },
      });
      await client.executionEvent.create({
        data: {
          executionId: execution1.id,
          sequence: 3,
          type: 'NODE_COMPLETED',
          payload: { nodeId: 'step-1', durationMs: 45 },
        },
      });

      // Duplicate sequence on execution1 must fail with P2002
      await expectPrismaErrorCode(
        client.executionEvent.create({
          data: {
            executionId: execution1.id,
            sequence: 1,
            type: 'DUPLICATE_EVENT',
            payload: {},
          },
        }),
        'P2002',
      );

      // Same sequence 1 on execution2 must succeed
      const evtExec2 = await client.executionEvent.create({
        data: {
          executionId: execution2.id,
          sequence: 1,
          type: 'EXECUTION_STARTED',
          payload: { timestamp: 1050 },
        },
      });
      expect(evtExec2.sequence).toBe(1);

      // Deterministic ordering by sequence ASC
      const orderedEvents = await client.executionEvent.findMany({
        where: { executionId: execution1.id },
        orderBy: { sequence: 'asc' },
      });
      expect(orderedEvents.map((e) => e.sequence)).toEqual([1, 2, 3]);
      expect(orderedEvents.map((e) => e.type)).toEqual([
        'EXECUTION_STARTED',
        'NODE_STARTED',
        'NODE_COMPLETED',
      ]);
    });
  });

  describe('ApprovalRequest & User Optional FKs (onDelete: SetNull)', () => {
    it('should set assignedToUserId and actionedByUserId to null when users are deleted', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      // Creator of workflow is separate from the assigned/actioned approvers
      const author = await client.user.create({
        data: { email: `appr_author_${uniqueSuffix}@flowforge.test`, name: 'Author' },
      });
      createdUserIds.add(author.id);

      const reviewer = await client.user.create({
        data: { email: `reviewer_${uniqueSuffix}@flowforge.test`, name: 'Reviewer' },
      });
      const approver = await client.user.create({
        data: { email: `approver_${uniqueSuffix}@flowforge.test`, name: 'Approver' },
      });
      // Note: reviewer and approver will be deleted explicitly in the test to verify SetNull behavior

      const workspace = await client.workspace.create({
        data: { name: 'Approval Space', slug: `appr-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      const workflow = await client.workflow.create({
        data: { workspaceId: workspace.id, name: 'Approval Workflow', createdById: author.id },
      });
      createdWorkflowIds.add(workflow.id);

      const version = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: { nodes: [{ id: 'appr-1', type: 'approval' }], edges: [] },
        },
      });
      createdWorkflowVersionIds.add(version.id);

      const execution = await client.execution.create({
        data: {
          workspaceId: workspace.id,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          status: ExecutionStatus.WAITING_FOR_APPROVAL,
          triggerType: 'MANUAL',
        },
      });
      createdExecutionIds.add(execution.id);

      const nodeExecution = await client.nodeExecution.create({
        data: {
          executionId: execution.id,
          nodeId: 'appr-1',
          nodeType: 'approval',
          status: NodeExecutionStatus.WAITING_FOR_APPROVAL,
        },
      });

      const approval = await client.approvalRequest.create({
        data: {
          executionId: execution.id,
          nodeExecutionId: nodeExecution.id,
          status: ApprovalStatus.PENDING,
          prompt: 'Approve production deployment?',
          assignedToUserId: reviewer.id,
          actionedByUserId: approver.id,
        },
      });
      expect(approval.assignedToUserId).toBe(reviewer.id);
      expect(approval.actionedByUserId).toBe(approver.id);

      // Delete reviewer user — verify approvalRequest remains and assignedToUserId becomes null (SetNull)
      await client.user.delete({ where: { id: reviewer.id } });
      const afterReviewerDelete = await client.approvalRequest.findUniqueOrThrow({
        where: { id: approval.id },
      });
      expect(afterReviewerDelete.assignedToUserId).toBeNull();
      expect(afterReviewerDelete.actionedByUserId).toBe(approver.id);

      // Delete approver user — verify actionedByUserId becomes null (SetNull)
      await client.user.delete({ where: { id: approver.id } });
      const afterApproverDelete = await client.approvalRequest.findUniqueOrThrow({
        where: { id: approval.id },
      });
      expect(afterApproverDelete.assignedToUserId).toBeNull();
      expect(afterApproverDelete.actionedByUserId).toBeNull();
    });
  });

  describe('Transactional Outbox Constraints & Polling Query', () => {
    it('should enforce unique idempotencyKey on non-null values while permitting multiple null keys', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const idempotencyKey = `idem-${uniqueSuffix}`;

      const outbox1 = await client.outboxEvent.create({
        data: {
          aggregateType: 'Workflow',
          aggregateId: `wf-${uniqueSuffix}`,
          eventType: 'WORKFLOW_CREATED',
          payload: { action: 'create' },
          status: OutboxStatus.PENDING,
          idempotencyKey,
        },
      });
      createdOutboxIds.add(outbox1.id);
      expect(outbox1.idempotencyKey).toBe(idempotencyKey);

      // Duplicate non-null idempotencyKey must fail with P2002
      await expectPrismaErrorCode(
        client.outboxEvent.create({
          data: {
            aggregateType: 'Workflow',
            aggregateId: `wf2-${uniqueSuffix}`,
            eventType: 'WORKFLOW_UPDATED',
            payload: { action: 'update' },
            status: OutboxStatus.PENDING,
            idempotencyKey,
          },
        }),
        'P2002',
      );

      // Multiple records with null idempotencyKey must succeed (PostgreSQL standard unique index behavior)
      const outboxNull1 = await client.outboxEvent.create({
        data: {
          aggregateType: 'Execution',
          aggregateId: `exec1-${uniqueSuffix}`,
          eventType: 'EXECUTION_STARTED',
          payload: {},
          status: OutboxStatus.PENDING,
          idempotencyKey: null,
          nextRetryAt: new Date(Date.now() - 10000), // Due for processing
        },
      });
      const outboxNull2 = await client.outboxEvent.create({
        data: {
          aggregateType: 'Execution',
          aggregateId: `exec2-${uniqueSuffix}`,
          eventType: 'EXECUTION_STARTED',
          payload: {},
          status: OutboxStatus.PENDING,
          idempotencyKey: null,
          nextRetryAt: new Date(Date.now() - 5000), // Due for processing
        },
      });
      createdOutboxIds.add(outboxNull1.id);
      createdOutboxIds.add(outboxNull2.id);

      expect(outboxNull1.idempotencyKey).toBeNull();
      expect(outboxNull2.idempotencyKey).toBeNull();

      // Polling query: findMany by status and nextRetryAt (matching @@index([status, nextRetryAt]))
      const dueEvents = await client.outboxEvent.findMany({
        where: {
          status: OutboxStatus.PENDING,
          nextRetryAt: { lte: new Date() },
          id: { in: [outboxNull1.id, outboxNull2.id] },
        },
        orderBy: { createdAt: 'asc' },
      });
      expect(dueEvents).toHaveLength(2);
    });
  });

  describe('Execution Cascade Deletions', () => {
    it('should cascade delete NodeExecution, ExecutionEvent, and ApprovalRequest when Execution is deleted', async () => {
      const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      const user = await client.user.create({
        data: { email: `casc_${uniqueSuffix}@flowforge.test` },
      });
      createdUserIds.add(user.id);

      const workspace = await client.workspace.create({
        data: { name: 'Cascade Space', slug: `casc-${uniqueSuffix}` },
      });
      createdWorkspaceIds.add(workspace.id);

      const workflow = await client.workflow.create({
        data: { workspaceId: workspace.id, name: 'Cascade Workflow', createdById: user.id },
      });
      createdWorkflowIds.add(workflow.id);

      const version = await client.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          versionNumber: 1,
          definition: { nodes: [{ id: 'step-1', type: 'input' }], edges: [] },
        },
      });
      createdWorkflowVersionIds.add(version.id);

      const execution = await client.execution.create({
        data: {
          workspaceId: workspace.id,
          workflowId: workflow.id,
          workflowVersionId: version.id,
          status: ExecutionStatus.RUNNING,
          triggerType: 'MANUAL',
        },
      });
      // Do not add execution.id to createdExecutionIds because we will delete it explicitly

      const nodeExec = await client.nodeExecution.create({
        data: {
          executionId: execution.id,
          nodeId: 'step-1',
          nodeType: 'input',
          status: NodeExecutionStatus.COMPLETED,
        },
      });

      const event = await client.executionEvent.create({
        data: {
          executionId: execution.id,
          sequence: 1,
          type: 'NODE_COMPLETED',
          payload: { nodeId: 'step-1' },
        },
      });

      const approval = await client.approvalRequest.create({
        data: {
          executionId: execution.id,
          nodeExecutionId: nodeExec.id,
          status: ApprovalStatus.APPROVED,
          prompt: 'Approval test',
        },
      });

      // Confirm all child records exist
      expect(await client.nodeExecution.findUnique({ where: { id: nodeExec.id } })).not.toBeNull();
      expect(await client.executionEvent.findUnique({ where: { id: event.id } })).not.toBeNull();
      expect(
        await client.approvalRequest.findUnique({ where: { id: approval.id } }),
      ).not.toBeNull();

      // Delete parent Execution
      await client.execution.delete({
        where: { id: execution.id },
      });

      // Confirm child records were deleted via cascade
      expect(await client.nodeExecution.findUnique({ where: { id: nodeExec.id } })).toBeNull();
      expect(await client.executionEvent.findUnique({ where: { id: event.id } })).toBeNull();
      expect(await client.approvalRequest.findUnique({ where: { id: approval.id } })).toBeNull();
    });
  });
});
