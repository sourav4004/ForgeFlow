import { validateWorkflowRuntimeCompatibility } from '@flowforge/workflow-core';
import { ExecutionStatus, Prisma, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
  requireWorkspaceMembership,
  type PrismaClientOrTransaction,
  type WorkspaceScopedActorContext,
} from '../access/workspace-access.js';
import {
  ConflictError,
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
  WorkflowRuntimeUnsupportedError,
} from '../errors/repository-errors.js';
import {
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  EXECUTION_REQUESTED_PAYLOAD_VERSION,
} from '../outbox/outbox-event-types.js';
import {
  classifyOutboxUniqueConflict,
  insertExecutionRequestedOutboxEvent,
} from '../outbox/transactional-outbox.js';
import { normalizePaginationOptions, type PaginatedResult } from '../repositories/pagination.js';
import {
  type CreateExecutionRequestInput,
  type CreateExecutionRequestResult,
  type ExecutionDetail,
  type ExecutionListOptions,
  type ExecutionSummary,
  type SupportedExecutionTriggerType,
} from './execution-types.js';
import {
  computeExecutionRequestFingerprint,
  deriveNamespacedOutboxIdempotencyKey,
  parseAndValidateExecutionJsonInput,
  validateExecutionStatusFilter,
  validateExecutionTriggerType,
  validateIdempotencyKey,
} from './execution-validation.js';

const EXECUTION_SUMMARY_SELECT = {
  id: true,
  workspaceId: true,
  workflowId: true,
  workflowVersionId: true,
  status: true,
  triggerType: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
} as const;

const EXECUTION_DETAIL_SELECT = {
  ...EXECUTION_SUMMARY_SELECT,
  input: true,
  output: true,
  error: true,
} as const;

const EXISTING_OUTBOX_SELECT = {
  id: true,
  aggregateType: true,
  aggregateId: true,
  eventType: true,
  payload: true,
} as const;

interface ExistingOutboxRecord {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.JsonValue;
}

interface ExpectedIdempotentExecutionContext {
  readonly actorUserId: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly triggerType: SupportedExecutionTriggerType;
  readonly requestFingerprint: string;
}

/**
 * Tenant-safe repository for creating queued workflow execution requests atomically with
 * transactional outbox events, and querying tenant-scoped execution records.
 *
 * SECURITY & TRANSACTION CONTRACT:
 * - Requires a verified WorkspaceScopedActorContext from an upstream auth boundary.
 * - Requires a non-empty caller-supplied idempotencyKey (`[A-Za-z0-9._:-]{1,128}`), hashed
 *   with workspace scope into `OutboxEvent.idempotencyKey`. Never generates random keys or
 *   inserts nullable idempotency keys for manual execution initiation.
 * - Deduplication persists only while the corresponding OutboxEvent record is retained;
 *   OutboxEvent polling, claiming, deletion, and worker dispatch belong to Phase 2C-C3B / Phase 3.
 * - Never executes workflows directly or mutates Execution runtime status.
 * - Concurrent idempotency collisions roll back the aborted transaction and resolve fail-closed
 *   in one fresh independently authorized transaction verifying full payload and execution identity.
 */
export class ExecutionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Creates a queued Execution row and its EXECUTION_REQUESTED OutboxEvent in one PostgreSQL transaction,
   * or reuses an existing matching execution when idempotencyKey matches an identical authorized request.
   */
  public async createExecutionRequest(
    actor: WorkspaceScopedActorContext,
    input: CreateExecutionRequestInput,
  ): Promise<CreateExecutionRequestResult> {
    assertValidWorkspaceScopedActorContext(actor);

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ValidationFailedError('Execution request input payload must be an object.', [
        {
          path: [],
          message: 'input must be a non-null plain object.',
        },
      ]);
    }

    assertValidResourceId(input.workflowId, 'workflowId');
    assertValidResourceId(input.workflowVersionId, 'workflowVersionId');

    const triggerType = validateExecutionTriggerType(input.triggerType);
    const rawIdempotencyKey = validateIdempotencyKey(input.idempotencyKey);
    const parsedInput = parseAndValidateExecutionJsonInput(input);
    const namespacedIdempotencyKey = deriveNamespacedOutboxIdempotencyKey(
      actor.workspaceId,
      rawIdempotencyKey,
    );

    const requestFingerprint = computeExecutionRequestFingerprint({
      actorUserId: actor.actorUserId,
      workspaceId: actor.workspaceId,
      workflowId: input.workflowId,
      workflowVersionId: input.workflowVersionId,
      triggerType,
      inputDescriptor: parsedInput.canonicalDescriptor,
    });

    const expectedContext: ExpectedIdempotentExecutionContext = {
      actorUserId: actor.actorUserId,
      workspaceId: actor.workspaceId,
      workflowId: input.workflowId,
      workflowVersionId: input.workflowVersionId,
      triggerType,
      requestFingerprint,
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'execution:start',
        );

        const version = await tx.workflowVersion.findFirst({
          where: {
            id: input.workflowVersionId,
            workflowId: input.workflowId,
            workflow: {
              workspaceId: actor.workspaceId,
            },
          },
          select: {
            id: true,
            workflowId: true,
            definition: true,
          },
        });

        if (!version) {
          throw new ResourceNotFoundError('Workflow version was not found in this workspace.');
        }

        const existingOutbox = await tx.outboxEvent.findUnique({
          where: { idempotencyKey: namespacedIdempotencyKey },
          select: EXISTING_OUTBOX_SELECT,
        });

        if (existingOutbox) {
          return this.resolveIdempotentOutboxMatch(tx, existingOutbox, expectedContext);
        }

        // Validate runtime compatibility strictly on NEW execution requests after auth,
        // tenant-scoped version lookup, and idempotent replay checks so existing keys still
        // replay cleanly even if supported runtime shapes later evolve.
        const compatibility = validateWorkflowRuntimeCompatibility(version.definition);
        if (compatibility.status === 'incompatible') {
          const primaryMessage =
            compatibility.issues[0]?.message ??
            'Published workflow version is not compatible with the current execution runtime.';
          throw new WorkflowRuntimeUnsupportedError(
            primaryMessage,
            compatibility.issues.map((issue) => ({
              code: issue.code,
              path: issue.path,
              message: issue.message,
            })),
          );
        }

        const execution = await tx.execution.create({
          data: {
            workspaceId: actor.workspaceId,
            workflowId: version.workflowId,
            workflowVersionId: version.id,
            status: ExecutionStatus.PENDING,
            triggerType,
            input: parsedInput.persistenceValue,
            startedAt: null,
            completedAt: null,
          },
          select: EXECUTION_DETAIL_SELECT,
        });

        const outboxEvent = await insertExecutionRequestedOutboxEvent(tx, {
          executionId: execution.id,
          workspaceId: actor.workspaceId,
          workflowId: version.workflowId,
          workflowVersionId: version.id,
          triggerType,
          requestedByUserId: actor.actorUserId,
          requestFingerprint,
          idempotencyKey: namespacedIdempotencyKey,
          nextRetryAt: execution.createdAt,
        });

        return {
          status: 'created',
          execution,
          outboxEventId: outboxEvent.id,
        };
      });
    } catch (error) {
      const conflictClassification = classifyOutboxUniqueConflict(error);
      if (
        conflictClassification === 'confirmed' ||
        conflictClassification === 'candidate_unstructured_p2002'
      ) {
        return this.recoverIdempotentConflict(
          actor,
          namespacedIdempotencyKey,
          expectedContext,
          error,
        );
      }

      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Execution request conflicted with an existing record.',
        notFoundMessage: 'Workflow version was not found in this workspace.',
      });
    }
  }

  /**
   * Reads a single execution scoped strictly to actor.workspaceId.
   * Rejects cross-workspace or missing IDs with ResourceNotFoundError.
   */
  public async getExecutionById(
    actor: WorkspaceScopedActorContext,
    executionId: string,
  ): Promise<ExecutionDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(executionId, 'executionId');

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'execution:read',
      );

      const execution = await this.prisma.execution.findFirst({
        where: {
          id: executionId,
          workspaceId: actor.workspaceId,
        },
        select: EXECUTION_DETAIL_SELECT,
      });

      if (!execution) {
        throw new ResourceNotFoundError('Execution was not found.');
      }

      return execution;
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Execution was not found.',
      });
    }
  }

  /**
   * Lists executions belonging exclusively to actor.workspaceId using bounded deterministic cursor pagination.
   */
  public async listExecutions(
    actor: WorkspaceScopedActorContext,
    options?: ExecutionListOptions,
  ): Promise<PaginatedResult<ExecutionSummary>> {
    assertValidWorkspaceScopedActorContext(actor);
    const { limit, cursor } = normalizePaginationOptions(options);

    if (options?.workflowId !== undefined) {
      assertValidResourceId(options.workflowId, 'workflowId');
    }
    if (options?.workflowVersionId !== undefined) {
      assertValidResourceId(options.workflowVersionId, 'workflowVersionId');
    }
    const statusFilter =
      options?.status !== undefined ? validateExecutionStatusFilter(options.status) : undefined;

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'execution:read',
      );

      const where: Prisma.ExecutionWhereInput = {
        workspaceId: actor.workspaceId,
        ...(options?.workflowId !== undefined ? { workflowId: options.workflowId } : {}),
        ...(options?.workflowVersionId !== undefined
          ? { workflowVersionId: options.workflowVersionId }
          : {}),
        ...(statusFilter !== undefined ? { status: statusFilter } : {}),
      };

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.execution.findFirst({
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
              message:
                'Pagination cursor does not reference a matching execution in this workspace.',
            },
          ]);
        }
      }

      const rows = await this.prisma.execution.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: EXECUTION_SUMMARY_SELECT,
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
      throw mapPrismaRepositoryError(error);
    }
  }

  private async recoverIdempotentConflict(
    actor: WorkspaceScopedActorContext,
    namespacedIdempotencyKey: string,
    expectedContext: ExpectedIdempotentExecutionContext,
    originalError: unknown,
  ): Promise<CreateExecutionRequestResult> {
    try {
      return await this.prisma.$transaction(async (recoveryTx) => {
        await requireWorkspaceMembership(
          recoveryTx,
          actor.actorUserId,
          actor.workspaceId,
          'execution:start',
        );

        const existingOutbox = await recoveryTx.outboxEvent.findUnique({
          where: { idempotencyKey: namespacedIdempotencyKey },
          select: EXISTING_OUTBOX_SELECT,
        });

        if (!existingOutbox) {
          throw new ConflictError(
            'Execution request conflicted concurrently and the competing record is unavailable.',
            { cause: originalError },
          );
        }

        return this.resolveIdempotentOutboxMatch(recoveryTx, existingOutbox, expectedContext);
      });
    } catch (recoveryError) {
      throw mapPrismaRepositoryError(recoveryError);
    }
  }

  private async resolveIdempotentOutboxMatch(
    tx: PrismaClientOrTransaction,
    existingOutbox: ExistingOutboxRecord,
    expected: ExpectedIdempotentExecutionContext,
  ): Promise<CreateExecutionRequestResult> {
    const payload = parseExistingOutboxPayload(existingOutbox.payload);

    if (
      existingOutbox.eventType !== EXECUTION_REQUESTED_EVENT_TYPE ||
      existingOutbox.aggregateType !== EXECUTION_AGGREGATE_TYPE ||
      payload === null ||
      existingOutbox.aggregateId !== payload.executionId ||
      payload.schemaVersion !== EXECUTION_REQUESTED_PAYLOAD_VERSION ||
      payload.workspaceId !== expected.workspaceId ||
      payload.workflowId !== expected.workflowId ||
      payload.workflowVersionId !== expected.workflowVersionId ||
      payload.triggerType !== expected.triggerType ||
      payload.requestedByUserId !== expected.actorUserId ||
      payload.requestFingerprint !== expected.requestFingerprint
    ) {
      throw new ConflictError(
        'Idempotency key has already been used for a different execution request.',
      );
    }

    const execution = await tx.execution.findFirst({
      where: {
        id: payload.executionId,
        workspaceId: expected.workspaceId,
        workflowId: expected.workflowId,
        workflowVersionId: expected.workflowVersionId,
        triggerType: expected.triggerType,
      },
      select: EXECUTION_DETAIL_SELECT,
    });

    if (!execution) {
      throw new ConflictError('Idempotent outbox record references an unavailable execution.');
    }

    return {
      status: 'reused_existing',
      execution,
      outboxEventId: existingOutbox.id,
    };
  }
}

function parseExistingOutboxPayload(payload: Prisma.JsonValue): {
  readonly schemaVersion: number;
  readonly executionId: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly triggerType: string;
  readonly requestedByUserId: string;
  readonly requestFingerprint: string;
} | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  if (
    typeof record.schemaVersion !== 'number' ||
    typeof record.executionId !== 'string' ||
    typeof record.workspaceId !== 'string' ||
    typeof record.workflowId !== 'string' ||
    typeof record.workflowVersionId !== 'string' ||
    typeof record.triggerType !== 'string' ||
    typeof record.requestedByUserId !== 'string' ||
    typeof record.requestFingerprint !== 'string'
  ) {
    return null;
  }

  return {
    schemaVersion: record.schemaVersion,
    executionId: record.executionId,
    workspaceId: record.workspaceId,
    workflowId: record.workflowId,
    workflowVersionId: record.workflowVersionId,
    triggerType: record.triggerType,
    requestedByUserId: record.requestedByUserId,
    requestFingerprint: record.requestFingerprint,
  };
}
