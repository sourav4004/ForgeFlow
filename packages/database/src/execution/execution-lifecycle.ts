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
import { appendExecutionEventTx, buildExecutionLifecycleEventPayload } from './execution-events.js';
import {
  parseAndSanitizeExecutionError,
  parseAndValidateExecutionOutput,
  validateExecutionRuntimeContext,
  type CompleteExecutionInput,
  type ExecutionTransitionResult,
  type FailExecutionInput,
  type StartExecutionInput,
  type TrustedExecutionRuntimeContext,
} from './execution-lifecycle-types.js';
import {
  assertValidExecutionTransition,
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
  readonly dbNow: Date | string;
}

/**
 * Internal persistence repository for Execution lifecycle transitions and atomic ExecutionEvent creation.
 *
 * SECURITY & ARCHITECTURE CONTRACT:
 * - Intended exclusively for trusted internal runtime infrastructure; never exposed as a public HTTP API.
 * - Requires explicit TrustedExecutionRuntimeContext (`{ workerId }`), which is not user auth and not
 *   distributed RUNNING execution ownership fencing (C3B OutboxEvent leases remain strictly separate).
 * - Preserves `workspaceId`, `workflowId`, `workflowVersionId`, `triggerType`, `input`, and `OutboxEvent` rows.
 * - Lock discipline: acquires `SELECT ... FOR UPDATE` on parent `Execution` FIRST, updates `Execution` with
 *   database-clock timestamps, then allocates `MAX(sequence) + 1` and inserts `ExecutionEvent` in the same tx.
 */
export class ExecutionLifecycleRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically transitions an execution from PENDING -> RUNNING, sets startedAt to DB NOW(),
   * and appends an EXECUTION_STARTED event.
   */
  public async startExecution(
    runtime: TrustedExecutionRuntimeContext,
    input: StartExecutionInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');

    return this.executeLifecycleTransition(executionId, ExecutionStatus.RUNNING, (tx, locked) => ({
      updateData: {
        status: ExecutionStatus.RUNNING,
        startedAt: locked.dbNow,
      },
      expectedFromStatus: ExecutionStatus.PENDING,
      eventPayload: buildExecutionLifecycleEventPayload({
        workerId: validRuntime.workerId,
        fromStatus: locked.status,
        toStatus: ExecutionStatus.RUNNING,
        workflowId: locked.workflowId,
        workflowVersionId: locked.workflowVersionId,
      }),
      tx,
    }));
  }

  /**
   * Atomically transitions an execution from RUNNING -> COMPLETED, sets completedAt to DB NOW(),
   * persists validated JSON output (preserving DbNull vs JsonNull), clears error to SQL NULL,
   * and appends an EXECUTION_COMPLETED event.
   */
  public async completeExecution(
    runtime: TrustedExecutionRuntimeContext,
    input: CompleteExecutionInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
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
    );
  }

  /**
   * Atomically transitions an execution from RUNNING -> FAILED, sets completedAt to DB NOW(),
   * persists sanitized structured error JSON, and appends an EXECUTION_FAILED event.
   */
  public async failExecution(
    runtime: TrustedExecutionRuntimeContext,
    input: FailExecutionInput,
  ): Promise<ExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertInputObject(input);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const parsedFailure = parseAndSanitizeExecutionError(input.error);

    return this.executeLifecycleTransition(executionId, ExecutionStatus.FAILED, (tx, locked) => ({
      updateData: {
        status: ExecutionStatus.FAILED,
        completedAt: locked.dbNow,
        error: parsedFailure.persistenceValue,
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
    }));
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
      readonly tx: PrismaClientOrTransaction;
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

        const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
        const { updateData, expectedFromStatus, eventPayload } = buildMutation(tx, {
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
