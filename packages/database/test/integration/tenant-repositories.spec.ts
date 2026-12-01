import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessDeniedError,
  assertTestDatabaseUrl,
  ConflictError,
  createPrismaClient,
  getTestDatabaseUrl,
  mapPrismaRepositoryError,
  MAX_PAGE_LIMIT,
  ResourceNotFoundError,
  ValidationFailedError,
  verifyLiveTestDatabaseIdentity,
  WorkflowRepository,
  WorkspaceRepository,
  WorkspaceRole,
  type PrismaClient,
} from '../../src/index.js';

describe('@flowforge/database - Tenant-Safe Repositories & Workspace Access Live Integration Tests', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let workspaceRepo: WorkspaceRepository;
  let workflowRepo: WorkflowRepository;

  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdWorkflowVersionIds = new Set<string>();

  let userOwnerAId: string;
  let userAdminAId: string;
  let userMemberAId: string;
  let userOwnerBId: string;
  let userMultiId: string;
  let userUnrelatedId: string;

  let workspaceAId: string;
  let workspaceBId: string;

  let workflowAId: string;
  let workflowAVersionId: string;
  let workflowBId: string;

  beforeAll(async () => {
    assertTestDatabaseUrl(connectionUrl);
    client = createPrismaClient({
      connectionString: connectionUrl,
      log: ['error', 'warn'],
    });
    await client.$connect();
    await verifyLiveTestDatabaseIdentity(client);

    workspaceRepo = new WorkspaceRepository(client);
    workflowRepo = new WorkflowRepository(client);

    // Seed isolated users
    const userOwnerA = await client.user.create({
      data: { email: `owner-a-${runSuffix}@test.flowforge.internal`, name: 'Owner A' },
    });
    createdUserIds.add(userOwnerA.id);
    userOwnerAId = userOwnerA.id;

    const userAdminA = await client.user.create({
      data: { email: `admin-a-${runSuffix}@test.flowforge.internal`, name: 'Admin A' },
    });
    createdUserIds.add(userAdminA.id);
    userAdminAId = userAdminA.id;

    const userMemberA = await client.user.create({
      data: { email: `member-a-${runSuffix}@test.flowforge.internal`, name: 'Member A' },
    });
    createdUserIds.add(userMemberA.id);
    userMemberAId = userMemberA.id;

    const userOwnerB = await client.user.create({
      data: { email: `owner-b-${runSuffix}@test.flowforge.internal`, name: 'Owner B' },
    });
    createdUserIds.add(userOwnerB.id);
    userOwnerBId = userOwnerB.id;

    const userMulti = await client.user.create({
      data: { email: `multi-${runSuffix}@test.flowforge.internal`, name: 'Multi Workspace User' },
    });
    createdUserIds.add(userMulti.id);
    userMultiId = userMulti.id;

    const userUnrelated = await client.user.create({
      data: { email: `unrelated-${runSuffix}@test.flowforge.internal`, name: 'Unrelated User' },
    });
    createdUserIds.add(userUnrelated.id);
    userUnrelatedId = userUnrelated.id;

    // Seed isolated workspaces
    const workspaceA = await client.workspace.create({
      data: { name: `Workspace A ${runSuffix}`, slug: `ws-a-${runSuffix}` },
    });
    createdWorkspaceIds.add(workspaceA.id);
    workspaceAId = workspaceA.id;

    const workspaceB = await client.workspace.create({
      data: { name: `Workspace B ${runSuffix}`, slug: `ws-b-${runSuffix}` },
    });
    createdWorkspaceIds.add(workspaceB.id);
    workspaceBId = workspaceB.id;

    // Seed memberships
    await client.workspaceMember.createMany({
      data: [
        { workspaceId: workspaceAId, userId: userOwnerAId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceAId, userId: userAdminAId, role: WorkspaceRole.ADMIN },
        { workspaceId: workspaceAId, userId: userMemberAId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceAId, userId: userMultiId, role: WorkspaceRole.MEMBER },
        { workspaceId: workspaceBId, userId: userOwnerBId, role: WorkspaceRole.OWNER },
        { workspaceId: workspaceBId, userId: userMultiId, role: WorkspaceRole.ADMIN },
      ],
    });

    // Seed Workflow A with an immutable published WorkflowVersion
    const workflowA = await client.workflow.create({
      data: {
        workspaceId: workspaceAId,
        createdById: userOwnerAId,
        name: `Workflow A ${runSuffix}`,
        description: 'Initial Workflow A draft',
        draftGraph: { nodes: [], edges: [] },
      },
    });
    createdWorkflowIds.add(workflowA.id);
    workflowAId = workflowA.id;

    const versionA = await client.workflowVersion.create({
      data: {
        workflowId: workflowAId,
        versionNumber: 1,
        definition: {
          nodes: [
            { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
            {
              id: 'out-1',
              type: 'OUTPUT',
              position: { x: 200, y: 0 },
              config: {
                payloadMapping: {
                  ok: { type: 'literal', value: true },
                },
              },
            },
          ],
          edges: [{ id: 'e-1', source: 'in-1', target: 'out-1' }],
        },
      },
    });
    createdWorkflowVersionIds.add(versionA.id);
    workflowAVersionId = versionA.id;

    // Seed Workflow B in Workspace B
    const workflowB = await client.workflow.create({
      data: {
        workspaceId: workspaceBId,
        createdById: userOwnerBId,
        name: `Workflow B ${runSuffix}`,
        description: 'Confidential Workspace B workflow',
        draftGraph: { nodes: [], edges: [] },
      },
    });
    createdWorkflowIds.add(workflowB.id);
    workflowBId = workflowB.id;
  });

  afterAll(async () => {
    if (!client) return;

    try {
      if (createdWorkflowVersionIds.size > 0) {
        await client.workflowVersion.deleteMany({
          where: { id: { in: Array.from(createdWorkflowVersionIds) } },
        });
      }

      if (createdWorkflowIds.size > 0) {
        await client.workflow.deleteMany({
          where: { id: { in: Array.from(createdWorkflowIds) } },
        });
      }

      if (createdWorkspaceIds.size > 0) {
        await client.workspaceMember.deleteMany({
          where: { workspaceId: { in: Array.from(createdWorkspaceIds) } },
        });
        await client.workspace.deleteMany({
          where: { id: { in: Array.from(createdWorkspaceIds) } },
        });
      }

      if (createdUserIds.size > 0) {
        await client.user.deleteMany({
          where: { id: { in: Array.from(createdUserIds) } },
        });
      }
    } finally {
      await client.$disconnect();
    }
  });

  describe('Workspace Security & Read Isolation', () => {
    it('allows OWNER, ADMIN, and MEMBER to read their accessible workspace', async () => {
      const ownerWs = await workspaceRepo.getAccessibleWorkspace(
        { actorUserId: userOwnerAId },
        workspaceAId,
      );
      expect(ownerWs.id).toBe(workspaceAId);
      expect(ownerWs.role).toBe(WorkspaceRole.OWNER);

      const adminWs = await workspaceRepo.getAccessibleWorkspace(
        { actorUserId: userAdminAId },
        workspaceAId,
      );
      expect(adminWs.id).toBe(workspaceAId);
      expect(adminWs.role).toBe(WorkspaceRole.ADMIN);

      const memberWs = await workspaceRepo.getAccessibleWorkspace(
        { actorUserId: userMemberAId },
        workspaceAId,
      );
      expect(memberWs.id).toBe(workspaceAId);
      expect(memberWs.role).toBe(WorkspaceRole.MEMBER);

      const membership = await workspaceRepo.getWorkspaceMembership(
        { actorUserId: userAdminAId },
        workspaceAId,
      );
      expect(membership?.role).toBe(WorkspaceRole.ADMIN);
    });

    it('denies non-members from reading workspace details without leaking workspace existence', async () => {
      await expect(
        workspaceRepo.getAccessibleWorkspace({ actorUserId: userUnrelatedId }, workspaceAId),
      ).rejects.toThrow(AccessDeniedError);

      await expect(
        workspaceRepo.getAccessibleWorkspace({ actorUserId: userOwnerBId }, workspaceAId),
      ).rejects.toThrow(AccessDeniedError);

      const membership = await workspaceRepo.getWorkspaceMembership(
        { actorUserId: userUnrelatedId },
        workspaceAId,
      );
      expect(membership).toBeNull();
    });

    it('lists only accessible workspaces and isolates single-tenant vs multi-tenant users', async () => {
      const ownerAList = await workspaceRepo.listWorkspacesForUser({ actorUserId: userOwnerAId });
      expect(ownerAList.items.map((w) => w.id)).toEqual([workspaceAId]);
      expect(ownerAList.items.some((w) => w.id === workspaceBId)).toBe(false);

      const unrelatedList = await workspaceRepo.listWorkspacesForUser({
        actorUserId: userUnrelatedId,
      });
      expect(unrelatedList.items).toEqual([]);
      expect(unrelatedList.hasMore).toBe(false);
      expect(unrelatedList.nextCursor).toBeNull();

      const multiList = await workspaceRepo.listWorkspacesForUser({ actorUserId: userMultiId });
      expect(multiList.items).toHaveLength(2);
      const ids = multiList.items.map((w) => w.id);
      expect(ids).toContain(workspaceAId);
      expect(ids).toContain(workspaceBId);

      const roleInA = multiList.items.find((w) => w.id === workspaceAId)?.role;
      const roleInB = multiList.items.find((w) => w.id === workspaceBId)?.role;
      expect(roleInA).toBe(WorkspaceRole.MEMBER);
      expect(roleInB).toBe(WorkspaceRole.ADMIN);
    });

    it('handles unknown workspace IDs identically to inaccessible workspaces', async () => {
      const unknownWorkspaceId = '00000000-0000-4000-8000-000000000999';

      let nonMemberError: Error | undefined;
      let unknownWsError: Error | undefined;

      try {
        await workspaceRepo.getAccessibleWorkspace({ actorUserId: userOwnerAId }, workspaceBId);
      } catch (err) {
        nonMemberError = err as Error;
      }

      try {
        await workspaceRepo.getAccessibleWorkspace(
          { actorUserId: userOwnerAId },
          unknownWorkspaceId,
        );
      } catch (err) {
        unknownWsError = err as Error;
      }

      expect(nonMemberError).toBeInstanceOf(AccessDeniedError);
      expect(unknownWsError).toBeInstanceOf(AccessDeniedError);
      expect(unknownWsError?.message).toBe(nonMemberError?.message);

      expect(
        await workspaceRepo.getWorkspaceMembership(
          { actorUserId: userOwnerAId },
          unknownWorkspaceId,
        ),
      ).toBeNull();
    });

    it('enforces unique membership constraints and maps duplicate membership errors safely', async () => {
      let caught: unknown;
      try {
        await client.workspaceMember.create({
          data: {
            workspaceId: workspaceAId,
            userId: userOwnerAId,
            role: WorkspaceRole.OWNER,
          },
        });
      } catch (err) {
        caught = mapPrismaRepositoryError(err, {
          conflictMessage: 'Workspace membership already exists.',
        });
      }

      expect(caught).toBeInstanceOf(ConflictError);
      const conflict = caught as ConflictError;
      expect(conflict.message).toBe('Workspace membership already exists.');
      expect(conflict.message).not.toContain('postgres://');
      expect(conflict.message).not.toContain('flowforge_disposable');
    });
  });

  describe('Workflow Reads & Cross-Tenant Boundary Enforcement', () => {
    it('allows OWNER, ADMIN, and MEMBER to list and read workflows in their workspace', async () => {
      for (const actorUserId of [userOwnerAId, userAdminAId, userMemberAId]) {
        const list = await workflowRepo.listWorkflows({
          actorUserId,
          workspaceId: workspaceAId,
        });
        expect(list.items.some((w) => w.id === workflowAId)).toBe(true);
        expect(list.items.some((w) => w.id === workflowBId)).toBe(false);

        const detail = await workflowRepo.getWorkflowById(
          { actorUserId, workspaceId: workspaceAId },
          workflowAId,
        );
        expect(detail.id).toBe(workflowAId);
        expect(detail.workspaceId).toBe(workspaceAId);
      }
    });

    it('denies non-members from listing another workspace workflows', async () => {
      await expect(
        workflowRepo.listWorkflows({ actorUserId: userUnrelatedId, workspaceId: workspaceAId }),
      ).rejects.toThrow(AccessDeniedError);

      await expect(
        workflowRepo.listWorkflows({ actorUserId: userOwnerAId, workspaceId: workspaceBId }),
      ).rejects.toThrow(AccessDeniedError);
    });

    it('prevents cross-tenant access even when workflowId is known', async () => {
      // User A knows workflowBId and tries Workspace B scope -> AccessDeniedError
      await expect(
        workflowRepo.getWorkflowById(
          { actorUserId: userOwnerAId, workspaceId: workspaceBId },
          workflowBId,
        ),
      ).rejects.toThrow(AccessDeniedError);

      // User A combines workflowBId with their authorized Workspace A scope -> ResourceNotFoundError
      await expect(
        workflowRepo.getWorkflowById(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          workflowBId,
        ),
      ).rejects.toThrow(ResourceNotFoundError);
    });

    it('handles unknown workflowId identically to cross-tenant workflowId without existence leakage', async () => {
      const unknownWorkflowId = '00000000-0000-4000-8000-000000000777';

      let crossTenantErr: Error | undefined;
      let unknownErr: Error | undefined;

      try {
        await workflowRepo.getWorkflowById(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          workflowBId,
        );
      } catch (err) {
        crossTenantErr = err as Error;
      }

      try {
        await workflowRepo.getWorkflowById(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          unknownWorkflowId,
        );
      } catch (err) {
        unknownErr = err as Error;
      }

      expect(crossTenantErr).toBeInstanceOf(ResourceNotFoundError);
      expect(unknownErr).toBeInstanceOf(ResourceNotFoundError);
      expect(unknownErr?.message).toBe(crossTenantErr?.message);
    });
  });

  describe('Workflow Draft Writes, Authorization & Structural Boundaries', () => {
    it('allows OWNER and ADMIN to create workflow drafts with createdById bound to actorUserId', async () => {
      const ownerDraft = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          name: `Owner Draft ${runSuffix}`,
          description: 'Created by owner',
          draftGraph: { nodes: [], edges: [] },
        },
      );
      createdWorkflowIds.add(ownerDraft.id);
      expect(ownerDraft.workspaceId).toBe(workspaceAId);
      expect(ownerDraft.createdById).toBe(userOwnerAId);

      // Even if extra workspaceId/createdById fields were injected dynamically, repository binds to trusted actor
      const adminDraft = await workflowRepo.createWorkflowDraft(
        { actorUserId: userAdminAId, workspaceId: workspaceAId },
        {
          name: `Admin Draft ${runSuffix}`,
          workspaceId: workspaceBId,
          createdById: userOwnerBId,
        } as unknown as { name: string },
      );
      createdWorkflowIds.add(adminDraft.id);
      expect(adminDraft.workspaceId).toBe(workspaceAId);
      expect(adminDraft.createdById).toBe(userAdminAId);
      expect(adminDraft.draftGraph).toBeNull();
    });

    it('denies MEMBER and non-members from creating workflow drafts', async () => {
      const countBefore = await client.workflow.count({ where: { workspaceId: workspaceAId } });

      await expect(
        workflowRepo.createWorkflowDraft(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          { name: 'Unauthorized Member Draft' },
        ),
      ).rejects.toThrow(AccessDeniedError);

      await expect(
        workflowRepo.createWorkflowDraft(
          { actorUserId: userUnrelatedId, workspaceId: workspaceAId },
          { name: 'Unauthorized Non-Member Draft' },
        ),
      ).rejects.toThrow(AccessDeniedError);

      const countAfter = await client.workflow.count({ where: { workspaceId: workspaceAId } });
      expect(countAfter).toBe(countBefore);
    });

    it('allows OWNER and ADMIN to update metadata and draftGraph without altering WorkflowVersion', async () => {
      const versionsBefore = await client.workflowVersion.findMany({
        where: { workflowId: workflowAId },
      });
      expect(versionsBefore).toHaveLength(1);
      const originalDefinition = versionsBefore[0]?.definition;

      const updatedMeta = await workflowRepo.updateWorkflowMetadata(
        { actorUserId: userAdminAId, workspaceId: workspaceAId },
        workflowAId,
        { name: `Workflow A Updated ${runSuffix}`, description: 'Updated by Admin A' },
      );
      expect(updatedMeta.name).toBe(`Workflow A Updated ${runSuffix}`);
      expect(updatedMeta.description).toBe('Updated by Admin A');

      // Save structurally valid incomplete draft (missing OUTPUT, incomplete config)
      const incompleteGraph = {
        nodes: [
          {
            id: 'node-draft-1',
            type: 'TRANSFORM' as const,
            position: { x: 10, y: 20 },
            config: {},
          },
        ],
        edges: [],
      };

      const updatedGraph = await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        workflowAId,
        { draftGraph: incompleteGraph },
      );
      expect(updatedGraph.draftGraph).toEqual(incompleteGraph);

      // Verify WorkflowVersion rows remain completely untouched
      const versionsAfter = await client.workflowVersion.findMany({
        where: { workflowId: workflowAId },
      });
      expect(versionsAfter).toHaveLength(1);
      expect(versionsAfter[0]?.id).toBe(workflowAVersionId);
      expect(versionsAfter[0]?.definition).toEqual(originalDefinition);
    });

    it('enforces Prisma.DbNull SQL NULL vs empty graph JSON semantics on draftGraph', async () => {
      // 1. Create an authorized workflow with a valid non-empty draft
      const initialDraft = {
        nodes: [
          {
            id: 'input-start',
            type: 'INPUT' as const,
            position: { x: 0, y: 0 },
            config: {},
          },
        ],
        edges: [],
      };

      const created = await workflowRepo.createWorkflowDraft(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        {
          name: `SQL Null Contract ${runSuffix}`,
          draftGraph: initialDraft,
        },
      );
      createdWorkflowIds.add(created.id);
      expect(created.draftGraph).toEqual(initialDraft);

      // 2. Clear the draft using the repository public API
      const cleared = await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        created.id,
        { draftGraph: null },
      );
      expect(cleared.draftGraph).toBeNull();

      // 3. Read the workflow and verify expected null state
      const fetchedAfterClear = await workflowRepo.getWorkflowById(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        created.id,
      );
      expect(fetchedAfterClear.draftGraph).toBeNull();

      // 4. Safely parameterized SQL check confirming true SQL NULL (not JSON literal 'null')
      const sqlRows = await client.$queryRaw<{ is_sql_null: boolean }[]>`
        SELECT ("draftGraph" IS NULL) AS is_sql_null
        FROM "Workflow"
        WHERE "id" = ${created.id};
      `;
      expect(sqlRows).toHaveLength(1);
      expect(sqlRows[0]?.is_sql_null).toBe(true);

      // 5. Empty structural graph { nodes: [], edges: [] } is NOT treated as SQL NULL
      const emptyGraph = { nodes: [], edges: [] };
      const updatedEmpty = await workflowRepo.updateWorkflowDraftGraph(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        created.id,
        { draftGraph: emptyGraph },
      );
      expect(updatedEmpty.draftGraph).toEqual(emptyGraph);

      const emptySqlRows = await client.$queryRaw<{ is_sql_null: boolean }[]>`
        SELECT ("draftGraph" IS NULL) AS is_sql_null
        FROM "Workflow"
        WHERE "id" = ${created.id};
      `;
      expect(emptySqlRows).toHaveLength(1);
      expect(emptySqlRows[0]?.is_sql_null).toBe(false);

      // 6. Malformed draft update rejects without altering the existing persisted value
      await expect(
        workflowRepo.updateWorkflowDraftGraph(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          created.id,
          { draftGraph: { nodes: 'invalid' } as unknown as null },
        ),
      ).rejects.toThrow(ValidationFailedError);

      const fetchedAfterMalformed = await workflowRepo.getWorkflowById(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        created.id,
      );
      expect(fetchedAfterMalformed.draftGraph).toEqual(emptyGraph);
    });

    it('denies MEMBER from updating drafts and leaves target untouched', async () => {
      const before = await client.workflow.findUnique({ where: { id: workflowAId } });

      await expect(
        workflowRepo.updateWorkflowMetadata(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          workflowAId,
          { name: 'Member Tampered Name' },
        ),
      ).rejects.toThrow(AccessDeniedError);

      await expect(
        workflowRepo.updateWorkflowDraftGraph(
          { actorUserId: userMemberAId, workspaceId: workspaceAId },
          workflowAId,
          { draftGraph: { nodes: [], edges: [] } },
        ),
      ).rejects.toThrow(AccessDeniedError);

      const after = await client.workflow.findUnique({ where: { id: workflowAId } });
      expect(after?.name).toBe(before?.name);
      expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
    });

    it('prevents cross-workspace updates from modifying another tenant workflow', async () => {
      const targetBefore = await client.workflow.findUnique({ where: { id: workflowBId } });

      // Attempt 1: User A supplies workflowBId with authorized Workspace A context -> ResourceNotFoundError
      await expect(
        workflowRepo.updateWorkflowMetadata(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          workflowBId,
          { name: 'Cross-Tenant Hijack' },
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      // Attempt 2: User A supplies workflowBId with Workspace B context -> AccessDeniedError
      await expect(
        workflowRepo.updateWorkflowDraftGraph(
          { actorUserId: userOwnerAId, workspaceId: workspaceBId },
          workflowBId,
          { draftGraph: { nodes: [], edges: [] } },
        ),
      ).rejects.toThrow(AccessDeniedError);

      const targetAfter = await client.workflow.findUnique({ where: { id: workflowBId } });
      expect(targetAfter?.name).toBe(targetBefore?.name);
      expect(targetAfter?.draftGraph).toEqual(targetBefore?.draftGraph);
    });

    it('rejects malformed draft graphs before database mutation', async () => {
      const before = await client.workflow.findUnique({ where: { id: workflowAId } });

      await expect(
        workflowRepo.createWorkflowDraft(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          {
            name: 'Invalid Draft Creation',
            draftGraph: { nodes: [{ id: 'bad', type: 'UNKNOWN' }], edges: [] } as unknown as null,
          },
        ),
      ).rejects.toThrow(ValidationFailedError);

      await expect(
        workflowRepo.updateWorkflowDraftGraph(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          workflowAId,
          {
            draftGraph: {
              nodes: [
                {
                  id: 'n1',
                  type: 'INPUT',
                  position: { x: Number.NaN, y: 0 },
                  config: {},
                },
              ],
              edges: [],
            } as unknown as null,
          },
        ),
      ).rejects.toThrow(ValidationFailedError);

      const after = await client.workflow.findUnique({ where: { id: workflowAId } });
      expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
    });
  });

  describe('Pagination Determinism, Cross-Tenant Cursor Rejection & Transactions', () => {
    it('enforces maximum limit and rejects oversized limits', async () => {
      await expect(
        workflowRepo.listWorkflows(
          { actorUserId: userOwnerAId, workspaceId: workspaceAId },
          { limit: MAX_PAGE_LIMIT + 1 },
        ),
      ).rejects.toThrow(ValidationFailedError);

      const page = await workflowRepo.listWorkflows(
        { actorUserId: userOwnerAId, workspaceId: workspaceAId },
        { limit: 1 },
      );
      expect(page.items).toHaveLength(1);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe(page.items[0]?.id);
    });

    it('paginates deterministically with equal timestamps and rejects cross-tenant cursors', async () => {
      // Create a fresh workspace for clean pagination verification with identical timestamps
      const pageWs = await client.workspace.create({
        data: { name: `Paginated WS ${runSuffix}`, slug: `paginated-ws-${runSuffix}` },
      });
      createdWorkspaceIds.add(pageWs.id);

      await client.workspaceMember.create({
        data: { workspaceId: pageWs.id, userId: userOwnerAId, role: WorkspaceRole.OWNER },
      });

      const fixedTime = new Date('2026-11-30T12:00:00.000Z');
      const seededIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const wf = await client.workflow.create({
          data: {
            workspaceId: pageWs.id,
            createdById: userOwnerAId,
            name: `Paged Workflow ${i}`,
            createdAt: fixedTime,
            updatedAt: fixedTime,
          },
        });
        createdWorkflowIds.add(wf.id);
        seededIds.push(wf.id);
      }

      const expectedSortedIds = [...seededIds].sort();
      const collectedIds: string[] = [];

      let cursor: string | undefined;
      let hasMore = true;
      while (hasMore) {
        const page = await workflowRepo.listWorkflows(
          { actorUserId: userOwnerAId, workspaceId: pageWs.id },
          { limit: 2, ...(cursor !== undefined ? { cursor } : {}) },
        );
        collectedIds.push(...page.items.map((w) => w.id));
        hasMore = page.hasMore;
        cursor = page.nextCursor ?? undefined;
      }

      expect(collectedIds).toEqual(expectedSortedIds);

      // Passing workflowBId (another workspace) as cursor into pageWs must fail cleanly
      await expect(
        workflowRepo.listWorkflows(
          { actorUserId: userOwnerAId, workspaceId: pageWs.id },
          { limit: 2, cursor: workflowBId },
        ),
      ).rejects.toThrow(ValidationFailedError);
    });

    it('rolls back failed multi-step transactions leaving zero partial writes', async () => {
      const rollbackSlug = `rollback-ws-${runSuffix}`;

      await expect(
        client.$transaction(async (tx) => {
          await tx.workspace.create({
            data: { name: 'Should Rollback', slug: rollbackSlug },
          });

          // Deliberately trigger constraint error (invalid non-existent workflowVersionId)
          await tx.execution.create({
            data: {
              workspaceId: workspaceAId,
              workflowId: workflowAId,
              workflowVersionId: 'non-existent-version-id',
              triggerType: 'MANUAL',
            },
          });
        }),
      ).rejects.toThrow();

      const persisted = await client.workspace.findUnique({ where: { slug: rollbackSlug } });
      expect(persisted).toBeNull();
    });
  });
});
