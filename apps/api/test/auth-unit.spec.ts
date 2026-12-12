import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  Controller,
  ForbiddenException,
  Get,
  type INestApplication,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import type { AuthenticatedActorDto } from '@flowforge/contracts';
import { AuthRepository } from '@flowforge/database';
import type { Request } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { configureApiApp } from '../src/app.bootstrap.js';
import {
  buildClearRefreshCookieOptions,
  buildRefreshCookieOptions,
  extractRefreshTokenFromRequest,
} from '../src/auth/auth-cookie.utils.js';
import { AUTH_COOKIE_PATH, AUTH_REFRESH_COOKIE_NAME } from '../src/auth/auth.constants.js';
import { AuthController } from '../src/auth/auth.controller.js';
import { AuthService } from '../src/auth/auth.service.js';
import { AuthTokenService } from '../src/auth/auth-token.service.js';
import { CurrentActor } from '../src/auth/decorators/current-actor.decorator.js';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard.js';
import { OriginValidationGuard } from '../src/auth/guards/origin-validation.guard.js';
import { PasswordHasherService } from '../src/auth/password-hasher.service.js';
import { ApiConfigService, loadAndValidateApiConfig } from '../src/config/api-config.js';

const TEST_SECRET = 'UnitTestSecret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function buildValidEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:localdev@127.0.0.1:5432/flowforge_test?schema=public',
    AUTH_JWT_SECRET: TEST_SECRET,
    AUTH_JWT_ISSUER: 'flowforge-api-unit',
    AUTH_JWT_AUDIENCE: 'flowforge-clients-unit',
    AUTH_ACCESS_TOKEN_TTL_SECONDS: '900',
    AUTH_REFRESH_SESSION_TTL_SECONDS: '604800',
    AUTH_TRUSTED_ORIGINS: 'http://localhost:3000',
    AUTH_COOKIE_SECURE: 'false',
    ...overrides,
  };
}

describe('Phase 3B-A Authentication Offline Unit Suite', () => {
  describe('Configuration Validation (fail-closed without leaking secrets)', () => {
    it('loads valid auth configuration and preserves exact origins', () => {
      const cfg = loadAndValidateApiConfig(
        buildValidEnv({
          AUTH_TRUSTED_ORIGINS: 'http://localhost:3000, https://app.flowforge.local',
        }),
      );
      expect(cfg.jwtIssuer).toBe('flowforge-api-unit');
      expect(cfg.jwtAudience).toBe('flowforge-clients-unit');
      expect(cfg.accessTokenTtlSeconds).toBe(900);
      expect(cfg.refreshSessionTtlSeconds).toBe(604800);
      expect(cfg.trustedOrigins).toEqual(['http://localhost:3000', 'https://app.flowforge.local']);
    });

    it('rejects missing, short, placeholder, wildcard, and unsafe production config without leaking secrets', () => {
      expect(() => loadAndValidateApiConfig(buildValidEnv({ AUTH_JWT_SECRET: undefined }))).toThrow(
        /AUTH_JWT_SECRET is required/,
      );

      let shortMsg = '';
      try {
        loadAndValidateApiConfig(buildValidEnv({ AUTH_JWT_SECRET: 'too-short-secret' }));
      } catch (err) {
        shortMsg = err instanceof Error ? err.message : String(err);
      }
      expect(shortMsg).toMatch(/at least 32 characters/);
      expect(shortMsg).not.toContain('too-short-secret');

      expect(() =>
        loadAndValidateApiConfig(
          buildValidEnv({ AUTH_JWT_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
        ),
      ).toThrow(/entropy/);

      expect(() => loadAndValidateApiConfig(buildValidEnv({ DATABASE_URL: '' }))).toThrow(
        /DATABASE_URL is required/,
      );

      expect(() => loadAndValidateApiConfig(buildValidEnv({ AUTH_JWT_ISSUER: '' }))).toThrow(
        /AUTH_JWT_ISSUER is required/,
      );

      expect(() => loadAndValidateApiConfig(buildValidEnv({ AUTH_JWT_AUDIENCE: '' }))).toThrow(
        /AUTH_JWT_AUDIENCE is required/,
      );

      expect(() => loadAndValidateApiConfig(buildValidEnv({ AUTH_TRUSTED_ORIGINS: '*' }))).toThrow(
        /never contain wildcard/,
      );

      expect(() =>
        loadAndValidateApiConfig(
          buildValidEnv({
            NODE_ENV: 'production',
            AUTH_COOKIE_SECURE: 'false',
          }),
        ),
      ).toThrow(/AUTH_COOKIE_SECURE cannot be false when NODE_ENV=production/);
    });
  });

  describe('Password Hashing (Argon2id)', () => {
    it('hashes passwords as Argon2id PHC strings, verifies correctly, and mitigates missing/null hash checks', async () => {
      const hasher = new PasswordHasherService();
      await hasher.onModuleInit();

      const hash = await hasher.hashPassword('StrongPassword!2026');
      expect(hash.startsWith('$argon2id$')).toBe(true);
      expect(hash).not.toContain('StrongPassword!2026');

      await expect(hasher.verifyPassword(hash, 'StrongPassword!2026')).resolves.toBe(true);
      await expect(hasher.verifyPassword(hash, 'WrongPassword!2026')).resolves.toBe(false);
      await expect(hasher.verifyPassword(null, 'StrongPassword!2026')).resolves.toBe(false);
      await expect(hasher.verifyPassword('malformed-hash', 'StrongPassword!2026')).resolves.toBe(
        false,
      );
    });
  });

  describe('Access JWT & Opaque Refresh Token Cryptography', () => {
    it('signs valid HS256 JWTs and rejects tampered, expired, alg=none, wrong-issuer, and wrong-audience tokens', async () => {
      const cfg = loadAndValidateApiConfig(buildValidEnv());
      const jwtService = new JwtService();
      const tokenService = new AuthTokenService(jwtService, new ApiConfigService(cfg));
      const userId = randomUUID();

      const issued = await tokenService.issueAccessToken(userId);
      expect(issued.expiresInSeconds).toBe(900);
      const claims = await tokenService.verifyAccessToken(issued.accessToken);
      expect(claims).toEqual({ userId, tokenId: issued.tokenId });

      // Tamper payload
      const parts = issued.accessToken.split('.');
      const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
      await expect(tokenService.verifyAccessToken(tampered)).rejects.toThrow(UnauthorizedException);

      // Unsigned alg=none token
      const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
        'base64url',
      );
      const nonePayload = Buffer.from(
        JSON.stringify({
          sub: userId,
          jti: randomUUID(),
          iss: cfg.jwtIssuer,
          aud: cfg.jwtAudience,
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      ).toString('base64url');
      await expect(
        tokenService.verifyAccessToken(`${noneHeader}.${nonePayload}.sig`),
      ).rejects.toThrow(UnauthorizedException);

      // Wrong issuer
      const wrongIss = await jwtService.signAsync(
        { sub: userId },
        {
          secret: TEST_SECRET,
          algorithm: 'HS256',
          issuer: 'wrong-issuer',
          audience: cfg.jwtAudience,
          jwtid: randomUUID(),
          expiresIn: 60,
        },
      );
      await expect(tokenService.verifyAccessToken(wrongIss)).rejects.toThrow(UnauthorizedException);

      // Wrong audience
      const wrongAud = await jwtService.signAsync(
        { sub: userId },
        {
          secret: TEST_SECRET,
          algorithm: 'HS256',
          issuer: cfg.jwtIssuer,
          audience: 'wrong-audience',
          jwtid: randomUUID(),
          expiresIn: 60,
        },
      );
      await expect(tokenService.verifyAccessToken(wrongAud)).rejects.toThrow(UnauthorizedException);

      // Expired token
      const expired = await jwtService.signAsync(
        { sub: userId },
        {
          secret: TEST_SECRET,
          algorithm: 'HS256',
          issuer: cfg.jwtIssuer,
          audience: cfg.jwtAudience,
          jwtid: randomUUID(),
          expiresIn: -10,
        },
      );
      await expect(tokenService.verifyAccessToken(expired)).rejects.toThrow(UnauthorizedException);

      // Opaque high-entropy refresh token generation and deterministic SHA-256 hashing
      const raw1 = tokenService.generateOpaqueRefreshToken();
      const raw2 = tokenService.generateOpaqueRefreshToken();
      expect(raw1).not.toBe(raw2);
      expect(raw1.length).toBeGreaterThanOrEqual(40);
      const digest1 = tokenService.hashRefreshToken(raw1);
      expect(digest1).toMatch(/^[a-f0-9]{64}$/);
      expect(digest1).not.toBe(raw1);
      expect(tokenService.hashRefreshToken(raw1)).toBe(digest1);
    });
  });

  describe('Cookies & Origin CSRF Guard', () => {
    it('builds hardened cookie flags matching production vs local HTTP development', () => {
      const devCfg = loadAndValidateApiConfig(
        buildValidEnv({ NODE_ENV: 'development', AUTH_COOKIE_SECURE: 'false' }),
      );
      const devCookie = buildRefreshCookieOptions(devCfg);
      expect(devCookie).toMatchObject({
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: AUTH_COOKIE_PATH,
      });
      expect(devCookie.domain).toBeUndefined();

      const prodCfg = loadAndValidateApiConfig(
        buildValidEnv({
          NODE_ENV: 'production',
          AUTH_COOKIE_SECURE: 'true',
          AUTH_TRUSTED_ORIGINS: 'https://app.flowforge.ai',
        }),
      );
      const prodCookie = buildRefreshCookieOptions(prodCfg);
      expect(prodCookie.secure).toBe(true);
      expect(prodCookie.httpOnly).toBe(true);
      expect(prodCookie.path).toBe('/api/v1/auth');
      expect(buildClearRefreshCookieOptions(prodCfg)).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/api/v1/auth',
      });

      const validOpaque = 'A'.repeat(43);
      expect(
        extractRefreshTokenFromRequest({
          cookies: { [AUTH_REFRESH_COOKIE_NAME]: validOpaque },
        } as unknown as Request),
      ).toBe(validOpaque);
      expect(
        extractRefreshTokenFromRequest({
          cookies: { [AUTH_REFRESH_COOKIE_NAME]: 'short' },
        } as unknown as Request),
      ).toBeNull();
    });

    it('enforces trusted Origin/Referer headers on state-changing cookie routes', () => {
      const cfg = loadAndValidateApiConfig(
        buildValidEnv({
          NODE_ENV: 'production',
          AUTH_COOKIE_SECURE: 'true',
          AUTH_TRUSTED_ORIGINS: 'https://app.flowforge.ai',
        }),
      );
      const guard = new OriginValidationGuard(new ApiConfigService(cfg));

      const makeCtx = (headers: Record<string, string>, cookies: Record<string, string> = {}) =>
        ({
          switchToHttp: () => ({
            getRequest: () => ({ headers, cookies }),
          }),
        }) as unknown as Parameters<OriginValidationGuard['canActivate']>[0];

      expect(guard.canActivate(makeCtx({ origin: 'https://app.flowforge.ai' }))).toBe(true);
      expect(() => guard.canActivate(makeCtx({ origin: 'https://evil.example' }))).toThrow(
        ForbiddenException,
      );
      expect(() => guard.canActivate(makeCtx({ origin: 'null' }))).toThrow(ForbiddenException);
      expect(guard.canActivate(makeCtx({ referer: 'https://app.flowforge.ai/login' }))).toBe(true);
      expect(() => guard.canActivate(makeCtx({ referer: 'https://evil.example/csrf' }))).toThrow(
        ForbiddenException,
      );
      expect(() =>
        guard.canActivate(makeCtx({}, { [AUTH_REFRESH_COOKIE_NAME]: 'B'.repeat(43) })),
      ).toThrow(ForbiddenException);
    });
  });

  describe('AuthService, JwtAuthGuard, @CurrentActor(), and Rate Limiting (Mocked DB)', () => {
    it('returns identical generic login errors for unknown email, null passwordHash, and wrong password', async () => {
      const hasher = new PasswordHasherService();
      await hasher.onModuleInit();
      const validHash = await hasher.hashPassword('CorrectHorseBattery9!');

      const authRepoMock = {
        findCredentialsByEmail: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            id: randomUUID(),
            email: 'seeded@example.com',
            name: 'Seeded',
            passwordHash: null,
            createdAt: new Date(),
          })
          .mockResolvedValueOnce({
            id: randomUUID(),
            email: 'real@example.com',
            name: 'Real',
            passwordHash: validHash,
            createdAt: new Date(),
          }),
      } as unknown as AuthRepository;

      const cfg = loadAndValidateApiConfig(buildValidEnv());
      const service = new AuthService(
        authRepoMock,
        hasher,
        new AuthTokenService(new JwtService(), new ApiConfigService(cfg)),
        new ApiConfigService(cfg),
      );

      const errUnknown = await service
        .login({ email: 'missing@example.com', password: 'WrongPassword1!' })
        .catch((e: unknown) => e);
      const errNoHash = await service
        .login({ email: 'seeded@example.com', password: 'WrongPassword1!' })
        .catch((e: unknown) => e);
      const errWrongPass = await service
        .login({ email: 'real@example.com', password: 'WrongPassword1!' })
        .catch((e: unknown) => e);

      for (const err of [errUnknown, errNoHash, errWrongPass]) {
        expect(err).toBeInstanceOf(UnauthorizedException);
        expect((err as UnauthorizedException).message).toBe('Invalid email or password.');
      }
    });

    it('populates @CurrentActor() exclusively from verified JWT + live user lookup, ignoring forged client identity headers, and throttles requests cleanly', async () => {
      @Controller('unit-protected')
      class UnitProtectedController {
        @Get('actor')
        @UseGuards(JwtAuthGuard)
        public getActor(@CurrentActor() actor: AuthenticatedActorDto): AuthenticatedActorDto {
          return actor;
        }
      }

      const verifiedUserId = randomUUID();
      const forgedUserId = randomUUID();
      const cfg = loadAndValidateApiConfig(
        buildValidEnv({
          AUTH_RATE_LIMIT_MAX: '2',
          AUTH_RATE_LIMIT_TTL_MS: '60000',
        }),
      );
      const configService = new ApiConfigService(cfg);

      const authRepoMock = {
        findUserById: vi.fn().mockImplementation(async (id: string) =>
          id === verifiedUserId
            ? {
                id: verifiedUserId,
                email: 'alice@example.com',
                name: 'Alice',
                createdAt: new Date('2026-01-01T00:00:00.000Z'),
              }
            : null,
        ),
        findCredentialsByEmail: vi.fn().mockResolvedValue(null),
        rotateRefreshSession: vi.fn().mockResolvedValue({ status: 'invalid' }),
      } as unknown as AuthRepository;

      const moduleRef = await Test.createTestingModule({
        imports: [
          ThrottlerModule.forRoot({
            throttlers: [
              {
                name: 'default',
                ttl: cfg.authRateLimitTtlMs,
                limit: cfg.authRateLimitMax,
              },
            ],
          }),
          JwtModule.register({ secret: TEST_SECRET }),
        ],
        controllers: [AuthController, UnitProtectedController],
        providers: [
          { provide: ApiConfigService, useValue: configService },
          { provide: AuthRepository, useValue: authRepoMock },
          PasswordHasherService,
          AuthTokenService,
          AuthService,
          JwtAuthGuard,
          OriginValidationGuard,
        ],
      }).compile();

      const app: INestApplication = moduleRef.createNestApplication();
      configureApiApp(app, cfg);
      await app.init();

      try {
        const tokenService = moduleRef.get(AuthTokenService);
        const validJwt = await tokenService.issueAccessToken(verifiedUserId);

        // Even with spoofed client headers/query, @CurrentActor() resolves strictly to verifiedUserId
        const actorRes = await request(app.getHttpServer())
          .get('/api/v1/unit-protected/actor?actorUserId=' + forgedUserId)
          .set('Authorization', `Bearer ${validJwt.accessToken}`)
          .set('x-user-id', forgedUserId)
          .set('x-actor-id', forgedUserId);

        expect(actorRes.status).toBe(200);
        expect(actorRes.body).toEqual({
          actorUserId: verifiedUserId,
          email: 'alice@example.com',
          name: 'Alice',
          tokenId: validJwt.tokenId,
        });

        // Deleted DB user rejects even with cryptographically valid JWT
        const missingUserJwt = await tokenService.issueAccessToken(forgedUserId);
        const missingUserRes = await request(app.getHttpServer())
          .get('/api/v1/unit-protected/actor')
          .set('Authorization', `Bearer ${missingUserJwt.accessToken}`);
        expect(missingUserRes.status).toBe(401);

        // Rate limit enforced (max=2) across login, register, and refresh -> 3rd attempt returns 429
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const r = await request(app.getHttpServer())
            .post('/api/v1/auth/login')
            .send({ email: 'nobody@example.com', password: 'WrongPassword1!' });
          expect(r.status).toBe(401);
        }
        const throttledLogin = await request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .send({ email: 'nobody@example.com', password: 'WrongPassword1!' });
        expect(throttledLogin.status).toBe(429);
        expect(throttledLogin.body).toMatchObject({ statusCode: 429, error: 'Too Many Requests' });

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const r = await request(app.getHttpServer())
            .post('/api/v1/auth/register')
            .send({ email: 'bad-email', password: 'short' });
          expect(r.status).toBe(400);
        }
        const throttledRegister = await request(app.getHttpServer())
          .post('/api/v1/auth/register')
          .send({ email: 'bad-email', password: 'short' });
        expect(throttledRegister.status).toBe(429);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const r = await request(app.getHttpServer())
            .post('/api/v1/auth/refresh')
            .set('Origin', 'http://localhost:3000');
          expect(r.status).toBe(401);
        }
        const throttledRefresh = await request(app.getHttpServer())
          .post('/api/v1/auth/refresh')
          .set('Origin', 'http://localhost:3000');
        expect(throttledRefresh.status).toBe(429);
      } finally {
        await app.close();
      }
    });
  });
});
