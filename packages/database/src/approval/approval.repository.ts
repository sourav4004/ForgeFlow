import {
  ApprovalNodeConfigSchema,
  WorkflowGraphSchema,
  type ApprovalNodeConfig,
} from '@flowforge/contracts';
import {
  ApprovalStatus,
  ExecutionStatus,
  NodeExecutionStatus,
  Prisma,
  type PrismaClient,
} from '../client.js';
import {
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
  hasWorkspacePermission,
  requireWorkspaceMembership,
  type PrismaClientOrTransaction,
  type WorkspaceScopedActorContext,
} from '../access/workspace-access.js';
import {
  AccessDeniedError,
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  appendExecutionEventTx,
  buildApprovalEventPayload,
} from '../execution/execution-events.js';
import {
  validateExecutionRuntimeContext,
  type TrustedExecutionRuntimeContext,
} from '../execution/execution-lifecycle-types.js';
import {
  validateExpectedAttemptNumber,
  validatePublishedNodeId,
} from '../execution/node-execution-validation.js';
import { normalizePaginationOptions, type PaginatedResult } from '../repositories/pagination.js';
import {
  assertApprovalNotExpired,
  assertValidApprovalTransition,
  ApprovalConflictError,
  getApprovalDecisionEventType,
} from './approval-transition-policy.js';
import {
  type ApprovalDecisionResult,
  type ApprovalRequestDetail,
  type ApprovalRequestListOptions,
  type ApprovalRequestSummary,
  type CreateApprovalRequestInput,
  type CreateApprovalRequestResult,
  type DecideApprovalRequestInput,
} from './approval-types.js';
import {
  derivePublishedApprovalPrompt,
  parseAndValidateApprovalDecisionPayload,
  validateApprovalExpiresInMinutes,
  validateApprovalPrompt,
  validateApprovalStatusFilter,
} from './approval-validation.js';

const APPROVAL_SUMMARY_SELECT = {
  id: true,
  executionId: true,
  nodeExecutionId: true,
  nodeAttempt: true,
  status: true,
  prompt: true,
  assignedToUserId: true,
  actionedByUserId: true,
  actionedAt: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
  nodeExecution: {
    select: {
      nodeId: true,
    },
  },
} as const;

const APPROVAL_DETAIL_SELECT = {
  ...APPROVAL_SUMMARY_SELECT,
  actionPayload: true,
} as const;

type SelectedApprovalSummaryRow = Prisma.ApprovalRequestGetPayload<{
  select: typeof APPROVAL_SUMMARY_SELECT;
}>;

type SelectedApprovalDetailRow = Prisma.ApprovalRequestGetPayload<{
  select: typeof APPROVAL_DETAIL_SELECT;
}>;

interface LockedExecutionRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly status: ExecutionStatus;
  readonly dbNow: Date | string;
}

interface LockedNodeExecutionRow {
  readonly id: string;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: NodeExecutionStatus;
  readonly attempt: number;
}

interface LockedApprovalRow {
  readonly id: string;
  readonly nodeAttempt: number;
  readonly status: ApprovalStatus;
  readonly prompt: string;
  readonly assignedToUserId: string | null;
  readonly expiresAt: Date | null;
}

/**
 * Persistence and authorization repository for human-in-the-loop ApprovalRequest records.
 *
 * SECURITY & CONCURRENCY CONTRACT:
 * - Request creation requires TrustedExecutionRuntimeContext (`{ workerId }`), verifies an active
 *   RUNNING `Execution` and RUNNING `NodeExecution` matching `expectedAttempt`, and validates the
 *   approval gate exclusively from the immutable pinned `WorkflowVersion.definition`.
 * - Human decisions (`approveRequest` / `rejectRequest`) require verified `WorkspaceScopedActorContext`,
 *   enforce `approval:decide`, gate `policy.roles`, and non-bypassable `assignedToUserId` restrictions.
 * - Lock order across all mutations is strictly `Execution (FOR UPDATE) -> NodeExecution (FOR UPDATE)
 *   -> ApprovalRequest (FOR UPDATE) -> ExecutionEvent`.
 * - C4C intentionally excludes automatic workflow suspension/resumption, background expiration jobs,
 *   and DAG scheduling; terminal decisions update ApprovalRequest + append ExecutionEvent only.
 */
export class ApprovalRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Creates (or idempotently reuses an identical PENDING request for) an ApprovalRequest bound to
   * a specific `(executionId, nodeId, expectedAttempt)` of a published APPROVAL node.
   */
  public async createApprovalRequest(
    runtime: TrustedExecutionRuntimeContext,
    input: CreateApprovalRequestInput,
  ): Promise<CreateApprovalRequestResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    assertNonNullObject(input, 'CreateApprovalRequestInput');
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const nodeId = validatePublishedNodeId(input.nodeId);
    const expectedAttempt = validateExpectedAttemptNumber(input.expectedAttempt, 'expectedAttempt');
    const explicitPrompt =
      input.prompt !== undefined ? validateApprovalPrompt(input.prompt) : undefined;
    const assignedToUserId =
      'assignedToUserId' in input &&
      input.assignedToUserId !== undefined &&
      input.assignedToUserId !== null
        ? assertValidResourceId(input.assignedToUserId, 'assignedToUserId')
        : null;

    if (input.expiresInMinutes !== undefined) {
      validateApprovalExpiresInMinutes(input.expiresInMinutes, 1);
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Lock step 1: Parent Execution row FIRST
        const parent = await lockExecutionParentTx(tx, executionId);
        if (parent.status !== ExecutionStatus.RUNNING) {
          throw new ApprovalConflictError(
            'EXECUTION_NOT_RUNNING',
            `Approval requests require parent Execution status RUNNING, received ${parent.status}.`,
            { executionStatus: parent.status },
          );
        }

        // Load published WorkflowVersion approval gate config (never draftGraph)
        const approvalConfig = await loadPublishedApprovalGateConfigTx(tx, parent, nodeId);
        const effectivePrompt =
          explicitPrompt ??
          derivePublishedApprovalPrompt(approvalConfig.title, approvalConfig.description);
        const expiresInMinutes = validateApprovalExpiresInMinutes(
          input.expiresInMinutes,
          approvalConfig.timeoutMinutes,
        );
        const dbNow = toDate(parent.dbNow);
        const expiresAt = new Date(dbNow.getTime() + expiresInMinutes * 60_000);

        // Lock step 2: NodeExecution row SECOND
        const nodeExec = await lockNodeExecutionByNodeIdTx(tx, parent.id, nodeId);
        if (nodeExec.nodeType !== 'APPROVAL') {
          throw new ApprovalConflictError(
            'UNSUPPORTED_APPROVAL_GATE',
            `Node '${nodeId}' has checkpoint nodeType '${nodeExec.nodeType}', expected 'APPROVAL'.`,
          );
        }
        if (nodeExec.attempt !== expectedAttempt) {
          throw new ApprovalConflictError(
            'OBSOLETE_ATTEMPT',
            `Expected node attempt ${expectedAttempt} does not match current NodeExecution attempt ${nodeExec.attempt}.`,
            { expectedAttempt, actualAttempt: nodeExec.attempt, nodeStatus: nodeExec.status },
          );
        }
        if (nodeExec.status !== NodeExecutionStatus.RUNNING) {
          throw new ApprovalConflictError(
            'NODE_NOT_RUNNING',
            `Approval creation requires active RUNNING NodeExecution, received ${nodeExec.status}.`,
            { nodeStatus: nodeExec.status, actualAttempt: nodeExec.attempt },
          );
        }

        if (assignedToUserId !== null) {
          await assertAssignedApproverEligibleTx(
            tx,
            parent.workspaceId,
            assignedToUserId,
            approvalConfig,
          );
        }

        // Lock step 3: Existing ApprovalRequest rows for this NodeExecution THIRD
        const existingRows = await tx.$queryRaw<LockedApprovalRow[]>(Prisma.sql`
          SELECT
            "id",
            "nodeAttempt",
            "status",
            "prompt",
            "assignedToUserId",
            "expiresAt"
          FROM "ApprovalRequest"
          WHERE "nodeExecutionId" = ${nodeExec.id}
          FOR UPDATE
        `);

        const matchingAttemptRow = existingRows.find((row) => row.nodeAttempt === expectedAttempt);
        if (matchingAttemptRow) {
          assertValidApprovalTransition(matchingAttemptRow.status, ApprovalStatus.APPROVED);
          assertApprovalNotExpired(matchingAttemptRow.expiresAt, dbNow);

          const isIdenticalPendingRetry =
            matchingAttemptRow.prompt === effectivePrompt &&
            (matchingAttemptRow.assignedToUserId ?? null) === assignedToUserId;

          if (!isIdenticalPendingRetry) {
            throw new ApprovalConflictError(
              'DUPLICATE_REQUEST_CONFLICT',
              `A different PENDING approval request already exists for node '${nodeId}' attempt ${expectedAttempt}.`,
              {
                approvalStatus: matchingAttemptRow.status,
                actualAttempt: matchingAttemptRow.nodeAttempt,
              },
            );
          }

          const existingDetail = await tx.approvalRequest.findUniqueOrThrow({
            where: { id: matchingAttemptRow.id },
            select: APPROVAL_DETAIL_SELECT,
          });

          return {
            outcome: 'reused_existing',
            approvalRequest: mapApprovalDetail(existingDetail),
            event: null,
          };
        }

        const otherPendingRow = existingRows.find(
          (row) => row.nodeAttempt !== expectedAttempt && row.status === ApprovalStatus.PENDING,
        );
        if (otherPendingRow) {
          throw new ApprovalConflictError(
            'DUPLICATE_PENDING_REQUEST',
            `Another approval request is still PENDING for node '${nodeId}' on attempt ${otherPendingRow.nodeAttempt}.`,
            {
              approvalStatus: otherPendingRow.status,
              expectedAttempt,
              actualAttempt: otherPendingRow.nodeAttempt,
            },
          );
        }

        const created = await tx.approvalRequest.create({
          data: {
            executionId: parent.id,
            nodeExecutionId: nodeExec.id,
            nodeAttempt: expectedAttempt,
            status: ApprovalStatus.PENDING,
            prompt: effectivePrompt,
            assignedToUserId,
            expiresAt,
          },
          select: APPROVAL_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: parent.id,
          type: 'APPROVAL_REQUESTED',
          payload: buildApprovalEventPayload({
            approvalRequestId: created.id,
            nodeId,
            nodeExecutionId: nodeExec.id,
            nodeAttempt: expectedAttempt,
            fromStatus: null,
            toStatus: ApprovalStatus.PENDING,
            workerId: validRuntime.workerId,
            assignedToUserId,
          }),
        });

        return {
          outcome: 'created',
          approvalRequest: mapApprovalDetail(created),
          event,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Approval request creation conflicted concurrently.',
        notFoundMessage: 'Execution, published approval gate, or node checkpoint was not found.',
      });
    }
  }

  /**
   * Authorizes and atomically resolves a PENDING ApprovalRequest as APPROVED.
   */
  public async approveRequest(
    actor: WorkspaceScopedActorContext,
    input: DecideApprovalRequestInput,
  ): Promise<ApprovalDecisionResult> {
    return this.decideApprovalRequest(actor, ApprovalStatus.APPROVED, input);
  }

  /**
   * Authorizes and atomically resolves a PENDING ApprovalRequest as REJECTED.
   */
  public async rejectRequest(
    actor: WorkspaceScopedActorContext,
    input: DecideApprovalRequestInput,
  ): Promise<ApprovalDecisionResult> {
    return this.decideApprovalRequest(actor, ApprovalStatus.REJECTED, input);
  }

  /**
   * Reads a single ApprovalRequest scoped strictly to actor.workspaceId.
   */
  public async getApprovalRequest(
    actor: WorkspaceScopedActorContext,
    approvalRequestId: string,
  ): Promise<ApprovalRequestDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    const validRequestId = assertValidResourceId(approvalRequestId, 'approvalRequestId');

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'approval:read',
      );

      const approval = await this.prisma.approvalRequest.findFirst({
        where: {
          id: validRequestId,
          execution: {
            workspaceId: actor.workspaceId,
          },
        },
        select: APPROVAL_DETAIL_SELECT,
      });

      if (!approval) {
        throw new ResourceNotFoundError('Approval request was not found.');
      }

      return mapApprovalDetail(approval);
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Approval request was not found.',
      });
    }
  }

  /**
   * Lists ApprovalRequests scoped strictly to actor.workspaceId with deterministic bounded pagination.
   */
  public async listApprovalRequests(
    actor: WorkspaceScopedActorContext,
    options?: ApprovalRequestListOptions,
  ): Promise<PaginatedResult<ApprovalRequestSummary>> {
    return this.queryPaginatedApprovals(actor, undefined, options);
  }

  /**
   * Lists ApprovalRequests belonging strictly to an execution inside actor.workspaceId.
   */
  public async listExecutionApprovals(
    actor: WorkspaceScopedActorContext,
    executionId: string,
    options?: ApprovalRequestListOptions,
  ): Promise<PaginatedResult<ApprovalRequestSummary>> {
    const validExecutionId = assertValidResourceId(executionId, 'executionId');
    return this.queryPaginatedApprovals(actor, validExecutionId, options);
  }

  private async decideApprovalRequest(
    actor: WorkspaceScopedActorContext,
    targetStatus: typeof ApprovalStatus.APPROVED | typeof ApprovalStatus.REJECTED,
    input: DecideApprovalRequestInput,
  ): Promise<ApprovalDecisionResult> {
    assertValidWorkspaceScopedActorContext(actor);
    assertNonNullObject(input, 'DecideApprovalRequestInput');
    const approvalRequestId = assertValidResourceId(input.approvalRequestId, 'approvalRequestId');
    const parsedDecision = parseAndValidateApprovalDecisionPayload(input);
    const eventType = getApprovalDecisionEventType(targetStatus);

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Fail closed for nonmembers and disallowed roles before revealing resource existence
        await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'approval:decide',
        );

        const scopedRef = await tx.approvalRequest.findFirst({
          where: {
            id: approvalRequestId,
            execution: {
              workspaceId: actor.workspaceId,
            },
          },
          select: {
            id: true,
            executionId: true,
            nodeExecutionId: true,
          },
        });

        if (!scopedRef) {
          throw new ResourceNotFoundError('Approval request was not found.');
        }

        // Strict lock order: Execution -> NodeExecution -> ApprovalRequest -> ExecutionEvent
        const parent = await lockExecutionParentTx(tx, scopedRef.executionId, actor.workspaceId);

        // Revalidate membership under held lock in case membership was revoked concurrently
        const activeMembership = await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'approval:decide',
        );

        const nodeExec = await lockNodeExecutionByIdTx(
          tx,
          scopedRef.nodeExecutionId,
          scopedRef.executionId,
        );
        const approvalConfig = await loadPublishedApprovalGateConfigTx(tx, parent, nodeExec.nodeId);

        const lockedApprovalRows = await tx.$queryRaw<LockedApprovalRow[]>(Prisma.sql`
          SELECT
            "id",
            "nodeAttempt",
            "status",
            "prompt",
            "assignedToUserId",
            "expiresAt"
          FROM "ApprovalRequest"
          WHERE "id" = ${scopedRef.id}
            AND "executionId" = ${parent.id}
            AND "nodeExecutionId" = ${nodeExec.id}
          FOR UPDATE
        `);
        const lockedApproval = lockedApprovalRows[0];
        if (!lockedApproval) {
          throw new ResourceNotFoundError('Approval request was not found.');
        }

        if (!approvalConfig.policy.roles.includes(activeMembership.role)) {
          throw new AccessDeniedError(
            'Workspace role is not authorized by this approval gate policy.',
          );
        }

        if (
          lockedApproval.assignedToUserId !== null &&
          lockedApproval.assignedToUserId !== actor.actorUserId
        ) {
          throw new AccessDeniedError('Approval request is assigned to another approver.');
        }

        assertValidApprovalTransition(lockedApproval.status, targetStatus);

        const dbNow = toDate(parent.dbNow);
        assertApprovalNotExpired(lockedApproval.expiresAt, dbNow);

        if (parent.status !== ExecutionStatus.RUNNING) {
          throw new ApprovalConflictError(
            'EXECUTION_NOT_RUNNING',
            `Approval decisions require parent Execution status RUNNING, received ${parent.status}.`,
            { executionStatus: parent.status, approvalStatus: lockedApproval.status },
          );
        }

        if (nodeExec.attempt !== lockedApproval.nodeAttempt) {
          throw new ApprovalConflictError(
            'OBSOLETE_ATTEMPT',
            `Approval request for attempt ${lockedApproval.nodeAttempt} is obsolete; active attempt is ${nodeExec.attempt}.`,
            {
              expectedAttempt: lockedApproval.nodeAttempt,
              actualAttempt: nodeExec.attempt,
              nodeStatus: nodeExec.status,
              approvalStatus: lockedApproval.status,
            },
          );
        }

        if (nodeExec.status !== NodeExecutionStatus.RUNNING) {
          throw new ApprovalConflictError(
            'NODE_NOT_RUNNING',
            `Approval decisions require active RUNNING NodeExecution, received ${nodeExec.status}.`,
            {
              nodeStatus: nodeExec.status,
              actualAttempt: nodeExec.attempt,
              approvalStatus: lockedApproval.status,
            },
          );
        }

        const updated = await tx.approvalRequest.update({
          where: {
            id: lockedApproval.id,
            executionId: parent.id,
            nodeExecutionId: nodeExec.id,
            status: ApprovalStatus.PENDING,
            nodeAttempt: nodeExec.attempt,
          },
          data: {
            status: targetStatus,
            actionedByUserId: actor.actorUserId,
            actionPayload: parsedDecision.persistenceValue,
            actionedAt: dbNow,
          },
          select: APPROVAL_DETAIL_SELECT,
        });

        const event = await appendExecutionEventTx(tx, {
          executionId: parent.id,
          type: eventType,
          payload: buildApprovalEventPayload({
            approvalRequestId: updated.id,
            nodeId: nodeExec.nodeId,
            nodeExecutionId: nodeExec.id,
            nodeAttempt: lockedApproval.nodeAttempt,
            fromStatus: lockedApproval.status,
            toStatus: targetStatus,
            actorUserId: actor.actorUserId,
            assignedToUserId: lockedApproval.assignedToUserId,
            hasDecisionPayload: parsedDecision.hasDecisionPayload,
            ...(parsedDecision.reasonSummary !== undefined
              ? { reasonSummary: parsedDecision.reasonSummary }
              : {}),
          }),
        });

        return {
          approvalRequest: mapApprovalDetail(updated),
          event,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Approval decision conflicted concurrently.',
        notFoundMessage: 'Approval request was not found.',
      });
    }
  }

  private async queryPaginatedApprovals(
    actor: WorkspaceScopedActorContext,
    executionId: string | undefined,
    options?: ApprovalRequestListOptions,
  ): Promise<PaginatedResult<ApprovalRequestSummary>> {
    assertValidWorkspaceScopedActorContext(actor);
    const { limit, cursor } = normalizePaginationOptions(options);
    const statusFilter =
      options?.status !== undefined ? validateApprovalStatusFilter(options.status) : undefined;
    const assignedToUserIdFilter =
      options?.assignedToUserId !== undefined
        ? assertValidResourceId(options.assignedToUserId, 'assignedToUserId')
        : undefined;

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'approval:read',
      );

      if (executionId !== undefined) {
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
      }

      const where: Prisma.ApprovalRequestWhereInput = {
        execution: {
          workspaceId: actor.workspaceId,
        },
        ...(executionId !== undefined ? { executionId } : {}),
        ...(statusFilter !== undefined ? { status: statusFilter } : {}),
        ...(assignedToUserIdFilter !== undefined
          ? { assignedToUserId: assignedToUserIdFilter }
          : {}),
      };

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.approvalRequest.findFirst({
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
                'Pagination cursor does not reference a matching approval request in this scope.',
            },
          ]);
        }
      }

      const rows = await this.prisma.approvalRequest.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: APPROVAL_SUMMARY_SELECT,
      });

      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map(mapApprovalSummary);
      const lastItem = items[items.length - 1];

      return {
        items,
        nextCursor: hasMore && lastItem ? lastItem.id : null,
        hasMore,
      };
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Approval request or execution was not found.',
      });
    }
  }
}

async function lockExecutionParentTx(
  tx: PrismaClientOrTransaction,
  executionId: string,
  workspaceId?: string,
): Promise<LockedExecutionRow> {
  const rows =
    workspaceId !== undefined
      ? await tx.$queryRaw<LockedExecutionRow[]>(Prisma.sql`
          SELECT
            "id",
            "workspaceId",
            "workflowId",
            "workflowVersionId",
            "status",
            NOW() AS "dbNow"
          FROM "Execution"
          WHERE "id" = ${executionId}
            AND "workspaceId" = ${workspaceId}
          FOR UPDATE
        `)
      : await tx.$queryRaw<LockedExecutionRow[]>(Prisma.sql`
          SELECT
            "id",
            "workspaceId",
            "workflowId",
            "workflowVersionId",
            "status",
            NOW() AS "dbNow"
          FROM "Execution"
          WHERE "id" = ${executionId}
          FOR UPDATE
        `);

  const parent = rows[0];
  if (!parent) {
    throw new ResourceNotFoundError('Execution was not found.');
  }
  return parent;
}

async function lockNodeExecutionByNodeIdTx(
  tx: PrismaClientOrTransaction,
  executionId: string,
  nodeId: string,
): Promise<LockedNodeExecutionRow> {
  const rows = await tx.$queryRaw<LockedNodeExecutionRow[]>(Prisma.sql`
    SELECT
      "id",
      "nodeId",
      "nodeType",
      "status",
      "attempt"
    FROM "NodeExecution"
    WHERE "executionId" = ${executionId}
      AND "nodeId" = ${nodeId}
    FOR UPDATE
  `);

  const nodeExec = rows[0];
  if (!nodeExec) {
    throw new ResourceNotFoundError('Node execution checkpoint was not found.');
  }
  return nodeExec;
}

async function lockNodeExecutionByIdTx(
  tx: PrismaClientOrTransaction,
  nodeExecutionId: string,
  executionId: string,
): Promise<LockedNodeExecutionRow> {
  const rows = await tx.$queryRaw<LockedNodeExecutionRow[]>(Prisma.sql`
    SELECT
      "id",
      "nodeId",
      "nodeType",
      "status",
      "attempt"
    FROM "NodeExecution"
    WHERE "id" = ${nodeExecutionId}
      AND "executionId" = ${executionId}
    FOR UPDATE
  `);

  const nodeExec = rows[0];
  if (!nodeExec) {
    throw new ResourceNotFoundError('Node execution checkpoint was not found.');
  }
  return nodeExec;
}

async function loadPublishedApprovalGateConfigTx(
  tx: PrismaClientOrTransaction,
  parent: LockedExecutionRow,
  nodeId: string,
): Promise<ApprovalNodeConfig> {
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
    throw new ResourceNotFoundError(
      'Approval node was not found in the published workflow version.',
    );
  }

  if (publishedNode.type !== 'APPROVAL') {
    throw new ApprovalConflictError(
      'UNSUPPORTED_APPROVAL_GATE',
      `Published node '${nodeId}' is type '${publishedNode.type}', not 'APPROVAL'.`,
    );
  }

  const parsedConfig = ApprovalNodeConfigSchema.safeParse(publishedNode.config);
  if (!parsedConfig.success) {
    throw new ValidationFailedError(
      'Published approval node configuration is structurally invalid.',
    );
  }

  return parsedConfig.data;
}

async function assertAssignedApproverEligibleTx(
  tx: PrismaClientOrTransaction,
  workspaceId: string,
  assignedToUserId: string,
  approvalConfig: ApprovalNodeConfig,
): Promise<void> {
  const assignedMember = await tx.workspaceMember.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId,
        userId: assignedToUserId,
      },
    },
    select: {
      role: true,
    },
  });

  if (
    !assignedMember ||
    !hasWorkspacePermission(assignedMember.role, 'approval:decide') ||
    !approvalConfig.policy.roles.includes(assignedMember.role)
  ) {
    throw new ValidationFailedError(
      'Assigned approver is not an eligible approver in this workspace.',
      [
        {
          path: ['assignedToUserId'],
          message:
            'assignedToUserId must belong to a workspace member authorized for this approval gate.',
        },
      ],
    );
  }
}

function mapApprovalSummary(row: SelectedApprovalSummaryRow): ApprovalRequestSummary {
  const { nodeExecution, ...rest } = row;
  return {
    ...rest,
    nodeId: nodeExecution.nodeId,
  };
}

function mapApprovalDetail(row: SelectedApprovalDetailRow): ApprovalRequestDetail {
  const { nodeExecution, ...rest } = row;
  return {
    ...rest,
    nodeId: nodeExecution.nodeId,
  };
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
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
