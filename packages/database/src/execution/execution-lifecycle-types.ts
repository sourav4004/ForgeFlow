import { type Prisma } from '../client.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import { sanitizeOutboxErrorMessage, UUID_TOKEN_PATTERN } from '../outbox/outbox-lease-types.js';
import { type ExecutionDetail } from './execution-types.js';
import { parseBoundedOptionalJsonValue } from './execution-validation.js';

export const MAX_WORKER_ID_LENGTH = 128;
export const WORKER_ID_PATTERN = /^[A-Za-z0-9._:/@-]{1,128}$/;

export const MAX_EXECUTION_OUTPUT_DEPTH = 32;
export const MAX_EXECUTION_OUTPUT_BYTES = 262_144;

export const MAX_EXECUTION_ERROR_CODE_LENGTH = 64;
export const EXECUTION_ERROR_CODE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const DEFAULT_EXECUTION_ERROR_CODE = 'EXECUTION_FAILED';
export const DEFAULT_EXECUTION_ERROR_MESSAGE = 'Workflow execution failed.';

export const MAX_EXECUTION_ERROR_DETAILS_DEPTH = 16;
export const MAX_EXECUTION_ERROR_DETAILS_BYTES = 16_384;

export const EXECUTION_LIFECYCLE_EVENT_TYPES = [
  'EXECUTION_STARTED',
  'EXECUTION_COMPLETED',
  'EXECUTION_FAILED',
] as const;
export type ExecutionLifecycleEventType = (typeof EXECUTION_LIFECYCLE_EVENT_TYPES)[number];

export const EXECUTION_LEASE_RECLAIMED_EVENT_TYPE = 'EXECUTION_LEASE_RECLAIMED' as const;

export const MIN_EXECUTION_LEASE_DURATION_MS = 1_000;
export const DEFAULT_EXECUTION_LEASE_DURATION_MS = 60_000;
export const MAX_EXECUTION_LEASE_DURATION_MS = 3_600_000;

/**
 * Trusted internal worker runtime identity supplied by execution infrastructure.
 *
 * SECURITY BOUNDARY:
 * - Internal infrastructure identity only; not a user authentication proof or HTTP boundary.
 * - Distinct from OutboxEvent lease tokens; execution lease tokens fence concurrent or crashed
 *   workers holding `Execution.status === RUNNING`.
 */
export interface TrustedExecutionRuntimeContext {
  readonly workerId: string;
}

export interface StartExecutionInput {
  readonly executionId: string;
  readonly leaseDurationMs?: number;
}

export interface CompleteExecutionInput {
  readonly executionId: string;
  readonly expectedLeaseToken: string;
  readonly output?: unknown;
}

export interface ExecutionFailureInput {
  readonly code?: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly details?: unknown;
}

export interface FailExecutionInput {
  readonly executionId: string;
  readonly expectedLeaseToken: string;
  readonly error: ExecutionFailureInput | string | Error;
}

export interface RejectPendingExecutionPreflightInput {
  readonly executionId: string;
  readonly error: ExecutionFailureInput | string | Error;
}

export interface ReclaimExecutionLeaseInput {
  readonly executionId: string;
  readonly leaseDurationMs?: number;
}

export interface RenewExecutionLeaseInput {
  readonly executionId: string;
  readonly leaseToken: string;
  readonly leaseDurationMs?: number;
}

export interface ExecutionLeaseInfo {
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly leaseExpiresAt: Date;
}

export interface ExecutionEventRecord {
  readonly id: string;
  readonly executionId: string;
  readonly type: string;
  readonly payload: Prisma.JsonValue;
  readonly sequence: number;
  readonly createdAt: Date;
}

export interface ExecutionTransitionResult {
  readonly execution: ExecutionDetail;
  readonly event: ExecutionEventRecord;
  readonly leaseToken?: string | null;
  readonly leaseExpiresAt?: Date | null;
}

export interface SanitizedExecutionFailureSummary {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}

export interface ParsedExecutionFailure {
  readonly persistenceValue: Prisma.InputJsonObject;
  readonly summary: SanitizedExecutionFailureSummary;
}

export function validateExecutionRuntimeContext(runtime: unknown): TrustedExecutionRuntimeContext {
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
    throw new ValidationFailedError('Execution runtime context must be an object.', [
      {
        path: ['runtime'],
        message: 'runtime must be a non-null plain object.',
      },
    ]);
  }

  const workerId = (runtime as { workerId?: unknown }).workerId;
  if (typeof workerId !== 'string' || !WORKER_ID_PATTERN.test(workerId)) {
    throw new ValidationFailedError('Invalid workerId.', [
      {
        path: ['workerId'],
        message: `workerId must be 1..${MAX_WORKER_ID_LENGTH} characters matching [A-Za-z0-9._:/@-].`,
      },
    ]);
  }

  return { workerId };
}

export function validateExecutionLeaseDurationMs(leaseDurationMs: unknown): number {
  if (leaseDurationMs === undefined) {
    return DEFAULT_EXECUTION_LEASE_DURATION_MS;
  }

  if (
    typeof leaseDurationMs !== 'number' ||
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < MIN_EXECUTION_LEASE_DURATION_MS ||
    leaseDurationMs > MAX_EXECUTION_LEASE_DURATION_MS
  ) {
    throw new ValidationFailedError('Invalid execution leaseDurationMs.', [
      {
        path: ['leaseDurationMs'],
        message: `leaseDurationMs must be an integer between ${MIN_EXECUTION_LEASE_DURATION_MS} and ${MAX_EXECUTION_LEASE_DURATION_MS}.`,
      },
    ]);
  }

  return leaseDurationMs;
}

export function validateExpectedExecutionLeaseToken(leaseToken: unknown): string {
  if (typeof leaseToken !== 'string' || !UUID_TOKEN_PATTERN.test(leaseToken)) {
    throw new ValidationFailedError('Invalid execution leaseToken.', [
      {
        path: ['expectedLeaseToken'],
        message: 'leaseToken must be a valid UUID fencing token.',
      },
    ]);
  }

  return leaseToken;
}

export function parseAndValidateExecutionOutput(
  request: Pick<CompleteExecutionInput, 'output'>,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  const parsed = parseBoundedOptionalJsonValue(
    'output' in request && request.output !== undefined,
    request.output,
    {
      fieldName: 'output',
      maxDepth: MAX_EXECUTION_OUTPUT_DEPTH,
      maxBytes: MAX_EXECUTION_OUTPUT_BYTES,
    },
  );
  return parsed.persistenceValue;
}

export function parseAndSanitizeExecutionError(rawError: unknown): ParsedExecutionFailure {
  if (rawError === null || rawError === undefined) {
    throw new ValidationFailedError('Execution failure error is required.', [
      {
        path: ['error'],
        message: 'error must be a non-empty string, Error, or ExecutionFailureInput object.',
      },
    ]);
  }

  if (typeof rawError === 'string' || rawError instanceof Error) {
    const rawMsg = typeof rawError === 'string' ? rawError : rawError.message;
    if (typeof rawError === 'string' && rawMsg.trim().length === 0) {
      throw new ValidationFailedError('Execution failure message cannot be empty.', [
        {
          path: ['error'],
          message: 'error message string cannot be empty or whitespace.',
        },
      ]);
    }

    const sanitizedMessage =
      rawMsg.trim().length === 0
        ? DEFAULT_EXECUTION_ERROR_MESSAGE
        : sanitizeOutboxErrorMessage(rawMsg);

    const summary: SanitizedExecutionFailureSummary = {
      code: DEFAULT_EXECUTION_ERROR_CODE,
      message: sanitizedMessage,
    };
    return {
      persistenceValue: { ...summary } as Prisma.InputJsonObject,
      summary,
    };
  }

  if (typeof rawError !== 'object' || Array.isArray(rawError)) {
    throw new ValidationFailedError('Invalid execution failure payload.', [
      {
        path: ['error'],
        message: 'error must be a string, Error, or plain ExecutionFailureInput object.',
      },
    ]);
  }

  const record = rawError as Record<string, unknown>;
  if (typeof record.message !== 'string' || record.message.trim().length === 0) {
    throw new ValidationFailedError('Execution failure message must be a non-empty string.', [
      {
        path: ['error', 'message'],
        message: 'error.message must be a non-empty string.',
      },
    ]);
  }

  let code = DEFAULT_EXECUTION_ERROR_CODE;
  if (record.code !== undefined) {
    if (typeof record.code !== 'string' || !EXECUTION_ERROR_CODE_PATTERN.test(record.code)) {
      throw new ValidationFailedError('Invalid execution error code.', [
        {
          path: ['error', 'code'],
          message: `error.code must be 1..${MAX_EXECUTION_ERROR_CODE_LENGTH} characters matching [A-Za-z0-9._:-].`,
        },
      ]);
    }
    code = record.code;
  }

  let retryable: boolean | undefined;
  if (record.retryable !== undefined) {
    if (typeof record.retryable !== 'boolean') {
      throw new ValidationFailedError('Invalid execution error retryable flag.', [
        {
          path: ['error', 'retryable'],
          message: 'error.retryable must be a boolean when provided.',
        },
      ]);
    }
    retryable = record.retryable;
  }

  const message = sanitizeOutboxErrorMessage(record.message);
  const summary: SanitizedExecutionFailureSummary = {
    code,
    message,
    ...(retryable !== undefined ? { retryable } : {}),
  };

  let detailsValue: Prisma.InputJsonValue | null = null;
  if ('details' in record && record.details !== undefined) {
    const parsedDetails = parseBoundedOptionalJsonValue(true, record.details, {
      fieldName: 'error.details',
      maxDepth: MAX_EXECUTION_ERROR_DETAILS_DEPTH,
      maxBytes: MAX_EXECUTION_ERROR_DETAILS_BYTES,
    });
    detailsValue =
      parsedDetails.canonicalDescriptor.present &&
      parsedDetails.canonicalDescriptor.canonicalJson === 'null'
        ? null
        : (parsedDetails.persistenceValue as Prisma.InputJsonValue);
  }

  const persistenceObject: Record<string, Prisma.InputJsonValue | null> = {
    code: summary.code,
    message: summary.message,
    ...(summary.retryable !== undefined ? { retryable: summary.retryable } : {}),
    ...('details' in record && record.details !== undefined ? { details: detailsValue } : {}),
  };

  return {
    persistenceValue: persistenceObject as Prisma.InputJsonObject,
    summary,
  };
}
