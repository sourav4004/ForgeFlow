import { type ApprovalStatus, type Prisma } from '../client.js';
import { type ExecutionEventRecord } from '../execution/execution-lifecycle-types.js';
import { type PaginationOptions } from '../repositories/pagination.js';

export const APPROVAL_EVENT_TYPES = [
  'APPROVAL_REQUESTED',
  'APPROVAL_APPROVED',
  'APPROVAL_REJECTED',
] as const;
export type ApprovalEventType = (typeof APPROVAL_EVENT_TYPES)[number];

export const MAX_APPROVAL_PROMPT_LENGTH = 2_000;
export const MAX_APPROVAL_REASON_LENGTH = 1_000;
export const MAX_APPROVAL_ACTION_METADATA_DEPTH = 16;
export const MAX_APPROVAL_ACTION_METADATA_BYTES = 16_384;

export interface CreateApprovalRequestInput {
  readonly executionId: string;
  readonly nodeId: string;
  readonly expectedAttempt: number;
  readonly prompt?: string;
  readonly assignedToUserId?: string | null;
  readonly expiresInMinutes?: number;
}

export interface DecideApprovalRequestInput {
  readonly approvalRequestId: string;
  readonly reason?: string;
  readonly metadata?: unknown;
}

export interface ApprovalRequestSummary {
  readonly id: string;
  readonly executionId: string;
  readonly nodeExecutionId: string;
  readonly nodeId: string;
  readonly nodeAttempt: number;
  readonly status: ApprovalStatus;
  readonly prompt: string;
  readonly assignedToUserId: string | null;
  readonly actionedByUserId: string | null;
  readonly actionedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ApprovalRequestDetail extends ApprovalRequestSummary {
  readonly actionPayload: Prisma.JsonValue | null;
}

export type CreateApprovalRequestOutcomeStatus = 'created' | 'reused_existing';

export interface CreateApprovalRequestResult {
  readonly outcome: CreateApprovalRequestOutcomeStatus;
  readonly approvalRequest: ApprovalRequestDetail;
  readonly event: ExecutionEventRecord | null;
}

export interface ApprovalDecisionResult {
  readonly approvalRequest: ApprovalRequestDetail;
  readonly event: ExecutionEventRecord;
}

export interface ApprovalRequestListOptions extends PaginationOptions {
  readonly status?: ApprovalStatus;
  readonly assignedToUserId?: string;
}
