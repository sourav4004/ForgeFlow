import { type WorkflowGraph } from '@flowforge/contracts';
import { type Prisma, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
  getAllowedRolesForPermission,
  requireWorkspaceMembership,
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
} from './pagination.js';
import {
  toPrismaNullableJsonInput,
  validateWorkflowDescription,
  validateWorkflowDraftGraph,
  validateWorkflowName,
} from './workflow-draft-validation.js';

export interface WorkflowSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly description: string | null;
  readonly createdById: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface WorkflowDraftDetail extends WorkflowSummary {
  readonly draftGraph: Prisma.JsonValue | null;
}

export interface CreateWorkflowDraftInput {
  readonly name: string;
  readonly description?: string | null;
  readonly draftGraph?: WorkflowGraph | null;
}

export interface UpdateWorkflowMetadataInput {
  readonly name?: string;
  readonly description?: string | null;
}

export interface UpdateWorkflowDraftGraphInput {
  readonly draftGraph: WorkflowGraph | null;
}

export interface UpdateWorkflowDraftInput {
  readonly name?: string | undefined;
  readonly description?: string | null | undefined;
  readonly draftGraph?: WorkflowGraph | null | undefined;
}

const WORKFLOW_SUMMARY_SELECT = {
  id: true,
  workspaceId: true,
  name: true,
  description: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} as const;

const WORKFLOW_DETAIL_SELECT = {
  ...WORKFLOW_SUMMARY_SELECT,
  draftGraph: true,
} as const;

/**
 * Tenant-safe workflow draft repository.
 *
 * All operations require a verified WorkspaceScopedActorContext and bind every query
 * and mutation to the authorized workspaceId. Draft operations never create or mutate
 * WorkflowVersion snapshots, Execution records, or OutboxEvent records.
 *
 * CONCURRENCY NOTE:
 * Membership checks and mutations run inside short PostgreSQL transactions under Prisma's
 * default isolation level (READ COMMITTED). While mutations also re-assert active membership
 * predicates directly inside conditional writes, instantaneous cross-session membership
 * revocation under concurrent transactions requires stricter locking or SERIALIZABLE isolation
 * in a future hardening milestone.
 */
export class WorkflowRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically updates any non-empty subset of workflow metadata and draftGraph
   * scoped strictly to the actor's authorized workspace.
   */
  public async updateWorkflowDraft(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
    input: UpdateWorkflowDraftInput,
  ): Promise<WorkflowDraftDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');

    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new ValidationFailedError('Workflow update payload must be an object.', [
        {
          path: [],
          message: 'Workflow update input must be a plain object.',
        },
      ]);
    }

    if (
      input.name === undefined &&
      input.description === undefined &&
      input.draftGraph === undefined
    ) {
      throw new ValidationFailedError('Workflow update payload must include at least one field.', [
        {
          path: [],
          message: 'At least one of name, description, or draftGraph must be provided.',
        },
      ]);
    }

    const updateData: Prisma.WorkflowUpdateManyMutationInput = {
      ...(input.name !== undefined ? { name: validateWorkflowName(input.name) } : {}),
      ...(input.description !== undefined
        ? { description: validateWorkflowDescription(input.description) }
        : {}),
      ...(input.draftGraph !== undefined
        ? { draftGraph: toPrismaNullableJsonInput(validateWorkflowDraftGraph(input.draftGraph)) }
        : {}),
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'workflow:draft:update',
        );

        const allowedRoles = getAllowedRolesForPermission('workflow:draft:update');
        const updated = await tx.workflow.updateManyAndReturn({
          where: {
            id: workflowId,
            workspaceId: actor.workspaceId,
            workspace: {
              members: {
                some: {
                  userId: actor.actorUserId,
                  role: { in: [...allowedRoles] },
                },
              },
            },
          },
          data: updateData,
          select: WORKFLOW_DETAIL_SELECT,
        });

        const updatedRow = updated[0];
        if (!updatedRow) {
          throw new ResourceNotFoundError('Workflow was not found.');
        }

        return updatedRow;
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        notFoundMessage: 'Workflow was not found.',
      });
    }
  }

  /**
   * Lists workflows belonging exclusively to the actor's authorized workspace
   * using bounded deterministic cursor pagination.
   */
  public async listWorkflows(
    actor: WorkspaceScopedActorContext,
    options?: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowSummary>> {
    assertValidWorkspaceScopedActorContext(actor);
    const { limit, cursor } = normalizePaginationOptions(options);

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'workflow:list',
      );

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.workflow.findFirst({
          where: {
            id: cursor,
            workspaceId: actor.workspaceId,
          },
          select: { id: true },
        });

        if (!cursorRow) {
          throw new ValidationFailedError('Invalid pagination cursor.', [
            {
              path: ['cursor'],
              message: 'Pagination cursor does not reference a workflow in this workspace.',
            },
          ]);
        }
      }

      const rows = await this.prisma.workflow.findMany({
        where: {
          workspaceId: actor.workspaceId,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: WORKFLOW_SUMMARY_SELECT,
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

  /**
   * Reads a single workflow draft scoped strictly to actor.workspaceId.
   * Rejects cross-workspace ID lookups with ResourceNotFoundError so callers
   * cannot determine whether workflowId exists in another tenant.
   */
  public async getWorkflowById(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
  ): Promise<WorkflowDraftDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'workflow:read',
      );

      const workflow = await this.prisma.workflow.findFirst({
        where: {
          id: workflowId,
          workspaceId: actor.workspaceId,
        },
        select: WORKFLOW_DETAIL_SELECT,
      });

      if (!workflow) {
        throw new ResourceNotFoundError('Workflow not found.');
      }

      return workflow;
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Creates a new workflow draft inside actor.workspaceId with createdById bound
   * strictly to actor.actorUserId. Rejects structurally invalid drafts before starting a transaction.
   */
  public async createWorkflowDraft(
    actor: WorkspaceScopedActorContext,
    input: CreateWorkflowDraftInput,
  ): Promise<WorkflowDraftDetail> {
    assertValidWorkspaceScopedActorContext(actor);

    if (typeof input !== 'object' || input === null) {
      throw new ValidationFailedError('Workflow creation payload must be an object.');
    }

    const name = validateWorkflowName(input.name);
    const description = validateWorkflowDescription(input.description);
    const draftGraph = validateWorkflowDraftGraph(
      input.draftGraph === undefined ? null : input.draftGraph,
    );

    try {
      return await this.prisma.$transaction(async (tx) => {
        await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'workflow:draft:create',
        );

        return await tx.workflow.create({
          data: {
            workspaceId: actor.workspaceId,
            createdById: actor.actorUserId,
            name,
            description,
            draftGraph: toPrismaNullableJsonInput(draftGraph),
          },
          select: WORKFLOW_DETAIL_SELECT,
        });
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Updates editable metadata (name and/or description) of a workflow draft.
   * Uses a workspace-scoped atomic conditional update predicate rather than global ID matching.
   */
  public async updateWorkflowMetadata(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
    input: UpdateWorkflowMetadataInput,
  ): Promise<WorkflowDraftDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');

    if (typeof input !== 'object' || input === null) {
      throw new ValidationFailedError('Workflow metadata update payload must be an object.');
    }

    const hasName = input.name !== undefined;
    const hasDescription = input.description !== undefined;

    if (!hasName && !hasDescription) {
      throw new ValidationFailedError('At least one metadata field must be provided for update.', [
        {
          path: [],
          message: 'Provide at least name or description.',
        },
      ]);
    }

    const updateData: Prisma.WorkflowUpdateManyMutationInput = {};
    if (hasName) {
      updateData.name = validateWorkflowName(input.name);
    }
    if (hasDescription) {
      updateData.description = validateWorkflowDescription(input.description);
    }

    return await this.executeScopedDraftUpdate(actor, workflowId, updateData);
  }

  /**
   * Replaces the mutable draftGraph of a workflow draft after validating structural schema compliance.
   * Never requires publish-readiness and never modifies WorkflowVersion, Execution, or OutboxEvent.
   */
  public async updateWorkflowDraftGraph(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
    input: UpdateWorkflowDraftGraphInput,
  ): Promise<WorkflowDraftDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');

    if (
      typeof input !== 'object' ||
      input === null ||
      !('draftGraph' in input) ||
      input.draftGraph === undefined
    ) {
      throw new ValidationFailedError('draftGraph field is required.', [
        {
          path: ['draftGraph'],
          message: 'Provide a valid WorkflowGraph object or null.',
        },
      ]);
    }

    const draftGraph = validateWorkflowDraftGraph(input.draftGraph);

    return await this.executeScopedDraftUpdate(actor, workflowId, {
      draftGraph: toPrismaNullableJsonInput(draftGraph),
    });
  }

  private async executeScopedDraftUpdate(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
    data: Prisma.WorkflowUpdateManyMutationInput,
  ): Promise<WorkflowDraftDetail> {
    const allowedRoles = [...getAllowedRolesForPermission('workflow:draft:update')];

    try {
      return await this.prisma.$transaction(async (tx) => {
        await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'workflow:draft:update',
        );

        const updatedRows = await tx.workflow.updateManyAndReturn({
          where: {
            id: workflowId,
            workspaceId: actor.workspaceId,
            workspace: {
              members: {
                some: {
                  userId: actor.actorUserId,
                  role: { in: allowedRoles },
                },
              },
            },
          },
          data,
          select: WORKFLOW_DETAIL_SELECT,
        });

        const updated = updatedRows[0];
        if (!updated) {
          throw new ResourceNotFoundError('Workflow not found.');
        }

        return updated;
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }
}
