import { describe, expect, it, vi } from 'vitest';
import {
  AccessDeniedError,
  assertParentExecutionRunning,
  assertValidNodeAttemptTransition,
  buildNodeAttemptEventPayload,
  canTransitionNodeExecutionStatus,
  DEFAULT_MAX_NODE_ATTEMPTS,
  DEFAULT_PAGE_LIMIT,
  DEFERRED_NODE_EXECUTION_STATUSES,
  EXECUTION_EVENT_PAYLOAD_VERSION,
  ExecutionStatus,
  getNodeExecutionEventType,
  isTerminalNodeExecutionStatus,
  MAX_CONFIGURED_NODE_ATTEMPTS,
  MAX_NODE_INPUT_BYTES,
  MAX_NODE_INPUT_DEPTH,
  MAX_NODE_OUTPUT_BYTES,
  MAX_PAGE_LIMIT,
  NODE_EXECUTION_EVENT_TYPES,
  NodeExecutionConflictError,
  NodeExecutionRepository,
  NodeExecutionStatus,
  parseAndValidateNodeInput,
  parseAndValidateNodeOutput,
  PERMITTED_NODE_EXECUTION_TRANSITIONS,
  Prisma,
  ResourceNotFoundError,
  TERMINAL_NODE_EXECUTION_STATUSES,
  validateExpectedAttemptNumber,
  validateMaxNodeAttempts,
  validateNodeExecutionStatusFilter,
  validatePublishedNodeId,
  ValidationFailedError,
  WorkspaceRole,
  type PrismaClient,
  type TrustedExecutionRuntimeContext,
} from '../src/index.js';

describe('NodeExecution transition policy & validation helpers', () => {
  describe('PERMITTED_NODE_EXECUTION_TRANSITIONS & assertValidNodeAttemptTransition', () => {
    it('supports null/PENDING -> RUNNING, RUNNING -> COMPLETED | FAILED, and FAILED -> RUNNING', () => {
      expect(NODE_EXECUTION_EVENT_TYPES).toEqual([
        'NODE_ATTEMPT_STARTED',
        'NODE_ATTEMPT_COMPLETED',
        'NODE_ATTEMPT_FAILED',
      ]);
      expect(canTransitionNodeExecutionStatus(null, NodeExecutionStatus.RUNNING)).toBe(true);
      expect(canTransitionNodeExecutionStatus(null, NodeExecutionStatus.COMPLETED)).toBe(false);
      expect(
        canTransitionNodeExecutionStatus(NodeExecutionStatus.PENDING, NodeExecutionStatus.RUNNING),
      ).toBe(true);
      expect(
        canTransitionNodeExecutionStatus(
          NodeExecutionStatus.RUNNING,
          NodeExecutionStatus.COMPLETED,
        ),
      ).toBe(true);
      expect(
        canTransitionNodeExecutionStatus(NodeExecutionStatus.RUNNING, NodeExecutionStatus.FAILED),
      ).toBe(true);
      expect(
        canTransitionNodeExecutionStatus(NodeExecutionStatus.FAILED, NodeExecutionStatus.RUNNING),
      ).toBe(true);
      expect(
        canTransitionNodeExecutionStatus(
          NodeExecutionStatus.COMPLETED,
          NodeExecutionStatus.RUNNING,
        ),
      ).toBe(false);

      expect(
        PERMITTED_NODE_EXECUTION_TRANSITIONS[NodeExecutionStatus.WAITING_FOR_APPROVAL],
      ).toEqual([]);
      expect(PERMITTED_NODE_EXECUTION_TRANSITIONS[NodeExecutionStatus.SKIPPED]).toEqual([]);
      expect(PERMITTED_NODE_EXECUTION_TRANSITIONS[NodeExecutionStatus.CANCELLED]).toEqual([]);
      expect(isTerminalNodeExecutionStatus(NodeExecutionStatus.COMPLETED)).toBe(true);
      expect(TERMINAL_NODE_EXECUTION_STATUSES.has(NodeExecutionStatus.SKIPPED)).toBe(true);
      expect(DEFERRED_NODE_EXECUTION_STATUSES.has(NodeExecutionStatus.WAITING_FOR_APPROVAL)).toBe(
        true,
      );
    });

    it('distinguishes STALE_ATTEMPT, INVALID_ATTEMPT, ALREADY_RUNNING, ALREADY_COMPLETED, DEFERRED_STATE, and EXECUTION_NOT_RUNNING', () => {
      const catchReason = (fn: () => void): NodeExecutionConflictError => {
        try {
          fn();
        } catch (err) {
          expect(err).toBeInstanceOf(NodeExecutionConflictError);
          return err as NodeExecutionConflictError;
        }
        throw new Error('Expected NodeExecutionConflictError');
      };

      const stale = catchReason(() =>
        assertValidNodeAttemptTransition(
          NodeExecutionStatus.RUNNING,
          NodeExecutionStatus.COMPLETED,
          2,
          1,
        ),
      );
      expect(stale.reason).toBe('STALE_ATTEMPT');
      expect(stale.currentAttempt).toBe(2);
      expect(stale.expectedAttempt).toBe(1);

      const ahead = catchReason(() =>
        assertValidNodeAttemptTransition(
          NodeExecutionStatus.RUNNING,
          NodeExecutionStatus.COMPLETED,
          1,
          2,
        ),
      );
      expect(ahead.reason).toBe('INVALID_ATTEMPT');

      const alreadyRunning = catchReason(() =>
        assertValidNodeAttemptTransition(
          NodeExecutionStatus.RUNNING,
          NodeExecutionStatus.RUNNING,
          1,
          1,
        ),
      );
      expect(alreadyRunning.reason).toBe('ALREADY_RUNNING');

      const completed = catchReason(() =>
        assertValidNodeAttemptTransition(
          NodeExecutionStatus.COMPLETED,
          NodeExecutionStatus.RUNNING,
          1,
          1,
        ),
      );
      expect(completed.reason).toBe('ALREADY_COMPLETED');

      const deferred = catchReason(() =>
        assertValidNodeAttemptTransition(
          NodeExecutionStatus.WAITING_FOR_APPROVAL,
          NodeExecutionStatus.RUNNING,
          1,
          1,
        ),
      );
      expect(deferred.reason).toBe('DEFERRED_STATE');

      const invalid = catchReason(() =>
        assertValidNodeAttemptTransition(null, NodeExecutionStatus.COMPLETED, null),
      );
      expect(invalid.reason).toBe('INVALID_TRANSITION');

      const nonRunningParent = catchReason(() =>
        assertParentExecutionRunning(ExecutionStatus.PENDING),
      );
      expect(nonRunningParent.reason).toBe('EXECUTION_NOT_RUNNING');
      expect(nonRunningParent.executionStatus).toBe(ExecutionStatus.PENDING);

      expect(getNodeExecutionEventType(NodeExecutionStatus.RUNNING)).toBe('NODE_ATTEMPT_STARTED');
      expect(getNodeExecutionEventType(NodeExecutionStatus.COMPLETED)).toBe(
        'NODE_ATTEMPT_COMPLETED',
      );
      expect(getNodeExecutionEventType(NodeExecutionStatus.FAILED)).toBe('NODE_ATTEMPT_FAILED');
      expect(() => getNodeExecutionEventType(NodeExecutionStatus.SKIPPED)).toThrow(
        NodeExecutionConflictError,
      );
    });
  });

  describe('Node identifiers, attempts, JSON DbNull/JsonNull, and event payload helpers', () => {
    it('validates nodeIds, attempt numbers, maxAttempts, and status filters', () => {
      expect(validatePublishedNodeId('input-1')).toBe('input-1');
      for (const bad of ['', '   ', 'n'.repeat(129), null, undefined, 42]) {
        expect(() => validatePublishedNodeId(bad)).toThrow(ValidationFailedError);
      }

      expect(validateExpectedAttemptNumber(1)).toBe(1);
      for (const bad of [0, -1, 1.5, Number.NaN, '1', null, undefined]) {
        expect(() => validateExpectedAttemptNumber(bad)).toThrow(ValidationFailedError);
      }

      expect(validateMaxNodeAttempts(undefined)).toBe(DEFAULT_MAX_NODE_ATTEMPTS);
      expect(validateMaxNodeAttempts(MAX_CONFIGURED_NODE_ATTEMPTS)).toBe(
        MAX_CONFIGURED_NODE_ATTEMPTS,
      );
      for (const bad of [0, -1, 1.5, MAX_CONFIGURED_NODE_ATTEMPTS + 1, '3']) {
        expect(() => validateMaxNodeAttempts(bad)).toThrow(ValidationFailedError);
      }

      expect(validateNodeExecutionStatusFilter(NodeExecutionStatus.RUNNING)).toBe(
        NodeExecutionStatus.RUNNING,
      );
      expect(() => validateNodeExecutionStatusFilter('UNKNOWN')).toThrow(ValidationFailedError);
    });

    it('preserves Prisma.DbNull vs Prisma.JsonNull and enforces JSON depth/size bounds', () => {
      expect(parseAndValidateNodeInput({})).toBe(Prisma.DbNull);
      expect(parseAndValidateNodeInput({ input: null })).toBe(Prisma.JsonNull);
      expect(parseAndValidateNodeInput({ input: { q: 'hi', neg: -0 } })).toEqual({
        q: 'hi',
        neg: 0,
      });

      expect(parseAndValidateNodeOutput({})).toBe(Prisma.DbNull);
      expect(parseAndValidateNodeOutput({ output: null })).toBe(Prisma.JsonNull);
      expect(parseAndValidateNodeOutput({ output: { tokens: 12 } })).toEqual({ tokens: 12 });

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      for (const bad of [
        Number.NaN,
        () => 'x',
        Symbol('s'),
        new Date(),
        circular,
        { k: undefined },
      ]) {
        expect(() => parseAndValidateNodeInput({ input: bad })).toThrow(ValidationFailedError);
        expect(() => parseAndValidateNodeOutput({ output: bad })).toThrow(ValidationFailedError);
      }

      let deep: unknown = 'leaf';
      for (let i = 0; i <= MAX_NODE_INPUT_DEPTH + 1; i += 1) {
        deep = { child: deep };
      }
      expect(() => parseAndValidateNodeInput({ input: deep })).toThrow(ValidationFailedError);
      expect(() =>
        parseAndValidateNodeOutput({ output: { big: 'x'.repeat(MAX_NODE_OUTPUT_BYTES) } }),
      ).toThrow(ValidationFailedError);
      expect(() =>
        parseAndValidateNodeInput({ input: { big: 'x'.repeat(MAX_NODE_INPUT_BYTES) } }),
      ).toThrow(ValidationFailedError);
    });

    it('builds versioned node attempt event payloads without duplicating raw payloads', () => {
      const payload = buildNodeAttemptEventPayload({
        workerId: 'worker-1',
        nodeId: 'llm-1',
        nodeType: 'LLM',
        attempt: 2,
        fromStatus: NodeExecutionStatus.FAILED,
        toStatus: NodeExecutionStatus.RUNNING,
        hasInput: true,
      });

      expect(payload).toEqual({
        schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
        workerId: 'worker-1',
        nodeId: 'llm-1',
        nodeType: 'LLM',
        attempt: 2,
        fromStatus: NodeExecutionStatus.FAILED,
        toStatus: NodeExecutionStatus.RUNNING,
        hasInput: true,
      });
      expect('input' in payload).toBe(false);
    });
  });
});

describe('NodeExecutionRepository (mocked unit behavior)', () => {
  const runtime: TrustedExecutionRuntimeContext = { workerId: 'node-worker-1' };
  const actor = { actorUserId: 'user-1', workspaceId: 'ws-1' };

  const validGraphDefinition = {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [] },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 250, y: 0 },
        config: { payloadMapping: { ok: { type: 'literal', value: true } } },
      },
    ],
    edges: [{ id: 'edge-1', source: 'input-1', target: 'output-1' }],
  };

  const leaseToken = '11111111-1111-4111-8111-111111111111';

  it('validates runtime context, IDs, expectedAttempt, payloads, and pagination before invoking Prisma', async () => {
    const prismaMock = {
      $transaction: vi.fn(),
      workspaceMember: { findUnique: vi.fn() },
      nodeExecution: { findFirst: vi.fn(), findMany: vi.fn() },
    } as unknown as PrismaClient;

    const repo = new NodeExecutionRepository(prismaMock);

    await expect(
      repo.startNodeAttempt(
        { workerId: '' },
        { executionId: 'exec-1', expectedExecutionLeaseToken: leaseToken, nodeId: 'input-1' },
      ),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.startNodeAttempt(runtime, {
        executionId: '',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.startNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: 'not-a-uuid',
        nodeId: 'input-1',
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.startNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: '   ',
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.completeNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        expectedAttempt: 0,
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.failNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        expectedAttempt: 1,
        error: '   ',
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.listNodeExecutionCheckpoints(actor, 'exec-1', {
        limit: DEFAULT_PAGE_LIMIT + MAX_PAGE_LIMIT,
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(repo.getNodeExecutionCheckpoint(actor, 'exec-1', '')).rejects.toThrow(
      ValidationFailedError,
    );

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.workspaceMember.findUnique).not.toHaveBeenCalled();
  });

  it('rejects non-RUNNING executions, missing published nodes, and exceeded maxAttempts without writes', async () => {
    const parentCompleted = {
      id: 'exec-1',
      workspaceId: 'ws-1',
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      status: ExecutionStatus.COMPLETED,
      leaseOwner: runtime.workerId,
      leaseToken,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      isLeaseActive: true,
      dbNow: new Date(),
    };
    const parentRunning = {
      ...parentCompleted,
      status: ExecutionStatus.RUNNING,
    };

    const txParentNotRunning = {
      $queryRaw: vi.fn().mockResolvedValueOnce([parentCompleted]),
      nodeExecution: { create: vi.fn() },
    };

    const txUnknownNode = {
      $queryRaw: vi.fn().mockResolvedValueOnce([parentRunning]),
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({ definition: validGraphDefinition }),
      },
      nodeExecution: { create: vi.fn() },
    };

    const txMaxAttempts = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([parentRunning])
        .mockResolvedValueOnce([
          {
            id: 'node-exec-1',
            nodeType: 'INPUT',
            status: NodeExecutionStatus.FAILED,
            attempt: 3,
          },
        ]),
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({ definition: validGraphDefinition }),
      },
      nodeExecution: { update: vi.fn() },
      executionEvent: { create: vi.fn() },
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txParentNotRunning),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txUnknownNode))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txMaxAttempts));

    const repo = new NodeExecutionRepository({ $transaction: txMock } as unknown as PrismaClient);

    const parentErr = await repo
      .startNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
      })
      .catch((e: unknown) => e);
    expect(parentErr).toBeInstanceOf(NodeExecutionConflictError);
    expect((parentErr as NodeExecutionConflictError).reason).toBe('EXECUTION_NOT_RUNNING');
    expect(txParentNotRunning.nodeExecution.create).not.toHaveBeenCalled();

    await expect(
      repo.startNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'unlisted-node',
      }),
    ).rejects.toThrow(ResourceNotFoundError);
    expect(txUnknownNode.nodeExecution.create).not.toHaveBeenCalled();

    const maxErr = await repo
      .beginNextNodeAttempt(runtime, {
        executionId: 'exec-1',
        expectedExecutionLeaseToken: leaseToken,
        nodeId: 'input-1',
        maxAttempts: 3,
      })
      .catch((e: unknown) => e);
    expect(maxErr).toBeInstanceOf(NodeExecutionConflictError);
    expect((maxErr as NodeExecutionConflictError).reason).toBe('MAX_ATTEMPTS_EXCEEDED');
    expect(txMaxAttempts.nodeExecution.update).not.toHaveBeenCalled();
    expect(txMaxAttempts.executionEvent.create).not.toHaveBeenCalled();
  });

  it('enforces workspace membership and non-enumerating reads for getNodeExecutionCheckpoint & listNodeExecutionCheckpoints', async () => {
    const prismaDenied = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    await expect(
      new NodeExecutionRepository(prismaDenied).getNodeExecutionCheckpoint(
        actor,
        'exec-1',
        'input-1',
      ),
    ).rejects.toThrow(AccessDeniedError);

    const prismaMissing = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.MEMBER }) },
      nodeExecution: { findFirst: vi.fn().mockResolvedValue(null) },
      execution: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const repoMissing = new NodeExecutionRepository(prismaMissing);

    await expect(
      repoMissing.getNodeExecutionCheckpoint(actor, 'exec-foreign', 'input-1'),
    ).rejects.toThrow(ResourceNotFoundError);
    await expect(repoMissing.listNodeExecutionCheckpoints(actor, 'exec-foreign')).rejects.toThrow(
      ResourceNotFoundError,
    );
  });
});
