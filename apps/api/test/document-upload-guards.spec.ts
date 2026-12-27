import 'reflect-metadata';
import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AccessDeniedError, WorkspaceRole } from '@flowforge/database';
import * as dbModule from '@flowforge/database';
import { JwtAuthGuard, type AuthenticatedRequest } from '../src/auth/guards/jwt-auth.guard.js';
import type { AuthTokenService } from '../src/auth/auth-token.service.js';
import { DocumentUploadPermissionGuard } from '../src/documents/document-upload.guards.js';
import type { DocumentsService } from '../src/documents/documents.service.js';
import type { PrismaService } from '../src/database/prisma.service.js';

function createHttpContext(
  request: Partial<AuthenticatedRequest> & Record<string, unknown>,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
      getNext: () => ({}),
    }),
  } as unknown as ExecutionContext;
}

describe('JwtAuthGuard + DocumentUploadPermissionGuard interaction (R1)', () => {
  const workspaceId = '11111111-1111-4111-8111-111111111111';
  const ownerId = '22222222-2222-4222-8222-222222222222';
  const adminId = '33333333-3333-4333-8333-333333333333';
  const memberId = '44444444-4444-4444-8444-444444444444';
  const outsiderId = '55555555-5555-4555-8555-555555555555';

  let users: Record<string, { id: string; email: string; name: string }>;
  let tokens: Record<string, { userId: string; tokenId: string }>;
  let roles: Record<string, WorkspaceRole>;
  let storageConfigured: boolean;
  let jwtGuard: JwtAuthGuard;
  let uploadGuard: DocumentUploadPermissionGuard;

  beforeEach(() => {
    vi.restoreAllMocks();
    storageConfigured = true;
    users = {
      [ownerId]: { id: ownerId, email: 'owner@flowforge.local', name: 'Owner' },
      [adminId]: { id: adminId, email: 'admin@flowforge.local', name: 'Admin' },
      [memberId]: { id: memberId, email: 'member@flowforge.local', name: 'Member' },
      [outsiderId]: { id: outsiderId, email: 'outsider@flowforge.local', name: 'Outsider' },
    };
    tokens = {
      'tok-owner': { userId: ownerId, tokenId: 'jti-1' },
      'tok-admin': { userId: adminId, tokenId: 'jti-2' },
      'tok-member': { userId: memberId, tokenId: 'jti-3' },
      'tok-outsider': { userId: outsiderId, tokenId: 'jti-4' },
    };
    roles = {
      [ownerId]: WorkspaceRole.OWNER,
      [adminId]: WorkspaceRole.ADMIN,
      [memberId]: WorkspaceRole.MEMBER,
    };

    const tokenService = {
      verifyAccessToken: vi.fn(async (tok: string) => {
        const claims = tokens[tok];
        if (!claims) throw new UnauthorizedException('Invalid token');
        return claims;
      }),
    } as unknown as AuthTokenService;

    const authRepo = {
      findUserById: vi.fn(async (id: string) => users[id] ?? null),
    } as unknown as dbModule.AuthRepository;

    const prismaService = { client: {} } as unknown as PrismaService;
    const documentsService = {
      isStorageConfigured: vi.fn(() => storageConfigured),
    } as unknown as DocumentsService;

    jwtGuard = new JwtAuthGuard(tokenService, authRepo);
    uploadGuard = new DocumentUploadPermissionGuard(prismaService, documentsService);

    vi.spyOn(dbModule, 'requireWorkspaceMembership').mockImplementation(
      async (_client, actorUserId, _wsId, _permission) => {
        const role = roles[actorUserId];
        if (!role) {
          throw new AccessDeniedError('Not a member of this workspace.');
        }
        if (role === WorkspaceRole.MEMBER) {
          throw new ForbiddenException('Insufficient permissions for document:upload.');
        }
        return {
          id: `mem-${actorUserId}`,
          workspaceId,
          userId: actorUserId,
          role,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      },
    );
  });

  it('populates request.actor in JwtAuthGuard and allows OWNER and ADMIN through DocumentUploadPermissionGuard', async () => {
    for (const [token, expectedId] of [
      ['tok-owner', ownerId],
      ['tok-admin', adminId],
    ] as const) {
      const req: Record<string, unknown> = {
        headers: { authorization: `Bearer ${token}` },
        params: { workspaceId },
        body: {},
      };
      const ctx = createHttpContext(req);
      expect(await jwtGuard.canActivate(ctx)).toBe(true);
      expect((req as unknown as AuthenticatedRequest).actor?.actorUserId).toBe(expectedId);
      expect(Object.isFrozen((req as unknown as AuthenticatedRequest).actor)).toBe(true);
      expect(await uploadGuard.canActivate(ctx)).toBe(true);
    }
  });

  it('rejects MEMBER and outsider with forbidden errors even if body attempts to spoof actorUserId', async () => {
    for (const token of ['tok-member', 'tok-outsider'] as const) {
      const req: Record<string, unknown> = {
        headers: { authorization: `Bearer ${token}` },
        params: { workspaceId },
        body: { actorUserId: ownerId, userId: ownerId },
      };
      const ctx = createHttpContext(req);
      await jwtGuard.canActivate(ctx);
      await expect(uploadGuard.canActivate(ctx)).rejects.toThrow();
    }
  });

  it('fails closed with 401 when JwtAuthGuard did not attach request.actor, even if req.user is spoofed', async () => {
    const req: Record<string, unknown> = {
      headers: {},
      params: { workspaceId },
      user: { actorUserId: ownerId, email: 'spoof@flowforge.local', name: 'Spoof', tokenId: 'x' },
    };
    const ctx = createHttpContext(req);
    await expect(jwtGuard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(uploadGuard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('returns 503 when storage is unconfigured and 400 on invalid workspaceId', async () => {
    storageConfigured = false;
    const req: Record<string, unknown> = {
      headers: { authorization: 'Bearer tok-owner' },
      params: { workspaceId },
    };
    const ctx = createHttpContext(req);
    await jwtGuard.canActivate(ctx);
    await expect(uploadGuard.canActivate(ctx)).rejects.toBeInstanceOf(ServiceUnavailableException);

    storageConfigured = true;
    const badCtx = createHttpContext({
      headers: { authorization: 'Bearer tok-owner' },
      params: { workspaceId: 'bad id with spaces!!' },
    });
    await jwtGuard.canActivate(badCtx);
    await expect(uploadGuard.canActivate(badCtx)).rejects.toBeInstanceOf(BadRequestException);
  });
});
