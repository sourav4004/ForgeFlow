import { type NodeExecutionStatus, type Prisma } from '../client.js';
import { type PaginationOptions } from '../repositories/pagination.js';
import {
  type ExecutionEventRecord,
  type ExecutionFailureInput,
} from './execution-lifecycle-types.js';

export const NODE_EXECUTION_EVENT_TYPES = [
  'NODE_ATTEMPT_STARTED',
  'NODE_ATTEMPT_COMPLETED',
  'NODE_ATTEMPT_FAILED',
] as const;
export type NodeExecutionEventType = (typeof NODE_EXECUTION_EVENT_TYPES)[number];

export const DEFAULT_MAX_NODE_ATTEMPTS = 25;
export const MIN_MAX_NODE_ATTEMPTS = 1;
export const MAX_CONFIGURED_NODE_ATTEMPTS = 100;

export const MAX_NODE_INPUT_DEPTH = 32;
export const MAX_NODE_INPUT_BYTES = 262_144;
export const MAX_NODE_OUTPUT_DEPTH = 32;
export const MAX_NODE_OUTPUT_BYTES = 262_144;

export interface StartNodeAttemptInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
  readonly input?: unknown;
}

export interface CompleteNodeAttemptInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
  readonly expectedAttempt: number;
  readonly output?: unknown;
}

export interface FailNodeAttemptInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
  readonly expectedAttempt: number;
  readonly error: ExecutionFailureInput | string | Error;
}

export interface BeginNextNodeAttemptInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
  readonly expectedFailedAttempt?: number;
  readonly input?: unknown;
  readonly maxAttempts?: number;
}

export interface NodeExecutionSummary {
  readonly id: string;
  readonly executionId: string;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: NodeExecutionStatus;
  readonly attempt: number;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface NodeExecutionDetail extends NodeExecutionSummary {
  readonly input: Prisma.JsonValue | null;
  readonly output: Prisma.JsonValue | null;
  readonly error: Prisma.JsonValue | null;
}

export interface NodeExecutionTransitionResult {
  readonly nodeExecution: NodeExecutionDetail;
  readonly event: ExecutionEventRecord;
}

export interface NodeExecutionListOptions extends PaginationOptions {
  readonly status?: NodeExecutionStatus;
}
