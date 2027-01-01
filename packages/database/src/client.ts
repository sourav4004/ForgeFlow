import { PrismaPg } from '@prisma/adapter-pg';
import {
  PrismaClient,
  Prisma,
  WorkspaceRole,
  ExecutionStatus,
  NodeExecutionStatus,
  ApprovalStatus,
  OutboxStatus,
  LlmInvocationStatus,
  DocumentStatus,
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
  type LlmInvocation,
  type Document,
} from './generated/client/client.js';

export interface CreatePrismaClientOptions {
  connectionString?: string;
  log?: Prisma.LogLevel[];
}

export function createPrismaClient(options: CreatePrismaClientOptions = {}): PrismaClient {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      'DATABASE_URL environment variable or connectionString option is required to create a PrismaClient instance.',
    );
  }

  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({
    adapter,
    ...(options.log ? { log: options.log } : {}),
  });
}

export {
  PrismaClient,
  Prisma,
  WorkspaceRole,
  ExecutionStatus,
  NodeExecutionStatus,
  ApprovalStatus,
  OutboxStatus,
  LlmInvocationStatus,
  DocumentStatus,
};

export type {
  User,
  Workspace,
  WorkspaceMember,
  Workflow,
  WorkflowVersion,
  Execution,
  NodeExecution,
  ExecutionEvent,
  ApprovalRequest,
  OutboxEvent,
  AuthSession,
  LlmInvocation,
  Document,
};
export type { Conversation, Message, AgentRun, AgentStep } from './generated/client/client.js';
