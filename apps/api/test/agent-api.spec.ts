import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, it, describe, expect } from 'vitest';
import request from 'supertest';
import { AuthRepository } from '@flowforge/database';
import { AppModule } from '../src/app.module.js';
import { configureApiApp } from '../src/app.bootstrap.js';
import { ApiConfigService, loadAndValidateApiConfig } from '../src/config/api-config.js';
import { AuthTokenService } from '../src/auth/auth-token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';

describe('agent HTTP boundaries', () => {
  let app: INestApplication;
  let token: string;
  const base = '/api/v1/workspaces/workspace';
  const user = { id: randomUUID(), email: 'actor@example.com', name: null };
  beforeAll(async () => {
    const config = loadAndValidateApiConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://unused@unused.invalid/flowforge_test',
      AUTH_JWT_SECRET: randomUUID(),
      AUTH_JWT_ISSUER: 'api',
      AUTH_JWT_AUDIENCE: 'web',
      AUTH_TRUSTED_ORIGINS: 'http://localhost:3000',
    });
    const offlineDb = {
      workspaceMember: { findUnique: async () => null },
      $transaction: async (fn: (client: unknown) => unknown) => fn(offlineDb),
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ApiConfigService)
      .useValue(new ApiConfigService(config))
      .overrideProvider(PrismaService)
      .useValue({ client: offlineDb })
      .overrideProvider(AuthRepository)
      .useValue({ findUserById: async (id: string) => (id === user.id ? user : null) })
      .compile();
    app = moduleRef.createNestApplication();
    configureApiApp(app, config);
    await app.init();
    token = (await app.get(AuthTokenService).issueAccessToken(user.id)).accessToken;
  });
  afterAll(async () => {
    await app?.close();
  });
  it.each([
    ['post', '/conversations'],
    ['get', '/conversations'],
    ['get', '/conversations/id'],
    ['post', '/agent-runs'],
    ['get', '/agent-runs/id'],
    ['get', '/agent-runs/id/steps'],
    ['post', '/agent-runs/id/cancel'],
    ['get', '/agent-runs/id/sources/source-1'],
  ] as const)('requires authentication on %s %s', async (method, path) => {
    await request(app.getHttpServer())
      [method](base + path)
      .expect(401);
  });
  it('requires an idempotency key and validates input before mutation', async () => {
    const payload = { question: 'Research', documentIds: ['doc'] };
    const post = () =>
      request(app.getHttpServer())
        .post(base + '/agent-runs')
        .auth(token, { type: 'bearer' });
    await post().send(payload).expect(400);
    await post().set('Idempotency-Key', 'invalid key').send(payload).expect(400);
    await post()
      .set('Idempotency-Key', 'valid')
      .send({ ...payload, actorId: 'other' })
      .expect(400);
    await post().set('Idempotency-Key', 'valid').send(payload).expect(403);
  });
  it('rejects invalid pagination before touching repository data', async () => {
    await request(app.getHttpServer())
      .get(base + '/conversations?limit=101')
      .auth(token, { type: 'bearer' })
      .expect(400);
  });
  it('throttles repeated requests to create conversations', async () => {
    const statuses = [];
    for (let i = 0; i < 21; i++) {
      const res = await request(app.getHttpServer())
        .post(base + '/conversations')
        .auth(token, { type: 'bearer' })
        .send({ title: 'Hi' });
      statuses.push(res.status);
    }
    expect(statuses[0]).toBe(403);
    expect(statuses.at(-1)).toBe(429);
  });
});
