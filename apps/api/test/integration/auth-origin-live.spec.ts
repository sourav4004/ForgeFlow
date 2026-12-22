import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  getTestDatabaseUrl,
  verifyLiveTestDatabaseIdentity,
  type PrismaClient,
} from '@flowforge/database';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApiApp } from '../../src/app.bootstrap.js';
import { AppModule } from '../../src/app.module.js';
import { AUTH_REFRESH_COOKIE_NAME } from '../../src/auth/auth.constants.js';
import { loadAndValidateApiConfig } from '../../src/config/api-config.js';

const ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'AUTH_JWT_SECRET',
  'AUTH_JWT_ISSUER',
  'AUTH_JWT_AUDIENCE',
  'AUTH_ACCESS_TOKEN_TTL_SECONDS',
  'AUTH_REFRESH_SESSION_TTL_SECONDS',
  'AUTH_TRUSTED_ORIGINS',
  'AUTH_COOKIE_SECURE',
  'AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST',
  'AUTH_RATE_LIMIT_TTL_MS',
  'AUTH_RATE_LIMIT_MAX',
] as const;

const TRUSTED_ORIGIN = 'https://app.flowforge.local';
const UNTRUSTED_ORIGIN = 'https://evil.example';

function extractCookieValue(headerValue: string | string[] | undefined): string {
  const list = !headerValue ? [] : Array.isArray(headerValue) ? headerValue : [headerValue];
  const cookie = list.find((c) => c.startsWith(`${AUTH_REFRESH_COOKIE_NAME}=`));
  if (!cookie) throw new Error(`Missing cookie ${AUTH_REFRESH_COOKIE_NAME}`);
  const first = cookie.split(';')[0] ?? '';
  return decodeURIComponent(first.slice(first.indexOf('=') + 1));
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

describe('Phase 3D-B.1 Live Auth Origin Enforcement & DB Side Effects (PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const suffix = randomUUID().slice(0, 8);
  const password = 'OriginLivePassw0rd!2026';

  const savedEnv: Record<string, string | undefined> = {};
  const createdUserIds = new Set<string>();

  let verifyClient: PrismaClient;
  let app: INestApplication;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = connectionUrl;
    process.env.AUTH_JWT_SECRET = `LiveOriginSecret_${suffix}_AtLeast32Characters!`;
    process.env.AUTH_JWT_ISSUER = 'flowforge-api-origin-live';
    process.env.AUTH_JWT_AUDIENCE = 'flowforge-web-origin-live';
    process.env.AUTH_ACCESS_TOKEN_TTL_SECONDS = '900';
    process.env.AUTH_REFRESH_SESSION_TTL_SECONDS = '3600';
    process.env.AUTH_TRUSTED_ORIGINS = TRUSTED_ORIGIN;
    process.env.AUTH_COOKIE_SECURE = 'false';
    process.env.AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST = 'true';
    process.env.AUTH_RATE_LIMIT_TTL_MS = '60000';
    process.env.AUTH_RATE_LIMIT_MAX = '200';

    verifyClient = createPrismaClient({ connectionString: connectionUrl });
    await verifyClient.$connect();
    await verifyLiveTestDatabaseIdentity(verifyClient);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApiApp(app, loadAndValidateApiConfig(process.env));
    await app.init();
  });

  afterAll(async () => {
    try {
      await app?.close();
      if (createdUserIds.size > 0) {
        await verifyClient.user.deleteMany({ where: { id: { in: [...createdUserIds] } } });
      }
    } finally {
      await verifyClient?.$disconnect();
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  it('prevents DB user/session mutations and cookie issuance on rejected Origin/Referer across register, login, refresh, and logout', async () => {
    const blockedEmail = `blocked-reg-${suffix}@flowforge.local`;
    const badHeadersList: Array<Record<string, string>> = [
      { Origin: UNTRUSTED_ORIGIN },
      { Origin: 'null' },
      { Origin: 'not-a-valid-origin' },
      { Origin: `${TRUSTED_ORIGIN}/` },
      { Origin: UNTRUSTED_ORIGIN, Referer: `${TRUSTED_ORIGIN}/login` },
      { Referer: `${UNTRUSTED_ORIGIN}/csrf` },
      {},
    ];

    // 1. Rejected registrations create ZERO User rows and issue ZERO cookies
    for (const headers of badHeadersList) {
      let req = request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({ email: blockedEmail, password, name: 'Blocked' });
      for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
      const res = await req.expect(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await verifyClient.user.findUnique({ where: { email: blockedEmail } })).toBeNull();

    // 2. Valid registration via trusted Origin succeeds and creates 1 user + 1 session
    const validEmail = `valid-origin-${suffix}@flowforge.local`;
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: validEmail, password, name: 'Valid User' })
      .expect(201);
    const userId = String(regRes.body.user.id);
    createdUserIds.add(userId);
    const refreshToken = extractCookieValue(regRes.headers['set-cookie']);
    const initialTokenHash = sha256Hex(refreshToken);

    // 3. Rejected logins create ZERO extra AuthSession rows and issue ZERO cookies
    for (const headers of badHeadersList) {
      let req = request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: validEmail, password });
      for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
      const res = await req.expect(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await verifyClient.authSession.count({ where: { userId } })).toBe(1);

    // 4. Rejected refreshes do NOT rotate or revoke the valid session and issue ZERO cookies
    for (const headers of badHeadersList) {
      let req = request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${refreshToken}`);
      for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
      const res = await req.expect(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const stillActiveAfterRefresh = await verifyClient.authSession.findUniqueOrThrow({
      where: { tokenHash: initialTokenHash },
    });
    expect(stillActiveAfterRefresh.revokedAt).toBeNull();
    expect(stillActiveAfterRefresh.replacedBySessionId).toBeNull();

    // 5. Rejected logouts do NOT revoke the valid session
    for (const headers of badHeadersList) {
      let req = request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${refreshToken}`);
      for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
      const res = await req.expect(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const stillActiveAfterLogout = await verifyClient.authSession.findUniqueOrThrow({
      where: { tokenHash: initialTokenHash },
    });
    expect(stillActiveAfterLogout.revokedAt).toBeNull();

    // 6. Trusted Referer fallback works cleanly on login & logout
    const refererLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Referer', `${TRUSTED_ORIGIN}/login`)
      .send({ email: validEmail, password })
      .expect(200);
    const loginCookie = extractCookieValue(refererLogin.headers['set-cookie']);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Referer', `${TRUSTED_ORIGIN}/app`)
      .set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${loginCookie}`)
      .expect(200);

    const revoked = await verifyClient.authSession.findUniqueOrThrow({
      where: { tokenHash: sha256Hex(loginCookie) },
    });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
  });
});
