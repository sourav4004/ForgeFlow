import { randomUUID } from 'node:crypto';
import { ExecutionStatus, Prisma, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  type PrismaClientOrTransaction,
} from '../access/workspace-access.js';
import {
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  appendExecutionEventTx,
  buildExecutionLeaseReclaimedEventPayload,
  buildExecutionLifecycleEventPayload,
} from './execution-events.js';
import {
  EXECUTION_LEASE_RECLAIMED_EVENT_TYPE,
  parseAndSanitizeExecutionError,
  parseAndValidateExecutionOutput,
  validateExecutionLeaseDurationMs,
  validateExecutionRuntimeContext,
  validateExpectedExecutionLeaseToken,
  type CompleteExecutionInput,
  type ExecutionLeaseInfo,
  type ExecutionTransitionResult,
  type FailExecutionInput,
  type ReclaimExecutionLeaseInput,
  type RejectPendingExecutionPreflightInput,
  type RenewExecutionLeaseInput,
  type StartExecutionInput,
  type TrustedExecutionRuntimeContext,
} from './execution-lifecycle-types.js';
import {
  assertValidExecutionTransition,
  ExecutionTransitionConflictError,
  getExecutionLifecycleEventType,
} from './execution-transition-policy.js';
import { type ExecutionDetail } from './execution-types.js';

const EXECUTION_LIFECYCLE_DETAIL_SELECT = {
  id: true,
  workspaceId: true,
  workflowId: true,
  workflowVersionId: true,
  status: true,
  triggerType: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
  input: true,
  output: true,
  error: true,
} as const;

interface LockedExecutionRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly status: ExecutionStatus;
  readonly triggerType: string;
  readonly leaseOwner?: string | null;
  readonly leaseToken?: string | null;
  readonly leaseExpiresAt?: Date | string | null;
  readonly isLeaseActive?: boolean;
  readonly dbNow: Date | string;
}

/**
 * Internal persistence repository for Execution lifecycle transitions, lease ownership fencing,
 * expired RUNNING lease crash recovery, and atomic ExecutionEvent creation.
 */
export class ExecutionLifecycleRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically transitions an execution from PENDING -> RUNNING, sets startedAt to DB NOW(),
   * optionally acquires a worker execution lease, and appends an EXECUTION_STARTED event.
   */
  public async startExecution(
    runtime: TrustedExecutionRuntimeContext,
    input: StartExecutionInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const leaseDurationMs = validateExecutionLeaseDurationMs(input.leaseDurationMs);

    return this.executeLifecycleTransition(executionId, ExecutionStatus.RUNNING, (tx, locked) => {
      const leaseToken = randomUUID();
      const leaseExpiresAt = new Date(locked.dbNow.getTime() + leaseDurationMs);

      return {
        updateData: {
          status: ExecutionStatus.RUNNING,
          startedAt: locked.dbNow,
          leaseOwner: validRuntime.workerId,
          leaseToken,
          leaseExpiresAt,
        },
        expectedFromStatus: ExecutionStatus.PENDING,
        eventPayload: buildExecutionLifecycleEventPayload({
          workerId: validRuntime.workerId,
          fromStatus: locked.status,
          toStatus: ExecutionStatus.RUNNING,
          workflowId: locked.workflowId,
          workflowVersionId: locked.workflowVersionId,
        }),
        leaseToken,
        leaseExpiresAt,
        tx,
      };
    });
  }

  /**
   * Atomically transitions an execution from RUNNING -> COMPLETED, clears worker lease metadata,
   * sets completedAt to DB NOW(), persists validated JSON output, and appends EXECUTION_COMPLETED.
   */
  public async completeExecution(
    runtime: TrustedExecutionRuntimeContext,
    input: CompleteExecutionInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedLeaseToken = validateExpectedExecutionLeaseToken(input.expectedLeaseToken);
    const persistenceOutput = parseAndValidateExecutionOutput(input);

    return this.executeLifecycleTransition(
      executionId,
      ExecutionStatus.COMPLETED,
      (tx, locked) => ({
        updateData: {
          status: ExecutionStatus.COMPLETED,
          completedAt: locked.dbNow,
          output: persistenceOutput,
          error: Prisma.DbNull,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        },
        expectedFromStatus: ExecutionStatus.RUNNING,
        eventPayload: buildExecutionLifecycleEventPayload({
          workerId: validRuntime.workerId,
          fromStatus: locked.status,
          toStatus: ExecutionStatus.COMPLETED,
          workflowId: locked.workflowId,
          workflowVersionId: locked.workflowVersionId,
          hasOutput: persistenceOutput !== Prisma.DbNull,
        }),
        tx,
      }),
      { expectedLeaseOwner: validRuntime.workerId, expectedLeaseToken },
    );
  }

  /**
   * Atomically transitions an execution from RUNNING -> FAILED, clears worker lease metadata,
   * sets completedAt to DB NOW(), persists sanitized error JSON, and appends EXECUTION_FAILED.
   */
  public async failExecution(
    runtime: TrustedExecutionRuntimeContext,
    input: FailExecutionInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedLeaseToken = validateExpectedExecutionLeaseToken(input.expectedLeaseToken);
    const parsedFailure = parseAndSanitizeExecutionError(input.error);

    return this.executeLifecycleTransition(
      executionId,
      ExecutionStatus.FAILED,
      (tx, locked) => ({
        updateData: {
          status: ExecutionStatus.FAILED,
          completedAt: locked.dbNow,
          error: parsedFailure.persistenceValue,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        },
        expectedFromStatus: ExecutionStatus.RUNNING,
        eventPayload: buildExecutionLifecycleEventPayload({
          workerId: validRuntime.workerId,
          fromStatus: locked.status,
          toStatus: ExecutionStatus.FAILED,
          workflowId: locked.workflowId,
          workflowVersionId: locked.workflowVersionId,
          error: parsedFailure.summary,
        }),
        tx,
      }),
      { expectedLeaseOwner: validRuntime.workerId, expectedLeaseToken },
    );
  }

  /**
   * Narrowly controlled atomic `PENDING -> FAILED` transition for deterministic worker preflight
   * incompatibility rejections (for example, legacy/pre-existing unsupported executions).
   *
   * Never weakens `PERMITTED_EXECUTION_TRANSITIONS[PENDING]` broadly, never starts a node,
   * never executes external providers, and refuses to overwrite active or terminal executions.
   */
  public async rejectPendingExecutionPreflight(
    runtime: TrustedExecutionRuntimeContext,
    input: RejectPendingExecutionPreflightInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const parsedFailure = parseAndSanitizeExecutionError(input.error);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedExecutionRow[]>(Prisma.sql`
          SELECT
            "id",
            "workspaceId",
            "workflowId",
            "workflowVersionId",
            "status",
            "triggerType",
            "leaseOwner",
            "leaseToken",
            "leaseExpiresAt",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
            NOW() AS "dbNow"
          FROM "Execution"
          WHERE "id" = ${executionId}
          FOR UPDATE
        `);

        const row = lockedRows[0];
        if (!row) {
          throw new ResourceNotFoundError('Execution was not found.');
        }

        if (row.status !== ExecutionStatus.PENDING) {
          if (
            row.status === ExecutionStatus.COMPLETED ||
            row.status === ExecutionStatus.FAILED ||
            row.status === ExecutionStatus.CANCELLED
          ) {
            throw new ExecutionTransitionConflictError(
              'ALREADY_TERMINAL',
              row.status,
              ExecutionStatus.FAILED,
              `Execution is already in terminal status ${row.status} and cannot be rejected in preflight.`,
            );
          }

          if (row.status === ExecutionStatus.RUNNING) {
            throw new ExecutionTransitionConflictError(
              'ALREADY_RUNNING',
              row.status,
              ExecutionStatus.FAILED,
              'Execution is already RUNNING and cannot be rejected via PENDING preflight transition.',
            );
          }

          throw new ExecutionTransitionConflictError(
            'DEFERRED_STATE',
            row.status,
            ExecutionStatus.FAILED,
            `Execution in status ${row.status} cannot be rejected via PENDING preflight transition.`,
          );
        }

        const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);

        const updatedExecution = await tx.execution.update({
          where: {
            id: row.id,
            status: ExecutionStatus.PENDING,
          },
          data: {
            status: ExecutionStatus.FAILED,
            startedAt: null,
            completedAt: dbNow,
            error: parsedFailure.persistenceValue,
            leaseOwner: null,
            leaseToken: null,
            leaseExpiresAt: null,
          },
          select: EXECUTION_LIFECYCLE_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: row.id,
          type: 'EXECUTION_FAILED',
          payload: buildExecutionLifecycleEventPayload({
            workerId: validRuntime.workerId,
            fromStatus: ExecutionStatus.PENDING,
            toStatus: ExecutionStatus.FAILED,
            workflowId: row.workflowId,
            workflowVersionId: row.workflowVersionId,
            rejectionPhase: 'preflight',
            error: parsedFailure.summary,
          }),
        });

        return {
          execution: updatedExecution,
          event,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Preflight execution rejection conflicted concurrently.',
        notFoundMessage: 'Execution was not found.',
      });
    }
  }

  /**
   * Reclaims a crashed worker's expired RUNNING execution lease under row-level FOR UPDATE lock.
   * Refuses non-RUNNING rows, unleased RUNNING rows, and unexpired active leases.
   */
  public async reclaimExpiredExecutionLease(
    runtime: TrustedExecutionRuntimeContext,
    input: ReclaimExecutionLeaseInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const leaseDurationMs = validateExecutionLeaseDurationMs(input.leaseDurationMs);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedExecutionRow[]>(Prisma.sql`
          SELECT
            "id",
            "workspaceId",
            "workflowId",
            "workflowVersionId",
            "status",
            "triggerType",
            "leaseOwner",
            "leaseToken",
            "leaseExpiresAt",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
            NOW() AS "dbNow"
          FROM "Execution"
          WHERE "id" = ${executionId}
          FOR UPDATE
        `);

        const row = lockedRows[0];
        if (!row) {
          throw new ResourceNotFoundError('Execution was not found.');
        }

        if (row.status !== ExecutionStatus.RUNNING) {
          assertValidExecutionTransition(row.status, ExecutionStatus.RUNNING);
        }

        if (
          row.leaseExpiresAt === null ||
          row.leaseExpiresAt === undefined ||
          Boolean(row.isLeaseActive)
        ) {
          throw new ExecutionTransitionConflictError(
            'ALREADY_RUNNING',
            row.status,
            ExecutionStatus.RUNNING,
            'Execution currently holds an active worker lease and cannot be reclaimed.',
          );
        }

        const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
        const nextLeaseToken = randomUUID();
        const nextLeaseExpiresAt = new Date(dbNow.getTime() + leaseDurationMs);

        const updatedExecution = await tx.execution.update({
          where: {
            id: row.id,
            status: ExecutionStatus.RUNNING,
          },
          data: {
            leaseOwner: validRuntime.workerId,
            leaseToken: nextLeaseToken,
            leaseExpiresAt: nextLeaseExpiresAt,
          },
          select: EXECUTION_LIFECYCLE_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: row.id,
          type: EXECUTION_LEASE_RECLAIMED_EVENT_TYPE,
          payload: buildExecutionLeaseReclaimedEventPayload({
            workerId: validRuntime.workerId,
            previousLeaseOwner: row.leaseOwner ?? null,
            workflowId: row.workflowId,
            workflowVersionId: row.workflowVersionId,
            leaseExpiresAt: nextLeaseExpiresAt.toISOString(),
          }),
        });

        return {
          execution: updatedExecution,
          event,
          leaseToken: nextLeaseToken,
          leaseExpiresAt: nextLeaseExpiresAt,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Execution lease reclaim conflicted concurrently.',
        notFoundMessage: 'Execution was not found.',
      });
    }
  }

  /**
   * Extends the expiration deadline of an active worker execution lease.
   */
  public async renewExecutionLease(
    runtime: TrustedExecutionRuntimeContext,
    input: RenewExecutionLeaseInput,
  ): Promise<ExecutionLeaseInfo> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const leaseToken = validateExpectedExecutionLeaseToken(input.leaseToken);
    const leaseDurationMs = validateExecutionLeaseDurationMs(input.leaseDurationMs);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedExecutionRow[]>(Prisma.sql`
          SELECT
            "id",
            "workspaceId",
            "workflowId",
            "workflowVersionId",
            "status",
            "triggerType",
            "leaseOwner",
            "leaseToken",
            "leaseExpiresAt",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
            NOW() AS "dbNow"
          FROM "Execution"
          WHERE "id" = ${executionId}
          FOR UPDATE
        `);

        const row = lockedRows[0];
        if (!row) {
          throw new ResourceNotFoundError('Execution was not found.');
        }

        if (
          row.status !== ExecutionStatus.RUNNING ||
          row.leaseOwner !== validRuntime.workerId ||
          row.leaseToken !== leaseToken ||
          !row.isLeaseActive
        ) {
          throw new ExecutionTransitionConflictError(
            'LEASE_CONFLICT',
            row.status,
            ExecutionStatus.RUNNING,
            'Execution lease could not be renewed because ownership expired or changed.',
          );
        }

        const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
        const nextLeaseExpiresAt = new Date(dbNow.getTime() + leaseDurationMs);

        await tx.execution.update({
          where: { id: row.id },
          data: { leaseExpiresAt: nextLeaseExpiresAt },
          select: { id: true },
        });

        return {
          leaseOwner: validRuntime.workerId,
          leaseToken,
          leaseExpiresAt: nextLeaseExpiresAt,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Execution lease renewal conflicted concurrently.',
        notFoundMessage: 'Execution was not found.',
      });
    }
  }

  /**
   * Lists RUNNING execution IDs whose DB-clock worker lease has expired.
   */
  public async findExpiredRunningExecutionIds(limit = 20): Promise<readonly string[]> {
    const boundedLimit = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 20;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ readonly id: string }>>(Prisma.sql`
        SELECT "id"
        FROM "Execution"
        WHERE "status" = 'RUNNING'::"ExecutionStatus"
          AND "leaseExpiresAt" IS NOT NULL
          AND "leaseExpiresAt" <= NOW()
        ORDER BY "leaseExpiresAt" ASC, "id" ASC
        LIMIT ${boundedLimit}::int
      `);
      return rows.map((row) => row.id);
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Internal diagnostic read for execution lifecycle state by executionId.
   */
  public async getExecutionLifecycleState(executionId: string): Promise<ExecutionDetail | null> {
    const validExecutionId = assertValidResourceId(executionId, 'executionId');

    try {
      return await this.prisma.execution.findUnique({
        where: { id: validExecutionId },
        select: EXECUTION_LIFECYCLE_DETAIL_SELECT,
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  private async executeLifecycleTransition(
    executionId: string,
    targetStatus: ExecutionStatus,
    buildMutation: (
      tx: PrismaClientOrTransaction,
      locked: {
        readonly id: string;
        readonly workflowId: string;
        readonly workflowVersionId: string;
        readonly status: ExecutionStatus;
        readonly dbNow: Date;
      },
    ) => {
      readonly updateData: Prisma.ExecutionUpdateInput;
      readonly expectedFromStatus: ExecutionStatus;
      readonly eventPayload: Prisma.InputJsonObject;
      readonly leaseToken?: string | null;
      readonly leaseExpiresAt?: Date | null;
      readonly tx: PrismaClientOrTransaction;
    },
    leaseCheck?: {
      readonly expectedLeaseOwner: string;
      readonly expectedLeaseToken: string;
    },
  ): Promise<ExecutionTransitionResult> {
    const eventType = getExecutionLifecycleEventType(targetStatus);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedExecutionRow[]>(Prisma.sql`
          SELECT
            "id",
            "workspaceId",
            "workflowId",
            "workflowVersionId",
            "status",
            "triggerType",
            "leaseOwner",
            "leaseToken",
            "leaseExpiresAt",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
            NOW() AS "dbNow"
          FROM "Execution"
          WHERE "id" = ${executionId}
          FOR UPDATE
        `);

        const row = lockedRows[0];
        if (!row) {
          throw new ResourceNotFoundError('Execution was not found.');
        }

        assertValidExecutionTransition(row.status, targetStatus);

        if (targetStatus === ExecutionStatus.COMPLETED || targetStatus === ExecutionStatus.FAILED) {
          if (
            leaseCheck === undefined ||
            !row.leaseToken ||
            !row.leaseOwner ||
            !row.leaseExpiresAt ||
            row.leaseToken !== leaseCheck.expectedLeaseToken ||
            row.leaseOwner !== leaseCheck.expectedLeaseOwner ||
            !row.isLeaseActive
          ) {
            throw new ExecutionTransitionConflictError(
              'LEASE_CONFLICT',
              row.status,
              targetStatus,
              'Execution worker lease is missing, expired, or held by another worker.',
            );
          }
        }

        const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
        const { updateData, expectedFromStatus, eventPayload, leaseToken, leaseExpiresAt } =
          buildMutation(tx, {
            id: row.id,
            workflowId: row.workflowId,
            workflowVersionId: row.workflowVersionId,
            status: row.status,
            dbNow,
          });

        const updatedExecution = await tx.execution.update({
          where: {
            id: row.id,
            status: expectedFromStatus,
          },
          data: updateData,
          select: EXECUTION_LIFECYCLE_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: row.id,
          type: eventType,
          payload: eventPayload,
        });

        return {
          execution: updatedExecution,
          event,
          ...(leaseToken !== undefined ? { leaseToken } : {}),
          ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Execution transition conflicted concurrently.',
        notFoundMessage: 'Execution was not found.',
      });
    }
  }
}

function assertInputObject(input: unknown): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationFailedError('Execution transition input must be an object.', [
      {
        path: [],
        message: 'input must be a non-null plain object.',
      },
    ]);
  }
}
