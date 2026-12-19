import { OutboxStatus, Prisma, type PrismaClient } from '../client.js';
import { type PrismaClientOrTransaction } from '../access/workspace-access.js';
import { mapPrismaRepositoryError, ResourceNotFoundError } from '../errors/repository-errors.js';
import {
  claimDueOutboxEventsTx,
  normalizeOutboxSqlRecord,
  type RawOutboxSqlRow,
} from './outbox-claiming.js';
import {
  OutboxLeaseConflictError,
  sanitizeOutboxErrorMessage,
  validateClaimBatchSize,
  validateClaimEventTypes,
  validateLeaseDurationMs,
  validateLeaseOwner,
  validateLeaseToken,
  type ClaimDueOutboxEventsInput,
  type ClaimDueOutboxEventsResult,
  type MarkOutboxDeliveryFailedInput,
  type MarkOutboxDeliveryFailedResult,
  type MarkOutboxDeliverySucceededInput,
  type OutboxDeliveryRecord,
} from './outbox-lease-types.js';
import {
  computeOutboxRetryDecision,
  normalizeOutboxRetryPolicy,
  validateMaxAttempts,
} from './outbox-retry-policy.js';
import { assertValidResourceId } from '../access/workspace-access.js';
import { ValidationFailedError } from '../errors/repository-errors.js';

const OUTBOX_DELIVERY_SELECT = {
  id: true,
  aggregateType: true,
  aggregateId: true,
  eventType: true,
  payload: true,
  status: true,
  retryCount: true,
  lastError: true,
  nextRetryAt: true,
  leaseOwner: true,
  leaseToken: true,
  leaseExpiresAt: true,
  idempotencyKey: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface LockedOutboxSqlRow {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.JsonValue;
  readonly status: OutboxStatus;
  readonly retryCount: number;
  readonly lastError: string | null;
  readonly nextRetryAt: Date | string | null;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: Date | string | null;
  readonly idempotencyKey: string | null;
  readonly createdAt: Date | string;
  readonly updatedAt: Date | string;
  readonly isLeaseActive: boolean;
}

/**
 * Internal PostgreSQL-backed transactional outbox delivery-state repository for trusted background relays.
 *
 * SECURITY & ARCHITECTURE CONTRACT:
 * - Designed exclusively for trusted internal relay workers; never expose these methods directly to
 *   unauthenticated HTTP callers or treat caller-supplied `leaseOwner` strings as user authentication.
 * - Uses PostgreSQL row-level `FOR UPDATE SKIP LOCKED` and DB-clock `NOW()` lease fencing so competing
 *   workers never claim unexpired events concurrently and stale/expired workers cannot mutate state.
 * - Preserves `OutboxEvent.id`, `aggregateType`, `aggregateId`, `eventType`, `payload`, and C3A
 *   `idempotencyKey` across all claims, retries, crash recoveries, and terminal transitions.
 * - Does not publish to Redis/BullMQ or mutate `Execution.status`, `WorkflowVersion`, or checkpoints.
 */
export class OutboxDeliveryRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically claims due `PENDING` outbox events and recovers expired `PROCESSING` leases below `maxAttempts`,
   * while finalizing expired exhausted leases to terminal `FAILED`.
   */
  public async claimDueOutboxEvents(
    input: ClaimDueOutboxEventsInput,
  ): Promise<ClaimDueOutboxEventsResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      validateLeaseOwner(undefined);
    }

    const leaseOwner = validateLeaseOwner(input.leaseOwner);
    const batchSize = validateClaimBatchSize(input.batchSize);
    const leaseDurationMs = validateLeaseDurationMs(input.leaseDurationMs);
    const maxAttempts = validateMaxAttempts(input.maxAttempts);
    const eventTypes = validateClaimEventTypes(input.eventTypes);

    try {
      return await this.prisma.$transaction((tx) =>
        claimDueOutboxEventsTx(tx, {
          leaseOwner,
          batchSize,
          leaseDurationMs,
          maxAttempts,
          ...(eventTypes !== undefined ? { eventTypes } : {}),
        }),
      );
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Atomically transitions an actively leased `PROCESSING` event to terminal `PROCESSED`
   * when `eventId`, `leaseOwner`, `leaseToken`, and DB-clock `leaseExpiresAt > NOW()` match.
   */
  public async markOutboxDeliverySucceeded(
    input: MarkOutboxDeliverySucceededInput,
  ): Promise<OutboxDeliveryRecord> {
    assertNonNullInputObject(input);
    assertValidResourceId(input.eventId, 'outboxEventId');
    const leaseOwner = validateLeaseOwner(input.leaseOwner);
    const leaseToken = validateLeaseToken(input.leaseToken);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const updated = await tx.$queryRaw<RawOutboxSqlRow[]>(Prisma.sql`
          UPDATE "OutboxEvent"
          SET
            "status" = 'PROCESSED'::"OutboxStatus",
            "lastError" = NULL,
            "nextRetryAt" = NULL,
            "leaseOwner" = NULL,
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "updatedAt" = NOW()
          WHERE "id" = ${input.eventId}
            AND "status" = 'PROCESSING'::"OutboxStatus"
            AND "leaseOwner" = ${leaseOwner}
            AND "leaseToken" = ${leaseToken}
            AND "leaseExpiresAt" IS NOT NULL
            AND "leaseExpiresAt" > NOW()
          RETURNING
            "id",
            "aggregateType",
            "aggregateId",
            "eventType",
            "payload",
            "status",
            "retryCount",
            "lastError",
            "nextRetryAt",
            "leaseOwner",
            "leaseToken",
            "leaseExpiresAt",
            "idempotencyKey",
            "createdAt",
            "updatedAt"
        `);

        const row = updated[0];
        if (row) {
          return normalizeOutboxSqlRecord(row);
        }

        throw await this.diagnoseLeaseMutationMiss(tx, input.eventId, leaseOwner, leaseToken);
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Outbox event was not found.',
      });
    }
  }

  /**
   * Atomically records a sanitized delivery failure for an actively leased `PROCESSING` event,
   * either scheduling a bounded backoff retry (`PENDING`) or transitioning to terminal `FAILED`.
   */
  public async markOutboxDeliveryFailed(
    input: MarkOutboxDeliveryFailedInput,
  ): Promise<MarkOutboxDeliveryFailedResult> {
    assertNonNullInputObject(input);
    assertValidResourceId(input.eventId, 'outboxEventId');
    const leaseOwner = validateLeaseOwner(input.leaseOwner);
    const leaseToken = validateLeaseToken(input.leaseToken);
    const policy = normalizeOutboxRetryPolicy(input.retryPolicy);
    const sanitizedError = sanitizeOutboxErrorMessage(input.error);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedOutboxSqlRow[]>(Prisma.sql`
          SELECT
            "id",
            "status",
            "retryCount",
            "leaseOwner",
            "leaseToken",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive"
          FROM "OutboxEvent"
          WHERE "id" = ${input.eventId}
          FOR UPDATE
        `);

        const current = lockedRows[0];
        if (!current) {
          throw new ResourceNotFoundError('Outbox event was not found.');
        }

        assertActiveLeaseOwnership(current, leaseOwner, leaseToken);

        const decision = computeOutboxRetryDecision({
          currentRetryCount: Number(current.retryCount),
          ...(input.retryable !== undefined ? { retryable: input.retryable } : {}),
          policy,
        });

        const updatedRows =
          decision.outcome === 'terminal_failed'
            ? await tx.$queryRaw<RawOutboxSqlRow[]>(Prisma.sql`
                UPDATE "OutboxEvent"
                SET
                  "status" = 'FAILED'::"OutboxStatus",
                  "retryCount" = ${decision.nextRetryCount}::int,
                  "lastError" = ${sanitizedError},
                  "nextRetryAt" = NULL,
                  "leaseOwner" = NULL,
                  "leaseToken" = NULL,
                  "leaseExpiresAt" = NULL,
                  "updatedAt" = NOW()
                WHERE "id" = ${input.eventId}
                  AND "status" = 'PROCESSING'::"OutboxStatus"
                  AND "leaseOwner" = ${leaseOwner}
                  AND "leaseToken" = ${leaseToken}
                  AND "leaseExpiresAt" IS NOT NULL
                  AND "leaseExpiresAt" > NOW()
                RETURNING
                  "id",
                  "aggregateType",
                  "aggregateId",
                  "eventType",
                  "payload",
                  "status",
                  "retryCount",
                  "lastError",
                  "nextRetryAt",
                  "leaseOwner",
                  "leaseToken",
                  "leaseExpiresAt",
                  "idempotencyKey",
                  "createdAt",
                  "updatedAt"
              `)
            : await tx.$queryRaw<RawOutboxSqlRow[]>(Prisma.sql`
                UPDATE "OutboxEvent"
                SET
                  "status" = 'PENDING'::"OutboxStatus",
                  "retryCount" = ${decision.nextRetryCount}::int,
                  "lastError" = ${sanitizedError},
                  "nextRetryAt" = NOW() + make_interval(secs => (${decision.delayMs}::double precision / 1000.0)),
                  "leaseOwner" = NULL,
                  "leaseToken" = NULL,
                  "leaseExpiresAt" = NULL,
                  "updatedAt" = NOW()
                WHERE "id" = ${input.eventId}
                  AND "status" = 'PROCESSING'::"OutboxStatus"
                  AND "leaseOwner" = ${leaseOwner}
                  AND "leaseToken" = ${leaseToken}
                  AND "leaseExpiresAt" IS NOT NULL
                  AND "leaseExpiresAt" > NOW()
                RETURNING
                  "id",
                  "aggregateType",
                  "aggregateId",
                  "eventType",
                  "payload",
                  "status",
                  "retryCount",
                  "lastError",
                  "nextRetryAt",
                  "leaseOwner",
                  "leaseToken",
                  "leaseExpiresAt",
                  "idempotencyKey",
                  "createdAt",
                  "updatedAt"
              `);

        const updated = updatedRows[0];
        if (!updated) {
          throw new OutboxLeaseConflictError(
            'LEASE_EXPIRED',
            'Outbox lease expired before failure state could be persisted.',
          );
        }

        return {
          event: normalizeOutboxSqlRecord(updated),
          outcome: decision.outcome === 'terminal_failed' ? 'terminal_failed' : 'scheduled_retry',
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Outbox event was not found.',
      });
    }
  }

  /**
   * Reads internal delivery-state diagnostics for a single outbox event.
   */
  public async getOutboxDeliveryState(eventId: string): Promise<OutboxDeliveryRecord | null> {
    assertValidResourceId(eventId, 'outboxEventId');

    try {
      return await this.prisma.outboxEvent.findUnique({
        where: { id: eventId },
        select: OUTBOX_DELIVERY_SELECT,
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  private async diagnoseLeaseMutationMiss(
    tx: PrismaClientOrTransaction,
    eventId: string,
    leaseOwner: string,
    leaseToken: string,
  ): Promise<ResourceNotFoundError | OutboxLeaseConflictError> {
    const rows = await tx.$queryRaw<
      Array<
        Pick<LockedOutboxSqlRow, 'id' | 'status' | 'leaseOwner' | 'leaseToken' | 'isLeaseActive'>
      >
    >(Prisma.sql`
      SELECT
        "id",
        "status",
        "leaseOwner",
        "leaseToken",
        ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive"
      FROM "OutboxEvent"
      WHERE "id" = ${eventId}
    `);

    const current = rows[0];
    if (!current) {
      return new ResourceNotFoundError('Outbox event was not found.');
    }

    try {
      assertActiveLeaseOwnership(current, leaseOwner, leaseToken);
    } catch (err) {
      if (err instanceof OutboxLeaseConflictError) {
        return err;
      }
      throw err;
    }

    return new OutboxLeaseConflictError(
      'LEASE_EXPIRED',
      'Outbox event lease could not be verified for state transition.',
    );
  }
}

function assertActiveLeaseOwnership(
  current: Pick<LockedOutboxSqlRow, 'status' | 'leaseOwner' | 'leaseToken' | 'isLeaseActive'>,
  expectedOwner: string,
  expectedToken: string,
): void {
  if (current.status === OutboxStatus.PROCESSED || current.status === OutboxStatus.FAILED) {
    throw new OutboxLeaseConflictError(
      'ALREADY_TERMINAL',
      'Outbox event is already in a terminal delivery state.',
    );
  }

  if (current.status !== OutboxStatus.PROCESSING) {
    throw new OutboxLeaseConflictError('NOT_CLAIMED', 'Outbox event is not actively leased.');
  }

  if (current.leaseOwner !== expectedOwner || current.leaseToken !== expectedToken) {
    throw new OutboxLeaseConflictError(
      'LEASE_MISMATCH',
      'Outbox lease ownership or fencing token does not match.',
    );
  }

  if (!current.isLeaseActive) {
    throw new OutboxLeaseConflictError('LEASE_EXPIRED', 'Outbox lease has expired.');
  }
}

function assertNonNullInputObject(input: unknown): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationFailedError('Outbox operation input must be an object.', [
      {
        path: [],
        message: 'input must be a non-null plain object.',
      },
    ]);
  }
}
