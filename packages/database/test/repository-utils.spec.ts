import { describe, expect, it } from 'vitest';
import {
  AccessDeniedError,
  ConflictError,
  DEFAULT_PAGE_LIMIT,
  mapPrismaRepositoryError,
  MAX_PAGE_LIMIT,
  MAX_WORKFLOW_DESCRIPTION_LENGTH,
  MAX_WORKFLOW_NAME_LENGTH,
  normalizePaginationOptions,
  Prisma,
  ResourceNotFoundError,
  validateWorkflowDescription,
  validateWorkflowDraftGraph,
  validateWorkflowName,
  validateWorkspaceName,
  validateWorkspaceSlug,
  ValidationFailedError,
  WorkflowRepository,
  WorkspaceRepository,
  WorkspaceRole,
  type PrismaClient,
} from '../src/index.js';
import { toPrismaNullableJsonInput } from '../src/repositories/workflow-draft-validation.js';

describe('@flowforge/database - Repository Pagination, Draft Validation & Error Utilities', () => {
  describe('normalizePaginationOptions', () => {
    it('returns defaults when options are omitted', () => {
      expect(normalizePaginationOptions()).toEqual({
        limit: DEFAULT_PAGE_LIMIT,
        cursor: undefined,
      });
      expect(normalizePaginationOptions({})).toEqual({
        limit: DEFAULT_PAGE_LIMIT,
        cursor: undefined,
      });
    });

    it('accepts valid limits within [1, MAX_PAGE_LIMIT] and valid cursors', () => {
      expect(normalizePaginationOptions({ limit: 1 })).toEqual({ limit: 1, cursor: undefined });
      expect(normalizePaginationOptions({ limit: MAX_PAGE_LIMIT, cursor: 'wf-10' })).toEqual({
        limit: MAX_PAGE_LIMIT,
        cursor: 'wf-10',
      });
    });

    it('rejects out-of-range, non-integer, and invalid limits', () => {
      for (const badLimit of [0, -1, MAX_PAGE_LIMIT + 1, 1.5, NaN, Infinity]) {
        expect(() => normalizePaginationOptions({ limit: badLimit })).toThrow(
          ValidationFailedError,
        );
      }
      expect(() => normalizePaginationOptions({ limit: '10' as unknown as number })).toThrow(
        ValidationFailedError,
      );
    });

    it('rejects empty, whitespace, null-byte, or oversized cursors', () => {
      expect(() => normalizePaginationOptions({ cursor: '' })).toThrow(ValidationFailedError);
      expect(() => normalizePaginationOptions({ cursor: '   ' })).toThrow(ValidationFailedError);
      expect(() => normalizePaginationOptions({ cursor: 'cur\0bad' })).toThrow(
        ValidationFailedError,
      );
      expect(() => normalizePaginationOptions({ cursor: 'x'.repeat(129) })).toThrow(
        ValidationFailedError,
      );
    });
  });

  describe('Workflow Metadata & Structural Draft Validation', () => {
    it('validates workflow names preserving exact characters without silent trimming', () => {
      expect(validateWorkflowName('  PR Review Draft  ')).toBe('  PR Review Draft  ');
      expect(validateWorkflowName('a'.repeat(MAX_WORKFLOW_NAME_LENGTH))).toHaveLength(
        MAX_WORKFLOW_NAME_LENGTH,
      );

      expect(() => validateWorkflowName('')).toThrow(ValidationFailedError);
      expect(() => validateWorkflowName('   ')).toThrow(ValidationFailedError);
      expect(() => validateWorkflowName('bad\0name')).toThrow(ValidationFailedError);
      expect(() => validateWorkflowName('a'.repeat(MAX_WORKFLOW_NAME_LENGTH + 1))).toThrow(
        ValidationFailedError,
      );
      expect(() => validateWorkflowName(123)).toThrow(ValidationFailedError);
    });

    it('validates nullable descriptions', () => {
      expect(validateWorkflowDescription(undefined)).toBeNull();
      expect(validateWorkflowDescription(null)).toBeNull();
      expect(validateWorkflowDescription('')).toBe('');
      expect(validateWorkflowDescription('Draft workflow description')).toBe(
        'Draft workflow description',
      );

      expect(() =>
        validateWorkflowDescription('a'.repeat(MAX_WORKFLOW_DESCRIPTION_LENGTH + 1)),
      ).toThrow(ValidationFailedError);
      expect(() => validateWorkflowDescription('bad\0desc')).toThrow(ValidationFailedError);
      expect(() => validateWorkflowDescription(42)).toThrow(ValidationFailedError);
    });

    it('permits null and structurally valid incomplete drafts without imposing publish-readiness', () => {
      expect(validateWorkflowDraftGraph(null)).toBeNull();

      // Empty graph
      expect(validateWorkflowDraftGraph({ nodes: [], edges: [] })).toEqual({
        nodes: [],
        edges: [],
      });

      // Disconnected graph without INPUT or OUTPUT nodes, with incomplete node configs
      const incompleteGraph = {
        nodes: [
          {
            id: 'llm-1',
            type: 'LLM',
            position: { x: 100, y: 200 },
            config: {},
          },
          {
            id: 'transform-1',
            type: 'TRANSFORM',
            position: { x: 300, y: 200 },
            config: { partialDraftFlag: true },
          },
        ],
        edges: [
          {
            id: 'edge-self',
            source: 'llm-1',
            target: 'llm-1',
          },
        ],
      };

      expect(validateWorkflowDraftGraph(incompleteGraph)).toEqual(incompleteGraph);
      expect(toPrismaNullableJsonInput(null)).toBe(Prisma.DbNull);
      expect(toPrismaNullableJsonInput({ nodes: [], edges: [] })).toEqual({
        nodes: [],
        edges: [],
      });
    });

    it('rejects malformed draftGraph payloads with sanitized ValidationFailedError', () => {
      const malformedInputs: unknown[] = [
        undefined,
        'not-an-object',
        42,
        [],
        {},
        { nodes: 'invalid', edges: [] },
        { nodes: [], edges: [], extraTopLevelKey: true },
        {
          nodes: [
            {
              id: 'n1',
              type: 'UNKNOWN_NODE_TYPE',
              position: { x: 0, y: 0 },
              config: {},
            },
          ],
          edges: [],
        },
        {
          nodes: [
            {
              id: 'n1',
              type: 'INPUT',
              position: { x: Number.NaN, y: 0 },
              config: {},
            },
          ],
          edges: [],
        },
        {
          nodes: [
            {
              id: 'n1',
              type: 'INPUT',
              position: { x: 0, y: 0 },
              config: { secretPayload: 'do_not_echo_secret', badValue: undefined },
            },
          ],
          edges: [],
        },
      ];

      for (const badGraph of malformedInputs) {
        try {
          validateWorkflowDraftGraph(badGraph);
          expect.unreachable('Expected ValidationFailedError');
        } catch (error) {
          expect(error).toBeInstanceOf(ValidationFailedError);
          const validationError = error as ValidationFailedError;
          expect(validationError.code).toBe('VALIDATION_FAILED');
          expect(validationError.issues.length).toBeGreaterThan(0);
          expect(validationError.message).not.toContain('do_not_echo_secret');
          expect(JSON.stringify(validationError.issues)).not.toContain('do_not_echo_secret');
        }
      }
    });
  });

  describe('mapPrismaRepositoryError', () => {
    it('returns existing RepositoryError instances unchanged', () => {
      const original = new AccessDeniedError('Denied');
      expect(mapPrismaRepositoryError(original)).toBe(original);
    });

    it('maps Prisma P2002 unique constraint violation to ConflictError without exposing secrets', () => {
      const prismaErr = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`slug`) postgres://user:super_secret_pw@db:5432/prod',
        {
          code: 'P2002',
          clientVersion: '7.9.1',
          meta: { target: ['slug'] },
        },
      );

      const mapped = mapPrismaRepositoryError(prismaErr, {
        conflictMessage: 'Workspace slug already exists.',
      });

      expect(mapped).toBeInstanceOf(ConflictError);
      const conflict = mapped as ConflictError;
      expect(conflict.code).toBe('CONFLICT');
      expect(conflict.message).toBe('Workspace slug already exists.');
      expect(conflict.message).not.toContain('super_secret_pw');
      expect(conflict.message).not.toContain('postgres://');
      expect(conflict.cause).toBe(prismaErr);
    });

    it('maps Prisma P2025 record not found to ResourceNotFoundError', () => {
      const prismaErr = new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '7.9.1',
      });

      const mapped = mapPrismaRepositoryError(prismaErr);
      expect(mapped).toBeInstanceOf(ResourceNotFoundError);
      expect((mapped as ResourceNotFoundError).code).toBe('RESOURCE_NOT_FOUND');
    });

    it('does not swallow real infrastructure failures or map them to ResourceNotFoundError', () => {
      const connectionErr = new Prisma.PrismaClientInitializationError(
        'Can`t reach database server',
        '7.9.1',
      );
      const unknownSqlErr = new Error('ECONNREFUSED');

      expect(mapPrismaRepositoryError(connectionErr)).toBe(connectionErr);
      expect(mapPrismaRepositoryError(unknownSqlErr)).toBe(unknownSqlErr);
      expect(mapPrismaRepositoryError(unknownSqlErr)).not.toBeInstanceOf(ResourceNotFoundError);
    });
  });

  describe('Repository Fail-Closed Guards (Zero-DB Offline Checks)', () => {
    it('rejects invalid actor context, empty IDs, and malformed payloads before calling Prisma', async () => {
      let dbTouched = false;
      const untouchablePrisma = new Proxy(
        {},
        {
          get() {
            dbTouched = true;
            throw new Error('Database client should not have been called for invalid input.');
          },
        },
      ) as unknown as PrismaClient;

      const wsRepo = new WorkspaceRepository(untouchablePrisma);
      const wfRepo = new WorkflowRepository(untouchablePrisma);

      await expect(wsRepo.listWorkspacesForUser({ actorUserId: '' })).rejects.toThrow(
        AccessDeniedError,
      );
      await expect(wsRepo.getAccessibleWorkspace({ actorUserId: 'usr-1' }, '  ')).rejects.toThrow(
        AccessDeniedError,
      );
      await expect(wsRepo.getWorkspaceMembership({ actorUserId: 'usr-1' }, '  ')).rejects.toThrow(
        AccessDeniedError,
      );

      await expect(wfRepo.listWorkflows({ actorUserId: 'usr-1', workspaceId: '' })).rejects.toThrow(
        AccessDeniedError,
      );
      await expect(
        wfRepo.listWorkflows({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, { limit: 0 }),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wfRepo.getWorkflowById({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, ''),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wfRepo.createWorkflowDraft({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, { name: '   ' }),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wfRepo.updateWorkflowMetadata({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, 'wf-1', {}),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wfRepo.updateWorkflowDraftGraph(
          { actorUserId: 'usr-1', workspaceId: 'ws-1' },
          'wf-1',
          {} as unknown as { draftGraph: null },
        ),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wfRepo.updateWorkflowDraft({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, 'wf-1', {}),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wsRepo.createWorkspace({ actorUserId: 'usr-1' }, { name: '   ', slug: 'valid-slug' }),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        wsRepo.createWorkspace({ actorUserId: 'usr-1' }, { name: 'Valid', slug: 'Invalid_Slug' }),
      ).rejects.toThrow(ValidationFailedError);

      expect(dbTouched).toBe(false);
    });
  });

  describe('Workspace Creation & Atomic Draft Update Offline Verification', () => {
    it('validates workspace names and slugs consistently', () => {
      expect(validateWorkspaceName('  Core Team  ')).toBe('Core Team');
      expect(validateWorkspaceSlug('core-team-01')).toBe('core-team-01');

      expect(() => validateWorkspaceName('Bad\nName')).toThrow(ValidationFailedError);
      expect(() => validateWorkspaceName('a'.repeat(101))).toThrow(ValidationFailedError);
      expect(() => validateWorkspaceSlug('ab')).toThrow(ValidationFailedError);
      expect(() => validateWorkspaceSlug('Core')).toThrow(ValidationFailedError);
      expect(() => validateWorkspaceSlug('bad--slug')).toThrow(ValidationFailedError);
    });

    it('creates workspace and OWNER membership atomically, blocks missing actor user, and maps slug conflicts', async () => {
      const now = new Date('2026-12-12T10:00:00.000Z');
      let memberRoleArg: unknown;

      const txMock = {
        user: {
          findUnique: async () => ({ id: 'usr-1' }),
        },
        workspace: {
          create: async (args: { data: { name: string; slug: string } }) => ({
            id: 'ws-created',
            name: args.data.name,
            slug: args.data.slug,
            createdAt: now,
            updatedAt: now,
          }),
        },
        workspaceMember: {
          create: async (args: {
            data: { workspaceId: string; userId: string; role: WorkspaceRole };
          }) => {
            memberRoleArg = args.data;
            return { id: 'mem-1' };
          },
        },
      };

      const prismaSuccess = {
        $transaction: async <T>(fn: (tx: typeof txMock) => Promise<T>) => fn(txMock),
      } as unknown as PrismaClient;

      const created = await new WorkspaceRepository(prismaSuccess).createWorkspace(
        { actorUserId: 'usr-1' },
        { name: '  Platform Org  ', slug: 'platform-org' },
      );

      expect(created).toEqual({
        id: 'ws-created',
        name: 'Platform Org',
        slug: 'platform-org',
        role: WorkspaceRole.OWNER,
        createdAt: now,
        updatedAt: now,
      });
      expect(memberRoleArg).toEqual({
        workspaceId: 'ws-created',
        userId: 'usr-1',
        role: WorkspaceRole.OWNER,
      });

      const prismaMissingUser = {
        $transaction: async <T>(
          fn: (tx: { user: { findUnique: () => Promise<null> } }) => Promise<T>,
        ) =>
          fn({
            user: {
              findUnique: async () => null,
            },
          }),
      } as unknown as PrismaClient;

      await expect(
        new WorkspaceRepository(prismaMissingUser).createWorkspace(
          { actorUserId: 'usr-missing' },
          { name: 'Platform Org', slug: 'platform-org' },
        ),
      ).rejects.toThrow(AccessDeniedError);

      const prismaConflict = {
        $transaction: async () => {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: '7.9.1',
            meta: { target: ['slug'] },
          });
        },
      } as unknown as PrismaClient;

      await expect(
        new WorkspaceRepository(prismaConflict).createWorkspace(
          { actorUserId: 'usr-1' },
          { name: 'Platform Org', slug: 'platform-org' },
        ),
      ).rejects.toThrow(ConflictError);
    });

    it('updates combined metadata and DbNull draftGraph atomically in WorkflowRepository.updateWorkflowDraft', async () => {
      const now = new Date('2026-12-12T10:05:00.000Z');
      let capturedData: Record<string, unknown> | undefined;

      const prismaUpdateMock = {
        $transaction: async <T>(
          fn: (tx: {
            workspaceMember: {
              findUnique: () => Promise<{
                id: string;
                workspaceId: string;
                userId: string;
                role: WorkspaceRole;
                createdAt: Date;
                updatedAt: Date;
              }>;
            };
            workflow: {
              updateManyAndReturn: (args: {
                data: Record<string, unknown>;
              }) => Promise<Array<Record<string, unknown>>>;
            };
          }) => Promise<T>,
        ) =>
          fn({
            workspaceMember: {
              findUnique: async () => ({
                id: 'mem-1',
                workspaceId: 'ws-1',
                userId: 'usr-1',
                role: WorkspaceRole.ADMIN,
                createdAt: now,
                updatedAt: now,
              }),
            },
            workflow: {
              updateManyAndReturn: async (args) => {
                capturedData = args.data;
                return [
                  {
                    id: 'wf-1',
                    workspaceId: 'ws-1',
                    name: 'Updated Name',
                    description: null,
                    createdById: 'usr-owner',
                    createdAt: now,
                    updatedAt: now,
                    draftGraph: null,
                  },
                ];
              },
            },
          }),
      } as unknown as PrismaClient;

      const updated = await new WorkflowRepository(prismaUpdateMock).updateWorkflowDraft(
        { actorUserId: 'usr-1', workspaceId: 'ws-1' },
        'wf-1',
        { name: 'Updated Name', description: null, draftGraph: null },
      );

      expect(capturedData).toEqual({
        name: 'Updated Name',
        description: null,
        draftGraph: Prisma.DbNull,
      });
      expect(updated.draftGraph).toBeNull();
    });
  });
});
