import { WorkspaceRole, type Prisma, type PrismaClient } from '../client.js';
import { AccessDeniedError, ValidationFailedError } from '../errors/repository-errors.js';

export const MAX_ENTITY_ID_LENGTH = 128;

export type ActiveWorkspacePermission =
  | 'workspace:read'
  | 'workflow:list'
  | 'workflow:read'
  | 'workflow:draft:create'
  | 'workflow:draft:update'
  | 'workflow:publish'
  | 'execution:read'
  | 'execution:start'
  | 'document:read'
  | 'document:upload'
  | 'approval:read'
  | 'approval:decide';

export type DeferredWorkspacePermission = 'workspace:members:manage' | 'workflow:delete';

export type WorkspacePermission = ActiveWorkspacePermission | DeferredWorkspacePermission;

/**
 * Trusted actor identity supplied by an authenticated upstream layer (e.g. NestJS Auth Guard).
 *
 * SECURITY BOUNDARY:
 * - Client-supplied user IDs are NOT proof of identity.
 * - A workspace ID is NOT proof of membership.
 * - A workflow ID is NOT authorization.
 * - Workspace roles are always verified against actual PostgreSQL WorkspaceMember rows.
 * - Database repositories enforce tenant isolation ONLY when supplied a verified actor identity.
 */
export interface TrustedActorContext {
  readonly actorUserId: string;
}

export interface WorkspaceScopedActorContext extends TrustedActorContext {
  readonly workspaceId: string;
}

export interface WorkspaceMembershipView {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type PrismaClientOrTransaction = PrismaClient | Prisma.TransactionClient;

const VALID_WORKSPACE_ROLES: ReadonlySet<string> = new Set<string>([
  WorkspaceRole.OWNER,
  WorkspaceRole.ADMIN,
  WorkspaceRole.MEMBER,
]);

/**
 * Centralized role-based permission matrix for workspace-scoped operations.
 * Deferred operations fail closed (empty role list) across all roles.
 */
export const WORKSPACE_PERMISSION_MATRIX: Readonly<
  Record<WorkspacePermission, readonly WorkspaceRole[]>
> = Object.freeze({
  'workspace:read': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MEMBER]),
  'workflow:list': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MEMBER]),
  'workflow:read': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MEMBER]),
  'workflow:draft:create': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN]),
  'workflow:draft:update': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN]),
  'workflow:publish': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN]),
  'execution:read': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MEMBER]),
  'execution:start': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN]),
  'document:read': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MEMBER]),
  'document:upload': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN]),
  'approval:read': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MEMBER]),
  'approval:decide': Object.freeze([WorkspaceRole.OWNER, WorkspaceRole.ADMIN]),
  'workspace:members:manage': Object.freeze([]),
  'workflow:delete': Object.freeze([]),
});

export function isValidWorkspaceRole(role: unknown): role is WorkspaceRole {
  return typeof role === 'string' && VALID_WORKSPACE_ROLES.has(role);
}

export function isValidWorkspacePermission(permission: unknown): permission is WorkspacePermission {
  return (
    typeof permission === 'string' &&
    Object.prototype.hasOwnProperty.call(WORKSPACE_PERMISSION_MATRIX, permission)
  );
}

export function isValidEntityId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_ENTITY_ID_LENGTH &&
    !value.includes('\0')
  );
}

/**
 * Evaluates workspace permission deterministically, failing closed for unknown roles,
 * unknown permissions, or deferred operations.
 */
export function hasWorkspacePermission(role: unknown, permission: unknown): boolean {
  if (!isValidWorkspaceRole(role) || !isValidWorkspacePermission(permission)) {
    return false;
  }

  return WORKSPACE_PERMISSION_MATRIX[permission].includes(role);
}

export function getAllowedRolesForPermission(
  permission: WorkspacePermission,
): readonly WorkspaceRole[] {
  if (!isValidWorkspacePermission(permission)) {
    return [];
  }
  return WORKSPACE_PERMISSION_MATRIX[permission];
}

export function assertWorkspacePermission(role: unknown, permission: unknown): void {
  if (!hasWorkspacePermission(role, permission)) {
    throw new AccessDeniedError('Workspace access denied.');
  }
}

export function assertValidActorContext(actor: unknown): asserts actor is TrustedActorContext {
  if (
    typeof actor !== 'object' ||
    actor === null ||
    !isValidEntityId((actor as TrustedActorContext).actorUserId)
  ) {
    throw new AccessDeniedError('Invalid actor context.');
  }
}

export function assertValidWorkspaceScopedActorContext(
  actor: unknown,
): asserts actor is WorkspaceScopedActorContext {
  assertValidActorContext(actor);
  if (!isValidEntityId((actor as WorkspaceScopedActorContext).workspaceId)) {
    throw new AccessDeniedError('Workspace access denied.');
  }
}

export function assertValidResourceId(value: unknown, fieldName: string): string {
  if (!isValidEntityId(value)) {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      {
        path: [fieldName],
        message: `${fieldName} must be a non-empty identifier up to ${MAX_ENTITY_ID_LENGTH} characters.`,
      },
    ]);
  }
  return value;
}

/**
 * Enforces workspace membership and role-level authorization directly against PostgreSQL.
 *
 * Fails closed with identical AccessDeniedError responses for both unknown workspaces
 * and unauthorized users to prevent cross-tenant workspace ID enumeration.
 */
export async function requireWorkspaceMembership(
  db: PrismaClientOrTransaction,
  actorUserId: string,
  workspaceId: string,
  permission: WorkspacePermission,
): Promise<WorkspaceMembershipView> {
  if (!isValidEntityId(actorUserId)) {
    throw new AccessDeniedError('Invalid actor context.');
  }

  if (
    !isValidEntityId(workspaceId) ||
    !isValidWorkspacePermission(permission) ||
    WORKSPACE_PERMISSION_MATRIX[permission].length === 0
  ) {
    throw new AccessDeniedError('Workspace access denied.');
  }

  const membership = await db.workspaceMember.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId,
        userId: actorUserId,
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
    throw new AccessDeniedError('Workspace access denied.');
  }

  assertWorkspacePermission(membership.role, permission);

  return membership;
}
