import { OutboxStatus, Prisma } from '../client.js';
import { type PrismaClientOrTransaction } from '../access/workspace-access.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import {
  buildExecutionRequestedOutboxPayload,
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  type BuildExecutionRequestedOutboxPayloadInput,
} from './outbox-event-types.js';

export interface InsertExecutionRequestedOutboxEventInput extends BuildExecutionRequestedOutboxPayloadInput {
  readonly idempotencyKey: string;
  readonly nextRetryAt: Date;
}

export interface CreatedOutboxEventSummary {
  readonly id: string;
  readonly eventType: string;
  readonly status: OutboxStatus;
  readonly retryCount: number;
  readonly nextRetryAt: Date | null;
  readonly createdAt: Date;
}

export type OutboxUniqueConflictClassification =
  'confirmed' | 'candidate_unstructured_p2002' | 'not_idempotency_conflict';

const CREATED_OUTBOX_EVENT_SELECT = {
  id: true,
  eventType: true,
  status: true,
  retryCount: true,
  nextRetryAt: true,
  createdAt: true,
} as const;

const OUTBOX_IDEMPOTENCY_INDEX_NAME = 'OutboxEvent_idempotencyKey_key';

/**
 * Inserts the EXECUTION_REQUESTED outbox row inside the active database transaction.
 * Requires a non-empty workspace-namespaced idempotencyKey so manual execution requests
 * never persist a null idempotency key or silently fabricate a random key.
 * Setting nextRetryAt to the creation timestamp keeps the row immediately eligible for the
 * composite (status, nextRetryAt) polling index in Phase 2C-C3B without schema changes.
 */
export async function insertExecutionRequestedOutboxEvent(
  tx: PrismaClientOrTransaction,
  input: InsertExecutionRequestedOutboxEventInput,
): Promise<CreatedOutboxEventSummary> {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length === 0) {
    throw new ValidationFailedError('Outbox idempotencyKey must be a non-empty string.', [
      {
        path: ['idempotencyKey'],
        message: 'OutboxEvent.idempotencyKey must be a non-empty namespaced key.',
      },
    ]);
  }

  const payload = buildExecutionRequestedOutboxPayload({
    executionId: input.executionId,
    workspaceId: input.workspaceId,
    workflowId: input.workflowId,
    workflowVersionId: input.workflowVersionId,
    triggerType: input.triggerType,
    requestedByUserId: input.requestedByUserId,
    requestFingerprint: input.requestFingerprint,
  });

  return tx.outboxEvent.create({
    data: {
      aggregateType: EXECUTION_AGGREGATE_TYPE,
      aggregateId: input.executionId,
      eventType: EXECUTION_REQUESTED_EVENT_TYPE,
      payload,
      idempotencyKey: input.idempotencyKey,
      status: OutboxStatus.PENDING,
      retryCount: 0,
      nextRetryAt: input.nextRetryAt,
    },
    select: CREATED_OUTBOX_EVENT_SELECT,
  });
}

/**
 * Classifies a Prisma error without relying on human-readable error message text.
 *
 * Returns:
 * - `'confirmed'`: structured Prisma constraint metadata explicitly identifies OutboxEvent.idempotencyKey
 * - `'candidate_unstructured_p2002'`: error is a Prisma P2002 on OutboxEvent (or unknown model) without
 *   structured constraint target/fields metadata naming another constraint; callers may run one fail-closed
 *   independent authorized lookup that succeeds only on an exact idempotency + execution match
 * - `'not_idempotency_conflict'`: error is non-P2002 or structured metadata names another model/constraint
 */
export function classifyOutboxUniqueConflict(error: unknown): OutboxUniqueConflictClassification {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return 'not_idempotency_conflict';
  }

  const meta = asRecord(error.meta);
  if (meta && typeof meta.modelName === 'string' && meta.modelName !== 'OutboxEvent') {
    return 'not_idempotency_conflict';
  }

  const { fields, constraintNames } = extractStructuredConstraintIdentifiers(meta);

  if (
    fields.some((field) => field === 'idempotencyKey') ||
    constraintNames.some((name) => name === OUTBOX_IDEMPOTENCY_INDEX_NAME)
  ) {
    return 'confirmed';
  }

  if (fields.length > 0 || constraintNames.length > 0) {
    return 'not_idempotency_conflict';
  }

  return 'candidate_unstructured_p2002';
}

/**
 * Returns true strictly when structured Prisma metadata confirms a unique-key collision
 * on OutboxEvent.idempotencyKey.
 */
export function isOutboxIdempotencyConflict(error: unknown): boolean {
  return classifyOutboxUniqueConflict(error) === 'confirmed';
}

function extractStructuredConstraintIdentifiers(meta: Record<string, unknown> | null): {
  readonly fields: readonly string[];
  readonly constraintNames: readonly string[];
} {
  if (!meta) {
    return { fields: [], constraintNames: [] };
  }

  const fields: string[] = [];
  const constraintNames: string[] = [];

  collectTargetStrings(meta.target, fields, constraintNames);
  collectStringArray(meta.fields, fields);
  collectConstraintObject(meta.constraint, fields, constraintNames);

  const driverAdapterError = asRecord(meta.driverAdapterError);
  const cause = asRecord(driverAdapterError?.cause);
  collectConstraintObject(cause?.constraint, fields, constraintNames);

  return { fields, constraintNames };
}

function collectConstraintObject(
  value: unknown,
  fields: string[],
  constraintNames: string[],
): void {
  if (typeof value === 'string') {
    const normalized = stripIdentifierQuotes(value);
    if (normalized.length > 0) {
      constraintNames.push(normalized);
    }
    return;
  }

  const record = asRecord(value);
  if (!record) {
    return;
  }

  collectStringArray(record.fields, fields);
  for (const key of ['index', 'name'] as const) {
    if (typeof record[key] === 'string') {
      const normalized = stripIdentifierQuotes(record[key]);
      if (normalized.length > 0) {
        constraintNames.push(normalized);
      }
    }
  }
}

function collectTargetStrings(value: unknown, fields: string[], constraintNames: string[]): void {
  if (Array.isArray(value)) {
    collectStringArray(value, fields);
    return;
  }

  if (typeof value === 'string') {
    const normalized = stripIdentifierQuotes(value);
    if (normalized === 'idempotencyKey') {
      fields.push(normalized);
    } else if (normalized.length > 0) {
      constraintNames.push(normalized);
    }
  }
}

function collectStringArray(value: unknown, dest: string[]): void {
  if (!Array.isArray(value)) {
    return;
  }

  for (const entry of value) {
    if (typeof entry === 'string') {
      const normalized = stripIdentifierQuotes(entry);
      if (normalized.length > 0) {
        dest.push(normalized);
      }
    }
  }
}

function stripIdentifierQuotes(identifier: string): string {
  return identifier.trim().replace(/^["`]+|["`]+$/g, '');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}
