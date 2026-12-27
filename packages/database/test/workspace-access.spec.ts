import { describe, expect, it } from 'vitest';
import {
  AccessDeniedError,
  assertWorkspacePermission,
  getAllowedRolesForPermission,
  hasWorkspacePermission,
  isValidWorkspacePermission,
  isValidWorkspaceRole,
  requireWorkspaceMembership,
  WORKSPACE_PERMISSION_MATRIX,
  WorkspaceRole,
  type ActiveWorkspacePermission,
  type DeferredWorkspacePermission,
  type PrismaClientOrTransaction,
} from '../src/index.js';
import {
  assertValidActorContext,
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
} from '../src/access/workspace-access.js';
import { ValidationFailedError } from '../src/errors/repository-errors.js';

describe('@flowforge/database - Workspace Access Policy & Authorization Matrix', () => {
  describe('WORKSPACE_PERMISSION_MATRIX Role Policy', () => {
    it('allows OWNER, ADMIN, and MEMBER for read permissions', () => {
      const readPermissions: ActiveWorkspacePermission[] = [
        'workspace:read',
        'workflow:list',
        'workflow:read',
        'execution:read',
        'approval:read',
        'document:read',
      ];

      for (const perm of readPermissions) {
        expect(hasWorkspacePermission(WorkspaceRole.OWNER, perm)).toBe(true);
        expect(hasWorkspacePermission(WorkspaceRole.ADMIN, perm)).toBe(true);
        expect(hasWorkspacePermission(WorkspaceRole.MEMBER, perm)).toBe(true);
        expect(() => assertWorkspacePermission(WorkspaceRole.MEMBER, perm)).not.toThrow();
      }
    });

    it('allows OWNER and ADMIN to create, update, publish, start executions, and decide approvals, while denying MEMBER', () => {
      const writePermissions: ActiveWorkspacePermission[] = [
        'workflow:draft:create',
        'workflow:draft:update',
        'workflow:publish',
        'execution:start',
        'approval:decide',
        'document:upload',
      ];

      for (const perm of writePermissions) {
        expect(hasWorkspacePermission(WorkspaceRole.OWNER, perm)).toBe(true);
        expect(hasWorkspacePermission(WorkspaceRole.ADMIN, perm)).toBe(true);
        expect(hasWorkspacePermission(WorkspaceRole.MEMBER, perm)).toBe(false);

        expect(() => assertWorkspacePermission(WorkspaceRole.OWNER, perm)).not.toThrow();
        expect(() => assertWorkspacePermission(WorkspaceRole.ADMIN, perm)).not.toThrow();
        expect(() => assertWorkspacePermission(WorkspaceRole.MEMBER, perm)).toThrow(
          AccessDeniedError,
        );
      }
    });

    it('fails closed for all deferred permissions across all roles', () => {
      const deferredPermissions: DeferredWorkspacePermission[] = [
        'workspace:members:manage',
        'workflow:delete',
      ];

      for (const perm of deferredPermissions) {
        expect(WORKSPACE_PERMISSION_MATRIX[perm]).toEqual([]);
        expect(getAllowedRolesForPermission(perm)).toEqual([]);
        expect(hasWorkspacePermission(WorkspaceRole.OWNER, perm)).toBe(false);
        expect(hasWorkspacePermission(WorkspaceRole.ADMIN, perm)).toBe(false);
        expect(hasWorkspacePermission(WorkspaceRole.MEMBER, perm)).toBe(false);
        expect(() => assertWorkspacePermission(WorkspaceRole.OWNER, perm)).toThrow(
          AccessDeniedError,
        );
      }
    });

    it('fails closed for unknown roles, unknown permissions, and prototype keys', () => {
      expect(isValidWorkspaceRole('OWNER')).toBe(true);
      expect(isValidWorkspaceRole('SUPERADMIN')).toBe(false);
      expect(isValidWorkspaceRole(null)).toBe(false);
      expect(isValidWorkspaceRole(undefined)).toBe(false);

      expect(isValidWorkspacePermission('workflow:read')).toBe(true);
      expect(isValidWorkspacePermission('workflow:execute')).toBe(false);
      expect(isValidWorkspacePermission('toString')).toBe(false);
      expect(isValidWorkspacePermission('__proto__')).toBe(false);
      expect(isValidWorkspacePermission('constructor')).toBe(false);

      expect(hasWorkspacePermission('SUPERADMIN', 'workspace:read')).toBe(false);
      expect(hasWorkspacePermission(WorkspaceRole.OWNER, 'unknown:perm')).toBe(false);
      expect(hasWorkspacePermission(WorkspaceRole.OWNER, 'toString')).toBe(false);
      expect(hasWorkspacePermission(undefined, 'workspace:read')).toBe(false);

      expect(() => assertWorkspacePermission('SUPERADMIN', 'workspace:read')).toThrow(
        AccessDeniedError,
      );
      expect(() => assertWorkspacePermission(WorkspaceRole.OWNER, 'unknown:perm')).toThrow(
        AccessDeniedError,
      );
    });

    it('returns empty allowed roles for unknown permissions defensively', () => {
      expect(getAllowedRolesForPermission('toString' as DeferredWorkspacePermission)).toEqual([]);
    });
  });

  describe('Fail-Closed Context & Identifier Validation', () => {
    it('rejects invalid actor contexts with AccessDeniedError', () => {
      expect(() => assertValidActorContext(null)).toThrow(AccessDeniedError);
      expect(() => assertValidActorContext(undefined)).toThrow(AccessDeniedError);
      expect(() => assertValidActorContext({})).toThrow(AccessDeniedError);
      expect(() => assertValidActorContext({ actorUserId: '' })).toThrow(AccessDeniedError);
      expect(() => assertValidActorContext({ actorUserId: '   ' })).toThrow(AccessDeniedError);
      expect(() => assertValidActorContext({ actorUserId: 'usr\0bad' })).toThrow(AccessDeniedError);
      expect(() => assertValidActorContext({ actorUserId: 'a'.repeat(129) })).toThrow(
        AccessDeniedError,
      );
    });

    it('rejects invalid workspace scoped actor contexts with AccessDeniedError', () => {
      expect(() =>
        assertValidWorkspaceScopedActorContext({ actorUserId: 'usr-1', workspaceId: '' }),
      ).toThrow(AccessDeniedError);
      expect(() =>
        assertValidWorkspaceScopedActorContext({ actorUserId: 'usr-1', workspaceId: '   ' }),
      ).toThrow(AccessDeniedError);
      expect(() =>
        assertValidWorkspaceScopedActorContext({ actorUserId: 'usr-1', workspaceId: 'ws\0bad' }),
      ).toThrow(AccessDeniedError);
    });

    it('rejects invalid target resource IDs with ValidationFailedError', () => {
      expect(() => assertValidResourceId('', 'workflowId')).toThrow(ValidationFailedError);
      expect(() => assertValidResourceId('   ', 'workflowId')).toThrow(ValidationFailedError);
      expect(() => assertValidResourceId(123, 'workflowId')).toThrow(ValidationFailedError);
      expect(() => assertValidResourceId('wf\0bad', 'workflowId')).toThrow(ValidationFailedError);
      expect(() => assertValidResourceId('a'.repeat(129), 'workflowId')).toThrow(
        ValidationFailedError,
      );
      expect(assertValidResourceId('wf-valid-1', 'workflowId')).toBe('wf-valid-1');
    });

    it('rejects invalid IDs or permissions in requireWorkspaceMembership before querying database', async () => {
      let queryCalled = false;
      const fakeDb = {
        workspaceMember: {
          findUnique: async () => {
            queryCalled = true;
            return null;
          },
        },
      } as unknown as PrismaClientOrTransaction;

      await expect(
        requireWorkspaceMembership(fakeDb, '', 'ws-1', 'workspace:read'),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        requireWorkspaceMembership(fakeDb, 'usr-1', '   ', 'workspace:read'),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        requireWorkspaceMembership(
          fakeDb,
          'usr-1',
          'ws-1',
          'unknown:perm' as ActiveWorkspacePermission,
        ),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        requireWorkspaceMembership(fakeDb, 'usr-1', 'ws-1', 'workflow:delete'),
      ).rejects.toThrow(AccessDeniedError);

      expect(queryCalled).toBe(false);
    });
  });
});
