import { WorkflowGraphSchema } from '@flowforge/contracts';
import {
  validateWorkflowPublishReadiness,
  type WorkflowPublishReadinessAdvisory,
} from '@flowforge/workflow-core';
import { type Prisma, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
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
} from '../repositories/pagination.js';
import { WorkflowDraftMissingError, WorkflowPublishValidationError } from './publication-errors.js';
import {
  areCanonicalDefinitionsEqual,
  canonicalizeWorkflowGraphSnapshot,
} from './workflow-snapshot.js';

export type PublishWorkflowOutcomeStatus = 'created' | 'reused_latest';

export interface PublishWorkflowResult {
  readonly status: PublishWorkflowOutcomeStatus;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly versionNumber: number;
  readonly definition: Prisma.JsonValue;
  readonly advisories: readonly WorkflowPublishReadinessAdvisory[];
  readonly topologicalNodeIds: readonly string[];
  readonly createdAt: Date;
}

export interface PublishedWorkflowVersionSummary {
  readonly id: string;
  readonly workflowId: string;
  readonly versionNumber: number;
  readonly createdAt: Date;
}

export interface PublishedWorkflowVersionDetail extends PublishedWorkflowVersionSummary {
  readonly definition: Prisma.JsonValue;
}

const WORKFLOW_VERSION_SUMMARY_SELECT = {
  id: true,
  workflowId: true,
  versionNumber: true,
  createdAt: true,
} as const;

const WORKFLOW_VERSION_DETAIL_SELECT = {
  ...WORKFLOW_VERSION_SUMMARY_SELECT,
  definition: true,
} as const;

/**
 * Transactional repository service for publishing workflow drafts into immutable WorkflowVersion snapshots
 * and querying published workflow versions safely across workspace tenant boundaries.
 *
 * SECURITY & CONCURRENCY CONTRACT:
 * - Requires a verified WorkspaceScopedActorContext from an upstream auth layer.
 * - Acquires a row-level lock (`SELECT ... FOR UPDATE`) on the target parent Workflow row
 *   within a short interactive PostgreSQL transaction before reading `draftGraph` or computing
 *   the next `versionNumber`. Unrelated workflows are never locked.
 * - Validates the exact locked `draftGraph` using Phase 2B `validateWorkflowPublishReadiness`.
 * - Enforces duplicate-publication suppression inside the same transaction lock:
 *   if the canonical graph matches the latest published version, returns `'reused_latest'`;
 *   otherwise allocates `latestVersionNumber + 1` (starting at 1) and inserts `'created'`.
 * - Concurrency note: Runs under PostgreSQL default READ COMMITTED isolation; instantaneous
 *   cross-session role revocation during queued locks is documented as a separate hardening concern.
 * - Immutability note: Application code never updates or deletes WorkflowVersion rows; SQL-level
 *   protection against privileged out-of-band SQL mutations requires DB triggers/grants.
 */
export class WorkflowPublicationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Publishes the currently persisted draftGraph of a workflow into an immutable WorkflowVersion
   * snapshot, or returns the existing latest version if the canonical definition is unchanged.
   */
  public async publishWorkflow(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
  ): Promise<PublishWorkflowResult> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');

    try {
      return await this.prisma.$transaction(async (tx) => {
        await requireWorkspaceMembership(
          tx,
          actor.actorUserId,
          actor.workspaceId,
          'workflow:publish',
        );

        // Lock strictly the concrete parent Workflow row scoped to actor.workspaceId.
        // Serializes concurrent publish requests and draft updates on the same workflow.
        const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "Workflow"
          WHERE "id" = ${workflowId} AND "workspaceId" = ${actor.workspaceId}
          FOR UPDATE;
        `;

        if (lockedRows.length === 0) {
          throw new ResourceNotFoundError('Workflow not found.');
        }

        // Reload the committed draftGraph after lock acquisition to prevent TOCTOU drift.
        const workflow = await tx.workflow.findFirst({
          where: {
            id: workflowId,
            workspaceId: actor.workspaceId,
          },
          select: {
            id: true,
            workspaceId: true,
            draftGraph: true,
          },
        });

        if (!workflow) {
          throw new ResourceNotFoundError('Workflow not found.');
        }

        if (workflow.draftGraph === null) {
          throw new WorkflowDraftMissingError();
        }

        // Execute full Phase 2B static publish-readiness validation on the locked draft.
        const readiness = validateWorkflowPublishReadiness(workflow.draftGraph);
        if (readiness.status === 'blocked') {
          throw new WorkflowPublishValidationError(
            'Workflow draft failed publish-readiness validation.',
            readiness.blockingIssues,
          );
        }

        const parsedGraph = WorkflowGraphSchema.parse(workflow.draftGraph);
        const canonicalSnapshot = canonicalizeWorkflowGraphSnapshot(parsedGraph);

        const latestVersion = await tx.workflowVersion.findFirst({
          where: {
            workflowId: workflow.id,
          },
          orderBy: {
            versionNumber: 'desc',
          },
          select: WORKFLOW_VERSION_DETAIL_SELECT,
        });

        if (
          latestVersion !== null &&
          areCanonicalDefinitionsEqual(canonicalSnapshot, latestVersion.definition)
        ) {
          return {
            status: 'reused_latest',
            workflowId: workflow.id,
            workflowVersionId: latestVersion.id,
            versionNumber: latestVersion.versionNumber,
            definition: latestVersion.definition,
            advisories: readiness.advisories,
            topologicalNodeIds: readiness.topologicalNodeIds,
            createdAt: latestVersion.createdAt,
          };
        }

        const nextVersionNumber = latestVersion ? latestVersion.versionNumber + 1 : 1;

        const createdVersion = await tx.workflowVersion.create({
          data: {
            workflowId: workflow.id,
            versionNumber: nextVersionNumber,
            definition: canonicalSnapshot as unknown as Prisma.InputJsonValue,
          },
          select: WORKFLOW_VERSION_DETAIL_SELECT,
        });

        return {
          status: 'created',
          workflowId: workflow.id,
          workflowVersionId: createdVersion.id,
          versionNumber: createdVersion.versionNumber,
          definition: createdVersion.definition,
          advisories: readiness.advisories,
          topologicalNodeIds: readiness.topologicalNodeIds,
          createdAt: createdVersion.createdAt,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Workflow publication conflicted with an existing published version.',
      });
    }
  }

  /**
   * Lists immutable published versions for a workflow in the actor's authorized workspace,
   * ordered newest first with deterministic cursor pagination.
   */
  public async listPublishedVersions(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
    options?: PaginationOptions,
  ): Promise<PaginatedResult<PublishedWorkflowVersionSummary>> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');
    const { limit, cursor } = normalizePaginationOptions(options);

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
        select: { id: true },
      });

      if (!workflow) {
        throw new ResourceNotFoundError('Workflow not found.');
      }

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.workflowVersion.findFirst({
          where: {
            id: cursor,
            workflowId,
            workflow: {
              workspaceId: actor.workspaceId,
            },
          },
          select: { id: true },
        });

        if (!cursorRow) {
          throw new ValidationFailedError('Invalid pagination cursor.', [
            {
              path: ['cursor'],
              message: 'Pagination cursor does not reference a published version of this workflow.',
            },
          ]);
        }
      }

      const rows = await this.prisma.workflowVersion.findMany({
        where: {
          workflowId,
          workflow: {
            workspaceId: actor.workspaceId,
          },
        },
        orderBy: [{ versionNumber: 'desc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: WORKFLOW_VERSION_SUMMARY_SELECT,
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
   * Retrieves a specific immutable published version scoped to both workflowId and workspaceId.
   */
  public async getPublishedVersion(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
    versionId: string,
  ): Promise<PublishedWorkflowVersionDetail> {
    assertValidWorkspaceScopedActorContext(actor);
    assertValidResourceId(workflowId, 'workflowId');
    assertValidResourceId(versionId, 'versionId');

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'workflow:read',
      );

      const version = await this.prisma.workflowVersion.findFirst({
        where: {
          id: versionId,
          workflowId,
          workflow: {
            workspaceId: actor.workspaceId,
          },
        },
        select: WORKFLOW_VERSION_DETAIL_SELECT,
      });

      if (!version) {
        throw new ResourceNotFoundError('Published workflow version not found.');
      }

      return version;
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Retrieves the latest published version of a workflow, or null if the workflow
   * exists in the workspace but has never been published.
   */
  public async getLatestPublishedVersion(
    actor: WorkspaceScopedActorContext,
    workflowId: string,
  ): Promise<PublishedWorkflowVersionDetail | null> {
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
        select: { id: true },
      });

      if (!workflow) {
        throw new ResourceNotFoundError('Workflow not found.');
      }

      return await this.prisma.workflowVersion.findFirst({
        where: {
          workflowId,
          workflow: {
            workspaceId: actor.workspaceId,
          },
        },
        orderBy: [{ versionNumber: 'desc' }],
        select: WORKFLOW_VERSION_DETAIL_SELECT,
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }
}
