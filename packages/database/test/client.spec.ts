import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  createPrismaClient,
  PrismaClient,
  Prisma,
  WorkspaceRole,
  ExecutionStatus,
  NodeExecutionStatus,
  ApprovalStatus,
  OutboxStatus,
  type User,
  type Workspace,
  type WorkspaceMember,
  type Workflow,
  type WorkflowVersion,
  type Execution,
  type NodeExecution,
  type ExecutionEvent,
  type ApprovalRequest,
  type OutboxEvent,
  type AuthSession,
} from '../src/index.js';

describe('@flowforge/database - Client & Schema Foundation', () => {
  const originalEnv = process.env.DATABASE_URL;

  beforeEach(() => {
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.DATABASE_URL = originalEnv;
    } else {
      delete process.env.DATABASE_URL;
    }
  });

  describe('Exports and Enums', () => {
    it('should export the client factory and Prisma namespace', () => {
      expect(typeof createPrismaClient).toBe('function');
      expect(typeof PrismaClient).toBe('function');
      expect(Prisma).toBeDefined();
    });

    it('should export WorkspaceRole enum matching domain requirements', () => {
      expect(WorkspaceRole).toEqual({
        OWNER: 'OWNER',
        ADMIN: 'ADMIN',
        MEMBER: 'MEMBER',
      });
    });

    it('should export ExecutionStatus enum with all lifecycle states', () => {
      expect(ExecutionStatus).toEqual({
        PENDING: 'PENDING',
        RUNNING: 'RUNNING',
        PAUSED: 'PAUSED',
        WAITING_FOR_APPROVAL: 'WAITING_FOR_APPROVAL',
        COMPLETED: 'COMPLETED',
        FAILED: 'FAILED',
        CANCELLED: 'CANCELLED',
      });
    });

    it('should export NodeExecutionStatus enum with all node states', () => {
      expect(NodeExecutionStatus).toEqual({
        PENDING: 'PENDING',
        RUNNING: 'RUNNING',
        WAITING_FOR_APPROVAL: 'WAITING_FOR_APPROVAL',
        COMPLETED: 'COMPLETED',
        FAILED: 'FAILED',
        SKIPPED: 'SKIPPED',
        CANCELLED: 'CANCELLED',
      });
    });

    it('should export ApprovalStatus enum with all review states', () => {
      expect(ApprovalStatus).toEqual({
        PENDING: 'PENDING',
        APPROVED: 'APPROVED',
        REJECTED: 'REJECTED',
        EXPIRED: 'EXPIRED',
        CANCELLED: 'CANCELLED',
      });
    });

    it('should export OutboxStatus enum with all transactional outbox states', () => {
      expect(OutboxStatus).toEqual({
        PENDING: 'PENDING',
        PROCESSING: 'PROCESSING',
        PROCESSED: 'PROCESSED',
        FAILED: 'FAILED',
      });
    });
  });

  describe('createPrismaClient Factory', () => {
    it('should throw when no connectionString is provided and DATABASE_URL is unset', () => {
      expect(() => createPrismaClient()).toThrow(
        'DATABASE_URL environment variable or connectionString option is required',
      );
    });

    it('should instantiate PrismaClient with an explicit connectionString option', () => {
      const client = createPrismaClient({
        connectionString: 'postgresql://postgres:secret@localhost:5432/flowforge_dev',
      });
      expect(client).toBeDefined();
      expect(typeof client.$connect).toBe('function');
      expect(typeof client.$disconnect).toBe('function');
      expect(typeof client.$transaction).toBe('function');
    });

    it('should instantiate PrismaClient using DATABASE_URL environment variable', () => {
      process.env.DATABASE_URL = 'postgresql://postgres:secret@localhost:5432/flowforge_dev';
      const client = createPrismaClient();
      expect(client).toBeDefined();
      expect(typeof client.$connect).toBe('function');
      expect(typeof client.$disconnect).toBe('function');
      expect(typeof client.$transaction).toBe('function');
    });

    it('should accept custom log level configurations', () => {
      const client = createPrismaClient({
        connectionString: 'postgresql://localhost:5432/flowforge_dev',
        log: ['warn', 'error'],
      });
      expect(client).toBeDefined();
      expect(typeof client.$connect).toBe('function');
      expect(typeof client.$disconnect).toBe('function');
    });

    it('should not leak raw connection secrets when throwing errors on missing configuration', () => {
      try {
        createPrismaClient();
        expect.unreachable('Expected createPrismaClient to throw');
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).not.toContain('secret');
        expect(message).not.toContain('password');
      }
    });
  });

  describe('Domain Model Delegates', () => {
    it('should expose all 10 domain model delegates on the created client instance', () => {
      const client = createPrismaClient({
        connectionString: 'postgresql://postgres:postgres@localhost:5432/flowforge_dev',
      });

      expect(client.user).toBeDefined();
      expect(client.workspace).toBeDefined();
      expect(client.workspaceMember).toBeDefined();
      expect(client.workflow).toBeDefined();
      expect(client.workflowVersion).toBeDefined();
      expect(client.execution).toBeDefined();
      expect(client.nodeExecution).toBeDefined();
      expect(client.executionEvent).toBeDefined();
      expect(client.approvalRequest).toBeDefined();
      expect(client.outboxEvent).toBeDefined();
    });

    it('should conform to TypeScript model type shapes', () => {
      // Type assertion test ensuring types can be assigned without compile errors
      const mockUser: Partial<User> = {
        id: 'usr-123',
        email: 'dev@flowforge.ai',
        name: 'Developer',
      };
      const mockWorkspace: Partial<Workspace> = {
        id: 'ws-123',
        name: 'Default Workspace',
        slug: 'default-workspace',
      };
      const mockMember: Partial<WorkspaceMember> = {
        id: 'wsm-123',
        workspaceId: 'ws-123',
        userId: 'usr-123',
        role: WorkspaceRole.OWNER,
      };
      const mockWorkflow: Partial<Workflow> = {
        id: 'wf-123',
        workspaceId: 'ws-123',
        name: 'Sample Workflow',
        createdById: 'usr-123',
        draftGraph: { nodes: [], edges: [] },
      };
      const mockVersion: Partial<WorkflowVersion> = {
        id: 'wfv-123',
        workflowId: 'wf-123',
        versionNumber: 1,
        definition: { nodes: [], edges: [] },
      };
      const mockExecution: Partial<Execution> = {
        id: 'exec-123',
        workspaceId: 'ws-123',
        workflowId: 'wf-123',
        workflowVersionId: 'wfv-123',
        status: ExecutionStatus.PENDING,
        triggerType: 'MANUAL',
      };
      const mockNodeExecution: Partial<NodeExecution> = {
        id: 'nex-123',
        executionId: 'exec-123',
        nodeId: 'node-start',
        nodeType: 'input',
        status: NodeExecutionStatus.PENDING,
        attempt: 1,
      };
      const mockEvent: Partial<ExecutionEvent> = {
        id: 'evt-123',
        executionId: 'exec-123',
        type: 'EXECUTION_STARTED',
        sequence: 1,
      };
      const mockApproval: Partial<ApprovalRequest> = {
        id: 'app-123',
        executionId: 'exec-123',
        nodeExecutionId: 'nex-123',
        status: ApprovalStatus.PENDING,
        prompt: 'Approve production deployment?',
      };
      const mockOutbox: Partial<OutboxEvent> = {
        id: 'obx-123',
        aggregateType: 'Workflow',
        aggregateId: 'wf-123',
        eventType: 'WORKFLOW_CREATED',
        status: OutboxStatus.PENDING,
      };

      expect(mockUser.email).toBe('dev@flowforge.ai');
      expect(mockWorkspace.slug).toBe('default-workspace');
      expect(mockMember.role).toBe('OWNER');
      expect(mockWorkflow.id).toBe('wf-123');
      expect(mockVersion.versionNumber).toBe(1);
      expect(mockExecution.status).toBe('PENDING');
      expect(mockNodeExecution.status).toBe('PENDING');
      expect(mockEvent.sequence).toBe(1);
      expect(mockApproval.prompt).toBe('Approve production deployment?');
      expect(mockOutbox.aggregateType).toBe('Workflow');
    });
  });

  describe('Schema Invariants and Referential Retention Audit', () => {
    const schemaPath = path.resolve(__dirname, '../prisma/schema.prisma');
    const schemaContent = fs.readFileSync(schemaPath, 'utf-8');

    it('should define mutable draftGraph on Workflow and omit isPublished from WorkflowVersion', () => {
      // Workflow must store mutable canvas draft
      expect(schemaContent).toMatch(/model\s+Workflow\s*\{[\s\S]*?draftGraph\s+Json\?/);
      // WorkflowVersion represents exclusively immutable published snapshots (no isPublished toggle)
      expect(schemaContent).toMatch(/model\s+WorkflowVersion\s*\{[\s\S]*?versionNumber\s+Int/);
      expect(schemaContent).not.toMatch(/model\s+WorkflowVersion\s*\{[\s\S]*?isPublished/);
    });

    it('should enforce versionNumber uniqueness per workflow in WorkflowVersion', () => {
      expect(schemaContent).toMatch(
        /model\s+WorkflowVersion\s*\{[\s\S]*?@@unique\(\[workflowId,\s*versionNumber\]\)/,
      );
    });

    it('should enforce sequence uniqueness within an execution in ExecutionEvent', () => {
      expect(schemaContent).toMatch(
        /model\s+ExecutionEvent\s*\{[\s\S]*?@@unique\(\[executionId,\s*sequence\]\)/,
      );
    });

    it('should track attempt count and enforce [executionId, nodeId] uniqueness in NodeExecution', () => {
      expect(schemaContent).toMatch(
        /model\s+NodeExecution\s*\{[\s\S]*?attempt\s+Int\s+@default\(1\)/,
      );
      expect(schemaContent).toMatch(
        /model\s+NodeExecution\s*\{[\s\S]*?@@unique\(\[executionId,\s*nodeId\]\)/,
      );
    });

    it('should enforce conservative retention preventing accidental destruction of published versions and execution history', () => {
      // Deleting a workspace cannot delete workflows with published versions/executions
      expect(schemaContent).toMatch(
        /model\s+Workflow\s*\{[\s\S]*?workspace\s+Workspace\s+@relation\([^)]*onDelete:\s*Restrict[^)]*\)/,
      );
      // Deleting a workflow cannot delete published versions
      expect(schemaContent).toMatch(
        /model\s+WorkflowVersion\s*\{[\s\S]*?workflow\s+Workflow\s+@relation\([^)]*onDelete:\s*Restrict[^)]*\)/,
      );
      // Deleting a workspace cannot delete executions
      expect(schemaContent).toMatch(
        /model\s+Execution\s*\{[\s\S]*?workspace\s+Workspace\s+@relation\([^)]*onDelete:\s*Restrict[^)]*\)/,
      );
      // Deleting a workflow cannot delete execution history
      expect(schemaContent).toMatch(
        /model\s+Execution\s*\{[\s\S]*?workflow\s+Workflow\s+@relation\([^)]*onDelete:\s*Restrict[^)]*\)/,
      );
      // Deleting a published version cannot delete execution history
      expect(schemaContent).toMatch(
        /model\s+Execution\s*\{[\s\S]*?workflowVersion\s+WorkflowVersion\s+@relation\([^)]*onDelete:\s*Restrict[^)]*\)/,
      );
      // Execution child entities cascade with execution
      expect(schemaContent).toMatch(
        /model\s+NodeExecution\s*\{[\s\S]*?execution\s+Execution\s+@relation\([^)]*onDelete:\s*Cascade[^)]*\)/,
      );
      expect(schemaContent).toMatch(
        /model\s+ExecutionEvent\s*\{[\s\S]*?execution\s+Execution\s+@relation\([^)]*onDelete:\s*Cascade[^)]*\)/,
      );
      expect(schemaContent).toMatch(
        /model\s+ApprovalRequest\s*\{[\s\S]*?execution\s+Execution\s+@relation\([^)]*onDelete:\s*Cascade[^)]*\)/,
      );
      // Approver deletions preserve approval audit records
      expect(schemaContent).toMatch(
        /model\s+ApprovalRequest\s*\{[\s\S]*?assignedTo\s+User\?\s+@relation\([^)]*onDelete:\s*SetNull[^)]*\)/,
      );
      expect(schemaContent).toMatch(
        /model\s+ApprovalRequest\s*\{[\s\S]*?actionedBy\s+User\?\s+@relation\([^)]*onDelete:\s*SetNull[^)]*\)/,
      );
    });

    it('should configure transactional outbox with nullable idempotency key and polling index', () => {
      expect(schemaContent).toMatch(
        /model\s+OutboxEvent\s*\{[\s\S]*?idempotencyKey\s+String\?\s+@unique/,
      );
      expect(schemaContent).toMatch(
        /model\s+OutboxEvent\s*\{[\s\S]*?@@index\(\[status,\s*nextRetryAt\]\)/,
      );
    });

    it('should define optional credential passwordHash on User and AuthSession tokenHash uniqueness with User cascade', () => {
      expect(schemaContent).toMatch(/model\s+User\s*\{[\s\S]*?passwordHash\s+String\?/);
      expect(schemaContent).toMatch(
        /model\s+AuthSession\s*\{[\s\S]*?tokenHash\s+String\s+@unique[\s\S]*?user\s+User\s+@relation\([^)]*onDelete:\s*Cascade[^)]*\)/,
      );
      const sessionTypeSample: Partial<AuthSession> = { familyId: 'family-1' };
      expect(sessionTypeSample.familyId).toBe('family-1');
    });
  });
});
