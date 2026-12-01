import { type ExecutionStatus, type Prisma } from '../client.js';
import { type PaginationOptions } from '../repositories/pagination.js';

export const SUPPORTED_EXECUTION_TRIGGER_TYPES = ['MANUAL'] as const;
export type SupportedExecutionTriggerType = (typeof SUPPORTED_EXECUTION_TRIGGER_TYPES)[number];

export interface CreateExecutionRequestInput {
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly triggerType?: string;
  readonly input?: unknown;
  readonly idempotencyKey: string;
}

export interface ExecutionSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly status: ExecutionStatus;
  readonly triggerType: string;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly createdAt: Date;
}

export interface ExecutionDetail extends ExecutionSummary {
  readonly input: Prisma.JsonValue | null;
  readonly output: Prisma.JsonValue | null;
  readonly error: Prisma.JsonValue | null;
}

export type CreateExecutionRequestOutcomeStatus = 'created' | 'reused_existing';

export interface CreateExecutionRequestResult {
  readonly status: CreateExecutionRequestOutcomeStatus;
  readonly execution: ExecutionDetail;
  readonly outboxEventId: string;
}

export interface ExecutionListOptions extends PaginationOptions {
  readonly workflowId?: string;
  readonly workflowVersionId?: string;
  readonly status?: ExecutionStatus;
}
