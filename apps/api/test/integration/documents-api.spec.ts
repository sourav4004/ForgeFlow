import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  DOCUMENT_AGGREGATE_TYPE,
  DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
  DocumentRepository,
  getTestDatabaseUrl,
  OutboxStatus,
  verifyLiveTestDatabaseIdentity,
  WorkspaceRole,
  type PrismaClient,
} from '@flowforge/database';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configureApiApp } from '../../src/app.bootstrap.js';
import { AppModule } from '../../src/app.module.js';
import { loadAndValidateApiConfig } from '../../src/config/api-config.js';
import { DocumentMultipartUploadInterceptor } from '../../src/documents/document-upload.guards.js';
import { DocumentsService } from '../../src/documents/documents.service.js';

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
  'AUTH_RATE_LIMIT_TTL_MS',
  'AUTH_RATE_LIMIT_MAX',
  'FLOWFORGE_STORAGE_ROOT',
  'DOCUMENT_MAX_BYTES',
] as const;

function buildSyntheticPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const content = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}endstream\nendobj\n`,
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'ascii'));
    body += obj;
  }
  const xrefStart = Buffer.byteLength(body, 'ascii');
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

describe('Phase 3E-A Documents API (Live PostgreSQL 17 + Private Storage)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const suffix = randomUUID().slice(0, 8);
  const testPassword = 'DocsApiPassw0rd!2026';

  const savedEnv: Record<string, string | undefined> = {};
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdDocumentIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let storageDir: string;
  let verifyClient: PrismaClient;
  let app: INestApplication;

  let ownerToken: string;
  let adminToken: string;
  let memberToken: string;
  let outsiderToken: string;
  let workspaceAId: string;
  let workspaceBId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    storageDir = await mkdtemp(join(tmpdir(), 'flowforge-api-docs-'));

    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = connectionUrl;
    process.env.AUTH_JWT_SECRET = 'docs-api-test-jwt-secret-key-at-least-32-chars!!';
    process.env.AUTH_JWT_ISSUER = 'flowforge-api-test';
    process.env.AUTH_JWT_AUDIENCE = 'flowforge-web-test';
    process.env.AUTH_ACCESS_TOKEN_TTL_SECONDS = '900';
    process.env.AUTH_REFRESH_SESSION_TTL_SECONDS = '604800';
    process.env.AUTH_TRUSTED_ORIGINS = 'http://localhost:3000';
    process.env.AUTH_COOKIE_SECURE = 'false';
    process.env.AUTH_RATE_LIMIT_TTL_MS = '60000';
    process.env.AUTH_RATE_LIMIT_MAX = '100';
    process.env.FLOWFORGE_STORAGE_ROOT = storageDir;
    process.env.DOCUMENT_MAX_BYTES = '2048';

    verifyClient = createPrismaClient({ connectionString: connectionUrl });
    await verifyClient.$connect();
    await verifyLiveTestDatabaseIdentity(verifyClient);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    const apiConfig = loadAndValidateApiConfig(process.env);
    configureApiApp(app, apiConfig);
    await app.init();

    const registerUser = async (tag: string) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          email: `docs-${tag}-${suffix}@flowforge.local`,
          password: testPassword,
          name: `Docs ${tag}`,
        })
        .expect(201);
      createdUserIds.add(res.body.user.id);
      return { id: res.body.user.id as string, token: res.body.accessToken as string };
    };

    const owner = await registerUser('owner');
    const admin = await registerUser('admin');
    const member = await registerUser('member');
    const outsider = await registerUser('outsider');

    ownerToken = owner.token;
    adminToken = admin.token;
    memberToken = member.token;
    outsiderToken = outsider.token;

    const wsARes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: `Docs WS A ${suffix}`, slug: `docs-ws-a-${suffix}` })
      .expect(201);
    workspaceAId = wsARes.body.id;
    createdWorkspaceIds.add(workspaceAId);

    const wsBRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ name: `Docs WS B ${suffix}`, slug: `docs-ws-b-${suffix}` })
      .expect(201);
    workspaceBId = wsBRes.body.id;
    createdWorkspaceIds.add(workspaceBId);

    await verifyClient.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: admin.id, role: WorkspaceRole.ADMIN },
        { workspaceId: workspaceAId, userId: member.id, role: WorkspaceRole.MEMBER },
      ],
    });
  });

  afterAll(async () => {
    try {
      await app?.close();
      if (createdOutboxIds.size > 0) {
        await verifyClient.outboxEvent.deleteMany({
          where: { id: { in: [...createdOutboxIds] } },
        });
      }
      if (createdDocumentIds.size > 0) {
        await verifyClient.document.deleteMany({
          where: { id: { in: [...createdDocumentIds] } },
        });
      }
      if (createdWorkspaceIds.size > 0) {
        await verifyClient.workspaceMember.deleteMany({
          where: { workspaceId: { in: [...createdWorkspaceIds] } },
        });
        await verifyClient.workspace.deleteMany({
          where: { id: { in: [...createdWorkspaceIds] } },
        });
      }
      if (createdUserIds.size > 0) {
        await verifyClient.user.deleteMany({
          where: { id: { in: [...createdUserIds] } },
        });
      }
    } finally {
      await verifyClient?.$disconnect();
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = savedEnv[key];
        }
      }
      if (storageDir) {
        await rm(storageDir, { recursive: true, force: true });
      }
    }
  });

  it('enforces auth, workspace isolation, and MEMBER read-only permissions BEFORE multipart buffering', async () => {
    const interceptSpy = vi.spyOn(DocumentMultipartUploadInterceptor.prototype, 'intercept');
    try {
      await request(app.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceAId}/documents`)
        .expect(401);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .attach('file', Buffer.from('Unauthenticated payload', 'utf8'), {
          filename: 'unauth.txt',
          contentType: 'text/plain',
        })
        .expect(401);

      await request(app.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${outsiderToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${outsiderToken}`)
        .attach('file', Buffer.from('Blocked outsider upload', 'utf8'), {
          filename: 'blocked-out.txt',
          contentType: 'text/plain',
        })
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${memberToken}`)
        .field('actorUserId', createdUserIds.values().next().value as string)
        .attach('file', Buffer.from('Blocked member upload', 'utf8'), {
          filename: 'blocked.txt',
          contentType: 'text/plain',
        })
        .expect(403);

      expect(interceptSpy).not.toHaveBeenCalled();

      // Even an authorized OWNER cannot inject spoofed actor identity fields in upload metadata
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('actorUserId', createdUserIds.values().next().value as string)
        .attach('file', Buffer.from('Spoofed body actor', 'utf8'), {
          filename: 'spoof.txt',
          contentType: 'text/plain',
        })
        .expect(400);

      await request(app.getHttpServer())
        .get(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(200);
    } finally {
      interceptSpy.mockRestore();
    }
  });

  it('allows OWNER and ADMIN to upload TXT, MD, and PDF documents (HTTP 202) without leaking storage paths or vectors', async () => {
    const txtRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('displayName', 'Onboarding TXT')
      .attach('file', Buffer.from('Welcome to FlowForge RAG.', 'utf8'), {
        filename: '../../onboarding.txt',
        contentType: 'text/plain',
      })
      .expect(202);

    const doc = txtRes.body.document;
    createdDocumentIds.add(doc.id);
    createdOutboxIds.add(txtRes.body.outboxEventId);

    expect(doc.status).toBe('PENDING_INGESTION');
    expect(doc.displayName).toBe('Onboarding TXT');
    expect(doc.originalFilename).toBe('onboarding.txt');
    expect(doc.mimeType).toBe('text/plain');
    expect('storageKey' in doc).toBe(false);
    expect('embedding' in doc).toBe(false);
    expect('leaseToken' in doc).toBe(false);
    expect(JSON.stringify(txtRes.body)).not.toContain(storageDir);

    const outboxRow = await verifyClient.outboxEvent.findUniqueOrThrow({
      where: { id: txtRes.body.outboxEventId },
    });
    expect(outboxRow.aggregateType).toBe(DOCUMENT_AGGREGATE_TYPE);
    expect(outboxRow.eventType).toBe(DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE);
    expect(outboxRow.status).toBe(OutboxStatus.PENDING);

    const mdRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from('# Runbook\nRotate secrets.', 'utf8'), {
        filename: 'runbook.md',
        contentType: 'text/markdown',
      })
      .expect(202);
    createdDocumentIds.add(mdRes.body.document.id);
    createdOutboxIds.add(mdRes.body.outboxEventId);
    expect(mdRes.body.document.mimeType).toBe('text/markdown');

    const pdfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', buildSyntheticPdf('Hello API PDF'), {
        filename: 'handbook.pdf',
        contentType: 'application/pdf',
      })
      .expect(202);
    createdDocumentIds.add(pdfRes.body.document.id);
    createdOutboxIds.add(pdfRes.body.outboxEventId);
    expect(pdfRes.body.document.mimeType).toBe('application/pdf');

    // Member can read uploaded document inside workspace A
    const readRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/documents/${doc.id}`)
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(200);
    expect(readRes.body.id).toBe(doc.id);

    // Wrong workspace route returns 404 (no cross-tenant leakage)
    await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceBId}/documents/${doc.id}`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(404);

    // Workspace B list contains zero workspace A documents
    const listB = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceBId}/documents`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(200);
    expect(listB.body.items).toEqual([]);
  });

  it('rejects invalid extensions, spoofed PDFs, empty files, malformed metadata, and returns HTTP 413 on configured byte limit', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.from('console.log(1)', 'utf8'), {
        filename: 'evil.js',
        contentType: 'text/plain',
      })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.from('not a pdf', 'utf8'), {
        filename: 'fake.pdf',
        contentType: 'application/pdf',
      })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.alloc(0), {
        filename: 'empty.txt',
        contentType: 'text/plain',
      })
      .expect(400);

    // Exact configured boundary (2048 bytes) succeeds with 202
    const boundaryRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.alloc(2_048, 'a'), {
        filename: 'exact-limit.txt',
        contentType: 'text/plain',
      })
      .expect(202);
    createdDocumentIds.add(boundaryRes.body.document.id);
    createdOutboxIds.add(boundaryRes.body.outboxEventId);

    // One byte above configured limit (2049 bytes) -> HTTP 413 Payload Too Large
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.alloc(2_049, 'a'), {
        filename: 'over-by-one.txt',
        contentType: 'text/plain',
      })
      .expect(413);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.alloc(3_000, 'a'), {
        filename: 'too-big.txt',
        contentType: 'text/plain',
      })
      .expect(413);

    // Invalid / whitespace displayName rejected 400
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('displayName', '   ')
      .attach('file', Buffer.from('Valid text', 'utf8'), {
        filename: 'bad-name.txt',
        contentType: 'text/plain',
      })
      .expect(400);

    // Unexpected extra field / duplicate field rejected 400
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('unexpected', 'evil')
      .attach('file', Buffer.from('Valid text', 'utf8'), {
        filename: 'extra-field.txt',
        contentType: 'text/plain',
      })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .field('displayName', 'First')
      .field('displayName', 'Second')
      .attach('file', Buffer.from('Valid text', 'utf8'), {
        filename: 'dup-field.txt',
        contentType: 'text/plain',
      })
      .expect(400);

    // Multiple files rejected 400
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/documents`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .attach('file', Buffer.from('One', 'utf8'), { filename: 'a.txt', contentType: 'text/plain' })
      .attach('file', Buffer.from('Two', 'utf8'), { filename: 'b.txt', contentType: 'text/plain' })
      .expect(400);
  });

  it('returns HTTP 503 before buffering when FLOWFORGE_STORAGE_ROOT is unconfigured and 500 cleanly on storage failure', async () => {
    const docsService = app.get(DocumentsService);
    const configuredSpy = vi.spyOn(docsService, 'isStorageConfigured').mockReturnValueOnce(false);
    const interceptSpy = vi.spyOn(DocumentMultipartUploadInterceptor.prototype, 'intercept');
    try {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .attach('file', Buffer.from('No storage root', 'utf8'), {
          filename: 'nostore.txt',
          contentType: 'text/plain',
        })
        .expect(503);
      expect(interceptSpy).not.toHaveBeenCalled();
    } finally {
      configuredSpy.mockRestore();
      interceptSpy.mockRestore();
    }

    const failingStorage = {
      put: vi.fn().mockRejectedValueOnce(new Error(`disk full at ${storageDir}`)),
      get: vi.fn(),
      delete: vi.fn(),
    };
    const originalStorage = (docsService as unknown as { storageInstance: unknown })
      .storageInstance;
    docsService.setStorageOverride(failingStorage);
    try {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .attach('file', Buffer.from('Storage failure check', 'utf8'), {
          filename: 'iofail.txt',
          contentType: 'text/plain',
        })
        .expect(500);
      expect(JSON.stringify(res.body)).not.toContain(storageDir);
      expect(JSON.stringify(res.body)).not.toContain('disk full');
    } finally {
      (docsService as unknown as { storageInstance: unknown }).storageInstance = originalStorage;
    }
  });

  it('performs compensating disk cleanup when DB persistence fails after writing to private storage', async () => {
    const filesBefore = await readdir(storageDir);
    const spy = vi
      .spyOn(DocumentRepository.prototype, 'createDocumentWithOutbox')
      .mockRejectedValueOnce(new Error('Simulated DB write failure'));

    try {
      await request(app.getHttpServer())
        .post(`/api/v1/workspaces/${workspaceAId}/documents`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .attach('file', Buffer.from('Rollback disk artifact check', 'utf8'), {
          filename: 'rollback.txt',
          contentType: 'text/plain',
        })
        .expect(500);
    } finally {
      spy.mockRestore();
    }

    const filesAfter = await readdir(storageDir);
    expect(filesAfter).toEqual(filesBefore);
  });
});
