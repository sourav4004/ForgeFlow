import { type OutboxStatus, type Prisma } from '../client.js';
import { ConflictError, ValidationFailedError } from '../errors/repository-errors.js';

export const MIN_CLAIM_BATCH_SIZE = 1;
export const DEFAULT_CLAIM_BATCH_SIZE = 10;
export const MAX_CLAIM_BATCH_SIZE = 100;

export const MIN_LEASE_DURATION_MS = 1_000;
export const DEFAULT_LEASE_DURATION_MS = 30_000;
export const MAX_LEASE_DURATION_MS = 3_600_000;

export const MAX_LEASE_OWNER_LENGTH = 128;
export const LEASE_OWNER_PATTERN = /^[A-Za-z0-9._:/@-]{1,128}$/;
export const UUID_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_OUTBOX_ERROR_LENGTH = 500;
export const DEFAULT_OUTBOX_ERROR_SUMMARY = 'Outbox delivery failed.';

export type OutboxLeaseConflictReason =
  'ALREADY_TERMINAL' | 'NOT_CLAIMED' | 'LEASE_MISMATCH' | 'LEASE_EXPIRED';

/**
 * Typed conflict error raised when a stale, mismatched, expired, or duplicate worker
 * attempts an ownership-protected outbox transition.
 */
export class OutboxLeaseConflictError extends ConflictError {
  public readonly reason: OutboxLeaseConflictReason;

  constructor(reason: OutboxLeaseConflictReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

export interface OutboxRetryPolicyOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
}

export interface ClaimDueOutboxEventsInput {
  readonly leaseOwner: string;
  readonly batchSize?: number;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
  readonly eventTypes?: readonly string[];
}

export interface OutboxDeliveryRecord {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.JsonValue;
  readonly status: OutboxStatus;
  readonly retryCount: number;
  readonly lastError: string | null;
  readonly nextRetryAt: Date | null;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: Date | null;
  readonly idempotencyKey: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ClaimedOutboxEvent extends OutboxDeliveryRecord {
  readonly status: 'PROCESSING';
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly leaseExpiresAt: Date;
  readonly attemptNumber: number;
  readonly reclaimedFromExpiredLease: boolean;
}

export interface ClaimDueOutboxEventsResult {
  readonly claimed: readonly ClaimedOutboxEvent[];
  readonly exhaustedFinalizedCount: number;
}

export interface MarkOutboxDeliverySucceededInput {
  readonly eventId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
}

export interface MarkOutboxDeliveryFailedInput {
  readonly eventId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly error: unknown;
  readonly retryable?: boolean;
  readonly retryPolicy?: OutboxRetryPolicyOptions;
}

export interface MarkOutboxDeliveryFailedResult {
  readonly event: OutboxDeliveryRecord;
  readonly outcome: 'scheduled_retry' | 'terminal_failed';
}

export function validateClaimBatchSize(batchSize: unknown): number {
  if (batchSize === undefined) {
    return DEFAULT_CLAIM_BATCH_SIZE;
  }

  if (
    typeof batchSize !== 'number' ||
    !Number.isInteger(batchSize) ||
    batchSize < MIN_CLAIM_BATCH_SIZE ||
    batchSize > MAX_CLAIM_BATCH_SIZE
  ) {
    throw new ValidationFailedError('Invalid batchSize.', [
      {
        path: ['batchSize'],
        message: `batchSize must be an integer between ${MIN_CLAIM_BATCH_SIZE} and ${MAX_CLAIM_BATCH_SIZE}.`,
      },
    ]);
  }

  return batchSize;
}

export function validateLeaseDurationMs(leaseDurationMs: unknown): number {
  if (leaseDurationMs === undefined) {
    return DEFAULT_LEASE_DURATION_MS;
  }

  if (
    typeof leaseDurationMs !== 'number' ||
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < MIN_LEASE_DURATION_MS ||
    leaseDurationMs > MAX_LEASE_DURATION_MS
  ) {
    throw new ValidationFailedError('Invalid leaseDurationMs.', [
      {
        path: ['leaseDurationMs'],
        message: `leaseDurationMs must be an integer between ${MIN_LEASE_DURATION_MS} and ${MAX_LEASE_DURATION_MS}.`,
      },
    ]);
  }

  return leaseDurationMs;
}

export function validateLeaseOwner(leaseOwner: unknown): string {
  if (typeof leaseOwner !== 'string' || !LEASE_OWNER_PATTERN.test(leaseOwner)) {
    throw new ValidationFailedError('Invalid leaseOwner.', [
      {
        path: ['leaseOwner'],
        message: `leaseOwner must be 1..${MAX_LEASE_OWNER_LENGTH} characters matching [A-Za-z0-9._:/@-].`,
      },
    ]);
  }

  return leaseOwner;
}

export function validateLeaseToken(leaseToken: unknown): string {
  if (typeof leaseToken !== 'string' || !UUID_TOKEN_PATTERN.test(leaseToken)) {
    throw new ValidationFailedError('Invalid leaseToken.', [
      {
        path: ['leaseToken'],
        message: 'leaseToken must be a valid UUID fencing token.',
      },
    ]);
  }

  return leaseToken;
}

export const MAX_CLAIM_EVENT_TYPES = 20;
export const OUTBOX_EVENT_TYPE_PATTERN = /^[A-Z0-9_.:-]{1,100}$/;

export function validateClaimEventTypes(eventTypes: unknown): readonly string[] | undefined {
  if (eventTypes === undefined) {
    return undefined;
  }

  if (
    !Array.isArray(eventTypes) ||
    eventTypes.length === 0 ||
    eventTypes.length > MAX_CLAIM_EVENT_TYPES
  ) {
    throw new ValidationFailedError('Invalid eventTypes filter.', [
      {
        path: ['eventTypes'],
        message: `eventTypes must be a non-empty array of at most ${MAX_CLAIM_EVENT_TYPES} event type names.`,
      },
    ]);
  }

  const normalized: string[] = [];
  for (let i = 0; i < eventTypes.length; i += 1) {
    const value = eventTypes[i];
    if (typeof value !== 'string' || !OUTBOX_EVENT_TYPE_PATTERN.test(value)) {
      throw new ValidationFailedError('Invalid eventType entry.', [
        {
          path: ['eventTypes', i],
          message: 'Each eventType must be 1..100 characters matching [A-Z0-9_.:-].',
        },
      ]);
    }
    if (!normalized.includes(value)) {
      normalized.push(value);
    }
  }

  return normalized;
}

/**
 * Produces a bounded single-line diagnostic summary safe for persisting in OutboxEvent.lastError.
 * Strips stack frames, credentials, URIs, auth headers, and SQL statements.
 */
export function sanitizeOutboxErrorMessage(error: unknown): string {
  let rawMessage = '';
  if (typeof error === 'string') {
    rawMessage = error;
  } else if (error instanceof Error) {
    rawMessage = error.message;
  }

  if (rawMessage.trim().length === 0) {
    return DEFAULT_OUTBOX_ERROR_SUMMARY;
  }

  let sanitized = rawMessage
    .replace(/\r?\n\s*at\s+.*/gs, ' ')
    .replace(
      /(postgresql|postgres|mysql|redis|rediss|amqp|amqps|https?):\/\/[^\s"'`]+/gi,
      '$1://[REDACTED]',
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1[REDACTED]')
    .replace(
      /((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*)([^\s,;]+)/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b(?:SELECT\s+.+?\s+FROM\s+\S+|INSERT\s+INTO\s+\S+|UPDATE\s+\S+\s+SET\s+\S+|DELETE\s+FROM\s+\S+)\b/gi,
      '[REDACTED_SQL]',
    );

  sanitized = stripControlCharacters(sanitized).replace(/\s+/g, ' ').trim();

  if (sanitized.length === 0) {
    return DEFAULT_OUTBOX_ERROR_SUMMARY;
  }

  if (sanitized.length > MAX_OUTBOX_ERROR_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_OUTBOX_ERROR_LENGTH - 3).trimEnd()}...`;
  }

  return sanitized;
}

function stripControlCharacters(input: string): string {
  let result = '';
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    result += code < 32 || code === 127 ? ' ' : input[index]!;
  }
  return result;
}
