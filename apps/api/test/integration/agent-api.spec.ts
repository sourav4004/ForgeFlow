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
import { ApiConfigService, loadAndValidateApiConfig } from '../../src/config/api-config.js';
import { AuthTokenService } from '../../src/auth/auth-token.service.js';

describe('research API and durable admission', () => {
  const workspaceId = randomUUID(),
    foreignId = randomUUID(),
    owner = randomUUID(),
    peer = randomUUID();
  const base = '/api/v1/workspaces/' + workspaceId;
  const doc = randomUUID(),
    second = randomUUID(),
    foreign = randomUUID(),
    failed = randomUUID();
  const question = 'Compare the methods.';
  const payload = { question, documentIds: [doc, second] };
  let app: INestApplication;
  let db: PrismaClient;
  let token: string, peerToken: string;
  let verified = false;

  beforeAll(async () => {
    const connectionString = getTestDatabaseUrl();
    assertTestDatabaseUrl(connectionString);
    db = createPrismaClient({ connectionString });
    await db.$connect();
    await verifyLiveTestDatabaseIdentity(db);
    verified = true;
    const config = loadAndValidateApiConfig({
      NODE_ENV: 'test',
      DATABASE_URL: connectionString,
      AUTH_JWT_SECRET: randomUUID(),
      AUTH_JWT_ISSUER: 'api',
      AUTH_JWT_AUDIENCE: 'web',
      AUTH_TRUSTED_ORIGINS: 'http://localhost:3000',
      FLOWFORGE_AGENT_MODE: 'demo',
      FLOWFORGE_AGENT_MAX_SEARCHES: '2',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ApiConfigService)
      .useValue(new ApiConfigService(config))
      .compile();
    app = moduleRef.createNestApplication();
    configureApiApp(app, config);
    await app.init();
    await db.user.createMany({
      data: [owner, peer].map((id) => ({ id, email: id + '@example.test' })),
    });
    await db.workspace.createMany({
      data: [workspaceId, foreignId].map((id) => ({ id, name: 'Research', slug: id })),
    });
    await db.workspaceMember.createMany({
      data: [
        { workspaceId, userId: owner, role: 'OWNER' },
        { workspaceId, userId: peer, role: 'ADMIN' },
        { workspaceId: foreignId, userId: peer, role: 'OWNER' },
      ],
    });
    await db.document.createMany({
      data: [doc, second, foreign, failed].map((id) => ({
        id,
        workspaceId: id === foreign ? foreignId : workspaceId,
        uploadedById: id === foreign ? peer : owner,
        displayName: 'Paper',
        originalFilename: 'paper.txt',
        mimeType: 'text/plain',
        fileSizeBytes: 16,
        sha256: 'a'.repeat(64),
        storageKey: randomUUID(),
        status: id === failed ? ('FAILED' as const) : ('READY' as const),
      })),
    });
    token = (await app.get(AuthTokenService).issueAccessToken(owner)).accessToken;
    peerToken = (await app.get(AuthTokenService).issueAccessToken(peer)).accessToken;
  });

  afterAll(async () => {
    await app?.close();
    if (!db) return;
    try {
      if (!verified) return;
      const runs = await db.agentRun.findMany({ where: { workspaceId }, select: { id: true } });
      await db.outboxEvent.deleteMany({
        where: { aggregateType: 'AgentRun', aggregateId: { in: runs.map((row) => row.id) } },
      });
      await db.document.deleteMany({ where: { workspaceId: { in: [workspaceId, foreignId] } } });
      await db.workspace.deleteMany({ where: { id: { in: [workspaceId, foreignId] } } });
      await db.user.deleteMany({ where: { id: { in: [owner, peer] } } });
    } finally {
      await db.$disconnect();
    }
  });

  const get = (path: string, auth = token) =>
    request(app.getHttpServer())
      .get(base + path)
      .auth(auth, { type: 'bearer' });
  const post = (path: string, auth = token) =>
    request(app.getHttpServer())
      .post(base + path)
      .auth(auth, { type: 'bearer' });
  const admit = (body: object, key: string = randomUUID(), auth = token) =>
    post('/agent-runs', auth).set('Idempotency-Key', key).send(body);

  it('creates and pages owner-only threads, rejecting another owner’s cursor', async () => {
    const first = await post('/conversations').send({ title: 'First' }).expect(201);
    const secondThread = await post('/conversations').send({ title: 'Second' }).expect(201);
    const list = await get('/conversations?limit=1').expect(200);
    expect(list.body).toMatchObject({
      mode: 'demo',
      items: [secondThread.body],
      nextCursor: secondThread.body.id,
      hasMore: true,
    });
    const next = await get('/conversations?limit=1&cursor=' + list.body.nextCursor).expect(200);
    expect(next.body.items).toEqual([first.body]);
    await get('/conversations?cursor=' + list.body.nextCursor, peerToken).expect(404);
    await get('/conversations/' + first.body.id, peerToken).expect(404);
    await admit({ ...payload, conversationId: first.body.id }, randomUUID(), peerToken).expect(404);
    const accepted = await admit({ ...payload, conversationId: first.body.id }).expect(202);
    expect(accepted.body.conversationId).toBe(first.body.id);
  });

  it('rejects out-of-scope and non-ready documents before creating a thread', async () => {
    const before = await db.conversation.count({ where: { workspaceId } });
    for (const documentId of [foreign, failed]) {
      await admit({ ...payload, documentIds: [doc, documentId] }).expect(404);
    }
    expect(await db.conversation.count({ where: { workspaceId } })).toBe(before);
    await request(app.getHttpServer())
      .get('/api/v1/workspaces/' + foreignId + '/conversations')
      .auth(token, { type: 'bearer' })
      .expect(403);
  });

  it('deduplicates concurrent retries and atomically cancels an in-flight call', async () => {
    const key = randomUUID();
    const [a, b] = await Promise.all([
      admit(payload, key).expect(202),
      admit({ ...payload, documentIds: [second, doc] }, key).expect(202),
    ]);
    expect(a.body).toEqual(b.body);
    const { id, conversationId } = a.body;
    expect(a.body).toMatchObject({ mode: 'demo', status: 'PENDING' });
    expect(a.body).not.toHaveProperty('idempotencyKey');
    expect(await db.agentRun.findUniqueOrThrow({ where: { id } })).toMatchObject({
      workspaceId,
      actorId: owner,
      limits: { searches: 2 },
    });
    const events = await db.outboxEvent.findMany({ where: { aggregateId: id } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      aggregateType: 'AgentRun',
      eventType: 'AGENT_RUN_REQUESTED',
    });
    expect(events[0]!.payload).toEqual({ runId: id });
    await admit({ ...payload, question: 'Different' }, key).expect(409);
    await admit({ ...payload, conversationId }).expect(409);
    expect(await db.message.count({ where: { conversationId } })).toBe(1);

    const path = '/agent-runs/' + id;
    await get(path, peerToken).expect(404);
    await get(path + '/steps', peerToken).expect(404);
    await post(path + '/cancel', peerToken).expect(404);
    await db.agentRun.update({
      where: { id },
      data: {
        status: 'RUNNING',
        leaseOwner: 'worker',
        leaseToken: 'private',
        leaseExpiresAt: new Date(Date.now() + 10000),
      },
    });
    await db.agentStep.createMany({
      data: [
        {
          runId: id,
          ordinal: 2,
          kind: 'TOOL',
          status: 'RUNNING',
          toolName: 'workspace_search',
          summary: 'private',
          providerState: 'REQUEST_STARTED',
        },
        {
          runId: id,
          ordinal: 1,
          kind: 'PLAN',
          status: 'COMPLETED',
          summary: 'private',
          result: { raw: 'private' },
          evidence: { secret: 'private' },
        },
      ],
    });
    const timeline = await get(path + '/steps?limit=1').expect(200);
    expect(timeline.body.items[0].ordinal).toBe(1);
    expect(timeline.text).not.toContain('private');
    const next = await get(path + '/steps?cursor=' + timeline.body.nextCursor).expect(200);
    expect(next.body.items[0].ordinal).toBe(2);
    const cancelled = await post(path + '/cancel').expect(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect((await post(path + '/cancel').expect(200)).body).toEqual(cancelled.body);
    expect(await db.agentRun.findUnique({ where: { id } })).toMatchObject({
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      cancelledAt: expect.any(Date),
    });
    expect(await db.agentStep.findFirst({ where: { runId: id, ordinal: 2 } })).toMatchObject({
      status: 'CANCELLED',
      providerState: 'OUTCOME_UNKNOWN',
    });
    const nextRun = await admit({ ...payload, conversationId, question: 'Follow up' }).expect(202);
    const history = await get('/conversations/' + conversationId + '?limit=1').expect(200);
    expect(history.body.latestRun.id).toBe(nextRun.body.id);
    expect(history.body.messages[0].content).toBe('Follow up');
    const older = await get(
      '/conversations/' + conversationId + '?cursor=' + history.body.nextCursor,
    ).expect(200);
    expect(older.body.messages[0].content).toBe(question);
  });

  it('publishes only cited, authorized passages matching the authoritative content and metadata', async () => {
    const { body: run } = await admit(payload).expect(202);
    const chunkId = randomUUID(),
      content = 'An observed passage.';
    const contentHash = createHash('sha256').update(content).digest('hex');
    const embedding = JSON.stringify([1, ...Array(767).fill(0)]);
    await db.$executeRaw`INSERT INTO "DocumentChunk"
 ("id","workspaceId","documentId","chunkIndex","content","pageNumber","contentHash","embeddingModel","embeddingDimensions","embedding")
 VALUES (${chunkId},${workspaceId},${doc},0,${content},2,${contentHash},'fixture',768,${embedding}::vector)`;
    const citation = {
      sourceId: 'source-1',
      documentId: doc,
      chunkId,
      pageNumber: 2,
      chunkIndex: 0,
      documentDisplayName: 'Paper',
      contentHash,
    };
    const final = await db.message.create({
      data: {
        conversationId: run.conversationId,
        role: 'ASSISTANT',
        content: 'Explanation',
        citations: [citation],
      },
    });
    await db.agentRun.update({
      where: { id: run.id },
      data: { status: 'COMPLETED', finalMessageId: final.id, completedAt: new Date() },
    });
    const path = '/agent-runs/' + run.id;
    const detail = await get('/conversations/' + run.conversationId).expect(200);
    expect(detail.body.messages[1]).toMatchObject({ runId: run.id, citations: [citation] });
    expect((await post(path + '/cancel').expect(200)).body.status).toBe('COMPLETED');
    const source = path + '/sources/source-1';
    await get(source, peerToken).expect(404);
    await get(path + '/sources/source-2').expect(404);
    expect((await get(source).expect(200)).body).toEqual({
      ...citation,
      content,
      startOffset: null,
      endOffset: null,
    });
    await db.documentChunk.update({ where: { id: chunkId }, data: { content: 'Changed' } });
    await get(source).expect(404);
    await db.documentChunk.update({ where: { id: chunkId }, data: { content, pageNumber: 4 } });
    await get(source).expect(404);
    await db.documentChunk.update({ where: { id: chunkId }, data: { pageNumber: 2 } });
    await db.document.update({ where: { id: doc }, data: { status: 'FAILED' } });
    await get(source).expect(404);
  });
});
