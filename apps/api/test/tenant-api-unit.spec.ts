import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { BadRequestException, type INestApplication } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AccessDeniedError,
  AuthRepository,
  ConflictError,
  ExecutionEventRepository,
  ExecutionRepository,
  ExecutionStatus,
  NodeExecutionRepository,
  ResourceNotFoundError,
  WorkflowDraftMissingError,
  WorkflowPublicationRepository,
  WorkflowPublishValidationError,
  WorkflowRepository,
  WorkspaceRepository,
  WorkspaceRole,
} from '@flowforge/database';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApiApp } from '../src/app.bootstrap.js';
import { AuthTokenService } from '../src/auth/auth-token.service.js';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard.js';
import { ApiConfigService, loadAndValidateApiConfig } from '../src/config/api-config.js';
import {
  ExecutionsController,
  extractAndValidateIdempotencyKey,
} from '../src/executions/executions.controller.js';
import { ExecutionsService } from '../src/executions/executions.service.js';
import { WorkflowsController } from '../src/workflows/workflows.controller.js';
import { WorkflowsService } from '../src/workflows/workflows.service.js';
import { WorkspacesController } from '../src/workspaces/workspaces.controller.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';

const TEST_SECRET = 'UnitTenantTestSecret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ';

describe('Phase 3B-B Tenant Backend API Offline Unit Suite', () => {
  const actorUserId = randomUUID();
  const spoofedUserId = randomUUID();
  const workspaceId = randomUUID();
  const workflowId = randomUUID();
  const versionId = randomUUID();
  const executionId = randomUUID();
  const outboxEventId = randomUUID();
  const now = new Date('2026-12-12T12:00:00.000Z');

  const cfg = loadAndValidateApiConfig({
    NODE_ENV: 'test',
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:unit_only@127.0.0.1:5432/flowforge_test?schema=public',
    AUTH_JWT_SECRET: TEST_SECRET,
    AUTH_JWT_ISSUER: 'flowforge-api-unit',
    AUTH_JWT_AUDIENCE: 'flowforge-clients-unit',
    AUTH_ACCESS_TOKEN_TTL_SECONDS: '900',
    AUTH_REFRESH_SESSION_TTL_SECONDS: '604800',
    AUTH_TRUSTED_ORIGINS: 'http://localhost:3000',
    AUTH_COOKIE_SECURE: 'false',
  });

  const authRepoMock = {
    findUserById: vi.fn(),
  };
  const workspaceRepoMock = {
    createWorkspace: vi.fn(),
    listWorkspacesForUser: vi.fn(),
    getAccessibleWorkspace: vi.fn(),
  };
  const workflowRepoMock = {
    createWorkflowDraft: vi.fn(),
    listWorkflows: vi.fn(),
    getWorkflowById: vi.fn(),
    updateWorkflowDraft: vi.fn(),
  };
  const publicationRepoMock = {
    publishWorkflow: vi.fn(),
    listPublishedVersions: vi.fn(),
    getPublishedVersion: vi.fn(),
  };
  const executionRepoMock = {
    createExecutionRequest: vi.fn(),
    listExecutions: vi.fn(),
    getExecutionById: vi.fn(),
  };
  const executionEventRepoMock = {
    listExecutionEvents: vi.fn(),
  };
  const nodeExecutionRepoMock = {
    listNodeExecutionCheckpoints: vi.fn(),
  };

  let app: INestApplication;
  let validAccessToken: string;

  beforeAll(async () => {
    const configService = new ApiConfigService(cfg);

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: TEST_SECRET })],
      controllers: [WorkspacesController, WorkflowsController, ExecutionsController],
      providers: [
        { provide: ApiConfigService, useValue: configService },
        { provide: AuthRepository, useValue: authRepoMock as unknown as AuthRepository },
        {
          provide: WorkspaceRepository,
          useValue: workspaceRepoMock as unknown as WorkspaceRepository,
        },
        {
          provide: WorkflowRepository,
          useValue: workflowRepoMock as unknown as WorkflowRepository,
        },
        {
          provide: WorkflowPublicationRepository,
          useValue: publicationRepoMock as unknown as WorkflowPublicationRepository,
        },
        {
          provide: ExecutionRepository,
          useValue: executionRepoMock as unknown as ExecutionRepository,
        },
        {
          provide: ExecutionEventRepository,
          useValue: executionEventRepoMock as unknown as ExecutionEventRepository,
        },
        {
          provide: NodeExecutionRepository,
          useValue: nodeExecutionRepoMock as unknown as NodeExecutionRepository,
        },
        AuthTokenService,
        JwtAuthGuard,
        WorkspacesService,
        WorkflowsService,
        ExecutionsService,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApiApp(app, cfg);
    await app.init();

    const tokenService = moduleRef.get(AuthTokenService);
    const issued = await tokenService.issueAccessToken(actorUserId);
    validAccessToken = issued.accessToken;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    authRepoMock.findUserById.mockImplementation(async (userId: string) =>
      userId === actorUserId
        ? {
            id: actorUserId,
            email: 'owner@example.com',
            name: 'Owner',
            createdAt: now,
          }
        : null,
    );
  });

  it('rejects unauthenticated callers with HTTP 401 across all Phase 3B-B endpoints without touching domain repositories', async () => {
    const endpoints: Array<() => Promise<request.Response>> = [
      () =>
        request(app.getHttpServer()).post('/api/v1/workspaces').send({ name: 'A', slug: 'aaa' }),
      () => request(app.getHttpServer()).get('/api/v1/workspaces'),
      () => request(app.getHttpServer()).get(`/api/v1/workspaces/${workspaceId}`),
      () =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceId}/workflows`)
          .send({ name: 'WF' }),
      () => request(app.getHttpServer()).get(`/api/v1/workspaces/${workspaceId}/workflows`),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`,
        ),
      () =>
        request(app.getHttpServer())
          .patch(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`)
          .send({ name: 'Updated' }),
      () =>
        request(app.getHttpServer()).post(
          `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`,
        ),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/versions`,
        ),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/versions/${versionId}`,
        ),
      () =>
        request(app.getHttpServer())
          .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions`)
          .set('Idempotency-Key', 'k1')
          .send({ workflowVersionId: versionId }),
      () => request(app.getHttpServer()).get(`/api/v1/workspaces/${workspaceId}/executions`),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions`,
        ),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/executions/${executionId}`,
        ),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/executions/${executionId}/events`,
        ),
      () =>
        request(app.getHttpServer()).get(
          `/api/v1/workspaces/${workspaceId}/executions/${executionId}/nodes`,
        ),
    ];

    for (const invoke of endpoints) {
      const res = await invoke();
      expect(res.status).toBe(401);
    }

    expect(workspaceRepoMock.createWorkspace).not.toHaveBeenCalled();
    expect(workflowRepoMock.createWorkflowDraft).not.toHaveBeenCalled();
    expect(publicationRepoMock.publishWorkflow).not.toHaveBeenCalled();
    expect(executionRepoMock.createExecutionRequest).not.toHaveBeenCalled();
  });

  it('rejects malformed route params, invalid pagination queries, empty PATCH bodies, spoofed actor fields, and bad Idempotency-Key headers before repository calls', async () => {
    const badSlugRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${validAccessToken}`)
      .send({ name: 'Platform', slug: 'Invalid_Slug' });
    expect(badSlugRes.status).toBe(400);

    const spoofRoleRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${validAccessToken}`)
      .send({ name: 'Platform', slug: 'platform-team', actorUserId: spoofedUserId });
    expect(spoofRoleRes.status).toBe(400);

    const badLimitRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces?limit=0')
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(badLimitRes.status).toBe(400);

    const unknownQueryKeyRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces?unexpectedParam=1')
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(unknownQueryKeyRes.status).toBe(400);

    const badParamRes = await request(app.getHttpServer())
      .get('/api/v1/workspaces/ws%20with%20space')
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(badParamRes.status).toBe(400);

    const emptyPatchRes = await request(app.getHttpServer())
      .patch(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${validAccessToken}`)
      .send({});
    expect(emptyPatchRes.status).toBe(400);

    const missingKeyRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${validAccessToken}`)
      .send({ workflowVersionId: versionId });
    expect(missingKeyRes.status).toBe(400);
    expect(missingKeyRes.body.message).toContain('Idempotency-Key');

    const badKeyRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${validAccessToken}`)
      .set('Idempotency-Key', 'has invalid spaces')
      .send({ workflowVersionId: versionId });
    expect(badKeyRes.status).toBe(400);

    expect(() => extractAndValidateIdempotencyKey(['key-a', 'key-b'])).toThrow(BadRequestException);

    const malformedJsonRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${validAccessToken}`)
      .set('Content-Type', 'application/json')
      .send('{"name": "broken');
    expect(malformedJsonRes.status).toBe(400);
    expect(malformedJsonRes.body).toMatchObject({
      statusCode: 400,
      error: 'Bad Request',
    });
    expect(typeof malformedJsonRes.body.message).toBe('string');

    expect(workspaceRepoMock.createWorkspace).not.toHaveBeenCalled();
    expect(workflowRepoMock.updateWorkflowDraft).not.toHaveBeenCalled();
    expect(executionRepoMock.createExecutionRequest).not.toHaveBeenCalled();
  });

  it('derives actor exclusively from verified JWT, preserves omitted vs null execution input, and sets publish HTTP codes accurately', async () => {
    workspaceRepoMock.createWorkspace.mockResolvedValueOnce({
      id: workspaceId,
      name: 'Platform Org',
      slug: 'platform-org',
      role: WorkspaceRole.OWNER,
      createdAt: now,
      updatedAt: now,
    });

    const createWsRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${validAccessToken}`)
      .set('x-user-id', spoofedUserId)
      .send({ name: '  Platform Org  ', slug: 'platform-org' });
    expect(createWsRes.status).toBe(201);
    expect(workspaceRepoMock.createWorkspace).toHaveBeenCalledWith(
      { actorUserId },
      { name: 'Platform Org', slug: 'platform-org' },
    );

    publicationRepoMock.publishWorkflow
      .mockResolvedValueOnce({
        status: 'created',
        workflowId,
        workflowVersionId: versionId,
        versionNumber: 1,
        definition: { nodes: [], edges: [] },
        advisories: [],
        topologicalNodeIds: ['input-1'],
        createdAt: now,
      })
      .mockResolvedValueOnce({
        status: 'reused_latest',
        workflowId,
        workflowVersionId: versionId,
        versionNumber: 1,
        definition: { nodes: [], edges: [] },
        advisories: [
          {
            code: 'NODE_OUTPUT_REFERENCE_NOT_ON_ALL_INPUT_PATHS',
            path: ['nodes', 2, 'config'],
            message: 'Advisory note.',
          },
        ],
        topologicalNodeIds: ['input-1'],
        createdAt: now,
      });

    const pubCreatedRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(pubCreatedRes.status).toBe(201);
    expect(pubCreatedRes.body.status).toBe('created');

    const pubReusedRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(pubReusedRes.status).toBe(200);
    expect(pubReusedRes.body.status).toBe('reused_latest');
    expect(pubReusedRes.body.advisories).toHaveLength(1);

    executionRepoMock.createExecutionRequest
      .mockResolvedValueOnce({
        status: 'created',
        outboxEventId,
        execution: {
          id: executionId,
          workspaceId,
          workflowId,
          workflowVersionId: versionId,
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          input: null,
          output: null,
          error: null,
          startedAt: null,
          completedAt: null,
          createdAt: now,
        },
      })
      .mockResolvedValueOnce({
        status: 'created',
        outboxEventId,
        execution: {
          id: executionId,
          workspaceId,
          workflowId,
          workflowVersionId: versionId,
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          input: null,
          output: null,
          error: null,
          startedAt: null,
          completedAt: null,
          createdAt: now,
        },
      });

    // Omitted input must omit input key so DbNull is persisted rather than JsonNull
    const omittedInputRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${validAccessToken}`)
      .set('Idempotency-Key', 'exec-omit')
      .send({ workflowVersionId: versionId });
    expect(omittedInputRes.status).toBe(202);
    expect(omittedInputRes.body.idempotencyStatus).toBe('created');
    expect(omittedInputRes.body.execution.status).toBe('PENDING');

    const firstCallInput = executionRepoMock.createExecutionRequest.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect('input' in firstCallInput).toBe(false);

    // Explicit input: null must forward input: null
    const explicitNullInputRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions`)
      .set('Authorization', `Bearer ${validAccessToken}`)
      .set('Idempotency-Key', 'exec-null')
      .send({ workflowVersionId: versionId, input: null });
    expect(explicitNullInputRes.status).toBe(202);

    const secondCallInput = executionRepoMock.createExecutionRequest.mock.calls[1]?.[1] as Record<
      string,
      unknown
    >;
    expect('input' in secondCallInput).toBe(true);
    expect(secondCallInput['input']).toBeNull();
  });

  it('maps repository domain exceptions cleanly and suppresses internal SQL/database details on 500', async () => {
    workspaceRepoMock.createWorkspace.mockRejectedValueOnce(
      new ConflictError('A workspace with this slug already exists.'),
    );
    const conflictRes = await request(app.getHttpServer())
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${validAccessToken}`)
      .send({ name: 'Platform', slug: 'platform' });
    expect(conflictRes.status).toBe(409);

    workspaceRepoMock.getAccessibleWorkspace.mockRejectedValueOnce(
      new AccessDeniedError('Workspace access denied.'),
    );
    const forbiddenRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceId}`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(forbiddenRes.status).toBe(403);

    workflowRepoMock.getWorkflowById.mockRejectedValueOnce(
      new ResourceNotFoundError('Workflow was not found.'),
    );
    const notFoundRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(notFoundRes.status).toBe(404);

    publicationRepoMock.publishWorkflow.mockRejectedValueOnce(
      new WorkflowDraftMissingError('Cannot publish workflow with empty or missing draftGraph.'),
    );
    const missingDraftRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(missingDraftRes.status).toBe(400);

    publicationRepoMock.publishWorkflow.mockRejectedValueOnce(
      new WorkflowPublishValidationError('Workflow draft failed readiness checks.', [
        {
          stage: 'entry_exit',
          code: 'INPUT_HAS_INCOMING_EDGE',
          path: ['edges', 0],
          message: 'INPUT nodes cannot accept incoming edges.',
        },
      ]),
    );
    const readinessRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(readinessRes.status).toBe(400);
    expect(readinessRes.body.issues).toHaveLength(1);

    workflowRepoMock.getWorkflowById.mockResolvedValueOnce({
      id: workflowId,
      workspaceId,
      name: 'WF',
      description: null,
      createdById: actorUserId,
      createdAt: now,
      updatedAt: now,
      draftGraph: null,
    });
    const mismatchedFilterRes = await request(app.getHttpServer())
      .get(
        `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/executions?workflowId=${randomUUID()}`,
      )
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(mismatchedFilterRes.status).toBe(400);

    // Unexpected DB / SQL / connection-string error must never leak internals
    executionRepoMock.getExecutionById.mockRejectedValueOnce(
      new Error('SELECT * FROM "Execution" failed on postgresql://postgres:secret_pw@db:5432/prod'),
    );
    const internalRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceId}/executions/${executionId}`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(internalRes.status).toBe(500);
    expect(internalRes.body).toEqual({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'An unexpected internal error occurred.',
    });
    const serializedBody = JSON.stringify(internalRes.body);
    expect(serializedBody).not.toContain('secret_pw');
    expect(serializedBody).not.toContain('SELECT');
    expect(serializedBody).not.toContain('postgresql://');

    nodeExecutionRepoMock.listNodeExecutionCheckpoints.mockResolvedValueOnce({
      items: [
        {
          id: randomUUID(),
          executionId,
          nodeId: 'input-1',
          nodeType: 'INPUT',
          status: 'COMPLETED',
          attempt: 1,
          startedAt: now,
          completedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    const nodesRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${workspaceId}/executions/${executionId}/nodes?status=COMPLETED`)
      .set('Authorization', `Bearer ${validAccessToken}`);
    expect(nodesRes.status).toBe(200);
    expect(nodesRes.body.items).toHaveLength(1);
    expect(nodesRes.body.items[0]).toMatchObject({
      executionId,
      nodeId: 'input-1',
      nodeType: 'INPUT',
      status: 'COMPLETED',
      attempt: 1,
    });
    expect(nodeExecutionRepoMock.listNodeExecutionCheckpoints).toHaveBeenCalledWith(
      { actorUserId, workspaceId },
      executionId,
      { status: 'COMPLETED' },
    );
  });
});
