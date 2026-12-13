import {
  containsControlCharacters,
  WORKSPACE_NAME_MAX_LENGTH,
  WORKSPACE_NAME_MIN_LENGTH,
  WORKSPACE_SLUG_MAX_LENGTH,
  WORKSPACE_SLUG_MIN_LENGTH,
  WORKSPACE_SLUG_PATTERN,
} from '@flowforge/contracts';
import { WorkspaceRole, type PrismaClient } from '../client.js';
import {
  assertValidActorContext,
  assertWorkspacePermission,
  hasWorkspacePermission,
  isValidEntityId,
  isValidWorkspaceRole,
  type TrustedActorContext,
  type WorkspaceMembershipView,
} from '../access/workspace-access.js';
import {
  AccessDeniedError,
  mapPrismaRepositoryError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  normalizePaginationOptions,
  type PaginatedResult,
  type PaginationOptions,
} from './pagination.js';

export interface AccessibleWorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly role: WorkspaceRole;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateWorkspaceInput {
  readonly name: string;
  readonly slug: string;
}

export function validateWorkspaceName(name: unknown): string {
  if (typeof name !== 'string' || containsControlCharacters(name)) {
    throw new ValidationFailedError('Invalid workspace name.', [
      {
        path: ['name'],
        message: 'Workspace name must be a string without ASCII control characters.',
      },
    ]);
  }

  const trimmed = name.trim();
  if (trimmed.length < WORKSPACE_NAME_MIN_LENGTH) {
    throw new ValidationFailedError('Invalid workspace name.', [
      {
        path: ['name'],
        message: 'Workspace name must not be empty.',
      },
    ]);
  }

  if (trimmed.length > WORKSPACE_NAME_MAX_LENGTH) {
    throw new ValidationFailedError('Workspace name exceeds maximum length.', [
      {
        path: ['name'],
        message: `Workspace name must not exceed ${WORKSPACE_NAME_MAX_LENGTH} characters.`,
      },
    ]);
  }

  return trimmed;
}

export function validateWorkspaceSlug(slug: unknown): string {
  if (typeof slug !== 'string' || containsControlCharacters(slug)) {
    throw new ValidationFailedError('Invalid workspace slug.', [
      {
        path: ['slug'],
        message: 'Workspace slug must be a string without ASCII control characters.',
      },
    ]);
  }

  if (
    slug.length < WORKSPACE_SLUG_MIN_LENGTH ||
    slug.length > WORKSPACE_SLUG_MAX_LENGTH ||
    !WORKSPACE_SLUG_PATTERN.test(slug)
  ) {
    throw new ValidationFailedError('Invalid workspace slug.', [
      {
        path: ['slug'],
        message: `Workspace slug must be ${WORKSPACE_SLUG_MIN_LENGTH}..${WORKSPACE_SLUG_MAX_LENGTH} characters using lowercase letters, digits, and single internal hyphens.`,
      },
    ]);
  }

  return slug;
}

/**
 * Tenant-safe workspace repository.
 * Requires a verified TrustedActorContext supplied by the caller.
 */
export class WorkspaceRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically creates a workspace and assigns the verified actor as its initial OWNER.
   */
  public async createWorkspace(
    actor: TrustedActorContext,
    input: CreateWorkspaceInput,
  ): Promise<AccessibleWorkspaceSummary> {
    assertValidActorContext(actor);

    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new ValidationFailedError('Workspace creation payload must be an object.', [
        {
          path: [],
          message: 'Workspace creation input must be a plain object.',
        },
      ]);
    }

    const name = validateWorkspaceName(input.name);
    const slug = validateWorkspaceSlug(input.slug);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const actorUser = await tx.user.findUnique({
          where: { id: actor.actorUserId },
          select: { id: true },
        });

        if (!actorUser) {
          throw new AccessDeniedError('Workspace access denied.');
        }

        const workspace = await tx.workspace.create({
          data: {
            name,
            slug,
          },
          select: {
            id: true,
            name: true,
            slug: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await tx.workspaceMember.create({
          data: {
            workspaceId: workspace.id,
            userId: actor.actorUserId,
            role: WorkspaceRole.OWNER,
          },
          select: { id: true },
        });

        return {
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          role: WorkspaceRole.OWNER,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'A workspace with this slug already exists.',
      });
    }
  }

  /**
   * Lists accessible workspaces for the trusted actor with bounded deterministic cursor pagination.
   */
  public async listWorkspacesForUser(
    actor: TrustedActorContext,
    options?: PaginationOptions,
  ): Promise<PaginatedResult<AccessibleWorkspaceSummary>> {
    assertValidActorContext(actor);
    const { limit, cursor } = normalizePaginationOptions(options);

    try {
      if (cursor !== undefined) {
        const cursorWorkspace = await this.prisma.workspace.findFirst({
          where: {
            id: cursor,
            members: {
              some: {
                userId: actor.actorUserId,
              },
            },
          },
          select: { id: true },
        });

        if (!cursorWorkspace) {
          throw new ValidationFailedError('Invalid pagination cursor.', [
            {
              path: ['cursor'],
              message: 'Pagination cursor does not reference an accessible workspace.',
            },
          ]);
        }
      }

      const rows = await this.prisma.workspace.findMany({
        where: {
          members: {
            some: {
              userId: actor.actorUserId,
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          name: true,
          slug: true,
          createdAt: true,
          updatedAt: true,
          members: {
            where: { userId: actor.actorUserId },
            select: { role: true },
            take: 1,
          },
        },
      });

      const authorizedRows: AccessibleWorkspaceSummary[] = [];
      for (const row of rows) {
        const membership = row.members[0];
        if (!membership || !hasWorkspacePermission(membership.role, 'workspace:read')) {
          throw new AccessDeniedError('Workspace access denied.');
        }

        authorizedRows.push({
          id: row.id,
          name: row.name,
          slug: row.slug,
          role: membership.role,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        });
      }

      const hasMore = authorizedRows.length > limit;
      const items = hasMore ? authorizedRows.slice(0, limit) : authorizedRows;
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
   * Returns metadata for a single workspace accessible to the trusted actor.
   * Rejects both missing workspaces and non-member workspaces with AccessDeniedError
   * to prevent cross-tenant workspace ID probing.
   */
  public async getAccessibleWorkspace(
    actor: TrustedActorContext,
    workspaceId: string,
  ): Promise<AccessibleWorkspaceSummary> {
    assertValidActorContext(actor);
    if (!isValidEntityId(workspaceId)) {
      throw new AccessDeniedError('Workspace access denied.');
    }

    try {
      const workspace = await this.prisma.workspace.findFirst({
        where: {
          id: workspaceId,
          members: {
            some: {
              userId: actor.actorUserId,
            },
          },
        },
        select: {
          id: true,
          name: true,
          slug: true,
          createdAt: true,
          updatedAt: true,
          members: {
            where: { userId: actor.actorUserId },
            select: { role: true },
            take: 1,
          },
        },
      });

      const membership = workspace?.members[0];
      if (!workspace || !membership) {
        throw new AccessDeniedError('Workspace access denied.');
      }

      assertWorkspacePermission(membership.role, 'workspace:read');

      return {
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        role: membership.role,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      };
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Queries the actor's explicit membership row in a workspace.
   * Returns null identically for non-members and unknown workspaces.
   */
  public async getWorkspaceMembership(
    actor: TrustedActorContext,
    workspaceId: string,
  ): Promise<WorkspaceMembershipView | null> {
    assertValidActorContext(actor);
    if (!isValidEntityId(workspaceId)) {
      throw new AccessDeniedError('Workspace access denied.');
    }

    try {
      const membership = await this.prisma.workspaceMember.findUnique({
        where: {
          workspaceId_userId: {
            workspaceId,
            userId: actor.actorUserId,
          },
        },
        select: {
          id: true,
          workspaceId: true,
          userId: true,
          role: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      if (!membership) {
        return null;
      }

      if (!isValidWorkspaceRole(membership.role)) {
        throw new AccessDeniedError('Workspace access denied.');
      }

      return membership;
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }
}
