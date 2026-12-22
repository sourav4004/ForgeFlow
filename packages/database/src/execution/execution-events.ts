import {
  Prisma,
  type ApprovalStatus,
  type ExecutionStatus,
  type NodeExecutionStatus,
  type PrismaClient,
} from '../client.js';
import { type ApprovalEventType } from '../approval/approval-types.js';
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
  EXECUTION_LEASE_RECLAIMED_EVENT_TYPE,
  type ExecutionEventRecord,
  type ExecutionLifecycleEventType,
  type SanitizedExecutionFailureSummary,
} from './execution-lifecycle-types.js';
import { type NodeExecutionEventType } from './node-execution-types.js';
import { validatePublishedNodeId } from './node-execution-validation.js';

export const EXECUTION_EVENT_PAYLOAD_VERSION = 1 as const;

export const LLM_INVOCATION_EVENT_TYPES = [
  'LLM_INVOCATION_STARTED',
  'LLM_INVOCATION_RESPONSE_STORED',
  'LLM_INVOCATION_COMPLETED',
  'LLM_INVOCATION_OUTCOME_UNKNOWN',
  'LLM_INVOCATION_FAILED',
] as const;
export type LlmInvocationEventType = (typeof LLM_INVOCATION_EVENT_TYPES)[number];

export type AnyExecutionEventType =
  | ExecutionLifecycleEventType
  | typeof EXECUTION_LEASE_RECLAIMED_EVENT_TYPE
  | NodeExecutionEventType
  | ApprovalEventType
  | LlmInvocationEventType;

const EXECUTION_EVENT_SELECT = {
  id: true,
  executionId: true,
  type: true,
  payload: true,
  sequence: true,
  createdAt: true,
} as const;

export interface ExecutionEventListOptions extends PaginationOptions {
  readonly nodeId?: string;
}

export interface BuildExecutionLifecycleEventPayloadInput {
  readonly workerId: string;
  readonly fromStatus: ExecutionStatus;
  readonly toStatus: ExecutionStatus;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly hasOutput?: boolean;
  readonly rejectionPhase?: 'preflight';
  readonly error?: SanitizedExecutionFailureSummary;
}

export interface BuildExecutionLeaseReclaimedEventPayloadInput {
  readonly workerId: string;
  readonly previousLeaseOwner: string | null;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly leaseExpiresAt: string;
}

export interface BuildNodeAttemptEventPayloadInput {
  readonly workerId: string;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly attempt: number;
  readonly fromStatus: NodeExecutionStatus | null;
  readonly toStatus: NodeExecutionStatus;
  readonly hasInput?: boolean;
  readonly hasOutput?: boolean;
  readonly error?: SanitizedExecutionFailureSummary;
}

export interface BuildApprovalEventPayloadInput {
  readonly approvalRequestId: string;
  readonly nodeId: string;
  readonly nodeExecutionId: string;
  readonly nodeAttempt: number;
  readonly fromStatus: ApprovalStatus | null;
  readonly toStatus: ApprovalStatus;
  readonly workerId?: string;
  readonly actorUserId?: string;
  readonly assignedToUserId?: string | null;
  readonly hasDecisionPayload?: boolean;
  readonly reasonSummary?: string;
}

export interface AppendExecutionEventInput {
  readonly executionId: string;
  readonly type: AnyExecutionEventType;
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
    ...(input.rejectionPhase !== undefined ? { rejectionPhase: input.rejectionPhase } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  } as unknown as Prisma.InputJsonObject;
}

export function buildExecutionLeaseReclaimedEventPayload(
  input: BuildExecutionLeaseReclaimedEventPayloadInput,
): Prisma.InputJsonObject {
  return {
    schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
    workerId: input.workerId,
    previousLeaseOwner: input.previousLeaseOwner,
    workflowId: input.workflowId,
    workflowVersionId: input.workflowVersionId,
    leaseExpiresAt: input.leaseExpiresAt,
  } as unknown as Prisma.InputJsonObject;
}

export function buildNodeAttemptEventPayload(
  input: BuildNodeAttemptEventPayloadInput,
): Prisma.InputJsonObject {
  return {
    schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
    workerId: input.workerId,
    nodeId: input.nodeId,
    nodeType: input.nodeType,
    attempt: input.attempt,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    ...(input.hasInput !== undefined ? { hasInput: input.hasInput } : {}),
    ...(input.hasOutput !== undefined ? { hasOutput: input.hasOutput } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  } as unknown as Prisma.InputJsonObject;
}

/**
 * Builds a minimal versioned ExecutionEvent payload for ApprovalRequest lifecycle audit records.
 */
export function buildApprovalEventPayload(
  input: BuildApprovalEventPayloadInput,
): Prisma.InputJsonObject {
  return {
    schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
    approvalRequestId: input.approvalRequestId,
    nodeId: input.nodeId,
    nodeExecutionId: input.nodeExecutionId,
    nodeAttempt: input.nodeAttempt,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    ...(input.workerId !== undefined ? { workerId: input.workerId } : {}),
    ...(input.actorUserId !== undefined ? { actorUserId: input.actorUserId } : {}),
    ...(input.assignedToUserId !== undefined ? { assignedToUserId: input.assignedToUserId } : {}),
    ...(input.hasDecisionPayload !== undefined
      ? { hasDecisionPayload: input.hasDecisionPayload }
      : {}),
    ...(input.reasonSummary !== undefined ? { reasonSummary: input.reasonSummary } : {}),
  } as unknown as Prisma.InputJsonObject;
}

export interface BuildLlmInvocationEventPayloadInput {
  readonly invocationId: string;
  readonly workerId: string;
  readonly nodeId: string;
  readonly nodeExecutionId: string;
  readonly nodeAttempt: number;
  readonly provider: string;
  readonly model: string;
  readonly requestFingerprint: string;
  readonly status: string;
  readonly providerResponseId?: string | null;
  readonly hasResponse?: boolean;
  readonly error?: SanitizedExecutionFailureSummary;
}

export function buildLlmInvocationEventPayload(
  input: BuildLlmInvocationEventPayloadInput,
): Prisma.InputJsonObject {
  return {
    schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
    invocationId: input.invocationId,
    workerId: input.workerId,
    nodeId: input.nodeId,
    nodeExecutionId: input.nodeExecutionId,
    nodeAttempt: input.nodeAttempt,
    provider: input.provider,
    model: input.model,
    requestFingerprint: input.requestFingerprint,
    status: input.status,
    ...(input.providerResponseId ? { providerResponseId: input.providerResponseId } : {}),
    ...(input.hasResponse !== undefined ? { hasResponse: input.hasResponse } : {}),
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
    options?: ExecutionEventListOptions,
  ): Promise<PaginatedResult<ExecutionEventRecord>> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(executionId, 'executionId');
    const { limit, cursor } = normalizePaginationOptions(options);
    const nodeFilter =
      options?.nodeId !== undefined ? validatePublishedNodeId(options.nodeId) : undefined;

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

      const where: Prisma.ExecutionEventWhereInput = {
        executionId,
        execution: {
          workspaceId: actor.workspaceId,
        },
        ...(nodeFilter !== undefined
          ? {
              payload: {
                path: ['nodeId'],
                equals: nodeFilter,
              },
            }
          : {}),
      };

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.executionEvent.findFirst({
          where: {
            id: cursor,
            ...where,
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
        where,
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
