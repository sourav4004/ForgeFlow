import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  getTestDatabaseUrl,
  type PrismaClient,
  verifyLiveTestDatabaseIdentity,
} from '@flowforge/database';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApiApp } from '../../src/app.bootstrap.js';
import { AppModule } from '../../src/app.module.js';
import { AUTH_REFRESH_COOKIE_NAME } from '../../src/auth/auth.constants.js';
import { loadAndValidateApiConfig } from '../../src/config/api-config.js';

const AUTH_ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'AUTH_JWT_SECRET',
  'AUTH_JWT_ISSUER',
  'AUTH_JWT_AUDIENCE',
  'AUTH_ACCESS_TOKEN_TTL_SECONDS',
  'AUTH_REFRESH_SESSION_TTL_SECONDS',
  'AUTH_TRUSTED_ORIGINS',
  'AUTH_COOKIE_SECURE',
  'AUTH_RATE_LIMIT_TTL_MS',
  'AUTH_RATE_LIMIT_MAX',
] as const;

function getSetCookieHeaders(headerValue: string | string[] | undefined): string[] {
  if (!headerValue) {
    return [];
  }
  return Array.isArray(headerValue) ? headerValue : [headerValue];
}

function findRefreshCookieHeader(headerValue: string | string[] | undefined): string {
  const match = getSetCookieHeaders(headerValue).find((c) =>
    c.startsWith(`${AUTH_REFRESH_COOKIE_NAME}=`),
  );
  if (!match) {
    throw new Error(`Missing Set-Cookie header for ${AUTH_REFRESH_COOKIE_NAME}`);
  }
  return match;
}

function extractRefreshCookieValue(headerValue: string | string[] | undefined): string {
  const cookieHeader = findRefreshCookieHeader(headerValue);
  const firstSegment = cookieHeader.split(';')[0] ?? '';
  const eqIndex = firstSegment.indexOf('=');
  if (eqIndex < 0) {
    throw new Error('Malformed Set-Cookie header.');
  }
  return decodeURIComponent(firstSegment.slice(eqIndex + 1));
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

describe('Phase 3B-A Authentication & Session Lifecycle (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);
  const testPassword = 'StrongAuthPassw0rd!2026';

  const savedEnv: Record<string, string | undefined> = {};
  const createdUserIds = new Set<string>();

  let verifyClient: PrismaClient;
  let app: INestApplication;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    verifyClient = createPrismaClient({ connectionString: connectionUrl });
    await verifyClient.$connect();
    await verifyLiveTestDatabaseIdentity(verifyClient);

    for (const key of AUTH_ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    process.env['NODE_ENV'] = 'test';
    process.env['DATABASE_URL'] = connectionUrl;
    process.env['AUTH_JWT_SECRET'] = `LivePgAuthSecret_${runSuffix}_MustBeOver32Chars!`;
    process.env['AUTH_JWT_ISSUER'] = 'flowforge-api-live';
    process.env['AUTH_JWT_AUDIENCE'] = 'flowforge-clients-live';
    process.env['AUTH_ACCESS_TOKEN_TTL_SECONDS'] = '900';
    process.env['AUTH_REFRESH_SESSION_TTL_SECONDS'] = '3600';
    process.env['AUTH_TRUSTED_ORIGINS'] = 'http://localhost:3000';
    process.env['AUTH_COOKIE_SECURE'] = 'false';
    process.env['AUTH_RATE_LIMIT_TTL_MS'] = '60000';
    process.env['AUTH_RATE_LIMIT_MAX'] = '200';

    const config = loadAndValidateApiConfig(process.env);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApiApp(app, config);
    await app.init();
  });

  afterAll(async () => {
    try {
      if (app) {
        await app.close();
      }

      if (createdUserIds.size > 0) {
        const ids = Array.from(createdUserIds);
        await verifyClient.authSession.deleteMany({
          where: { userId: { in: ids } },
        });
        await verifyClient.user.deleteMany({
          where: { id: { in: ids } },
        });
      }
    } finally {
      for (const key of AUTH_ENV_KEYS) {
        if (savedEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = savedEnv[key];
        }
      }
      if (verifyClient) {
        await verifyClient.$disconnect();
      }
    }
  });

  it('registers user with Argon2id hash, blocks duplicates, verifies login/errors, and keeps passwordHash hidden', async () => {
    const emailMixed = `  Alice.${runSuffix}@Example.COM `;
    const emailNormalized = `alice.${runSuffix}@example.com`;

    // 1. Successful registration
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: emailMixed, password: testPassword, name: '  Alice Developer  ' });

    expect(regRes.status).toBe(201);
    expect(regRes.body).toMatchObject({
      tokenType: 'Bearer',
      expiresInSeconds: 900,
      user: {
        email: emailNormalized,
        name: 'Alice Developer',
      },
    });
    expect(typeof regRes.body.accessToken).toBe('string');
    expect(regRes.body.refreshToken).toBeUndefined();
    expect(regRes.body.user.passwordHash).toBeUndefined();
    createdUserIds.add(String(regRes.body.user.id));

    const regCookieHeader = findRefreshCookieHeader(regRes.headers['set-cookie']);
    expect(regCookieHeader).toContain('HttpOnly');
    expect(regCookieHeader).toContain('SameSite=Lax');
    expect(regCookieHeader).toContain('Path=/api/v1/auth');
    expect(regCookieHeader).not.toContain('Domain=');
    const rawRegCookie = extractRefreshCookieValue(regRes.headers['set-cookie']);

    // 2. Duplicate email registration rejected safely (same normalized email)
    const dupRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: emailNormalized.toUpperCase(), password: testPassword });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body).toMatchObject({
      statusCode: 409,
      error: 'Conflict',
      message: 'An account with this email already exists.',
    });

    // 3. Password hash stored as Argon2id (never plaintext) & session hash never raw
    const dbUser = await verifyClient.user.findUnique({
      where: { id: String(regRes.body.user.id) },
    });
    expect(dbUser).not.toBeNull();
    expect(dbUser?.email).toBe(emailNormalized);
    expect(dbUser?.passwordHash?.startsWith('$argon2id$')).toBe(true);
    expect(dbUser?.passwordHash).not.toContain(testPassword);

    const dbSessions = await verifyClient.authSession.findMany({
      where: { userId: String(regRes.body.user.id) },
    });
    expect(dbSessions).toHaveLength(1);
    expect(dbSessions[0]?.tokenHash).toBe(sha256Hex(rawRegCookie));
    expect(dbSessions[0]?.tokenHash).not.toBe(rawRegCookie);

    // 4. Successful login with normalized email
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: `  ${emailNormalized.toUpperCase()}  `, password: testPassword });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user).toEqual(regRes.body.user);
    expect(loginRes.body.user.passwordHash).toBeUndefined();
    expect(loginRes.body.refreshToken).toBeUndefined();

    // 5. Invalid password rejection & 6. Unknown email rejection return identical generic error
    const badPassRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: emailNormalized, password: 'WrongPassword!123' });
    const unknownEmailRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: `unknown-${runSuffix}@example.com`, password: 'WrongPassword!123' });

    expect(badPassRes.status).toBe(401);
    expect(unknownEmailRes.status).toBe(401);
    expect(badPassRes.body).toEqual({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid email or password.',
    });
    expect(unknownEmailRes.body).toEqual(badPassRes.body);
  });

  it('rotates refresh tokens atomically, revokes entire token family on reuse, rejects expired/logged-out tokens, and enforces Origin/CORS', async () => {
    const email = `bob.${runSuffix}@example.com`;
    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email, password: testPassword, name: 'Bob' });
    expect(reg.status).toBe(201);
    const userId = String(reg.body.user.id);
    createdUserIds.add(userId);

    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: testPassword });
    expect(login.status).toBe(200);

    const rawRefresh1 = extractRefreshCookieValue(login.headers['set-cookie']);
    const session1 = await verifyClient.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawRefresh1) },
    });
    expect(session1).not.toBeNull();
    expect(session1?.revokedAt).toBeNull();

    // Untrusted Origin blocked cleanly on refresh & logout
    const evilOriginRefresh = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh1}`);
    expect(evilOriginRefresh.status).toBe(403);

    const evilOriginLogout = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh1}`);
    expect(evilOriginLogout.status).toBe(403);

    // 9. Successful refresh rotation with trusted Origin (and non-wildcard CORS credentials)
    const refreshRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh1}`);

    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(refreshRes.headers['access-control-allow-credentials']).toBe('true');
    expect(typeof refreshRes.body.accessToken).toBe('string');
    expect(refreshRes.body.refreshToken).toBeUndefined();

    const rawRefresh2 = extractRefreshCookieValue(refreshRes.headers['set-cookie']);
    expect(rawRefresh2).not.toBe(rawRefresh1);

    const oldSessionAfterRotate = await verifyClient.authSession.findUnique({
      where: { id: session1!.id },
    });
    const newSessionAfterRotate = await verifyClient.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawRefresh2) },
    });
    expect(oldSessionAfterRotate?.revokedAt).toBeInstanceOf(Date);
    expect(oldSessionAfterRotate?.replacedBySessionId).toBe(newSessionAfterRotate?.id);
    expect(newSessionAfterRotate?.familyId).toBe(session1?.familyId);
    expect(newSessionAfterRotate?.revokedAt).toBeNull();

    // 10. Replaying old rotated refresh token rejected -> 11. Entire session family revoked!
    const replayOldRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh1}`);
    expect(replayOldRes.status).toBe(401);

    const compromisedSuccessor = await verifyClient.authSession.findUnique({
      where: { id: newSessionAfterRotate!.id },
    });
    expect(compromisedSuccessor?.revokedAt).toBeInstanceOf(Date);

    // Even the newer successor token in that compromised family is now rejected!
    const afterReuseNewRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh2}`);
    expect(afterReuseNewRes.status).toBe(401);

    // 12. Fresh login + logout revocation + idempotency + 13. refresh after logout rejected
    const login2 = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: testPassword });
    const rawRefresh3 = extractRefreshCookieValue(login2.headers['set-cookie']);

    const logoutRes = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh3}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ success: true });
    expect(findRefreshCookieHeader(logoutRes.headers['set-cookie'])).toContain(
      `${AUTH_REFRESH_COOKIE_NAME}=;`,
    );

    const revokedSession3 = await verifyClient.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawRefresh3) },
    });
    expect(revokedSession3?.revokedAt).toBeInstanceOf(Date);

    // Repeating logout remains safe & idempotent
    const secondLogoutRes = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh3}`);
    expect(secondLogoutRes.status).toBe(200);

    // Refresh after logout is rejected
    const refreshAfterLogout = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh3}`);
    expect(refreshAfterLogout.status).toBe(401);

    // 14. Expired session rejected cleanly
    const login3 = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: testPassword });
    const rawRefresh4 = extractRefreshCookieValue(login3.headers['set-cookie']);
    await verifyClient.authSession.update({
      where: { tokenHash: sha256Hex(rawRefresh4) },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const expiredRefreshRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefresh4}`);
    expect(expiredRefreshRes.status).toBe(401);
  });

  it('enforces cross-user session isolation, authenticated /auth/me, unauthenticated/malformed rejection, and preserves public /health', async () => {
    const regA = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: `carol.${runSuffix}@example.com`, password: testPassword, name: 'Carol' });
    const regB = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: `dave.${runSuffix}@example.com`, password: testPassword, name: 'Dave' });

    expect(regA.status).toBe(201);
    expect(regB.status).toBe(201);
    const userAId = String(regA.body.user.id);
    const userBId = String(regB.body.user.id);
    createdUserIds.add(userAId);
    createdUserIds.add(userBId);

    const refreshA = extractRefreshCookieValue(regA.headers['set-cookie']);
    const refreshB = extractRefreshCookieValue(regB.headers['set-cookie']);

    // 15. Cross-user isolation: B logging out never invalidates A's session; A cannot spoof B via headers
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${refreshB}`);

    const refreshARes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${refreshA}`);
    expect(refreshARes.status).toBe(200);
    expect(refreshARes.body.user.id).toBe(userAId);

    // 16. Authenticated /auth/me resolves server-derived identity cleanly (ignores x-user-id)
    const meRes = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${String(refreshARes.body.accessToken)}`)
      .set('x-user-id', userBId);
    expect(meRes.status).toBe(200);
    expect(meRes.body).toEqual({
      id: userAId,
      email: `carol.${runSuffix}@example.com`,
      name: 'Carol',
      createdAt: regA.body.user.createdAt,
    });
    expect(meRes.body.passwordHash).toBeUndefined();

    // 17. Unauthenticated /auth/me rejected cleanly
    const unauthMe = await request(app.getHttpServer()).get('/api/v1/auth/me');
    expect(unauthMe.status).toBe(401);

    // 18. Malformed / tampered access token rejected cleanly
    const malformedMe = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer not.a.valid-jwt');
    expect(malformedMe.status).toBe(401);

    const parts = String(refreshARes.body.accessToken).split('.');
    const tamperedMe = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${parts[0]}.${parts[1]}.tamperedsig`);
    expect(tamperedMe.status).toBe(401);

    // Public /api/v1/health remains accessible without auth
    const healthRes = await request(app.getHttpServer()).get('/api/v1/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toEqual({ status: 'ok', service: 'flowforge-api' });
  });

  it('handles simultaneous concurrent refresh requests atomically and revokes the compromised session family', async () => {
    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email: `race.${runSuffix}@example.com`, password: testPassword, name: 'Racer' });
    expect(reg.status).toBe(201);
    const userId = String(reg.body.user.id);
    createdUserIds.add(userId);

    const rawRefreshInitial = extractRefreshCookieValue(reg.headers['set-cookie']);
    const initialRow = await verifyClient.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawRefreshInitial) },
    });
    expect(initialRow).not.toBeNull();

    const [res1, res2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Origin', 'http://localhost:3000')
        .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefreshInitial}`),
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Origin', 'http://localhost:3000')
        .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rawRefreshInitial}`),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    // The losing concurrent call triggered reuse detection, revoking the entire family in PostgreSQL
    const familySessions = await verifyClient.authSession.findMany({
      where: { familyId: initialRow!.familyId },
    });
    expect(familySessions).toHaveLength(2);
    expect(familySessions.every((s) => s.revokedAt !== null)).toBe(true);

    const winningRes = res1.status === 200 ? res1 : res2;
    const rotatedCookie = extractRefreshCookieValue(winningRes.headers['set-cookie']);
    const followUpRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${rotatedCookie}`);
    expect(followUpRes.status).toBe(401);
  });
});
