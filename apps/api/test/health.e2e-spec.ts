import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApiApp } from '../src/app.bootstrap.js';
import { AppModule } from '../src/app.module.js';
import { loadAndValidateApiConfig } from '../src/config/api-config.js';

const AUTH_ENV_KEYS = [
  'DATABASE_URL',
  'AUTH_JWT_SECRET',
  'AUTH_JWT_ISSUER',
  'AUTH_JWT_AUDIENCE',
  'AUTH_TRUSTED_ORIGINS',
  'AUTH_COOKIE_SECURE',
] as const;

describe('HealthController (e2e)', () => {
  let app: INestApplication;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of AUTH_ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    process.env['DATABASE_URL'] =
      'postgresql://postgres:offline_placeholder@127.0.0.1:5432/flowforge_test?schema=public';
    process.env['AUTH_JWT_SECRET'] = 'flowforge-health-e2e-secret-key-min-32-bytes!';
    process.env['AUTH_JWT_ISSUER'] = 'flowforge-api-test';
    process.env['AUTH_JWT_AUDIENCE'] = 'flowforge-clients-test';
    process.env['AUTH_TRUSTED_ORIGINS'] = 'http://localhost:3000';
    process.env['AUTH_COOKIE_SECURE'] = 'false';

    const config = loadAndValidateApiConfig(process.env);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApiApp(app, config);
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    for (const key of AUTH_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('GET /api/v1/health returns HTTP 200 with service health payload', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: 'ok',
      service: 'flowforge-api',
    });
  });

  it('GET /api/v1/nonexistent returns HTTP 404 for unknown routes', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/nonexistent');

    expect(response.status).toBe(404);
  });

  it('POST /api/v1/health returns HTTP 404 for unsupported HTTP method', async () => {
    const response = await request(app.getHttpServer()).post('/api/v1/health');

    expect(response.status).toBe(404);
  });
});
