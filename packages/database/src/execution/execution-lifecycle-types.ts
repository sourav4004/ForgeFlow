import { type Prisma } from '../client.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import { sanitizeOutboxErrorMessage } from '../outbox/outbox-lease-types.js';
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

/**
 * Trusted internal worker runtime identity supplied by future execution infrastructure.
 *
 * SECURITY BOUNDARY:
 * - Internal infrastructure identity only; not a user authentication proof or HTTP boundary.
 * - Distinct from OutboxEvent lease tokens; C4A does NOT implement distributed RUNNING
 *   execution leases, heartbeats, or abandoned RUNNING execution crash recovery.
 */
export interface TrustedExecutionRuntimeContext {
  readonly workerId: string;
}

export interface StartExecutionInput {
  readonly executionId: string;
}

export interface CompleteExecutionInput {
  readonly executionId: string;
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
  readonly error: ExecutionFailureInput | string | Error;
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
