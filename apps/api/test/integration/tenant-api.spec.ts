import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  EXECUTION_REQUESTED_EVENT_TYPE,
  getTestDatabaseUrl,
  Prisma,
  type PrismaClient,
  verifyLiveTestDatabaseIdentity,
  WorkspaceRole,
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

function buildValidLinearGraph(multiplier: number): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [
            { name: 'repository', type: 'string', required: true },
            { name: 'changedFiles', type: 'number', required: true },
          ],
        },
      },
      {
        id: 'tx-score',
        type: 'TRANSFORM',
        position: { x: 240, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'weightedFiles',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'input', field: 'changedFiles', path: [] },
              },
              right: { type: 'literal', value: multiplier },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 480, y: 0 },
        config: {
          payloadMapping: {
            repository: {
              type: 'reference',
              reference: { source: 'input', field: 'repository', path: [] },
            },
            weightedFiles: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['weightedFiles'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'tx-score' },
      { id: 'edge-2', source: 'tx-score', target: 'output-1' },
    ],
  };
}

describe('Phase 3B-B Functional Backend APIs (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);
  const testPassword = 'TenantApiPassw0rd!2026';

  const savedEnv: Record<string, string | undefined> = {};
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();

  let verifyClient: PrismaClient;
  let app: INestApplication;

  let ownerUserId: string;
  let ownerToken: string;

  let adminUserId: string;
  let adminToken: string;

  let memberUserId: string;
  let memberToken: string;

  let outsiderUserId: string;
  let outsiderToken: string;

  let workspaceAId: string;
  let workspaceAExtraId: string;
  let workspaceBId: string;

  async function registerUser(label: string): Promise<{ userId: string; accessToken: string }> {
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: `${label}.${runSuffix}@example.com`,
        password: testPassword,
        name: `${label} User`,
      });
    expect(res.status).toBe(201);
    const userId = String(res.body.user.id);
    createdUserIds.add(userId);
    return {
      userId,
      accessToken: String(res.body.accessToken),
    };
  }

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    verifyClient = createPrismaClient({ connectionString: connectionUrl });
    await verifyClient.$connect();
    await verifyLiveTestDatabaseIdentity(verifyClient);

    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    process.env['NODE_ENV'] = 'test';
    process.env['DATABASE_URL'] = connectionUrl;
    process.env['AUTH_JWT_SECRET'] = `LiveTenantSecret_${runSuffix}_MustExceed32Chars!`;
    process.env['AUTH_JWT_ISSUER'] = 'flowforge-api-live';
    process.env['AUTH_JWT_AUDIENCE'] = 'flowforge-clients-live';
    process.env['AUTH_ACCESS_TOKEN_TTL_SECONDS'] = '900';
    process.env['AUTH_REFRESH_SESSION_TTL_SECONDS'] = '3600';
    process.env['AUTH_TRUSTED_ORIGINS'] = 'http://localhost:3000';
    process.env['AUTH_COOKIE_SECURE'] = 'false';
    process.env['AUTH_RATE_LIMIT_TTL_MS'] = '60000';
    process.env['AUTH_RATE_LIMIT_MAX'] = '500';

    const config = loadAndValidateApiConfig(process.env);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApiApp(app, config);
    await app.init();

    const owner = await registerUser('owner');
    ownerUserId = owner.userId;
    ownerToken = owner.accessToken;

    const admin = await registerUser('admin');
    adminUserId = admin.userId;
    adminToken = admin.accessToken;

    const member = await registerUser('member');
    memberUserId = member.userId;
    memberToken = member.accessToken;

    const outsider = await registerUser('outsider');
    outsiderUserId = outsider.userId;
    outsiderToken = outsider.accessToken;
  });

  afterAll(async () => {
    try {
      if (app) {
        await app.close();
      }

      if (createdWorkspaceIds.size > 0) {
        const wsIds = Array.from(createdWorkspaceIds);
        const executionRows = await verifyClient.execution.findMany({
          where: { workspaceId: { in: wsIds } },
          select: { id: true },
        });
        const executionIds = executionRows.map((row) => row.id);

        if (executionIds.length > 0) {
          await verifyClient.outboxEvent.deleteMany({
            where: {
              aggregateType: 'Execution',
              aggregateId: { in: executionIds },
            },
          });
          await verifyClient.execution.deleteMany({
            where: { id: { in: executionIds } },
          });
        }

        await verifyClient.workflowVersion.deleteMany({
          where: { workflow: { workspaceId: { in: wsIds } } },
        });
        await verifyClient.workflow.deleteMany({
          where: { workspaceId: { in: wsIds } },
        });
        await verifyClient.workspaceMember.deleteMany({
          where: { workspaceId: { in: wsIds } },
        });
        await verifyClient.workspace.deleteMany({
          where: { id: { in: wsIds } },
        });
      }

      if (createdUserIds.size > 0) {
        const userIds = Array.from(createdUserIds);
        await verifyClient.authSession.deleteMany({
          where: { userId: { in: userIds } },
        });
        await verifyClient.user.deleteMany({
          where: { id: { in: userIds } },
        });
      }
    } finally {
      for (const key of ENV_KEYS) {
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

  it('enforces auth, atomic OWNER workspace creation, duplicate slug 409, cursor pagination, and anti-enumeration 403', async () => {
    // Unauthenticated rejected before DB
    const unauthRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .send({ name: 'Unauth WS', slug: `unauth-${runSuffix}` });
    expect(unauthRes.status).toBe(401);

    // Owner creates Workspace A
    const createARes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-user-id', outsiderUserId)
      .send({ name: '  Workspace Alpha  ', slug: `ws-alpha-${runSuffix}` });
    expect(createARes.status).toBe(201);
    expect(createARes.body).toMatchObject({
      name: 'Workspace Alpha',
      slug: `ws-alpha-${runSuffix}`,
      role: 'OWNER',
    });
    workspaceAId = String(createARes.body.id);
    createdWorkspaceIds.add(workspaceAId);

    // Verify PostgreSQL OWNER membership record directly
    const membershipRow = await verifyClient.workspaceMember.findUnique({
      where: {
        workspaceId_userId: { workspaceId: workspaceAId, userId: ownerUserId },
      },
    });
    expect(membershipRow?.role).toBe(WorkspaceRole.OWNER);

    // Duplicate slug -> 409 Conflict
    const dupSlugRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ name: 'Dup Workspace', slug: `ws-alpha-${runSuffix}` });
    expect(dupSlugRes.status).toBe(409);

    // Create second workspace for pagination + separate Workspace B for outsider
    const createA2Res = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Workspace Alpha Two', slug: `ws-alpha2-${runSuffix}` });
    expect(createA2Res.status).toBe(201);
    workspaceAExtraId = String(createA2Res.body.id);
    createdWorkspaceIds.add(workspaceAExtraId);

    const createBRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ name: 'Workspace Beta', slug: `ws-beta-${runSuffix}` });
    expect(createBRes.status).toBe(201);
    workspaceBId = String(createBRes.body.id);
    createdWorkspaceIds.add(workspaceBId);

    // Seed ADMIN and MEMBER memberships in Workspace A
    await verifyClient.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: adminUserId, role: WorkspaceRole.ADMIN },
        { workspaceId: workspaceAId, userId: memberUserId, role: WorkspaceRole.MEMBER },
      ],
    });

    // Owner lists strictly own workspaces via bounded cursor pagination
    const page1 = await request(app.getHttpServer())
      .get('/api/v1/workspaces?limit=1')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.hasMore).toBe(true);
    expect(typeof page1.body.nextCursor).toBe('string');

    const page2 = await request(app.getHttpServer())
      .get(`/api/v1/workspaces?limit=10&cursor=${String(page1.body.nextCursor)}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(page2.status).toBe(200);
    expect(page2.body.items.map((w: { id: string }) => w.id)).not.toContain(workspaceBId);

    // Outsider cursor fails closed with 400
    const foreignCursorRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces?cursor=${workspaceBId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(foreignCursorRes.status).toBe(400);

    // Non-member vs non-existent workspace anti-enumeration parity (both 403 Forbidden)
    const nonMemberGet = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    const unknownGet = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${randomUUID()}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(nonMemberGet.status).toBe(403);
    expect(unknownGet.status).toBe(403);

    // MEMBER can read Workspace A
    const memberGet = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(memberGet.status).toBe(200);
    expect(memberGet.body.role).toBe('MEMBER');
  });

  it('enforces workflow draft CRUD permissions, atomic updates, SQL NULL clearing, and cross-tenant isolation', async () => {
    // ADMIN creates workflow with incomplete draft
    const incompleteGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'draft-node-1',
          type: 'INPUT',
          position: { x: 10, y: 20 },
          config: {},
        },
      ],
      edges: [],
    };

    const createWfRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: '  PR Draft v0  ',
        description: 'Initial draft',
        draftGraph: incompleteGraph,
      });
    expect(createWfRes.status).toBe(201);
    expect(createWfRes.body.name).toBe('  PR Draft v0  ');
    expect(createWfRes.body.createdById).toBe(adminUserId);
    const workflowAId = String(createWfRes.body.id);

    // Outsider creates a workflow in Workspace B
    const createWfBRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceBId}/workflows`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ name: 'Tenant B Workflow', draftGraph: null });
    expect(createWfBRes.status).toBe(201);
    const workflowBId = String(createWfBRes.body.id);

    // MEMBER read allowed; MEMBER create/patch denied (403) with zero DB writes
    const memberRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowAId}`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(memberRead.status).toBe(200);

    const memberCreateDenied = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ name: 'Forbidden Draft' });
    expect(memberCreateDenied.status).toBe(403);

    const memberPatchDenied = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowAId}`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ name: 'Tampered Name' });
    expect(memberPatchDenied.status).toBe(403);

    // Invalid draftGraph in combined PATCH leaves metadata and draftGraph completely unchanged
    const badPatchRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowAId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'Should Not Persist',
        draftGraph: { nodes: [{ id: 'bad', type: 'NOPE' }], edges: [] },
      });
    expect(badPatchRes.status).toBe(400);

    const unchangedRow = await verifyClient.workflow.findUnique({ where: { id: workflowAId } });
    expect(unchangedRow?.name).toBe('  PR Draft v0  ');
    expect(unchangedRow?.draftGraph).toEqual(incompleteGraph);

    // Atomic PATCH clears draftGraph to SQL NULL + updates metadata
    const clearPatchRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowAId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'Cleared Draft',
        description: null,
        draftGraph: null,
      });
    expect(clearPatchRes.status).toBe(200);
    expect(clearPatchRes.body).toMatchObject({
      id: workflowAId,
      name: 'Cleared Draft',
      description: null,
      draftGraph: null,
    });

    const nullCheckRows = await verifyClient.$queryRaw<Array<{ readonly isNull: boolean }>>(
      Prisma.sql`SELECT ("draftGraph" IS NULL) AS "isNull" FROM "Workflow" WHERE "id" = ${workflowAId}`,
    );
    expect(nullCheckRows[0]?.isNull).toBe(true);

    // Cross-tenant isolation: Workspace A actor cannot access Workspace B workflow via Workspace A route (404)
    const crossLookup = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowBId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(crossLookup.status).toBe(404);

    // Outsider cannot read/mutate Workspace A workflow (403)
    const outsiderRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowAId}`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsiderRead.status).toBe(403);

    // Owner/Member list workflows strictly within Workspace A with bounded cursor pagination
    const listWfRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows?limit=1`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(listWfRes.status).toBe(200);
    expect(listWfRes.body.items).toHaveLength(1);
    expect(listWfRes.body.items[0]?.id).toBe(workflowAId);
    expect(listWfRes.body.hasMore).toBe(false);

    const foreignWfCursor = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows?cursor=${workflowBId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(foreignWfCursor.status).toBe(400);
  });

  it('publishes valid drafts transactionally into immutable versions, enforces readiness/roles, and handles concurrent publish cleanly', async () => {
    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Publishable Workflow', draftGraph: null });
    expect(createRes.status).toBe(201);
    const workflowId = String(createRes.body.id);

    // Missing SQL NULL draft fails publish (400) with zero WorkflowVersion rows created
    const missingDraftPub = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(missingDraftPub.status).toBe(400);

    // Incomplete disconnected draft fails readiness validation (400)
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        draftGraph: {
          nodes: [
            { id: 'input-only', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
          ],
          edges: [],
        },
      });
    const invalidPub = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(invalidPub.status).toBe(400);
    expect(Array.isArray(invalidPub.body.issues)).toBe(true);
    expect(await verifyClient.workflowVersion.count({ where: { workflowId } })).toBe(0);

    // Save valid publish-ready draft v1 (multiplier = 3)
    const graphV1 = buildValidLinearGraph(3);
    const setV1Res = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ draftGraph: graphV1 });
    expect(setV1Res.status).toBe(200);

    // MEMBER and outsider publish rejected with 403
    const memberPubDenied = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(memberPubDenied.status).toBe(403);

    const outsiderPubDenied = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsiderPubDenied.status).toBe(403);
    expect(await verifyClient.workflowVersion.count({ where: { workflowId } })).toBe(0);

    // 5 concurrent publish requests create only ONE v1 without 500s
    const concurrentPubResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
          .set('Authorization', `Bearer ${adminToken}`),
      ),
    );
    expect(concurrentPubResponses.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(concurrentPubResponses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(concurrentPubResponses.filter((r) => r.status === 200)).toHaveLength(4);

    const v1Id = String(concurrentPubResponses[0]!.body.workflowVersionId);
    expect(concurrentPubResponses.every((r) => r.body.workflowVersionId === v1Id)).toBe(true);
    expect(concurrentPubResponses[0]!.body.versionNumber).toBe(1);

    // Update draft -> graphV2 (multiplier = 5) and verify v1 snapshot stays immutable
    const graphV2 = buildValidLinearGraph(5);
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ draftGraph: graphV2 });

    const pubV2Res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(pubV2Res.status).toBe(201);
    expect(pubV2Res.body.status).toBe('created');
    expect(pubV2Res.body.versionNumber).toBe(2);
    const v2Id = String(pubV2Res.body.workflowVersionId);

    // MEMBER reads immutable v1 and paginated version list
    const listVersionsRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/versions?limit=1`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(listVersionsRes.status).toBe(200);
    expect(listVersionsRes.body.items).toHaveLength(1);
    expect(listVersionsRes.body.hasMore).toBe(true);

    const getV1Res = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${workflowId}/versions/${v1Id}`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(getV1Res.status).toBe(200);
    expect(getV1Res.body.id).toBe(v1Id);
    expect(getV1Res.body.versionNumber).toBe(1);
    expect(getV1Res.body.definition).toEqual(graphV1);
    expect(v2Id).not.toBe(v1Id);
  });

  it('creates PENDING Execution + OutboxEvent atomically, enforces Idempotency-Key & concurrency/roles, and isolates history reads', async () => {
    // Setup Workflow A1 in Workspace A and publish it
    const wfARes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Exec Target A', draftGraph: buildValidLinearGraph(4) });
    expect(wfARes.status).toBe(201);
    const wfAId = String(wfARes.body.id);

    const pubA = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(pubA.status).toBe(201);
    const verAId = String(pubA.body.workflowVersionId);

    // Publish a second version v2 in Workspace A and a workflow/version in Workspace B
    await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ draftGraph: buildValidLinearGraph(7) });
    const pubA2 = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/publish`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const verA2Id = String(pubA2.body.workflowVersionId);

    const wfBRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceBId}/workflows`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .send({ name: 'Exec Target B', draftGraph: buildValidLinearGraph(2) });
    const wfBId = String(wfBRes.body.id);
    const pubB = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceBId}/workflows/${wfBId}/publish`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    const verBId = String(pubB.body.workflowVersionId);

    // Missing Idempotency-Key -> 400 with zero Execution/Outbox writes
    const noKeyRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ workflowVersionId: verAId, input: { repository: 'r', changedFiles: 2 } });
    expect(noKeyRes.status).toBe(400);

    // MEMBER cannot start execution (WORKSPACE_PERMISSION_MATRIX['execution:start'] -> OWNER | ADMIN)
    const memberExecDenied = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
      .set('Authorization', `Bearer ${memberToken}`)
      .set('Idempotency-Key', `member-denied-${runSuffix}`)
      .send({ workflowVersionId: verAId, input: { repository: 'r', changedFiles: 2 } });
    expect(memberExecDenied.status).toBe(403);

    // Cross-tenant version mismatch rejected cleanly
    const crossVersionRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `cross-ver-${runSuffix}`)
      .send({ workflowVersionId: verBId });
    expect(crossVersionRes.status).toBe(404);

    // 5 concurrent identical execution requests produce EXACTLY 1 Execution + 1 OutboxEvent
    const idemKey = `exec-conc-${runSuffix}`;
    const execPayload = {
      workflowVersionId: verAId,
      input: { repository: 'flowforge/api', changedFiles: 3 },
    };

    const concurrentExecs = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
          .set('Authorization', `Bearer ${adminToken}`)
          .set('Idempotency-Key', idemKey)
          .send(execPayload),
      ),
    );
    expect(concurrentExecs.every((r) => r.status === 202)).toBe(true);
    const createdOutcomes = concurrentExecs.filter((r) => r.body.idempotencyStatus === 'created');
    const reusedOutcomes = concurrentExecs.filter(
      (r) => r.body.idempotencyStatus === 'reused_existing',
    );
    expect(createdOutcomes).toHaveLength(1);
    expect(reusedOutcomes).toHaveLength(4);

    const executionId = String(concurrentExecs[0]!.body.execution.id);
    const outboxEventId = String(concurrentExecs[0]!.body.outboxEventId);
    expect(concurrentExecs.every((r) => r.body.execution.id === executionId)).toBe(true);
    expect(concurrentExecs.every((r) => r.body.outboxEventId === outboxEventId)).toBe(true);
    expect(concurrentExecs[0]!.body.execution.status).toBe('PENDING');

    // Verify PostgreSQL Execution + OutboxEvent rows directly (worker was NOT run synchronously)
    const dbExecRows = await verifyClient.execution.findMany({
      where: { workspaceId: workspaceAId, workflowId: wfAId },
    });
    expect(dbExecRows).toHaveLength(1);
    expect(dbExecRows[0]?.status).toBe('PENDING');
    expect(dbExecRows[0]?.startedAt).toBeNull();
    expect(dbExecRows[0]?.completedAt).toBeNull();

    const dbOutboxRows = await verifyClient.outboxEvent.findMany({
      where: { aggregateType: 'Execution', aggregateId: executionId },
    });
    expect(dbOutboxRows).toHaveLength(1);
    expect(dbOutboxRows[0]?.eventType).toBe(EXECUTION_REQUESTED_EVENT_TYPE);
    expect(dbOutboxRows[0]?.status).toBe('PENDING');

    // Replay same Idempotency-Key with DIFFERENT input -> 409 Conflict
    const diffInputConflict = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        workflowVersionId: verAId,
        input: { repository: 'flowforge/api', changedFiles: 99 },
      });
    expect(diffInputConflict.status).toBe(409);

    // Replay same Idempotency-Key with DIFFERENT version -> 409 Conflict
    const diffVersionConflict = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        workflowVersionId: verA2Id,
        input: { repository: 'flowforge/api', changedFiles: 3 },
      });
    expect(diffVersionConflict.status).toBe(409);

    // Same raw Idempotency-Key in Workspace B is isolated cleanly and preserves omitted input (SQL NULL)
    const wsBExecRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceBId}/workflows/${wfBId}/executions`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ workflowVersionId: verBId });
    expect(wsBExecRes.status).toBe(202);
    expect(wsBExecRes.body.idempotencyStatus).toBe('created');
    expect(wsBExecRes.body.execution.id).not.toBe(executionId);
    expect(wsBExecRes.body.execution.input).toBeNull();

    const omittedInputCheck = await verifyClient.$queryRaw<Array<{ readonly isDbNull: boolean }>>(
      Prisma.sql`SELECT ("input" IS NULL) AS "isDbNull" FROM "Execution" WHERE "id" = ${String(wsBExecRes.body.execution.id)}`,
    );
    expect(omittedInputCheck[0]?.isDbNull).toBe(true);

    // Distinct Idempotency-Key on the SAME workflow creates a second distinct PENDING Execution and preserves explicit input: null (JsonNull)
    const secondKey = `exec-json-null-${runSuffix}`;
    const secondExecRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', secondKey)
      .send({ workflowVersionId: verAId, input: null });
    expect(secondExecRes.status).toBe(202);
    expect(secondExecRes.body.idempotencyStatus).toBe('created');
    expect(secondExecRes.body.execution.id).not.toBe(executionId);
    expect(secondExecRes.body.execution.status).toBe('PENDING');
    expect(secondExecRes.body.execution.input).toBeNull();

    const explicitNullCheck = await verifyClient.$queryRaw<Array<{ readonly isJsonNull: boolean }>>(
      Prisma.sql`SELECT ("input" IS NOT NULL AND jsonb_typeof("input") = 'null') AS "isJsonNull" FROM "Execution" WHERE "id" = ${String(secondExecRes.body.execution.id)}`,
    );
    expect(explicitNullCheck[0]?.isJsonNull).toBe(true);
    expect(
      await verifyClient.execution.count({
        where: { workspaceId: workspaceAId, workflowId: wfAId },
      }),
    ).toBe(2);

    // Invalid pagination limit and identifier params rejected with 400
    const badLimitRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions?limit=0`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(badLimitRes.status).toBe(400);

    const badWorkspaceIdRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws%20bad')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(badWorkspaceIdRes.status).toBe(400);

    const mismatchWfQueryRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions?workflowId=${wfBId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(mismatchWfQueryRes.status).toBe(400);

    // Append ordered ExecutionEvent history via existing DB event log and verify MEMBER reads
    await verifyClient.executionEvent.createMany({
      data: [
        {
          executionId,
          type: 'EXECUTION_STARTED',
          sequence: 1,
          payload: {
            schemaVersion: 1,
            workerId: 'worker-test',
            fromStatus: 'PENDING',
            toStatus: 'RUNNING',
            workflowId: wfAId,
            workflowVersionId: verAId,
          },
        },
        {
          executionId,
          type: 'NODE_ATTEMPT_COMPLETED',
          sequence: 2,
          payload: {
            schemaVersion: 1,
            workerId: 'worker-test',
            nodeId: 'input-1',
            nodeType: 'INPUT',
            attempt: 1,
            fromStatus: 'RUNNING',
            toStatus: 'COMPLETED',
          },
        },
      ],
    });

    // MEMBER reads execution detail, execution list, workflow executions, and filtered events
    const getExecMember = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(getExecMember.status).toBe(200);
    expect(getExecMember.body).toMatchObject({
      id: executionId,
      workspaceId: workspaceAId,
      workflowId: wfAId,
      workflowVersionId: verAId,
      status: 'PENDING',
      triggerType: 'MANUAL',
    });

    const listWfExecs = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/workflows/${wfAId}/executions?status=PENDING`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(listWfExecs.status).toBe(200);
    expect(listWfExecs.body.items).toHaveLength(2);

    const listWsExecs = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions?workflowVersionId=${verAId}&limit=10`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(listWsExecs.status).toBe(200);
    expect(listWsExecs.body.items).toHaveLength(2);

    const eventsRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}/events?nodeId=input-1`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.body.items).toHaveLength(1);
    expect(eventsRes.body.items[0]?.sequence).toBe(2);

    // Cross-tenant isolation on execution and event-history reads
    const outsiderExecRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsiderExecRead.status).toBe(403);

    const outsiderEventsRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}/events`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsiderEventsRead.status).toBe(403);

    const wrongWorkspaceExecRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceBId}/executions/${executionId}`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(wrongWorkspaceExecRead.status).toBe(404);

    const wrongWorkspaceEventsRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceBId}/executions/${executionId}/events`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(wrongWorkspaceEventsRead.status).toBe(404);

    // Persisted NodeExecution checkpoints read cleanly by workspace MEMBER and stay isolated cross-tenant
    await verifyClient.nodeExecution.create({
      data: {
        executionId,
        nodeId: 'input-1',
        nodeType: 'INPUT',
        status: 'COMPLETED',
        attempt: 1,
        startedAt: new Date(),
        completedAt: new Date(),
      },
    });

    const nodesMemberRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}/nodes`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(nodesMemberRes.status).toBe(200);
    expect(nodesMemberRes.body.items).toHaveLength(1);
    expect(nodesMemberRes.body.items[0]).toMatchObject({
      executionId,
      nodeId: 'input-1',
      nodeType: 'INPUT',
      status: 'COMPLETED',
      attempt: 1,
    });
    expect(nodesMemberRes.body.items[0]).not.toHaveProperty('leaseToken');
    expect(nodesMemberRes.body.items[0]).not.toHaveProperty('leaseOwner');
    expect(nodesMemberRes.body.items[0]).not.toHaveProperty('leaseExpiresAt');
    expect(nodesMemberRes.body.items[0]).not.toHaveProperty('input');
    expect(nodesMemberRes.body.items[0]).not.toHaveProperty('output');
    expect(nodesMemberRes.body.items[0]).not.toHaveProperty('error');

    const unauthNodesRead = await request(app.getHttpServer()).get(
      `/api/v1/workspaces/${workspaceAId}/executions/${executionId}/nodes`,
    );
    expect(unauthNodesRead.status).toBe(401);

    const nodesLimitTooHighRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}/nodes?limit=101`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(nodesLimitTooHighRes.status).toBe(400);

    const outsiderNodesRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceAId}/executions/${executionId}/nodes`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(outsiderNodesRead.status).toBe(403);

    const wrongWorkspaceNodesRead = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceBId}/executions/${executionId}/nodes`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(wrongWorkspaceNodesRead.status).toBe(404);
  });
});
