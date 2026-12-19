import { z } from 'zod';
import {
  type ContractJsonValue,
  CursorPaginationQuerySchema,
  EntityIdSchema,
  type PaginatedResponseDto,
} from '../api/api-pagination-contracts.js';

export const EXECUTION_STATUS_VALUES = [
  'PENDING',
  'RUNNING',
  'PAUSED',
  'WAITING_FOR_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type ExecutionStatusDto = (typeof EXECUTION_STATUS_VALUES)[number];

export const EXECUTION_TRIGGER_TYPE_VALUES = ['MANUAL'] as const;
export type ExecutionTriggerTypeDto = (typeof EXECUTION_TRIGGER_TYPE_VALUES)[number];

export const EXECUTION_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const EXECUTION_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const ExecutionIdempotencyKeySchema = z
  .string()
  .min(1, 'Idempotency-Key header is required.')
  .max(
    EXECUTION_IDEMPOTENCY_KEY_MAX_LENGTH,
    `Idempotency-Key must not exceed ${EXECUTION_IDEMPOTENCY_KEY_MAX_LENGTH} characters.`,
  )
  .refine((value) => EXECUTION_IDEMPOTENCY_KEY_PATTERN.test(value), {
    message: `Idempotency-Key must be 1..${EXECUTION_IDEMPOTENCY_KEY_MAX_LENGTH} characters matching [A-Za-z0-9._:-].`,
  });

export const CreateExecutionRequestSchema = z
  .object({
    workflowVersionId: EntityIdSchema,
    triggerType: z.enum(EXECUTION_TRIGGER_TYPE_VALUES).optional(),
    input: z.unknown().optional(),
  })
  .strict();

export type CreateExecutionRequestDto = z.infer<typeof CreateExecutionRequestSchema>;

export const ExecutionListQuerySchema = CursorPaginationQuerySchema.extend({
  workflowId: EntityIdSchema.optional(),
  workflowVersionId: EntityIdSchema.optional(),
  status: z.enum(EXECUTION_STATUS_VALUES).optional(),
}).strict();

export type ExecutionListQueryDto = z.infer<typeof ExecutionListQuerySchema>;

export const PublishedNodeIdQuerySchema = z
  .string()
  .min(1, 'nodeId filter must not be empty.')
  .max(EXECUTION_IDEMPOTENCY_KEY_MAX_LENGTH, 'nodeId filter must not exceed 128 characters.')
  .refine((value) => value.trim().length > 0 && !value.includes('\0'), {
    message: 'nodeId filter must be a non-empty identifier without null bytes.',
  });

export const ExecutionEventListQuerySchema = CursorPaginationQuerySchema.extend({
  nodeId: PublishedNodeIdQuerySchema.optional(),
}).strict();

export type ExecutionEventListQueryDto = z.infer<typeof ExecutionEventListQuerySchema>;

export interface ExecutionSummaryDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly status: ExecutionStatusDto;
  readonly triggerType: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
}

export interface ExecutionDetailDto extends ExecutionSummaryDto {
  readonly input: ContractJsonValue | null;
  readonly output: ContractJsonValue | null;
  readonly error: ContractJsonValue | null;
}

export type ExecutionListResponseDto = PaginatedResponseDto<ExecutionSummaryDto>;

export type CreateExecutionIdempotencyStatusDto = 'created' | 'reused_existing';

export interface CreateExecutionResponseDto {
  readonly idempotencyStatus: CreateExecutionIdempotencyStatusDto;
  readonly execution: ExecutionDetailDto;
  readonly outboxEventId: string;
}

export interface ExecutionEventDto {
  readonly id: string;
  readonly executionId: string;
  readonly type: string;
  readonly payload: ContractJsonValue;
  readonly sequence: number;
  readonly createdAt: string;
}

export type ExecutionEventListResponseDto = PaginatedResponseDto<ExecutionEventDto>;

export const NODE_EXECUTION_STATUS_VALUES = [
  'PENDING',
  'RUNNING',
  'WAITING_FOR_APPROVAL',
  'COMPLETED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
] as const;
export type NodeExecutionStatusDto = (typeof NODE_EXECUTION_STATUS_VALUES)[number];

export const NodeExecutionListQuerySchema = CursorPaginationQuerySchema.extend({
  status: z.enum(NODE_EXECUTION_STATUS_VALUES).optional(),
}).strict();

export type NodeExecutionListQueryDto = z.infer<typeof NodeExecutionListQuerySchema>;

export interface NodeExecutionSummaryDto {
  readonly id: string;
  readonly executionId: string;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: NodeExecutionStatusDto;
  readonly attempt: number;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type NodeExecutionListResponseDto = PaginatedResponseDto<NodeExecutionSummaryDto>;
