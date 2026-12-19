import { WorkflowGraphSchema } from '@flowforge/contracts';
import { ExecutionStatus, NodeExecutionStatus, Prisma, type PrismaClient } from '../client.js';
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
import { normalizePaginationOptions, type PaginatedResult } from '../repositories/pagination.js';
import { appendExecutionEventTx, buildNodeAttemptEventPayload } from './execution-events.js';
import {
  parseAndSanitizeExecutionError,
  validateExecutionRuntimeContext,
  validateExpectedExecutionLeaseToken,
  type TrustedExecutionRuntimeContext,
} from './execution-lifecycle-types.js';
import {
  type BeginNextNodeAttemptInput,
  type CompleteNodeAttemptInput,
  type FailNodeAttemptInput,
  type NodeExecutionDetail,
  type NodeExecutionListOptions,
  type NodeExecutionSummary,
  type NodeExecutionTransitionResult,
  type StartNodeAttemptInput,
} from './node-execution-types.js';
import {
  parseAndValidateNodeInput,
  parseAndValidateNodeOutput,
  validateExpectedAttemptNumber,
  validateMaxNodeAttempts,
  validateNodeExecutionStatusFilter,
  validatePublishedNodeId,
} from './node-execution-validation.js';
import {
  assertParentExecutionRunning,
  assertValidNodeAttemptTransition,
  getNodeExecutionEventType,
  NodeExecutionConflictError,
} from './node-transition-policy.js';

const NODE_EXECUTION_SUMMARY_SELECT = {
  id: true,
  executionId: true,
  nodeId: true,
  nodeType: true,
  status: true,
  attempt: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

const NODE_EXECUTION_DETAIL_SELECT = {
  ...NODE_EXECUTION_SUMMARY_SELECT,
  input: true,
  output: true,
  error: true,
} as const;

interface LockedExecutionParentRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly status: ExecutionStatus;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: Date | string | null;
  readonly isLeaseActive: boolean;
  readonly dbNow: Date | string;
}

interface LockedNodeExecutionRow {
  readonly id: string;
  readonly nodeType: string;
  readonly status: NodeExecutionStatus;
  readonly attempt: number;
}

interface VerifiedNodeTransactionContext {
  readonly executionId: string;
  readonly publishedNodeType: string;
  readonly dbNow: Date;
  readonly current: LockedNodeExecutionRow | null;
}

/**
 * Internal checkpoint persistence and tenant-safe read repository for NodeExecution rows.
 *
 * SECURITY & CONCURRENCY CONTRACT:
 * - Single durable row per logical node in an execution (`@@unique([executionId, nodeId])`);
 *   historical attempt transitions live in append-only `ExecutionEvent` rows.
 * - Lock order across all mutations is strictly `Execution (FOR UPDATE) -> NodeExecution (FOR UPDATE) -> ExecutionEvent`.
 * - Verifies parent `Execution.status === RUNNING` and validates `nodeId` against immutable
 *   `WorkflowVersion.definition` (never `Workflow.draftGraph` or caller-supplied `nodeType`).
 * - Mutations require `TrustedExecutionRuntimeContext` (`{ workerId }`) AND the active
 *   `expectedExecutionLeaseToken`, verified under the parent `Execution` `FOR UPDATE` lock
 *   against `leaseOwner`, `leaseToken`, and PostgreSQL-clock `leaseExpiresAt > NOW()`.
 * - Tenant-scoped reads enforce `execution:read` membership and `Execution.workspaceId`.
 */
export class NodeExecutionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Creates or starts attempt 1 of a published workflow node while parent Execution is RUNNING.
   */
  public async startNodeAttempt(
    runtime: TrustedExecutionRuntimeContext,
    input: StartNodeAttemptInput,
  ): Promise<NodeExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertNonNullObject(input, 'StartNodeAttemptInput');
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedExecutionLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);
    const parsedInput = parseAndValidateNodeInput(input);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const ctx = await this.lockAndVerifyNodeContext(
          tx,
          executionId,
          nodeId,
          validRuntime.workerId,
          expectedExecutionLeaseToken,
        );

        if (ctx.current === null) {
          assertValidNodeAttemptTransition(null, NodeExecutionStatus.RUNNING, null);

          const created = await tx.nodeExecution.create({
            data: {
              executionId: ctx.executionId,
              nodeId,
              nodeType: ctx.publishedNodeType,
              status: NodeExecutionStatus.RUNNING,
              attempt: 1,
              input: parsedInput,
              output: Prisma.DbNull,
              error: Prisma.DbNull,
              startedAt: ctx.dbNow,
              completedAt: null,
            },
            select: NODE_EXECUTION_DETAIL_SELECT,
          });

          const event = await appendExecutionEventTx(tx, {
            executionId: ctx.executionId,
            type: getNodeExecutionEventType(NodeExecutionStatus.RUNNING),
            payload: buildNodeAttemptEventPayload({
              workerId: validRuntime.workerId,
              nodeId,
              nodeType: created.nodeType,
              attempt: 1,
              fromStatus: null,
              toStatus: NodeExecutionStatus.RUNNING,
              hasInput: parsedInput !== Prisma.DbNull,
            }),
          });

          return { nodeExecution: created, event };
        }

        if (ctx.current.status === NodeExecutionStatus.FAILED) {
          throw new NodeExecutionConflictError(
            'ALREADY_STARTED',
            'Node attempt 1 already FAILED; use beginNextNodeAttempt to start an explicit retry.',
            { nodeStatus: ctx.current.status, currentAttempt: ctx.current.attempt },
          );
        }

        assertValidNodeAttemptTransition(
          ctx.current.status,
          NodeExecutionStatus.RUNNING,
          ctx.current.attempt,
          1,
        );

        const updated = await tx.nodeExecution.update({
          where: {
            id: ctx.current.id,
            executionId: ctx.executionId,
            nodeId,
            status: NodeExecutionStatus.PENDING,
            attempt: 1,
          },
          data: {
            status: NodeExecutionStatus.RUNNING,
            input: parsedInput,
            output: Prisma.DbNull,
            error: Prisma.DbNull,
            startedAt: ctx.dbNow,
            completedAt: null,
          },
          select: NODE_EXECUTION_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: ctx.executionId,
          type: getNodeExecutionEventType(NodeExecutionStatus.RUNNING),
          payload: buildNodeAttemptEventPayload({
            workerId: validRuntime.workerId,
            nodeId,
            nodeType: updated.nodeType,
            attempt: 1,
            fromStatus: NodeExecutionStatus.PENDING,
            toStatus: NodeExecutionStatus.RUNNING,
            hasInput: parsedInput !== Prisma.DbNull,
          }),
        });

        return { nodeExecution: updated, event };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Node execution checkpoint already exists or conflicted concurrently.',
        notFoundMessage: 'Execution or published workflow node was not found.',
      });
    }
  }

  /**
   * Completes an active RUNNING node attempt when `expectedAttempt` matches `current.attempt`.
   */
  public async completeNodeAttempt(
    runtime: TrustedExecutionRuntimeContext,
    input: CompleteNodeAttemptInput,
  ): Promise<NodeExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertNonNullObject(input, 'CompleteNodeAttemptInput');
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedExecutionLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);
    const expectedAttempt = validateExpectedAttemptNumber(input.expectedAttempt);
    const parsedOutput = parseAndValidateNodeOutput(input);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const ctx = await this.lockAndVerifyNodeContext(
          tx,
          executionId,
          nodeId,
          validRuntime.workerId,
          expectedExecutionLeaseToken,
        );

        if (!ctx.current) {
          throw new ResourceNotFoundError('Node execution checkpoint was not found.');
        }

        assertValidNodeAttemptTransition(
          ctx.current.status,
          NodeExecutionStatus.COMPLETED,
          ctx.current.attempt,
          expectedAttempt,
        );

        const updated = await tx.nodeExecution.update({
          where: {
            id: ctx.current.id,
            executionId: ctx.executionId,
            nodeId,
            status: NodeExecutionStatus.RUNNING,
            attempt: expectedAttempt,
          },
          data: {
            status: NodeExecutionStatus.COMPLETED,
            completedAt: ctx.dbNow,
            output: parsedOutput,
            error: Prisma.DbNull,
          },
          select: NODE_EXECUTION_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: ctx.executionId,
          type: getNodeExecutionEventType(NodeExecutionStatus.COMPLETED),
          payload: buildNodeAttemptEventPayload({
            workerId: validRuntime.workerId,
            nodeId,
            nodeType: updated.nodeType,
            attempt: expectedAttempt,
            fromStatus: ctx.current.status,
            toStatus: NodeExecutionStatus.COMPLETED,
            hasOutput: parsedOutput !== Prisma.DbNull,
          }),
        });

        return { nodeExecution: updated, event };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Node execution completion conflicted concurrently.',
        notFoundMessage: 'Node execution checkpoint was not found.',
      });
    }
  }

  /**
   * Fails an active RUNNING node attempt with a sanitized structured error, clearing any prior output.
   */
  public async failNodeAttempt(
    runtime: TrustedExecutionRuntimeContext,
    input: FailNodeAttemptInput,
  ): Promise<NodeExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertNonNullObject(input, 'FailNodeAttemptInput');
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedExecutionLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);
    const expectedAttempt = validateExpectedAttemptNumber(input.expectedAttempt);
    const parsedFailure = parseAndSanitizeExecutionError(input.error);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const ctx = await this.lockAndVerifyNodeContext(
          tx,
          executionId,
          nodeId,
          validRuntime.workerId,
          expectedExecutionLeaseToken,
        );

        if (!ctx.current) {
          throw new ResourceNotFoundError('Node execution checkpoint was not found.');
        }

        assertValidNodeAttemptTransition(
          ctx.current.status,
          NodeExecutionStatus.FAILED,
          ctx.current.attempt,
          expectedAttempt,
        );

        const updated = await tx.nodeExecution.update({
          where: {
            id: ctx.current.id,
            executionId: ctx.executionId,
            nodeId,
            status: NodeExecutionStatus.RUNNING,
            attempt: expectedAttempt,
          },
          data: {
            status: NodeExecutionStatus.FAILED,
            completedAt: ctx.dbNow,
            output: Prisma.DbNull,
            error: parsedFailure.persistenceValue,
          },
          select: NODE_EXECUTION_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: ctx.executionId,
          type: getNodeExecutionEventType(NodeExecutionStatus.FAILED),
          payload: buildNodeAttemptEventPayload({
            workerId: validRuntime.workerId,
            nodeId,
            nodeType: updated.nodeType,
            attempt: expectedAttempt,
            fromStatus: ctx.current.status,
            toStatus: NodeExecutionStatus.FAILED,
            error: parsedFailure.summary,
          }),
        });

        return { nodeExecution: updated, event };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Node execution failure conflicted concurrently.',
        notFoundMessage: 'Node execution checkpoint was not found.',
      });
    }
  }

  /**
   * Explicitly begins the next attempt (`current.attempt + 1`) from a FAILED node checkpoint,
   * resetting output/error/completedAt and preserving prior attempt history in ExecutionEvent.
   */
  public async beginNextNodeAttempt(
    runtime: TrustedExecutionRuntimeContext,
    input: BeginNextNodeAttemptInput,
  ): Promise<NodeExecutionTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertNonNullObject(input, 'BeginNextNodeAttemptInput');
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedExecutionLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);
    const expectedFailedAttempt =
      input.expectedFailedAttempt !== undefined
        ? validateExpectedAttemptNumber(input.expectedFailedAttempt, 'expectedFailedAttempt')
        : undefined;
    const maxAttempts = validateMaxNodeAttempts(input.maxAttempts);
    const hasCustomInput = 'input' in input && input.input !== undefined;
    const parsedInput = hasCustomInput ? parseAndValidateNodeInput(input) : undefined;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const ctx = await this.lockAndVerifyNodeContext(
          tx,
          executionId,
          nodeId,
          validRuntime.workerId,
          expectedExecutionLeaseToken,
        );

        if (!ctx.current) {
          throw new ResourceNotFoundError('Node execution checkpoint was not found.');
        }

        assertValidNodeAttemptTransition(
          ctx.current.status,
          NodeExecutionStatus.RUNNING,
          ctx.current.attempt,
          expectedFailedAttempt,
        );

        const nextAttempt = ctx.current.attempt + 1;
        if (nextAttempt > maxAttempts) {
          throw new NodeExecutionConflictError(
            'MAX_ATTEMPTS_EXCEEDED',
            `Node execution has reached maxAttempts limit (${maxAttempts}).`,
            { nodeStatus: ctx.current.status, currentAttempt: ctx.current.attempt },
          );
        }

        const updated = await tx.nodeExecution.update({
          where: {
            id: ctx.current.id,
            executionId: ctx.executionId,
            nodeId,
            status: NodeExecutionStatus.FAILED,
            attempt: ctx.current.attempt,
          },
          data: {
            status: NodeExecutionStatus.RUNNING,
            attempt: nextAttempt,
            ...(parsedInput !== undefined ? { input: parsedInput } : {}),
            output: Prisma.DbNull,
            error: Prisma.DbNull,
            startedAt: ctx.dbNow,
            completedAt: null,
          },
          select: NODE_EXECUTION_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: ctx.executionId,
          type: getNodeExecutionEventType(NodeExecutionStatus.RUNNING),
          payload: buildNodeAttemptEventPayload({
            workerId: validRuntime.workerId,
            nodeId,
            nodeType: updated.nodeType,
            attempt: nextAttempt,
            fromStatus: ctx.current.status,
            toStatus: NodeExecutionStatus.RUNNING,
            ...(parsedInput !== undefined ? { hasInput: parsedInput !== Prisma.DbNull } : {}),
          }),
        });

        return { nodeExecution: updated, event };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Concurrent retry initiation conflicted.',
        notFoundMessage: 'Node execution checkpoint was not found.',
      });
    }
  }

  /**
   * Reads a single NodeExecution checkpoint scoped strictly to actor.workspaceId and executionId.
   */
  public async getNodeExecutionCheckpoint(
    actor: WorkspaceScopedActorContext,
    executionId: string,
    nodeId: string,
  ): Promise<NodeExecutionDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    const validExecutionId = assertValidResourceId(executionId, 'executionId');
    const validNodeId = validatePublishedNodeId(nodeId);

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'execution:read',
      );

      const checkpoint = await this.prisma.nodeExecution.findFirst({
        where: {
          executionId: validExecutionId,
          nodeId: validNodeId,
          execution: {
            workspaceId: actor.workspaceId,
          },
        },
        select: NODE_EXECUTION_DETAIL_SELECT,
      });

      if (!checkpoint) {
        throw new ResourceNotFoundError('Node execution checkpoint was not found.');
      }

      return checkpoint;
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Node execution checkpoint was not found.',
      });
    }
  }

  /**
   * Lists NodeExecution checkpoints belonging strictly to an execution inside actor.workspaceId.
   */
  public async listNodeExecutionCheckpoints(
    actor: WorkspaceScopedActorContext,
    executionId: string,
    options?: NodeExecutionListOptions,
  ): Promise<PaginatedResult<NodeExecutionSummary>> {
    assertValidWorkspaceScopedActorContext(actor);
    const validExecutionId = assertValidResourceId(executionId, 'executionId');
    const { limit, cursor } = normalizePaginationOptions(options);
    const statusFilter =
      options?.status !== undefined ? validateNodeExecutionStatusFilter(options.status) : undefined;

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'execution:read',
      );

      const parentExecution = await this.prisma.execution.findFirst({
        where: {
          id: validExecutionId,
          workspaceId: actor.workspaceId,
        },
        select: { id: true },
      });

      if (!parentExecution) {
        throw new ResourceNotFoundError('Execution was not found.');
      }

      const where: Prisma.NodeExecutionWhereInput = {
        executionId: validExecutionId,
        execution: {
          workspaceId: actor.workspaceId,
        },
        ...(statusFilter !== undefined ? { status: statusFilter } : {}),
      };

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.nodeExecution.findFirst({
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
              message: 'Pagination cursor does not reference a node checkpoint in this execution.',
            },
          ]);
        }
      }

      const rows = await this.prisma.nodeExecution.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { nodeId: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: NODE_EXECUTION_SUMMARY_SELECT,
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

  private async lockAndVerifyNodeContext(
    tx: PrismaClientOrTransaction,
    executionId: string,
    nodeId: string,
    expectedLeaseOwner: string,
    expectedExecutionLeaseToken: string,
  ): Promise<VerifiedNodeTransactionContext> {
    // Lock order step 1: Parent Execution row FIRST (serializes lease reclaim vs node writes)
    const parentRows = await tx.$queryRaw<LockedExecutionParentRow[]>(Prisma.sql`
      SELECT
        "id",
        "workspaceId",
        "workflowId",
        "workflowVersionId",
        "status",
        "leaseOwner",
        "leaseToken",
        "leaseExpiresAt",
        ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
        NOW() AS "dbNow"
      FROM "Execution"
      WHERE "id" = ${executionId}
      FOR UPDATE
    `);

    const parent = parentRows[0];
    if (!parent) {
      throw new ResourceNotFoundError('Execution was not found.');
    }

    assertParentExecutionRunning(parent.status);

    if (
      !parent.leaseToken ||
      !parent.leaseOwner ||
      !parent.leaseExpiresAt ||
      parent.leaseToken !== expectedExecutionLeaseToken ||
      parent.leaseOwner !== expectedLeaseOwner ||
      !parent.isLeaseActive
    ) {
      throw new NodeExecutionConflictError(
        'LEASE_CONFLICT',
        'Execution worker lease is missing, expired, or held by another worker.',
        { executionStatus: parent.status },
      );
    }

    // Load immutable published WorkflowVersion (never mutable Workflow.draftGraph)
    const version = await tx.workflowVersion.findFirst({
      where: {
        id: parent.workflowVersionId,
        workflowId: parent.workflowId,
        workflow: {
          workspaceId: parent.workspaceId,
        },
      },
      select: {
        definition: true,
      },
    });

    if (!version) {
      throw new ResourceNotFoundError('Published workflow version for execution was not found.');
    }

    const parsedGraph = WorkflowGraphSchema.safeParse(version.definition);
    if (!parsedGraph.success) {
      throw new ValidationFailedError(
        'Published workflow version definition is structurally invalid.',
      );
    }

    const publishedNode = parsedGraph.data.nodes.find((node) => node.id === nodeId);
    if (!publishedNode) {
      throw new ResourceNotFoundError('Node was not found in the published workflow version.');
    }

    // Lock order step 2: NodeExecution row SECOND (if it exists)
    const nodeRows = await tx.$queryRaw<LockedNodeExecutionRow[]>(Prisma.sql`
      SELECT
        "id",
        "nodeType",
        "status",
        "attempt"
      FROM "NodeExecution"
      WHERE "executionId" = ${parent.id}
        AND "nodeId" = ${nodeId}
      FOR UPDATE
    `);

    return {
      executionId: parent.id,
      publishedNodeType: publishedNode.type,
      dbNow: parent.dbNow instanceof Date ? parent.dbNow : new Date(parent.dbNow),
      current: nodeRows[0] ?? null,
    };
  }
}

function assertNonNullObject(input: unknown, label: string): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationFailedError(`${label} must be an object.`, [
      {
        path: [],
        message: 'input must be a non-null plain object.',
      },
    ]);
  }
}
