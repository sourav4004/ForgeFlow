import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AuthRepository, type PrismaClient, ValidationFailedError } from '../src/index.js';

describe('@flowforge/database - AuthRepository Offline Input Boundaries', () => {
  const validHash = '$argon2id$v=19$m=19456,t=2,p=1$abcdefghijklmnop$1234567890abcdef';
  const validSha256 = 'a'.repeat(64);

  it('rejects non-Argon2id password hashes and malformed SHA-256 token hashes without touching Prisma', async () => {
    const txSpy = vi.fn();
    const prismaMock = {
      $transaction: txSpy,
      $executeRaw: vi.fn(),
      user: { findUnique: vi.fn() },
    } as unknown as PrismaClient;

    const repo = new AuthRepository(prismaMock);

    await expect(
      repo.registerUserWithSession({
        email: 'user@example.com',
        passwordHash: 'plaintext-or-sha256',
        sessionId: randomUUID(),
        familyId: randomUUID(),
        tokenHash: validSha256,
        expiresInMs: 60_000,
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(
      repo.registerUserWithSession({
        email: 'user@example.com',
        passwordHash: validHash,
        sessionId: randomUUID(),
        familyId: randomUUID(),
        tokenHash: 'raw-unhashed-token',
        expiresInMs: 60_000,
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(repo.revokeSessionByTokenHash('not-a-sha256-digest')).rejects.toThrow(
      ValidationFailedError,
    );

    await expect(repo.findUserById('')).rejects.toThrow(ValidationFailedError);

    expect(txSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid email or TTL inputs before initiating database transactions', async () => {
    const txSpy = vi.fn();
    const prismaMock = { $transaction: txSpy } as unknown as PrismaClient;
    const repo = new AuthRepository(prismaMock);

    await expect(
      repo.registerUserWithSession({
        email: 'invalid-email',
        passwordHash: validHash,
        sessionId: randomUUID(),
        familyId: randomUUID(),
        tokenHash: validSha256,
        expiresInMs: 60_000,
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(
      repo.rotateRefreshSession({
        currentTokenHash: validSha256,
        newSessionId: randomUUID(),
        newTokenHash: 'b'.repeat(64),
        expiresInMs: 0,
      }),
    ).rejects.toThrow(ValidationFailedError);

    expect(txSpy).not.toHaveBeenCalled();
  });
});
