import { describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  AccessDeniedError,
  areCanonicalDefinitionsEqual,
  canonicalizeJsonValue,
  canonicalizeWorkflowGraphSnapshot,
  ConflictError,
  DEFAULT_PAGE_LIMIT,
  hasWorkspacePermission,
  MAX_PAGE_LIMIT,
  Prisma,
  serializeCanonicalJson,
  ValidationFailedError,
  WorkflowDraftMissingError,
  WorkflowPublicationRepository,
  WorkflowPublishValidationError,
  WorkspaceRole,
  type PrismaClient,
} from '../src/index.js';

function createPublishReadyGraph(outputLiteral = 'ok'): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [{ name: 'query', type: 'string', required: true }],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 250, y: 0 },
        config: {
          payloadMapping: {
            result: { type: 'literal', value: outputLiteral },
          },
        },
      },
    ],
    edges: [{ id: 'edge-1', source: 'input-1', target: 'output-1' }],
  };
}

function createGraphWithAdvisory(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [{ name: 'flag', type: 'boolean', required: true }],
        },
      },
      {
        id: 'cond-1',
        type: 'CONDITION',
        position: { x: 150, y: 0 },
        config: {
          operator: 'equals',
          left: { type: 'reference', reference: { source: 'input', field: 'flag', path: [] } },
          right: { type: 'literal', value: true },
        },
      },
      {
        id: 'true-step',
        type: 'TRANSFORM',
        position: { x: 300, y: -50 },
        config: {
          rules: [
            {
              operation: 'json_set',
              targetKey: 'branch',
              value: { type: 'literal', value: 'true' },
            },
          ],
        },
      },
      {
        id: 'false-step',
        type: 'TRANSFORM',
        position: { x: 300, y: 50 },
        config: {
          rules: [
            {
              operation: 'json_set',
              targetKey: 'branch',
              value: { type: 'literal', value: 'false' },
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
            // Non-dominating node-output reference triggers Stage 5 advisory (still publishable)
            fromTrueBranch: {
              type: 'reference',
              reference: {
                source: 'node_output',
                nodeId: 'true-step',
                path: ['branch'],
              },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'cond-1' },
      { id: 'e2', source: 'cond-1', target: 'true-step', conditionOutcome: 'TRUE' },
      { id: 'e3', source: 'cond-1', target: 'false-step', conditionOutcome: 'FALSE' },
      { id: 'e4', source: 'true-step', target: 'output-1' },
      { id: 'e5', source: 'false-step', target: 'output-1' },
    ],
  };
}

describe('@flowforge/database - Workflow Publication Unit Tests (Offline)', () => {
  describe('Publication Permission Policy & Fail-Closed Validation', () => {
    it('enforces OWNER/ADMIN allow and MEMBER deny on workflow:publish', () => {
      expect(hasWorkspacePermission(WorkspaceRole.OWNER, 'workflow:publish')).toBe(true);
      expect(hasWorkspacePermission(WorkspaceRole.ADMIN, 'workflow:publish')).toBe(true);
      expect(hasWorkspacePermission(WorkspaceRole.MEMBER, 'workflow:publish')).toBe(false);
    });

    it('rejects invalid actor context, workspaceId, workflowId, versionId, and pagination bounds before touching Prisma', async () => {
      let dbCalled = false;
      const untouchablePrisma = new Proxy(
        {},
        {
          get() {
            dbCalled = true;
            throw new Error('Prisma client must not be invoked on invalid inputs.');
          },
        },
      ) as unknown as PrismaClient;

      const repo = new WorkflowPublicationRepository(untouchablePrisma);

      await expect(
        repo.publishWorkflow({ actorUserId: '', workspaceId: 'ws-1' }, 'wf-1'),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        repo.publishWorkflow({ actorUserId: 'usr-1', workspaceId: '   ' }, 'wf-1'),
      ).rejects.toThrow(AccessDeniedError);
      await expect(
        repo.publishWorkflow({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, ''),
      ).rejects.toThrow(ValidationFailedError);

      await expect(
        repo.listPublishedVersions({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, '', {
          limit: DEFAULT_PAGE_LIMIT,
        }),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        repo.listPublishedVersions({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, 'wf-1', {
          limit: MAX_PAGE_LIMIT + 1,
        }),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        repo.listPublishedVersions({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, 'wf-1', {
          cursor: '   ',
        }),
      ).rejects.toThrow(ValidationFailedError);

      await expect(
        repo.getPublishedVersion({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, 'wf-1', ''),
      ).rejects.toThrow(ValidationFailedError);
      await expect(
        repo.getLatestPublishedVersion({ actorUserId: 'usr-1', workspaceId: 'ws-1' }, ''),
      ).rejects.toThrow(ValidationFailedError);

      expect(dbCalled).toBe(false);
    });
  });

  describe('Canonical Snapshot Normalization & Deterministic Comparison', () => {
    it('normalizes object key insertion order while preserving array order and isolating mutations', () => {
      const original = createPublishReadyGraph('v1');
      const reordered = {
        edges: [{ target: 'output-1', source: 'input-1', id: 'edge-1' }],
        nodes: [
          {
            config: {
              fields: [{ required: true, type: 'string', name: 'query' }],
            },
            position: { y: 0, x: 0 },
            type: 'INPUT' as const,
            id: 'input-1',
          },
          {
            config: {
              payloadMapping: {
                result: { value: 'v1', type: 'literal' },
              },
            },
            position: { y: 0, x: 250 },
            type: 'OUTPUT' as const,
            id: 'output-1',
          },
        ],
      };

      expect(serializeCanonicalJson(original)).toBe(serializeCanonicalJson(reordered));
      expect(areCanonicalDefinitionsEqual(original, reordered)).toBe(true);

      const detached = canonicalizeWorkflowGraphSnapshot(original);
      original.nodes[0]!.position.x = 999;
      expect(detached.nodes[0]!.position.x).toBe(0);
    });

    it('detects meaningful differences and array order changes deterministically', () => {
      const g1 = createPublishReadyGraph('v1');
      const g2 = createPublishReadyGraph('v2');
      const gSwappedNodes: WorkflowGraph = {
        nodes: [g1.nodes[1]!, g1.nodes[0]!],
        edges: g1.edges,
      };

      expect(areCanonicalDefinitionsEqual(g1, g2)).toBe(false);
      expect(areCanonicalDefinitionsEqual(g1, gSwappedNodes)).toBe(false);
      expect(areCanonicalDefinitionsEqual(g1, null)).toBe(false);
      expect(areCanonicalDefinitionsEqual(null, g1)).toBe(false);
      expect(canonicalizeJsonValue(-0)).toBe(0);
    });

    it('throws TypeError if unsupported non-JSON value is passed to canonicalization', () => {
      expect(() => canonicalizeJsonValue(() => undefined)).toThrow(TypeError);
    });
  });

  describe('Publication Validation & Error Contracts', () => {
    it('exposes WorkflowDraftMissingError and sanitized WorkflowPublishValidationError shapes', () => {
      const missingErr = new WorkflowDraftMissingError();
      expect(missingErr).toBeInstanceOf(ValidationFailedError);
      expect(missingErr.code).toBe('VALIDATION_FAILED');
      expect(missingErr.issues).toHaveLength(1);

      const blockingErr = new WorkflowPublishValidationError('Draft invalid', [
        {
          stage: 'semantics',
          code: 'MISSING_OUTPUT_NODE',
          path: ['nodes'],
          message: 'Workflow must contain at least one OUTPUT node.',
        },
      ]);
      expect(blockingErr).toBeInstanceOf(ValidationFailedError);
      expect(blockingErr.blockingIssues).toHaveLength(1);
      expect(blockingErr.issues[0]?.message).toContain('[semantics:MISSING_OUTPUT_NODE]');
    });

    it('orchestrates readiness checks, duplicate suppression, and advisory propagation cleanly in memory', async () => {
      const advisoryGraph = createGraphWithAdvisory();
      let storedVersions: Array<{
        id: string;
        workflowId: string;
        versionNumber: number;
        definition: Prisma.JsonValue;
        createdAt: Date;
      }> = [];
      let currentDraft: Prisma.JsonValue | null = null;
      let createCalls = 0;

      const fakePrisma = {
        $transaction: async <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => {
          const fakeTx = {
            workspaceMember: {
              findUnique: async () => ({
                id: 'wm-1',
                workspaceId: 'ws-1',
                userId: 'usr-1',
                role: WorkspaceRole.ADMIN,
                createdAt: new Date(),
                updatedAt: new Date(),
              }),
            },
            $queryRaw: async () => [{ id: 'wf-1' }],
            workflow: {
              findFirst: async () => ({
                id: 'wf-1',
                workspaceId: 'ws-1',
                draftGraph: currentDraft,
              }),
            },
            workflowVersion: {
              findFirst: async () => storedVersions[storedVersions.length - 1] ?? null,
              create: async (args: {
                data: {
                  workflowId: string;
                  versionNumber: number;
                  definition: Prisma.InputJsonValue;
                };
              }) => {
                createCalls += 1;
                const row = {
                  id: `wfv-${args.data.versionNumber}`,
                  workflowId: args.data.workflowId,
                  versionNumber: args.data.versionNumber,
                  definition: args.data.definition as Prisma.JsonValue,
                  createdAt: new Date('2026-12-01T00:00:00Z'),
                };
                storedVersions = [...storedVersions, row];
                return row;
              },
            },
          } as unknown as Prisma.TransactionClient;

          return await fn(fakeTx);
        },
      } as unknown as PrismaClient;

      const repo = new WorkflowPublicationRepository(fakePrisma);
      const actor = { actorUserId: 'usr-1', workspaceId: 'ws-1' };

      // 1. Null draft rejected
      await expect(repo.publishWorkflow(actor, 'wf-1')).rejects.toThrow(WorkflowDraftMissingError);
      expect(createCalls).toBe(0);

      // 2. Cyclic / missing-output invalid draft rejected with WorkflowPublishValidationError
      currentDraft = { nodes: [], edges: [] };
      await expect(repo.publishWorkflow(actor, 'wf-1')).rejects.toThrow(
        WorkflowPublishValidationError,
      );
      expect(createCalls).toBe(0);

      // 3. Valid graph with advisory publishes version 1 preserving advisories
      currentDraft = advisoryGraph as unknown as Prisma.JsonValue;
      const firstResult = await repo.publishWorkflow(actor, 'wf-1');
      expect(firstResult.status).toBe('created');
      expect(firstResult.versionNumber).toBe(1);
      expect(firstResult.advisories.length).toBeGreaterThan(0);
      expect(firstResult.topologicalNodeIds.length).toBe(5);
      expect(createCalls).toBe(1);

      // 4. Unchanged graph returns reused_latest without inserting a duplicate row
      const secondResult = await repo.publishWorkflow(actor, 'wf-1');
      expect(secondResult.status).toBe('reused_latest');
      expect(secondResult.versionNumber).toBe(1);
      expect(secondResult.workflowVersionId).toBe(firstResult.workflowVersionId);
      expect(createCalls).toBe(1);

      // 5. Unique constraint conflict inside DB maps cleanly to ConflictError
      const conflictPrisma = {
        $transaction: async () => {
          throw new Prisma.PrismaClientKnownRequestError(
            'Unique constraint failed on (workflowId, versionNumber) postgres://secret@host:5432/db',
            { code: 'P2002', clientVersion: '7.9.1' },
          );
        },
      } as unknown as PrismaClient;
      const conflictRepo = new WorkflowPublicationRepository(conflictPrisma);
      await expect(conflictRepo.publishWorkflow(actor, 'wf-1')).rejects.toThrow(ConflictError);
    });
  });
});
