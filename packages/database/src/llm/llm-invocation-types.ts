import { type LlmInvocationStatus, type Prisma } from '../client.js';
import {
  type ExecutionEventRecord,
  type ExecutionFailureInput,
} from '../execution/execution-lifecycle-types.js';

export const MAX_LLM_PROVIDER_LENGTH = 50;
export const MAX_LLM_MODEL_LENGTH = 100;
export const MAX_LLM_PROVIDER_RESPONSE_ID_LENGTH = 256;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export interface LlmInvocationRecord {
  readonly id: string;
  readonly executionId: string;
  readonly nodeExecutionId: string;
  readonly nodeId: string;
  readonly nodeAttempt: number;
  readonly provider: string;
  readonly model: string;
  readonly requestFingerprint: string;
  readonly status: LlmInvocationStatus;
  readonly providerResponseId: string | null;
  readonly response: Prisma.JsonValue | null;
  readonly error: Prisma.JsonValue | null;
  readonly startedAt: Date;
  readonly responseStoredAt: Date | null;
  readonly completedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface BeginLlmInvocationInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeExecutionId: string;
  readonly nodeId: string;
  readonly nodeAttempt: number;
  readonly provider: string;
  readonly model: string;
  readonly requestFingerprint: string;
}

export interface RecordLlmInvocationResponseInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
  readonly providerResponseId?: string | null;
  readonly response: unknown;
}

export interface CompleteLlmInvocationInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
}

export interface MarkLlmInvocationOutcomeInput {
  readonly executionId: string;
  readonly expectedExecutionLeaseToken: string;
  readonly nodeId: string;
  readonly error: ExecutionFailureInput | string | Error;
}

export interface LlmInvocationTransitionResult {
  readonly invocation: LlmInvocationRecord;
  readonly event: ExecutionEventRecord;
}

export type LlmInvocationConflictReason =
  'ALREADY_EXISTS' | 'INVALID_TRANSITION' | 'LEASE_CONFLICT' | 'EXECUTION_NOT_RUNNING';

export class LlmInvocationConflictError extends Error {
  public readonly reason: LlmInvocationConflictReason;
  public readonly currentStatus: LlmInvocationStatus | null;

  constructor(
    reason: LlmInvocationConflictReason,
    message: string,
    options?: ErrorOptions & { readonly currentStatus?: LlmInvocationStatus | null },
  ) {
    super(message, options);
    this.name = 'LlmInvocationConflictError';
    this.reason = reason;
    this.currentStatus = options?.currentStatus ?? null;
  }
}
