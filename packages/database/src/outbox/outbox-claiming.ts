import { OutboxStatus, Prisma } from '../client.js';
import { type PrismaClientOrTransaction } from '../access/workspace-access.js';
import { type ClaimedOutboxEvent } from './outbox-lease-types.js';

export interface ClaimDueOutboxEventsTxParams {
  readonly leaseOwner: string;
  readonly batchSize: number;
  readonly leaseDurationMs: number;
  readonly maxAttempts: number;
  readonly eventTypes?: readonly string[];
}

export interface ClaimDueOutboxEventsTxResult {
  readonly claimed: readonly ClaimedOutboxEvent[];
  readonly exhaustedFinalizedCount: number;
}

export interface RawOutboxSqlRow {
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
}

interface ClaimedOutboxSqlRow extends RawOutboxSqlRow {
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly leaseExpiresAt: Date | string;
  readonly reclaimedFromExpiredLease: boolean;
}

const EXPIRED_LEASE_EXHAUSTION_ERROR =
  'Outbox delivery lease expired after reaching maximum delivery attempts.';

/**
 * Executes atomic row-level due-event claiming inside an active database transaction.
 *
 * Protocol:
 * 1. Finalizes up to `batchSize` expired `PROCESSING` rows that have reached `maxAttempts` using
 *    `FOR UPDATE SKIP LOCKED`, transitioning them to terminal `FAILED` without blocking peers.
 * 2. Selects and locks up to `batchSize` due `PENDING` rows plus recoverable expired `PROCESSING`
 *    rows (`(retryCount + 1) < maxAttempts`) using `FOR UPDATE SKIP LOCKED`.
 * 3. Updates claimed rows atomically, generating a fresh per-row UUID `leaseToken` via PostgreSQL
 *    `gen_random_uuid()::text`, DB-clock `leaseExpiresAt`, `leaseOwner`, and incrementing
 *    `retryCount` on expired-lease crash recovery.
 */
export async function claimDueOutboxEventsTx(
  tx: PrismaClientOrTransaction,
  params: ClaimDueOutboxEventsTxParams,
): Promise<ClaimDueOutboxEventsTxResult> {
  const eventTypeFilterClause =
    params.eventTypes && params.eventTypes.length > 0
      ? Prisma.sql`AND "eventType" IN (${Prisma.join(params.eventTypes)})`
      : Prisma.empty;

  const exhaustedRows = await tx.$queryRaw<Array<{ readonly id: string }>>(Prisma.sql`
    WITH expired_exhausted AS (
      SELECT "id"
      FROM "OutboxEvent"
      WHERE "status" = 'PROCESSING'::"OutboxStatus"
        AND "leaseExpiresAt" IS NOT NULL
        AND "leaseExpiresAt" <= NOW()
        AND ("retryCount" + 1) >= ${params.maxAttempts}::int
        ${eventTypeFilterClause}
      ORDER BY "leaseExpiresAt" ASC, "createdAt" ASC, "id" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${params.batchSize}::int
    )
    UPDATE "OutboxEvent" AS o
    SET
      "status" = 'FAILED'::"OutboxStatus",
      "retryCount" = o."retryCount" + 1,
      "lastError" = ${EXPIRED_LEASE_EXHAUSTION_ERROR},
      "nextRetryAt" = NULL,
      "leaseOwner" = NULL,
      "leaseToken" = NULL,
      "leaseExpiresAt" = NULL,
      "updatedAt" = NOW()
    FROM expired_exhausted
    WHERE o."id" = expired_exhausted."id"
    RETURNING o."id"
  `);

  const claimedRows = await tx.$queryRaw<ClaimedOutboxSqlRow[]>(Prisma.sql`
    WITH candidates AS (
      SELECT
        "id",
        ("status" = 'PROCESSING'::"OutboxStatus") AS "wasExpiredProcessing"
      FROM "OutboxEvent"
      WHERE (
        (
          "status" = 'PENDING'::"OutboxStatus"
          AND ("nextRetryAt" IS NULL OR "nextRetryAt" <= NOW())
          AND "retryCount" < ${params.maxAttempts}::int
        )
        OR
        (
          "status" = 'PROCESSING'::"OutboxStatus"
          AND "leaseExpiresAt" IS NOT NULL
          AND "leaseExpiresAt" <= NOW()
          AND ("retryCount" + 1) < ${params.maxAttempts}::int
        )
      )
      ${eventTypeFilterClause}
      ORDER BY
        COALESCE("nextRetryAt", "createdAt") ASC,
        "createdAt" ASC,
        "id" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${params.batchSize}::int
    )
    UPDATE "OutboxEvent" AS o
    SET
      "status" = 'PROCESSING'::"OutboxStatus",
      "leaseOwner" = ${params.leaseOwner},
      "leaseToken" = gen_random_uuid()::text,
      "leaseExpiresAt" = NOW() + make_interval(secs => (${params.leaseDurationMs}::double precision / 1000.0)),
      "retryCount" = CASE
        WHEN candidates."wasExpiredProcessing" THEN o."retryCount" + 1
        ELSE o."retryCount"
      END,
      "updatedAt" = NOW()
    FROM candidates
    WHERE o."id" = candidates."id"
    RETURNING
      o."id",
      o."aggregateType",
      o."aggregateId",
      o."eventType",
      o."payload",
      o."status",
      o."retryCount",
      o."lastError",
      o."nextRetryAt",
      o."leaseOwner",
      o."leaseToken",
      o."leaseExpiresAt",
      o."idempotencyKey",
      o."createdAt",
      o."updatedAt",
      candidates."wasExpiredProcessing" AS "reclaimedFromExpiredLease"
  `);

  const normalized = claimedRows.map(normalizeClaimedSqlRow).sort((left, right) => {
    const leftDue = (left.nextRetryAt ?? left.createdAt).getTime();
    const rightDue = (right.nextRetryAt ?? right.createdAt).getTime();
    if (leftDue !== rightDue) {
      return leftDue - rightDue;
    }

    const createdDiff = left.createdAt.getTime() - right.createdAt.getTime();
    if (createdDiff !== 0) {
      return createdDiff;
    }

    return left.id.localeCompare(right.id);
  });

  return {
    claimed: normalized,
    exhaustedFinalizedCount: exhaustedRows.length,
  };
}

export function normalizeOutboxSqlRecord(row: RawOutboxSqlRow) {
  return {
    id: row.id,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    eventType: row.eventType,
    payload: row.payload,
    status: row.status,
    retryCount: Number(row.retryCount),
    lastError: row.lastError,
    nextRetryAt: toOptionalDate(row.nextRetryAt),
    leaseOwner: row.leaseOwner,
    leaseToken: row.leaseToken,
    leaseExpiresAt: toOptionalDate(row.leaseExpiresAt),
    idempotencyKey: row.idempotencyKey,
    createdAt: toRequiredDate(row.createdAt),
    updatedAt: toRequiredDate(row.updatedAt),
  };
}

function normalizeClaimedSqlRow(row: ClaimedOutboxSqlRow): ClaimedOutboxEvent {
  const base = normalizeOutboxSqlRecord(row);
  return {
    ...base,
    status: 'PROCESSING',
    leaseOwner: row.leaseOwner,
    leaseToken: row.leaseToken,
    leaseExpiresAt: toRequiredDate(row.leaseExpiresAt),
    attemptNumber: base.retryCount + 1,
    reclaimedFromExpiredLease: Boolean(row.reclaimedFromExpiredLease),
  };
}

function toRequiredDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toOptionalDate(value: Date | string | null): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toRequiredDate(value);
}
