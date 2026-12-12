import { normalizeAuthEmail } from '@flowforge/contracts';
import { Prisma, type PrismaClient } from '../client.js';
import { assertValidResourceId } from '../access/workspace-access.js';
import {
  ConflictError,
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  type AuthSessionRecord,
  type AuthUserCredentialsRecord,
  type AuthUserRecord,
  type CreateAuthSessionInput,
  type CreateUserWithSessionInput,
  type RotateRefreshSessionInput,
  type RotateRefreshSessionResult,
} from './auth-types.js';

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const MAX_REFRESH_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const AUTH_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  createdAt: true,
} as const;

const AUTH_USER_CREDENTIALS_SELECT = {
  ...AUTH_USER_SELECT,
  passwordHash: true,
} as const;

const AUTH_SESSION_SELECT = {
  id: true,
  userId: true,
  familyId: true,
  expiresAt: true,
  revokedAt: true,
  replacedBySessionId: true,
  createdAt: true,
} as const;

interface LockedAuthSessionRow {
  readonly id: string;
  readonly userId: string;
  readonly familyId: string;
  readonly expiresAt: Date | string;
  readonly revokedAt: Date | string | null;
  readonly replacedBySessionId: string | null;
  readonly dbNow: Date | string;
}

interface DbClockRow {
  readonly dbNow: Date | string;
}

/**
 * Persistence repository for credential registration, authentication lookups,
 * and atomic opaque refresh-token session lifecycle management.
 *
 * SECURITY BOUNDARY:
 * - Never stores plaintext passwords or raw refresh tokens (requires pre-hashed Argon2id & SHA-256).
 * - Public user/session projections omit `passwordHash` and `tokenHash`.
 * - Refresh-token rotation runs atomically with `SELECT ... FOR UPDATE` row locking and database clock checks.
 * - Replay of a rotated or revoked refresh token commits family-wide revocation before returning `reused_revoked`.
 */
export class AuthRepository {
  constructor(private readonly prisma: PrismaClient) {}

  public async registerUserWithSession(
    input: CreateUserWithSessionInput,
  ): Promise<{ readonly user: AuthUserRecord; readonly session: AuthSessionRecord }> {
    const email = assertNormalizedEmail(input.email);
    const passwordHash = assertArgon2idHash(input.passwordHash);
    const sessionId = assertValidResourceId(input.sessionId, 'sessionId');
    const familyId = assertValidResourceId(input.familyId, 'familyId');
    const tokenHash = assertSha256Hash(input.tokenHash, 'tokenHash');
    const expiresInMs = assertValidExpiresInMs(input.expiresInMs);
    const name = normalizeOptionalName(input.name);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const clockRows = await tx.$queryRaw<DbClockRow[]>(Prisma.sql`SELECT NOW() AS "dbNow"`);
        const dbNow = toDate(clockRows[0]?.dbNow ?? new Date());
        const expiresAt = new Date(dbNow.getTime() + expiresInMs);

        const user = await tx.user.create({
          data: {
            email,
            name,
            passwordHash,
          },
          select: AUTH_USER_SELECT,
        });

        const session = await tx.authSession.create({
          data: {
            id: sessionId,
            userId: user.id,
            familyId,
            tokenHash,
            expiresAt,
          },
          select: AUTH_SESSION_SELECT,
        });

        return { user, session };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'An account with this email already exists.',
      });
    }
  }

  public async findCredentialsByEmail(email: string): Promise<AuthUserCredentialsRecord | null> {
    const normalizedEmail = assertNormalizedEmail(email);

    try {
      return await this.prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: AUTH_USER_CREDENTIALS_SELECT,
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  public async findUserById(userId: string): Promise<AuthUserRecord | null> {
    const validUserId = assertValidResourceId(userId, 'userId');

    try {
      return await this.prisma.user.findUnique({
        where: { id: validUserId },
        select: AUTH_USER_SELECT,
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  public async createSessionForUser(input: CreateAuthSessionInput): Promise<AuthSessionRecord> {
    const userId = assertValidResourceId(input.userId, 'userId');
    const sessionId = assertValidResourceId(input.sessionId, 'sessionId');
    const familyId = assertValidResourceId(input.familyId, 'familyId');
    const tokenHash = assertSha256Hash(input.tokenHash, 'tokenHash');
    const expiresInMs = assertValidExpiresInMs(input.expiresInMs);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true },
        });
        if (!user) {
          throw new ResourceNotFoundError('User was not found.');
        }

        const clockRows = await tx.$queryRaw<DbClockRow[]>(Prisma.sql`SELECT NOW() AS "dbNow"`);
        const dbNow = toDate(clockRows[0]?.dbNow ?? new Date());
        const expiresAt = new Date(dbNow.getTime() + expiresInMs);

        return await tx.authSession.create({
          data: {
            id: sessionId,
            userId,
            familyId,
            tokenHash,
            expiresAt,
          },
          select: AUTH_SESSION_SELECT,
        });
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Atomically rotates a valid refresh session to a newly minted successor session in the same family.
   * If a revoked or already-rotated token is presented, revokes the entire token family and commits
   * before returning `{ status: 'reused_revoked' }`.
   */
  public async rotateRefreshSession(
    input: RotateRefreshSessionInput,
  ): Promise<RotateRefreshSessionResult> {
    const currentTokenHash = assertSha256Hash(input.currentTokenHash, 'currentTokenHash');
    const newSessionId = assertValidResourceId(input.newSessionId, 'newSessionId');
    const newTokenHash = assertSha256Hash(input.newTokenHash, 'newTokenHash');
    const expiresInMs = assertValidExpiresInMs(input.expiresInMs);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<LockedAuthSessionRow[]>(Prisma.sql`
          SELECT
            "id",
            "userId",
            "familyId",
            "expiresAt",
            "revokedAt",
            "replacedBySessionId",
            NOW() AS "dbNow"
          FROM "AuthSession"
          WHERE "tokenHash" = ${currentTokenHash}
          FOR UPDATE
        `);

        const row = lockedRows[0];
        if (!row) {
          return { status: 'invalid' };
        }

        const dbNow = toDate(row.dbNow);
        const expiresAt = toDate(row.expiresAt);

        if (row.revokedAt !== null || row.replacedBySessionId !== null) {
          await tx.authSession.updateMany({
            where: {
              familyId: row.familyId,
              revokedAt: null,
            },
            data: {
              revokedAt: dbNow,
            },
          });
          return { status: 'reused_revoked', familyId: row.familyId };
        }

        if (expiresAt.getTime() <= dbNow.getTime()) {
          await tx.authSession.updateMany({
            where: {
              id: row.id,
              revokedAt: null,
            },
            data: {
              revokedAt: dbNow,
            },
          });
          return { status: 'expired' };
        }

        const user = await tx.user.findUnique({
          where: { id: row.userId },
          select: AUTH_USER_SELECT,
        });

        if (!user) {
          await tx.authSession.updateMany({
            where: { id: row.id, revokedAt: null },
            data: { revokedAt: dbNow },
          });
          return { status: 'invalid' };
        }

        const nextExpiresAt = new Date(dbNow.getTime() + expiresInMs);
        const nextSession = await tx.authSession.create({
          data: {
            id: newSessionId,
            userId: row.userId,
            familyId: row.familyId,
            tokenHash: newTokenHash,
            expiresAt: nextExpiresAt,
          },
          select: AUTH_SESSION_SELECT,
        });

        const updatedOld = await tx.authSession.updateMany({
          where: {
            id: row.id,
            revokedAt: null,
            replacedBySessionId: null,
          },
          data: {
            revokedAt: dbNow,
            replacedBySessionId: nextSession.id,
          },
        });

        if (updatedOld.count !== 1) {
          throw new ConflictError('Refresh session conflicted concurrently.');
        }

        return {
          status: 'rotated',
          user,
          session: nextSession,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error, {
        conflictMessage: 'Refresh session conflicted concurrently.',
      });
    }
  }

  /**
   * Revokes the active session matching `tokenHash` cleanly and idempotently.
   */
  public async revokeSessionByTokenHash(tokenHash: string): Promise<{ readonly revoked: boolean }> {
    const validHash = assertSha256Hash(tokenHash, 'tokenHash');

    try {
      const updated = await this.prisma.$executeRaw(Prisma.sql`
        UPDATE "AuthSession"
        SET "revokedAt" = NOW(), "updatedAt" = NOW()
        WHERE "tokenHash" = ${validHash} AND "revokedAt" IS NULL
      `);
      return { revoked: updated > 0 };
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }
}

function assertNormalizedEmail(email: string): string {
  if (typeof email !== 'string') {
    throw new ValidationFailedError('Email must be a string.');
  }
  const normalized = normalizeAuthEmail(email);
  if (normalized.length === 0 || normalized.length > 254 || !normalized.includes('@')) {
    throw new ValidationFailedError('Email format is invalid.');
  }
  return normalized;
}

function assertArgon2idHash(hash: string): string {
  if (typeof hash !== 'string' || !hash.startsWith('$argon2id$')) {
    throw new ValidationFailedError('passwordHash must be a valid Argon2id hash string.');
  }
  return hash;
}

function assertSha256Hash(hash: string, fieldName: string): string {
  if (typeof hash !== 'string' || !SHA256_HEX_PATTERN.test(hash)) {
    throw new ValidationFailedError(
      `${fieldName} must be a lowercase 64-character SHA-256 hex digest.`,
    );
  }
  return hash;
}

function assertValidExpiresInMs(expiresInMs: number): number {
  if (!Number.isSafeInteger(expiresInMs) || expiresInMs <= 0 || expiresInMs > MAX_REFRESH_TTL_MS) {
    throw new ValidationFailedError(
      `expiresInMs must be a positive integer <= ${MAX_REFRESH_TTL_MS}.`,
    );
  }
  return expiresInMs;
}

function normalizeOptionalName(name: string | null | undefined): string | null {
  if (name === undefined || name === null) {
    return null;
  }
  const trimmed = name.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
