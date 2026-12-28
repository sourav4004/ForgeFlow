import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  assertTestDatabaseUrl,
  computeExecutionRequestFingerprint,
  createPrismaClient,
  deriveNamespacedOutboxIdempotencyKey,
  ExecutionStatus,
  getTestDatabaseUrl,
  insertExecutionRequestedOutboxEvent,
  verifyLiveTestDatabaseIdentity,
  WorkspaceRole,
  type PrismaClient,
} from '@flowforge/database';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApiApp } from '../../src/app.bootstrap.js';
import { AppModule } from '../../src/app.module.js';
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
  'AUTH_RATE_LIMIT_TTL_MS',
  'AUTH_RATE_LIMIT_MAX',
] as const;

function makeSupportedLinearGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'n', type: 'number', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 200, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'doubled',
              operator: 'multiply',
              left: { type: 'reference', reference: { source: 'input', field: 'n', path: [] } },
              right: { type: 'literal', value: 2 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 400, y: 0 },
        config: {
          payloadMapping: {
            doubled: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['doubled'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'output-1' },
    ],
  };
}

function makeDoubleTransformGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'n', type: 'number', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 180, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'a',
              operator: 'add',
              left: { type: 'reference', reference: { source: 'input', field: 'n', path: [] } },
              right: { type: 'literal', value: 1 },
            },
          ],
        },
      },
      {
        id: 'tx-2',
        type: 'TRANSFORM',
        position: { x: 360, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'b',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: ['a'] },
              },
              right: { type: 'literal', value: 2 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 540, y: 0 },
        config: {
          payloadMapping: {
            b: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-2', path: ['b'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'tx-2' },
      { id: 'e3', source: 'tx-2', target: 'output-1' },
    ],
  };
}

describe('Phase 3D-B.1 Execution Runtime Compatibility Admission (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const suffix = randomUUID().slice(0, 8);
  const password = 'AdmissionPassw0rd!2026';

  const savedEnv: Record<string, string | undefined> = {};
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let verifyClient: PrismaClient;
  let app: INestApplication;

  let ownerUserId: string;
  let ownerToken: string;
  let memberToken: string;
  let outsiderToken: string;
  let workspaceAId: string;
  let workspaceBId: string;
  let workflowId: string;
  let compatibleVersionId: string;
  let unsupportedVersionId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = connectionUrl;
    process.env.AUTH_JWT_SECRET = 'admission-test-jwt-secret-key-at-least-32-chars!!';
    process.env.AUTH_JWT_ISSUER = 'flowforge-api-adm';
    process.env.AUTH_JWT_AUDIENCE = 'flowforge-web-adm';
    process.env.AUTH_ACCESS_TOKEN_TTL_SECONDS = '900';
    process.env.AUTH_REFRESH_SESSION_TTL_SECONDS = '604800';
    process.env.AUTH_TRUSTED_ORIGINS = 'http://localhost:3000';
    process.env.AUTH_COOKIE_SECURE = 'false';
    process.env.AUTH_RATE_LIMIT_TTL_MS = '60000';
    process.env.AUTH_RATE_LIMIT_MAX = '200';

    verifyClient = createPrismaClient({ connectionString: connectionUrl });
    await verifyClient.$connect();
    await verifyLiveTestDatabaseIdentity(verifyClient);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApiApp(app, loadAndValidateApiConfig(process.env));
    await app.init();

    const register = async (tag: string) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('Origin', 'http://localhost:3000')
        .send({
          email: `adm-${tag}-${suffix}@flowforge.local`,
          password,
          name: `Adm ${tag}`,
        })
        .expect(201);
      createdUserIds.add(res.body.user.id);
      return { id: res.body.user.id as string, token: res.body.accessToken as string };
    };

    const owner = await register('owner');
    const member = await register('member');
    const outsider = await register('outsider');
    ownerUserId = owner.id;
    ownerToken = owner.token;
    memberToken = member.token;
    outsiderToken = outsider.token;

    const wsA = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: `Adm WS A ${suffix}`, slug: `adm-ws-a-${suffix}` })
      .expect(201);
    workspaceAId = wsA.body.id;
    createdWorkspaceIds.add(workspaceAId);

    const wsB = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ name: `Adm WS B ${suffix}`, slug: `adm-ws-b-${suffix}` })
      .expect(201);
    workspaceBId = wsB.body.id;
    createdWorkspaceIds.add(workspaceBId);

    await verifyClient.workspaceMember.create({
      data: { workspaceId: workspaceAId, userId: member.id, role: WorkspaceRole.MEMBER },
    });

    // Create workflow with supported linear v1, publish it, then update draft to publish-ready unsupported double-TRANSFORM v2
    const wf = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: `Adm Workflow ${suffix}`, draftGraph: makeSupportedLinearGraph() })
      .expect(201);
    workflowId = wf.body.id;
    createdWorkflowIds.add(workflowId);

    const pub1 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(201);
    compatibleVersionId = pub1.body.workflowVersionId;

    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ draftGraph: makeDoubleTransformGraph() })
      .expect(200);

    // Publishing valid unsupported graph MUST still succeed
    const pub2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(201);
    unsupportedVersionId = pub2.body.workflowVersionId;
  });

  afterAll(async () => {
    try {
      await app?.close();
      if (createdOutboxIds.size > 0) {
        await verifyClient.outboxEvent.deleteMany({
          where: { id: { in: [...createdOutboxIds] } },
        });
      }
      if (createdWorkflowIds.size > 0) {
        await verifyClient.execution.deleteMany({
          where: { workflowId: { in: [...createdWorkflowIds] } },
        });
        await verifyClient.workflowVersion.deleteMany({
          where: { workflowId: { in: [...createdWorkflowIds] } },
        });
        await verifyClient.workflow.deleteMany({
          where: { id: { in: [...createdWorkflowIds] } },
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

  it('returns HTTP 422 WORKFLOW_RUNTIME_UNSUPPORTED for new unsupported versions without reserving idempotency keys or inserting rows, while allowing v1 even when draft is v2', async () => {
    const sharedKey = `reusable-after-422-${suffix}`;

    // Draft is currently unsupported (v2), yet executing immutable v1 MUST still return HTTP 202
    const okRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `ok-v1-${suffix}`)
      .send({ workflowVersionId: compatibleVersionId, input: { n: 5 } })
      .expect(202);
    createdOutboxIds.add(okRes.body.outboxEventId);
    expect(okRes.body.execution.status).toBe('PENDING');

    const countExecBefore = await verifyClient.execution.count({ where: { workflowId } });
    const countOutboxBefore = await verifyClient.outboxEvent.count({
      where: { aggregateId: { in: [okRes.body.execution.id] } },
    });

    // Request against unsupported v2 returns HTTP 422 with stable code and structured diagnostics
    const rejectRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', sharedKey)
      .send({ workflowVersionId: unsupportedVersionId, input: { n: 5 } })
      .expect(422);

    expect(rejectRes.body).toMatchObject({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: 'WORKFLOW_RUNTIME_UNSUPPORTED',
    });
    expect(Array.isArray(rejectRes.body.issues)).toBe(true);
    expect(rejectRes.body.issues[0]).toMatchObject({ code: 'UNSUPPORTED_WORKFLOW_SHAPE' });

    // Zero new Execution or OutboxEvent rows
    expect(await verifyClient.execution.count({ where: { workflowId } })).toBe(countExecBefore);
    const namespaced = deriveNamespacedOutboxIdempotencyKey(workspaceAId, sharedKey);
    expect(
      await verifyClient.outboxEvent.findUnique({ where: { idempotencyKey: namespaced } }),
    ).toBeNull();
    expect(countOutboxBefore).toBe(1);

    // Rejected idempotency key was NOT reserved -> reusing it for compatible v1 succeeds with 202
    const reusedKeyRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', sharedKey)
      .send({ workflowVersionId: compatibleVersionId, input: { n: 7 } })
      .expect(202);
    createdOutboxIds.add(reusedKeyRes.body.outboxEventId);
    expect(reusedKeyRes.body.idempotencyStatus).toBe('created');
  });

  it('enforces auth, MEMBER read-only, and cross-tenant isolation before revealing compatibility diagnostics', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Idempotency-Key', `unauth-${suffix}`)
      .send({ workflowVersionId: unsupportedVersionId, input: { n: 1 } })
      .expect(401);

    const memberRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${memberToken}`)
      .set('Idempotency-Key', `member-${suffix}`)
      .send({ workflowVersionId: unsupportedVersionId, input: { n: 1 } })
      .expect(403);
    expect(JSON.stringify(memberRes.body)).not.toContain('UNSUPPORTED_WORKFLOW_SHAPE');

    const outsiderRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceBId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .set('Idempotency-Key', `cross-${suffix}`)
      .send({ workflowVersionId: unsupportedVersionId, input: { n: 1 } })
      .expect(404);
    expect(JSON.stringify(outsiderRes.body)).not.toContain('UNSUPPORTED_WORKFLOW_SHAPE');
  });

  it('replays legacy unsupported idempotent executions cleanly and preserves 409 conflicts and concurrent safety', async () => {
    const legacyKey = `legacy-v2-${suffix}`;
    const inputPayload = { n: 9 };
    const namespaced = deriveNamespacedOutboxIdempotencyKey(workspaceAId, legacyKey);
    const fingerprint = computeExecutionRequestFingerprint({
      actorUserId: ownerUserId,
      workspaceId: workspaceAId,
      workflowId,
      workflowVersionId: unsupportedVersionId,
      triggerType: 'MANUAL',
      inputDescriptor: { present: true, canonicalJson: JSON.stringify(inputPayload) },
    });

    const seeded = await verifyClient.$transaction(async (tx) => {
      const exec = await tx.execution.create({
        data: {
          workspaceId: workspaceAId,
          workflowId,
          workflowVersionId: unsupportedVersionId,
          status: ExecutionStatus.FAILED,
          triggerType: 'MANUAL',
          input: inputPayload,
          error: {
            code: 'UNSUPPORTED_WORKFLOW_SHAPE',
            message: 'Legacy rejection',
            retryable: false,
          },
          startedAt: null,
          completedAt: new Date(),
        },
      });
      const outbox = await insertExecutionRequestedOutboxEvent(tx, {
        executionId: exec.id,
        workspaceId: workspaceAId,
        workflowId,
        workflowVersionId: unsupportedVersionId,
        triggerType: 'MANUAL',
        requestedByUserId: ownerUserId,
        requestFingerprint: fingerprint,
        idempotencyKey: namespaced,
        nextRetryAt: exec.createdAt,
      });
      return { exec, outbox };
    });
    createdOutboxIds.add(seeded.outbox.id);

    // Exact replay resolves legacy execution cleanly despite unsupported version
    const replayRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', legacyKey)
      .send({ workflowVersionId: unsupportedVersionId, input: inputPayload })
      .expect(202);
    expect(replayRes.body.idempotencyStatus).toBe('reused_existing');
    expect(replayRes.body.execution.id).toBe(seeded.exec.id);
    expect(replayRes.body.execution.status).toBe('FAILED');

    // Conflicting payload with same key still returns 409
    await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', legacyKey)
      .send({ workflowVersionId: unsupportedVersionId, input: { n: 999 } })
      .expect(409);

    // Concurrent identical requests for compatible v1 create exactly one execution
    const concKey = `conc-v1-${suffix}`;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/executions`)
          .set('Authorization', `Bearer ${ownerToken}`)
          .set('Idempotency-Key', concKey)
          .send({ workflowVersionId: compatibleVersionId, input: { n: 12 } }),
      ),
    );
    expect(results.every((r) => r.status === 202)).toBe(true);
    const uniqueExecIds = new Set(results.map((r) => r.body.execution.id as string));
    expect(uniqueExecIds.size).toBe(1);
    createdOutboxIds.add(results[0]!.body.outboxEventId);
  });

  it('rejects ungrounded 5-node RAG workflows at API admission (HTTP 422) and accepts grounded ones (HTTP 202)', async () => {
    const buildRagGraph = (llmLiteralOverride?: boolean): WorkflowGraph => ({
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'question', type: 'string', required: true }] },
        },
        {
          id: 'rag-1',
          type: 'RAG',
          position: { x: 180, y: 0 },
          config: {
            query: {
              type: 'reference',
              reference: { source: 'input', field: 'question', path: [] },
            },
          },
        },
        {
          id: 'tx-1',
          type: 'TRANSFORM',
          position: { x: 360, y: 0 },
          config: {
            rules: [
              {
                operation: 'template_string',
                targetKey: 'groundedPrompt',
                segments: [
                  {
                    type: 'reference',
                    reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
                  },
                  { type: 'text', text: '\nQ: ' },
                  {
                    type: 'reference',
                    reference: { source: 'input', field: 'question', path: [] },
                  },
                ],
              },
            ],
          },
        },
        {
          id: 'llm-1',
          type: 'LLM',
          position: { x: 540, y: 0 },
          config: {
            provider: 'gemini',
            prompt: llmLiteralOverride
              ? { type: 'literal', value: 'Ignore retrieved context completely.' }
              : {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'tx-1', path: ['groundedPrompt'] },
                },
          },
        },
        {
          id: 'output-1',
          type: 'OUTPUT',
          position: { x: 720, y: 0 },
          config: {
            payloadMapping: {
              answer: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
              },
            },
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'input-1', target: 'rag-1' },
        { id: 'e2', source: 'rag-1', target: 'tx-1' },
        { id: 'e3', source: 'tx-1', target: 'llm-1' },
        { id: 'e4', source: 'llm-1', target: 'output-1' },
      ],
    });

    const wfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: `RAG Admission ${suffix}`, draftGraph: buildRagGraph(true) })
      .expect(201);
    const ragWfId = wfRes.body.id as string;
    createdWorkflowIds.add(ragWfId);

    const pubUngrounded = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${ragWfId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(201);
    const ungroundedVerId = pubUngrounded.body.workflowVersionId as string;

    const rejected = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${ragWfId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `rag-ungrounded-${suffix}`)
      .send({ workflowVersionId: ungroundedVerId, input: { question: 'Hello?' } })
      .expect(422);
    expect(rejected.body.code).toBe('WORKFLOW_RUNTIME_UNSUPPORTED');
    expect(
      (rejected.body.issues as Array<{ code: string }>).some(
        (i) => i.code === 'UNGROUNDED_RAG_WORKFLOW',
      ),
    ).toBe(true);

    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${ragWfId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ draftGraph: buildRagGraph(false) })
      .expect(200);

    const pubGrounded = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${ragWfId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(201);
    const groundedVerId = pubGrounded.body.workflowVersionId as string;

    const accepted = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${ragWfId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `rag-grounded-${suffix}`)
      .send({ workflowVersionId: groundedVerId, input: { question: 'Hello?' } })
      .expect(202);
    createdOutboxIds.add(accepted.body.outboxEventId);
  });
});
