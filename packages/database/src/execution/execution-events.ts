import { Prisma, type ExecutionStatus, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
  requireWorkspaceMembership,
  type PrismaClientOrTransaction,
  type WorkspaceScopedActorContext,
} from '../access/workspace-access.js';
import {
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  normalizePaginationOptions,
  type PaginatedResult,
  type PaginationOptions,
} from '../repositories/pagination.js';
import {
  type ExecutionEventRecord,
  type ExecutionLifecycleEventType,
  type SanitizedExecutionFailureSummary,
} from './execution-lifecycle-types.js';

export const EXECUTION_EVENT_PAYLOAD_VERSION = 1 as const;

const EXECUTION_EVENT_SELECT = {
  id: true,
  executionId: true,
  type: true,
  payload: true,
  sequence: true,
  createdAt: true,
} as const;

export interface BuildExecutionLifecycleEventPayloadInput {
  readonly workerId: string;
  readonly fromStatus: ExecutionStatus;
  readonly toStatus: ExecutionStatus;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly hasOutput?: boolean;
  readonly error?: SanitizedExecutionFailureSummary;
}

export interface AppendExecutionEventInput {
  readonly executionId: string;
  readonly type: ExecutionLifecycleEventType;
  readonly payload: Prisma.InputJsonObject;
}

export function buildExecutionLifecycleEventPayload(
  input: BuildExecutionLifecycleEventPayloadInput,
): Prisma.InputJsonObject {
  return {
    schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
    workerId: input.workerId,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    workflowId: input.workflowId,
    workflowVersionId: input.workflowVersionId,
    ...(input.hasOutput !== undefined ? { hasOutput: input.hasOutput } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  } as unknown as Prisma.InputJsonObject;
}

/**
 * Appends a monotonically sequenced ExecutionEvent row inside an active transaction.
 *
 * LOCK ORDERING INVARIANT:
 * Callers MUST already hold a row-level `FOR UPDATE` lock on the parent `Execution` row
 * in the same transaction before invoking this helper.
 */
export async function appendExecutionEventTx(
  tx: PrismaClientOrTransaction,
  input: AppendExecutionEventInput,
): Promise<ExecutionEventRecord> {
  const maxRows = await tx.$queryRaw<Array<{ readonly maxSequence: number | bigint | null }>>(
    Prisma.sql`
      SELECT COALESCE(MAX("sequence"), 0) AS "maxSequence"
      FROM "ExecutionEvent"
      WHERE "executionId" = ${input.executionId}
    `,
  );

  const currentMax = Number(maxRows[0]?.maxSequence ?? 0);
  const nextSequence = currentMax + 1;

  try {
    return await tx.executionEvent.create({
      data: {
        executionId: input.executionId,
        type: input.type,
        payload: input.payload,
        sequence: nextSequence,
      },
      select: EXECUTION_EVENT_SELECT,
    });
  } catch (error) {
    throw mapPrismaRepositoryError(error, {
      conflictMessage: 'Concurrent execution event sequence allocation conflicted.',
    });
  }
}

/**
 * Tenant-safe repository for reading append-only ExecutionEvent history scoped strictly to actor.workspaceId.
 */
export class ExecutionEventRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Lists persisted ExecutionEvent records for an execution owned by actor.workspaceId
   * ordered deterministically by sequence ASC, id ASC.
   */
  public async listExecutionEvents(
    actor: WorkspaceScopedActorContext,
    executionId: string,
    options?: PaginationOptions,
  ): Promise<PaginatedResult<ExecutionEventRecord>> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(executionId, 'executionId');
    const { limit, cursor } = normalizePaginationOptions(options);

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'execution:read',
      );

      const parentExecution = await this.prisma.execution.findFirst({
        where: {
          id: executionId,
          workspaceId: actor.workspaceId,
        },
        select: { id: true },
      });

      if (!parentExecution) {
        throw new ResourceNotFoundError('Execution was not found.');
      }

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.executionEvent.findFirst({
          where: {
            id: cursor,
            executionId,
            execution: {
              workspaceId: actor.workspaceId,
            },
          },
          select: { id: true },
        });

        if (!cursorRow) {
          throw new ValidationFailedError('Invalid pagination cursor.', [
            {
              path: ['cursor'],
              message: 'Pagination cursor does not reference an event for this execution.',
            },
          ]);
        }
      }

      const rows = await this.prisma.executionEvent.findMany({
        where: {
          executionId,
          execution: {
            workspaceId: actor.workspaceId,
          },
        },
        orderBy: [{ sequence: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: EXECUTION_EVENT_SELECT,
      });

      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const lastItem = items[items.length - 1];

      return {
        items,
        nextCursor: hasMore && lastItem ? lastItem.id : null,
        hasMore,
      };
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Execution was not found.',
      });
    }
  }

  /**
   * Reads a single ExecutionEvent ensuring both executionId and actor.workspaceId ownership match.
   */
  public async getExecutionEvent(
    actor: WorkspaceScopedActorContext,
    executionId: string,
    eventId: string,
  ): Promise<ExecutionEventRecord> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(executionId, 'executionId');
    assertValidResourceId(eventId, 'eventId');

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'execution:read',
      );

      const event = await this.prisma.executionEvent.findFirst({
        where: {
          id: eventId,
          executionId,
          execution: {
            workspaceId: actor.workspaceId,
          },
        },
        select: EXECUTION_EVENT_SELECT,
      });

      if (!event) {
        throw new ResourceNotFoundError('Execution event was not found.');
      }

      return event;
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Execution event was not found.',
      });
    }
  }
}
