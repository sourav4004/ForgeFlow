import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import { validateWorkflowPublishReadiness } from '@flowforge/workflow-core';
import {
  AccessDeniedError,
  areCanonicalDefinitionsEqual,
  assertTestDatabaseUrl,
  createPrismaClient,
  getTestDatabaseUrl,
  MAX_PAGE_LIMIT,
  ResourceNotFoundError,
  ValidationFailedError,
  verifyLiveTestDatabaseIdentity,
  WorkflowDraftMissingError,
  WorkflowPublicationRepository,
  WorkflowPublishValidationError,
  WorkflowRepository,
  WorkspaceRole,
  type PrismaClient,
} from '../../src/index.js';

function createValidGraph(outputValue: string): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [{ name: 'topic', type: 'string', required: true }],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 300, y: 0 },
        config: {
          payloadMapping: {
            summary: { type: 'literal', value: outputValue },
          },
        },
      },
    ],
    edges: [{ id: 'edge-1', source: 'input-1', target: 'output-1' }],
  };
}

function createGraphWithBranchAdvisory(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [{ name: 'enabled', type: 'boolean', required: true }],
        },
      },
      {
        id: 'cond-1',
        type: 'CONDITION',
        position: { x: 150, y: 0 },
        config: {
          operator: 'equals',
          left: { type: 'reference', reference: { source: 'input', field: 'enabled', path: [] } },
          right: { type: 'literal', value: true },
        },
      },
      {
        id: 'true-branch',
        type: 'TRANSFORM',
        position: { x: 300, y: -60 },
        config: {
          rules: [
            {
              operation: 'json_set',
              targetKey: 'label',
              value: { type: 'literal', value: 'yes' },
            },
          ],
        },
      },
      {
        id: 'false-branch',
        type: 'TRANSFORM',
        position: { x: 300, y: 60 },
        config: {
          rules: [
            {
              operation: 'json_set',
              targetKey: 'label',
              value: { type: 'literal', value: 'no' },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 500, y: 0 },
        config: {
          payloadMapping: {
            conditionalLabel: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'true-branch', path: ['label'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'cond-1' },
      { id: 'e2', source: 'cond-1', target: 'true-branch', conditionOutcome: 'TRUE' },
      { id: 'e3', source: 'cond-1', target: 'false-branch', conditionOutcome: 'FALSE' },
      { id: 'e4', source: 'true-branch', target: 'output-1' },
      { id: 'e5', source: 'false-branch', target: 'output-1' },
    ],
  };
}

describe('@flowforge/database - Workflow Publication & Concurrency Live Integration Tests', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();

  let userOwnerAId: string;
  let userAdminAId: string;
  let userMemberAId: string;
  let userOwnerBId: string;
  let userUnrelatedId: string;

  let workspaceAId: string;
  let workspaceBId: string;

  let workflowBId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    client = createPrismaClient({
      connectionString: connectionUrl,
      log: ['error', 'warn'],
    });
    await client.$connect();
    await verifyLiveTestDatabaseIdentity(client);

    workflowRepo = new WorkflowRepository(client);
    pubRepo = new WorkflowPublicationRepository(client);

    const ownerA = await client.user.create({
      data: { email: `pub-owner-a-${runSuffix}@test.flowforge.internal`, name: 'Pub Owner A' },
    });
    createdUserIds.add(ownerA.id);
    userOwnerAId = ownerA.id;

    const adminA = await client.user.create({
      data: { email: `pub-admin-a-${runSuffix}@test.flowforge.internal`, name: 'Pub Admin A' },
    });
    createdUserIds.add(adminA.id);
    userAdminAId = adminA.id;

    const memberA = await client.user.create({
      data: { email: `pub-member-a-${runSuffix}@test.flowforge.internal`, name: 'Pub Member A' },
    });
    createdUserIds.add(memberA.id);
    userMemberAId = memberA.id;

    const ownerB = await client.user.create({
      data: { email: `pub-owner-b-${runSuffix}@test.flowforge.internal`, name: 'Pub Owner B' },
    });
    createdUserIds.add(ownerB.id);
    userOwnerBId = ownerB.id;

    const unrelated = await client.user.create({
      data: { email: `pub-unrelated-${runSuffix}@test.flowforge.internal`, name: 'Pub Unrelated' },
    });
    createdUserIds.add(unrelated.id);
    userUnrelatedId = unrelated.id;

    const wsA = await client.workspace.create({
      data: { name: `Pub WS A ${runSuffix}`, slug: `pub-ws-a-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsA.id);
    workspaceAId = wsA.id;

    const wsB = await client.workspace.create({
      data: { name: `Pub WS B ${runSuffix}`, slug: `pub-ws-b-${runSuffix}` },
    });
    createdWorkspaceIds.add(wsB.id);
    workspaceBId = wsB.id;

    await client.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: userOwnerAId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceAId, userId: userAdminAId, role: WorkspaceRole.ADMIN },
        { workspaceId: workspaceAId, userId: userMemberAId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceBId, userId: userOwnerBId, role: WorkspaceRole.OWNER },
      ],
    });

    const wfB = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerBId, workspaceId: workspaceBId },
      { name: `Workflow B ${runSuffix}`, draftGraph: createValidGraph('secret-b') },
    );
    createdWorkflowIds.add(wfB.id);
    workflowBId = wfB.id;
  });

  afterAll(async () => {
    try {
      await Promise.all(extraClients.map((c) => c.$disconnect().catch(() => undefined)));

      if (createdWorkflowIds.size > 0) {
        const wfIds = Array.from(createdWorkflowIds);
        await client.workflowVersion.deleteMany({
          where: { workflowId: { in: wfIds } },
        });
        await client.workflow.deleteMany({
          where: { id: { in: wfIds } },
        });
      }

      if (createdWorkspaceIds.size > 0) {
        const wsIds = Array.from(createdWorkspaceIds);
        await client.workspaceMember.deleteMany({
          where: { workspaceId: { in: wsIds } },
        });
        await client.workspace.deleteMany({
          where: { id: { in: wsIds } },
        });
      }

      if (createdUserIds.size > 0) {
        await client.user.deleteMany({
          where: { id: { in: Array.from(createdUserIds) } },
        });
      }
    } finally {
      if (client) {
        await client.$disconnect();
      }
    }
  });

  describe('Publication Authorization & Tenant Isolation', () => {
    it('allows OWNER and ADMIN to publish while denying MEMBER and non-members', async () => {
      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Auth Pub WF ${runSuffix}`, draftGraph: createValidGraph('v1') },
      );
      createdWorkflowIds.add(wf.id);

      // MEMBER denied
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userMemberAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(AccessDeniedError);

      // Unrelated user denied
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userUnrelatedId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(AccessDeniedError);

      // Zero versions created by rejected attempts
      expect(await client.workflowVersion.count({ where: { workflowId: wf.id } })).toBe(0);

      // OWNER publishes v1
      const ownerPub = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(ownerPub.status).toBe('created');
      expect(ownerPub.versionNumber).toBe(1);

      // ADMIN updates draft and publishes v2
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userAdminAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: createValidGraph('v2-by-admin') },
      );
      const adminPub = await pubRepo.publishWorkflow(
        { actorUserId: userAdminAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(adminPub.status).toBe('created');
      expect(adminPub.versionNumber).toBe(2);
    });

    it('rejects cross-tenant and unknown workflow publication without leaking existence', async () => {
      const unknownWfId = '00000000-0000-4000-8000-000000000888';

      // Attempting to publish Workspace B workflow with Workspace B scope -> AccessDeniedError
      await expect(
        pubRepo.publishWorkflow(
          { actorUserId: userOwnerAId, workspaceId: workspaceBId },
          workflowBId,
        ),
      ).rejects.toThrow(AccessDeniedError);

      // Attempting to publish Workspace B workflow with Workspace A scope -> ResourceNotFoundError
      let crossTenantErr: Error | undefined;
      let unknownErr: Error | undefined;

      try {
        await pubRepo.publishWorkflow(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          workflowBId,
        );
      } catch (err) {
        crossTenantErr = err as Error;
      }

      try {
        await pubRepo.publishWorkflow(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          unknownWfId,
        );
      } catch (err) {
        unknownErr = err as Error;
      }

      expect(crossTenantErr).toBeInstanceOf(ResourceNotFoundError);
      expect(unknownErr).toBeInstanceOf(ResourceNotFoundError);
      expect(unknownErr?.message).toBe(crossTenantErr?.message);
      expect(await client.workflowVersion.count({ where: { workflowId: workflowBId } })).toBe(0);
    });
  });

  describe('Phase 2B Publish-Readiness Gating & Advisory Semantics', () => {
    it('rejects SQL NULL drafts, empty graphs, missing nodes, cycles, dangling refs, and incomplete configs without creating versions', async () => {
      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Validation Pub WF ${runSuffix}`, draftGraph: null },
      );
      createdWorkflowIds.add(wf.id);

      // 1. SQL NULL draft
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(WorkflowDraftMissingError);

      // 2. Empty graph
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: { nodes: [], edges: [] } },
      );
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(WorkflowPublishValidationError);

      // 3. Missing OUTPUT node
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        {
          draftGraph: {
            nodes: [
              { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
            ],
            edges: [],
          },
        },
      );
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(WorkflowPublishValidationError);

      // 4. Cyclic graph
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        {
          draftGraph: {
            nodes: [
              { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
              { id: 't-1', type: 'TRANSFORM', position: { x: 100, y: 0 }, config: {} },
              {
                id: 'out-1',
                type: 'OUTPUT',
                position: { x: 200, y: 0 },
                config: { payloadMapping: { r: { type: 'literal', value: 1 } } },
              },
            ],
            edges: [
              { id: 'e1', source: 'in-1', target: 't-1' },
              { id: 'e2', source: 't-1', target: 't-1' },
              { id: 'e3', source: 't-1', target: 'out-1' },
            ],
          },
        },
      );
      try {
        await pubRepo.publishWorkflow(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          wf.id,
        );
        expect.unreachable('Expected cyclic graph rejection');
      } catch (err) {
        expect(err).toBeInstanceOf(WorkflowPublishValidationError);
        const pubErr = err as WorkflowPublishValidationError;
        expect(pubErr.blockingIssues.some((i) => i.code === 'CYCLE_DETECTED')).toBe(true);
      }

      // 5. Incomplete node config
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        {
          draftGraph: {
            nodes: [
              { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: {} },
              { id: 'out-1', type: 'OUTPUT', position: { x: 100, y: 0 }, config: {} },
            ],
            edges: [{ id: 'e1', source: 'in-1', target: 'out-1' }],
          },
        },
      );
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(WorkflowPublishValidationError);

      // 6. Dangling input reference
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        {
          draftGraph: {
            nodes: [
              { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
              {
                id: 'out-1',
                type: 'OUTPUT',
                position: { x: 100, y: 0 },
                config: {
                  payloadMapping: {
                    missing: {
                      type: 'reference',
                      reference: { source: 'input', field: 'undeclared', path: [] },
                    },
                  },
                },
              },
            ],
            edges: [{ id: 'e1', source: 'in-1', target: 'out-1' }],
          },
        },
      );
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(WorkflowPublishValidationError);

      expect(await client.workflowVersion.count({ where: { workflowId: wf.id } })).toBe(0);
    });

    it('permits publishing graphs with non-blocking advisories and preserves diagnostics', async () => {
      const advisoryGraph = createGraphWithBranchAdvisory();
      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Advisory Pub WF ${runSuffix}`, draftGraph: advisoryGraph },
      );
      createdWorkflowIds.add(wf.id);

      const res = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(res.status).toBe('created');
      expect(res.versionNumber).toBe(1);
      expect(res.advisories.length).toBeGreaterThan(0);
      expect(res.advisories[0]?.code).toBe('NODE_OUTPUT_REFERENCE_NOT_ON_ALL_INPUT_PATHS');
      expect(res.topologicalNodeIds).toHaveLength(5);
    });
  });

  describe('Version Numbering, Duplicate Suppression & Snapshot Immutability', () => {
    it('allocates sequential versions, suppresses duplicate latest publishes, and preserves historical immutability', async () => {
      const g1 = createValidGraph('snapshot-v1');
      const g2 = createValidGraph('snapshot-v2');

      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Version Lifecycle WF ${runSuffix}`, draftGraph: g1 },
      );
      createdWorkflowIds.add(wf.id);

      // Independent workflow B starts its own sequence at version 1
      const pubB = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerBId, workspaceId: workspaceBId },
        workflowBId,
      );
      expect(pubB.versionNumber).toBe(1);

      // Publish v1
      const pub1 = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(pub1.status).toBe('created');
      expect(pub1.versionNumber).toBe(1);
      expect(areCanonicalDefinitionsEqual(pub1.definition, g1)).toBe(true);

      // Re-publishing unchanged draft (even after saving identical graph with reordered keys) reuses latest
      const reorderedG1 = {
        edges: g1.edges,
        nodes: g1.nodes,
      };
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: reorderedG1 },
      );
      const dupPub = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(dupPub.status).toBe('reused_latest');
      expect(dupPub.workflowVersionId).toBe(pub1.workflowVersionId);
      expect(dupPub.versionNumber).toBe(1);

      // Edit draft to g2 and publish v2
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: g2 },
      );
      const pub2 = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(pub2.status).toBe('created');
      expect(pub2.versionNumber).toBe(2);

      // Version 1 snapshot must remain unchanged after draft update and v2 creation
      const storedV1 = await pubRepo.getPublishedVersion(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        wf.id,
        pub1.workflowVersionId,
      );
      expect(areCanonicalDefinitionsEqual(storedV1.definition, g1)).toBe(true);

      // Publishing a reverted draft equal to v1 (while latest is v2) creates v3
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: g1 },
      );
      const pub3 = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(pub3.status).toBe('created');
      expect(pub3.versionNumber).toBe(3);

      // Failed publication after invalid edit must leave v1..v3 untouched
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: { nodes: [], edges: [] } },
      );
      await expect(
        pubRepo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
      ).rejects.toThrow(WorkflowPublishValidationError);
      expect(await client.workflowVersion.count({ where: { workflowId: wf.id } })).toBe(3);

      // Verify zero Execution or OutboxEvent rows written
      expect(await client.execution.count({ where: { workflowId: wf.id } })).toBe(0);
      expect(await client.outboxEvent.count({ where: { aggregateId: wf.id } })).toBe(0);
    });

    it('enforces database unique constraint [workflowId, versionNumber] against duplicate versions', async () => {
      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Unique Version WF ${runSuffix}`, draftGraph: createValidGraph('uniq') },
      );
      createdWorkflowIds.add(wf.id);

      await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );

      await expect(
        client.workflowVersion.create({
          data: {
            workflowId: wf.id,
            versionNumber: 1,
            definition: createValidGraph('conflict'),
          },
        }),
      ).rejects.toThrow();
    });
  });

  describe('Concurrency & Race Safety Under Live PostgreSQL 17', () => {
    it('serializes 5 concurrent identical publish calls via independent Prisma clients without duplicate versions', async () => {
      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Concurrent Identical ${runSuffix}`, draftGraph: createValidGraph('concurrent') },
      );
      createdWorkflowIds.add(wf.id);

      const clients = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new WorkflowPublicationRepository(c);
        }),
      );

      const results = await Promise.all(
        clients.map((repo) =>
          repo.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wf.id),
        ),
      );

      const createdResults = results.filter((r) => r.status === 'created');
      const reusedResults = results.filter((r) => r.status === 'reused_latest');

      expect(createdResults).toHaveLength(1);
      expect(reusedResults).toHaveLength(4);
      expect(new Set(results.map((r) => r.workflowVersionId)).size).toBe(1);
      expect(results.every((r) => r.versionNumber === 1)).toBe(true);
      expect(await client.workflowVersion.count({ where: { workflowId: wf.id } })).toBe(1);
    });

    it('allows concurrent independent workflows to publish independently and isolates failures', async () => {
      const wfValid = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          name: `Concurrent Independent Valid ${runSuffix}`,
          draftGraph: createValidGraph('indep'),
        },
      );
      const wfInvalid = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          name: `Concurrent Independent Invalid ${runSuffix}`,
          draftGraph: { nodes: [], edges: [] },
        },
      );
      createdWorkflowIds.add(wfValid.id);
      createdWorkflowIds.add(wfInvalid.id);

      const c1 = createPrismaClient({ connectionString: connectionUrl });
      const c2 = createPrismaClient({ connectionString: connectionUrl });
      await Promise.all([c1.$connect(), c2.$connect()]);
      extraClients.push(c1, c2);

      const repo1 = new WorkflowPublicationRepository(c1);
      const repo2 = new WorkflowPublicationRepository(c2);

      const [resValid, resInvalid] = await Promise.allSettled([
        repo1.publishWorkflow({ actorUserId: userOwnerAId, workspaceId: workspaceAId }, wfValid.id),
        repo2.publishWorkflow(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          wfInvalid.id,
        ),
      ]);

      expect(resValid.status).toBe('fulfilled');
      if (resValid.status === 'fulfilled') {
        expect(resValid.value.versionNumber).toBe(1);
      }

      expect(resInvalid.status).toBe('rejected');
      if (resInvalid.status === 'rejected') {
        expect(resInvalid.reason).toBeInstanceOf(WorkflowPublishValidationError);
      }
      expect(await client.workflowVersion.count({ where: { workflowId: wfInvalid.id } })).toBe(0);
    });

    it('prevents draft-update/publication race from persisting an unvalidated or torn snapshot', async () => {
      const gInitial = createValidGraph('initial-state');
      const gUpdated = createValidGraph('updated-state');

      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Race Draft vs Publish ${runSuffix}`, draftGraph: gInitial },
      );
      createdWorkflowIds.add(wf.id);

      const cPub = createPrismaClient({ connectionString: connectionUrl });
      const cDraft = createPrismaClient({ connectionString: connectionUrl });
      await Promise.all([cPub.$connect(), cDraft.$connect()]);
      extraClients.push(cPub, cDraft);

      const pubClientRepo = new WorkflowPublicationRepository(cPub);
      const draftClientRepo = new WorkflowRepository(cDraft);

      const [pubResult] = await Promise.all([
        pubClientRepo.publishWorkflow(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          wf.id,
        ),
        draftClientRepo.updateWorkflowDraftGraph(
          { actorUserId: userAdminAId, workspaceId: workspaceAId },
          wf.id,
          { draftGraph: gUpdated },
        ),
      ]);

      // Published version MUST be canonically identical to either committed gInitial or gUpdated
      const matchesInitial = areCanonicalDefinitionsEqual(pubResult.definition, gInitial);
      const matchesUpdated = areCanonicalDefinitionsEqual(pubResult.definition, gUpdated);
      expect(matchesInitial || matchesUpdated).toBe(true);

      // And persisted snapshot MUST pass real Phase 2B publish-readiness validator
      const readinessCheck = validateWorkflowPublishReadiness(pubResult.definition);
      expect(readinessCheck.status).toBe('checks_passed');
    });
  });

  describe('Published Version Reads, Pagination & Transaction Rollback', () => {
    it('paginates published versions cleanly, blocks cross-tenant reads/cursors, and rolls back failed transactions', async () => {
      const wf = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { name: `Read Paginate WF ${runSuffix}`, draftGraph: createValidGraph('r1') },
      );
      createdWorkflowIds.add(wf.id);

      // Unpublished workflow returns null for getLatestPublishedVersion
      expect(
        await pubRepo.getLatestPublishedVersion(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          wf.id,
        ),
      ).toBeNull();

      const p1 = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: createValidGraph('r2') },
      );
      const p2 = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );
      await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
        { draftGraph: createValidGraph('r3') },
      );
      const p3 = await pubRepo.publishWorkflow(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        wf.id,
      );

      // Paginated reads (newest first: v3, v2, then v1)
      const page1 = await pubRepo.listPublishedVersions(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        wf.id,
        { limit: 2 },
      );
      expect(page1.items.map((v) => v.versionNumber)).toEqual([3, 2]);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBe(p2.workflowVersionId);

      const page2 = await pubRepo.listPublishedVersions(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        wf.id,
        { limit: 2, cursor: page1.nextCursor! },
      );
      expect(page2.items.map((v) => v.versionNumber)).toEqual([1]);
      expect(page2.hasMore).toBe(false);
      expect(page2.nextCursor).toBeNull();

      await expect(
        pubRepo.listPublishedVersions(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          wf.id,
          { limit: MAX_PAGE_LIMIT + 1 },
        ),
      ).rejects.toThrow(ValidationFailedError);

      const latest = await pubRepo.getLatestPublishedVersion(
        { actorUserId: userMemberAId, workspaceId: workspaceAId },
        wf.id,
      );
      expect(latest?.id).toBe(p3.workflowVersionId);
      expect(latest?.versionNumber).toBe(3);

      // Cross-tenant published version reads and cross-tenant cursors fail cleanly
      await expect(
        pubRepo.listPublishedVersions(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          workflowBId,
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        pubRepo.getPublishedVersion(
          { actorUserId: userOwnerAId, workspaceId: workspaceBId },
          workflowBId,
          p1.workflowVersionId,
        ),
      ).rejects.toThrow(AccessDeniedError);

      const versionInB = await pubRepo.getLatestPublishedVersion(
        { actorUserId: userOwnerBId, workspaceId: workspaceBId },
        workflowBId,
      );
      if (versionInB) {
        await expect(
          pubRepo.listPublishedVersions(
            { actorUserId: userOwnerAId, workspaceId: workspaceAId },
            wf.id,
            { cursor: versionInB.id },
          ),
        ).rejects.toThrow(ValidationFailedError);

        await expect(
          pubRepo.getPublishedVersion(
            { actorUserId: userOwnerAId, workspaceId: workspaceAId },
            wf.id,
            versionInB.id,
          ),
        ).rejects.toThrow(ResourceNotFoundError);
      }

      // Failed transaction rollback test on version creation
      await expect(
        client.$transaction(async (tx) => {
          await tx.workflowVersion.create({
            data: {
              workflowId: wf.id,
              versionNumber: 99,
              definition: createValidGraph('rollback-99'),
            },
          });
          throw new Error('Simulated mid-transaction failure');
        }),
      ).rejects.toThrow('Simulated mid-transaction failure');

      expect(
        await client.workflowVersion.findFirst({ where: { workflowId: wf.id, versionNumber: 99 } }),
      ).toBeNull();
    });
  });
});
