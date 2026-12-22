import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthRepository } from '@flowforge/database';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configureApiApp } from '../src/app.bootstrap.js';
import { AUTH_REFRESH_COOKIE_NAME } from '../src/auth/auth.constants.js';
import { AuthController } from '../src/auth/auth.controller.js';
import { AuthService } from '../src/auth/auth.service.js';
import { AuthTokenService } from '../src/auth/auth-token.service.js';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard.js';
import { OriginValidationGuard } from '../src/auth/guards/origin-validation.guard.js';
import { PasswordHasherService } from '../src/auth/password-hasher.service.js';
import { ApiConfigService, loadAndValidateApiConfig } from '../src/config/api-config.js';

const TRUSTED_ORIGIN = 'https://app.flowforge.ai';
const UNTRUSTED_ORIGIN = 'https://evil.example';
const PROD_SECRET = 'ProdAuthOriginMatrixSecret_0123456789_ABCDEF';

function buildProdEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:localdev@127.0.0.1:5432/flowforge_test?schema=public',
    AUTH_JWT_SECRET: PROD_SECRET,
    AUTH_JWT_ISSUER: 'flowforge-api-matrix',
    AUTH_JWT_AUDIENCE: 'flowforge-clients-matrix',
    AUTH_ACCESS_TOKEN_TTL_SECONDS: '900',
    AUTH_REFRESH_SESSION_TTL_SECONDS: '604800',
    AUTH_TRUSTED_ORIGINS: TRUSTED_ORIGIN,
    AUTH_COOKIE_SECURE: 'true',
    AUTH_RATE_LIMIT_TTL_MS: '60000',
    AUTH_RATE_LIMIT_MAX: '500',
    ...overrides,
  };
}

describe('Phase 3D-B.1 Auth Endpoint Origin Protection Matrix', () => {
  const authServiceMock = {
    register: vi.fn(async () => ({
      refreshToken: 'R'.repeat(43),
      response: {
        accessToken: 'jwt-reg',
        tokenType: 'Bearer' as const,
        expiresInSeconds: 900,
        user: {
          id: '11111111-1111-4111-8111-111111111111',
          email: 'new@flowforge.ai',
          name: 'New User',
          createdAt: '2026-12-22T00:00:00.000Z',
        },
      },
    })),
    login: vi.fn(async () => ({
      refreshToken: 'L'.repeat(43),
      response: {
        accessToken: 'jwt-login',
        tokenType: 'Bearer' as const,
        expiresInSeconds: 900,
        user: {
          id: '11111111-1111-4111-8111-111111111111',
          email: 'new@flowforge.ai',
          name: 'New User',
          createdAt: '2026-12-22T00:00:00.000Z',
        },
      },
    })),
    refreshSession: vi.fn(async () => ({
      refreshToken: 'S'.repeat(43),
      response: {
        accessToken: 'jwt-refresh',
        tokenType: 'Bearer' as const,
        expiresInSeconds: 900,
        user: {
          id: '11111111-1111-4111-8111-111111111111',
          email: 'new@flowforge.ai',
          name: 'New User',
          createdAt: '2026-12-22T00:00:00.000Z',
        },
      },
    })),
    logout: vi.fn(async () => undefined),
    getAuthenticatedUser: vi.fn(),
  };

  let app: INestApplication;

  beforeAll(async () => {
    const cfg = loadAndValidateApiConfig(buildProdEnv());
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ name: 'default', ttl: 60_000, limit: 500 }],
        }),
        JwtModule.register({ secret: PROD_SECRET }),
      ],
      controllers: [AuthController],
      providers: [
        { provide: ApiConfigService, useValue: new ApiConfigService(cfg) },
        { provide: AuthService, useValue: authServiceMock },
        { provide: AuthRepository, useValue: {} },
        PasswordHasherService,
        AuthTokenService,
        JwtAuthGuard,
        OriginValidationGuard,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApiApp(app, cfg);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('prevents disabling mandatory Origin validation when NODE_ENV=production and rejects wildcard origins', () => {
    expect(() =>
      loadAndValidateApiConfig(buildProdEnv({ AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST: 'false' })),
    ).toThrow(/AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST cannot be false when NODE_ENV=production/);

    expect(() =>
      loadAndValidateApiConfig(buildProdEnv({ AUTH_TRUSTED_ORIGINS: 'https://*.flowforge.ai' })),
    ).toThrow(/never contain wildcard/);
  });

  const endpoints = [
    {
      name: 'register',
      path: '/api/v1/auth/register',
      body: { email: 'alice@flowforge.ai', password: 'StrongPassword!2026', name: 'Alice' },
      expectedSuccess: 201,
      serviceMethod: 'register' as const,
      withCookie: false,
    },
    {
      name: 'login',
      path: '/api/v1/auth/login',
      body: { email: 'alice@flowforge.ai', password: 'StrongPassword!2026' },
      expectedSuccess: 200,
      serviceMethod: 'login' as const,
      withCookie: false,
    },
    {
      name: 'refresh',
      path: '/api/v1/auth/refresh',
      body: {},
      expectedSuccess: 200,
      serviceMethod: 'refreshSession' as const,
      withCookie: true,
    },
    {
      name: 'logout',
      path: '/api/v1/auth/logout',
      body: {},
      expectedSuccess: 200,
      serviceMethod: 'logout' as const,
      withCookie: true,
    },
  ];

  for (const ep of endpoints) {
    describe(`POST ${ep.path} (${ep.name})`, () => {
      it('allows trusted Origin and trusted Referer fallback', async () => {
        authServiceMock[ep.serviceMethod].mockClear();

        let reqOrigin = request(app.getHttpServer())
          .post(ep.path)
          .set('Origin', TRUSTED_ORIGIN)
          .send(ep.body);
        if (ep.withCookie) {
          reqOrigin = reqOrigin.set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${'A'.repeat(43)}`);
        }
        const originRes = await reqOrigin;
        expect(originRes.status).toBe(ep.expectedSuccess);
        expect(authServiceMock[ep.serviceMethod]).toHaveBeenCalledTimes(1);

        authServiceMock[ep.serviceMethod].mockClear();
        let reqReferer = request(app.getHttpServer())
          .post(ep.path)
          .set('Referer', `${TRUSTED_ORIGIN}/login`)
          .send(ep.body);
        if (ep.withCookie) {
          reqReferer = reqReferer.set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${'A'.repeat(43)}`);
        }
        const refererRes = await reqReferer;
        expect(refererRes.status).toBe(ep.expectedSuccess);
        expect(authServiceMock[ep.serviceMethod]).toHaveBeenCalledTimes(1);
      });

      it('rejects untrusted, null, malformed, untrusted-Referer, missing-Origin/Referer, and untrusted-Origin-with-trusted-Referer without invoking service or setting cookies', async () => {
        const negativeHeaderCases: Array<{ label: string; headers: Record<string, string> }> = [
          { label: 'untrusted Origin', headers: { Origin: UNTRUSTED_ORIGIN } },
          { label: 'literal null Origin', headers: { Origin: 'null' } },
          { label: 'malformed Origin', headers: { Origin: 'not-a-valid-origin' } },
          { label: 'Origin with trailing slash', headers: { Origin: `${TRUSTED_ORIGIN}/` } },
          { label: 'Origin with path', headers: { Origin: `${TRUSTED_ORIGIN}/login` } },
          { label: 'untrusted Referer fallback', headers: { Referer: `${UNTRUSTED_ORIGIN}/page` } },
          { label: 'malformed Referer fallback', headers: { Referer: ':::bad' } },
          { label: 'missing Origin and Referer in production', headers: {} },
          {
            label: 'untrusted Origin combined with trusted Referer',
            headers: { Origin: UNTRUSTED_ORIGIN, Referer: `${TRUSTED_ORIGIN}/login` },
          },
        ];

        for (const testCase of negativeHeaderCases) {
          authServiceMock[ep.serviceMethod].mockClear();
          let req = request(app.getHttpServer()).post(ep.path).send(ep.body);
          for (const [k, v] of Object.entries(testCase.headers)) {
            req = req.set(k, v);
          }
          if (ep.withCookie) {
            req = req.set('Cookie', `${AUTH_REFRESH_COOKIE_NAME}=${'A'.repeat(43)}`);
          }
          const res = await req;
          expect(res.status, `${ep.name} - ${testCase.label}`).toBe(403);
          expect(
            res.headers['set-cookie'],
            `${ep.name} - ${testCase.label} cookies`,
          ).toBeUndefined();
          expect(
            authServiceMock[ep.serviceMethod],
            `${ep.name} - ${testCase.label} service`,
          ).not.toHaveBeenCalled();
        }
      });
    });
  }
});
