import { describe, expect, it, vi } from 'vitest';
import {
  AccessDeniedError,
  appendExecutionEventTx,
  assertValidExecutionTransition,
  buildExecutionLifecycleEventPayload,
  canTransitionExecutionStatus,
  ConflictError,
  DEFAULT_EXECUTION_ERROR_CODE,
  DEFAULT_EXECUTION_LEASE_DURATION_MS,
  DEFAULT_PAGE_LIMIT,
  DEFERRED_EXECUTION_STATUSES,
  EXECUTION_EVENT_PAYLOAD_VERSION,
  EXECUTION_LEASE_RECLAIMED_EVENT_TYPE,
  EXECUTION_LIFECYCLE_EVENT_TYPES,
  ExecutionEventRepository,
  ExecutionLifecycleRepository,
  ExecutionStatus,
  ExecutionTransitionConflictError,
  getExecutionLifecycleEventType,
  isTerminalExecutionStatus,
  MAX_EXECUTION_ERROR_CODE_LENGTH,
  MAX_EXECUTION_LEASE_DURATION_MS,
  MAX_EXECUTION_OUTPUT_BYTES,
  MAX_EXECUTION_OUTPUT_DEPTH,
  MAX_PAGE_LIMIT,
  MAX_WORKER_ID_LENGTH,
  MIN_EXECUTION_LEASE_DURATION_MS,
  parseAndSanitizeExecutionError,
  parseAndValidateExecutionOutput,
  PERMITTED_EXECUTION_TRANSITIONS,
  Prisma,
  ResourceNotFoundError,
  TERMINAL_EXECUTION_STATUSES,
  validateExecutionLeaseDurationMs,
  validateExecutionRuntimeContext,
  validateExpectedExecutionLeaseToken,
  ValidationFailedError,
  WorkspaceRole,
  type CompleteExecutionInput,
  type FailExecutionInput,
  type PrismaClient,
  type TrustedExecutionRuntimeContext,
} from '../src/index.js';

function createPrismaKnownError(code: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Prisma constraint error', {
    code,
    clientVersion: '7.9.1',
  });
}

describe('Execution transition policy, runtime validation & payload helpers', () => {
  describe('PERMITTED_EXECUTION_TRANSITIONS & assertValidExecutionTransition', () => {
    it('permits only PENDING->RUNNING, RUNNING->COMPLETED, and RUNNING->FAILED', () => {
      expect(canTransitionExecutionStatus(ExecutionStatus.PENDING, ExecutionStatus.RUNNING)).toBe(
        true,
      );
      expect(canTransitionExecutionStatus(ExecutionStatus.RUNNING, ExecutionStatus.COMPLETED)).toBe(
        true,
      );
      expect(canTransitionExecutionStatus(ExecutionStatus.RUNNING, ExecutionStatus.FAILED)).toBe(
        true,
      );

      expect(() =>
        assertValidExecutionTransition(ExecutionStatus.PENDING, ExecutionStatus.RUNNING),
      ).not.toThrow();
      expect(() =>
        assertValidExecutionTransition(ExecutionStatus.RUNNING, ExecutionStatus.COMPLETED),
      ).not.toThrow();
      expect(() =>
        assertValidExecutionTransition(ExecutionStatus.RUNNING, ExecutionStatus.FAILED),
      ).not.toThrow();
    });

    it('rejects invalid transitions, repeated starts, terminal overwrites, and deferred statuses', () => {
      expect(EXECUTION_LIFECYCLE_EVENT_TYPES).toEqual([
        'EXECUTION_STARTED',
        'EXECUTION_COMPLETED',
        'EXECUTION_FAILED',
      ]);
      expect(PERMITTED_EXECUTION_TRANSITIONS[ExecutionStatus.PAUSED]).toEqual([]);
      expect(PERMITTED_EXECUTION_TRANSITIONS[ExecutionStatus.WAITING_FOR_APPROVAL]).toEqual([]);
      expect(PERMITTED_EXECUTION_TRANSITIONS[ExecutionStatus.CANCELLED]).toEqual([]);
      expect(isTerminalExecutionStatus(ExecutionStatus.COMPLETED)).toBe(true);
      expect(isTerminalExecutionStatus(ExecutionStatus.FAILED)).toBe(true);
      expect(isTerminalExecutionStatus(ExecutionStatus.CANCELLED)).toBe(true);
      expect(DEFERRED_EXECUTION_STATUSES.has(ExecutionStatus.PAUSED)).toBe(true);
      expect(TERMINAL_EXECUTION_STATUSES.has(ExecutionStatus.PENDING)).toBe(false);

      const assertConflictReason = (
        from: ExecutionStatus,
        to: ExecutionStatus,
        expectedReason: string,
      ) => {
        let caught: unknown;
        try {
          assertValidExecutionTransition(from, to);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ExecutionTransitionConflictError);
        expect((caught as ExecutionTransitionConflictError).reason).toBe(expectedReason);
      };

      assertConflictReason(
        ExecutionStatus.PENDING,
        ExecutionStatus.COMPLETED,
        'INVALID_TRANSITION',
      );
      assertConflictReason(ExecutionStatus.PENDING, ExecutionStatus.FAILED, 'INVALID_TRANSITION');
      assertConflictReason(ExecutionStatus.RUNNING, ExecutionStatus.RUNNING, 'ALREADY_RUNNING');
      assertConflictReason(ExecutionStatus.COMPLETED, ExecutionStatus.RUNNING, 'ALREADY_TERMINAL');
      assertConflictReason(ExecutionStatus.COMPLETED, ExecutionStatus.FAILED, 'ALREADY_TERMINAL');
      assertConflictReason(ExecutionStatus.FAILED, ExecutionStatus.COMPLETED, 'ALREADY_TERMINAL');
      assertConflictReason(ExecutionStatus.FAILED, ExecutionStatus.RUNNING, 'ALREADY_TERMINAL');
      assertConflictReason(ExecutionStatus.RUNNING, ExecutionStatus.PAUSED, 'DEFERRED_STATE');
      assertConflictReason(
        ExecutionStatus.WAITING_FOR_APPROVAL,
        ExecutionStatus.RUNNING,
        'DEFERRED_STATE',
      );

      expect(getExecutionLifecycleEventType(ExecutionStatus.RUNNING)).toBe('EXECUTION_STARTED');
      expect(getExecutionLifecycleEventType(ExecutionStatus.COMPLETED)).toBe('EXECUTION_COMPLETED');
      expect(getExecutionLifecycleEventType(ExecutionStatus.FAILED)).toBe('EXECUTION_FAILED');
      expect(() => getExecutionLifecycleEventType(ExecutionStatus.PAUSED)).toThrow(
        ExecutionTransitionConflictError,
      );
    });
  });

  describe('validateExecutionRuntimeContext', () => {
    it('accepts valid internal worker IDs and rejects invalid contexts', () => {
      expect(validateExecutionRuntimeContext({ workerId: 'worker-node-1:pid/9@host' })).toEqual({
        workerId: 'worker-node-1:pid/9@host',
      });
      expect(
        validateExecutionRuntimeContext({ workerId: 'w'.repeat(MAX_WORKER_ID_LENGTH) }).workerId,
      ).toHaveLength(MAX_WORKER_ID_LENGTH);

      for (const bad of [
        undefined,
        null,
        [],
        {},
        { workerId: '' },
        { workerId: '   ' },
        { workerId: 'worker with space' },
        { workerId: 'w'.repeat(MAX_WORKER_ID_LENGTH + 1) },
        { workerId: 42 },
      ]) {
        expect(() => validateExecutionRuntimeContext(bad)).toThrow(ValidationFailedError);
      }
    });
  });

  describe('parseAndValidateExecutionOutput', () => {
    it('preserves DbNull for omitted output vs JsonNull for explicit null and validates JSON bounds', () => {
      expect(parseAndValidateExecutionOutput({})).toBe(Prisma.DbNull);
      expect(parseAndValidateExecutionOutput({ output: undefined })).toBe(Prisma.DbNull);
      expect(parseAndValidateExecutionOutput({ output: null })).toBe(Prisma.JsonNull);
      expect(parseAndValidateExecutionOutput({ output: { ok: true, count: -0 } })).toEqual({
        ok: true,
        count: 0,
      });

      const circular: Record<string, unknown> = {};
      circular.self = circular;

      for (const bad of [Number.NaN, () => 'x', new Date(), { bad: undefined }, circular]) {
        expect(() => parseAndValidateExecutionOutput({ output: bad })).toThrow(
          ValidationFailedError,
        );
      }

      let deep: unknown = 'leaf';
      for (let i = 0; i <= MAX_EXECUTION_OUTPUT_DEPTH + 1; i += 1) {
        deep = { next: deep };
      }
      expect(() => parseAndValidateExecutionOutput({ output: deep })).toThrow(
        ValidationFailedError,
      );

      expect(() =>
        parseAndValidateExecutionOutput({
          output: { large: 'a'.repeat(MAX_EXECUTION_OUTPUT_BYTES) },
        }),
      ).toThrow(ValidationFailedError);
    });
  });

  describe('parseAndSanitizeExecutionError', () => {
    it('sanitizes strings, Error instances, and structured failure payloads cleanly', () => {
      const fromErr = parseAndSanitizeExecutionError(
        new Error(
          'Downstream failed postgresql://admin:secret@db.internal:5432/prod Bearer tok123\n at run (/app/index.ts:10)',
        ),
      );
      expect(fromErr.summary.code).toBe(DEFAULT_EXECUTION_ERROR_CODE);
      expect(fromErr.summary.message).not.toContain('secret');
      expect(fromErr.summary.message).not.toContain('tok123');
      expect(fromErr.summary.message).not.toContain('index.ts');
      expect(fromErr.summary.message).toContain('postgresql://[REDACTED]');
      expect(fromErr.persistenceValue).toEqual(fromErr.summary);

      const structured = parseAndSanitizeExecutionError({
        code: 'LLM_TIMEOUT',
        message: 'Provider timed out password=abc',
        retryable: true,
        details: { nodeId: 'llm-1', latencyMs: 3000 },
      });
      expect(structured.summary).toEqual({
        code: 'LLM_TIMEOUT',
        message: 'Provider timed out password=[REDACTED]',
        retryable: true,
      });
      expect(structured.persistenceValue).toEqual({
        code: 'LLM_TIMEOUT',
        message: 'Provider timed out password=[REDACTED]',
        retryable: true,
        details: { nodeId: 'llm-1', latencyMs: 3000 },
      });

      for (const bad of [
        null,
        undefined,
        '',
        '   ',
        123,
        [],
        { message: '' },
        { message: 'ok', code: 'bad code space' },
        { message: 'ok', code: 'c'.repeat(MAX_EXECUTION_ERROR_CODE_LENGTH + 1) },
        { message: 'ok', retryable: 'yes' },
        { message: 'ok', details: () => 'bad' },
      ]) {
        expect(() => parseAndSanitizeExecutionError(bad)).toThrow(ValidationFailedError);
      }
    });
  });

  describe('ExecutionEvent payload builder & sequence appender', () => {
    it('builds versioned lifecycle payload and inserts monotonic sequence number', async () => {
      const payload = buildExecutionLifecycleEventPayload({
        workerId: 'worker-1',
        fromStatus: ExecutionStatus.PENDING,
        toStatus: ExecutionStatus.RUNNING,
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
      });
      expect(payload).toEqual({
        schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
        workerId: 'worker-1',
        fromStatus: ExecutionStatus.PENDING,
        toStatus: ExecutionStatus.RUNNING,
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
      });
      expect('input' in payload).toBe(false);

      const createdAt = new Date('2026-12-02T10:00:00.000Z');
      const txMock = {
        $queryRaw: vi.fn().mockResolvedValue([{ maxSequence: 2 }]),
        executionEvent: {
          create: vi.fn().mockResolvedValue({
            id: 'evt-3',
            executionId: 'exec-1',
            type: 'EXECUTION_STARTED',
            payload,
            sequence: 3,
            createdAt,
          }),
        },
      } as unknown as PrismaClient;

      const evt = await appendExecutionEventTx(txMock, {
        executionId: 'exec-1',
        type: 'EXECUTION_STARTED',
        payload,
      });
      expect(evt.sequence).toBe(3);
      expect(txMock.executionEvent.create).toHaveBeenCalledWith({
        data: {
          executionId: 'exec-1',
          type: 'EXECUTION_STARTED',
          payload,
          sequence: 3,
        },
        select: {
          id: true,
          executionId: true,
          type: true,
          payload: true,
          sequence: true,
          createdAt: true,
        },
      });
    });

    it('maps P2002 sequence conflict into ConflictError', async () => {
      const txMock = {
        $queryRaw: vi.fn().mockResolvedValue([{ maxSequence: 0 }]),
        executionEvent: {
          create: vi.fn().mockRejectedValue(createPrismaKnownError('P2002')),
        },
      } as unknown as PrismaClient;

      await expect(
        appendExecutionEventTx(txMock, {
          executionId: 'exec-1',
          type: 'EXECUTION_STARTED',
          payload: {},
        }),
      ).rejects.toThrow(ConflictError);
    });
  });
});

describe('ExecutionLifecycleRepository & ExecutionEventRepository (mocked unit behavior)', () => {
  const runtime: TrustedExecutionRuntimeContext = { workerId: 'worker-unit-1' };
  const actor = { actorUserId: 'user-1', workspaceId: 'ws-1' };

  it('rejects malformed runtime, executionId, output, and error inputs before database writes', async () => {
    const prismaMock = {
      $transaction: vi.fn(),
      execution: { findUnique: vi.fn(), findFirst: vi.fn() },
      executionEvent: { findFirst: vi.fn(), findMany: vi.fn() },
      workspaceMember: { findUnique: vi.fn() },
    } as unknown as PrismaClient;

    const lifecycleRepo = new ExecutionLifecycleRepository(prismaMock);
    const eventRepo = new ExecutionEventRepository(prismaMock);

    await expect(
      lifecycleRepo.startExecution({ workerId: '' }, { executionId: 'exec-1' }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(lifecycleRepo.startExecution(runtime, { executionId: '' })).rejects.toThrow(
      ValidationFailedError,
    );
    await expect(
      lifecycleRepo.completeExecution(runtime, {
        executionId: 'exec-1',
        output: Number.NaN,
      } as CompleteExecutionInput),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      lifecycleRepo.failExecution(runtime, {
        executionId: 'exec-1',
        error: '   ',
      } as FailExecutionInput),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      eventRepo.listExecutionEvents(actor, 'exec-1', {
        limit: DEFAULT_PAGE_LIMIT + MAX_PAGE_LIMIT,
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(eventRepo.getExecutionEvent(actor, 'exec-1', '')).rejects.toThrow(
      ValidationFailedError,
    );

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.workspaceMember.findUnique).not.toHaveBeenCalled();
  });

  it('rejects missing executions and invalid state transitions without mutating state or writing events', async () => {
    const txMissing = {
      $queryRaw: vi.fn().mockResolvedValueOnce([]),
      execution: { update: vi.fn() },
      executionEvent: { create: vi.fn() },
    };

    const txInvalidCompleted = {
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: 'exec-1',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          dbNow: new Date(),
        },
      ]),
      execution: { update: vi.fn() },
      executionEvent: { create: vi.fn() },
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txMissing))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txInvalidCompleted),
      );

    const repo = new ExecutionLifecycleRepository({
      $transaction: txMock,
    } as unknown as PrismaClient);

    await expect(repo.startExecution(runtime, { executionId: 'missing-id' })).rejects.toThrow(
      ResourceNotFoundError,
    );
    expect(txMissing.execution.update).not.toHaveBeenCalled();

    await expect(
      repo.completeExecution(runtime, {
        executionId: 'exec-1',
        expectedLeaseToken: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    ).rejects.toThrow(ExecutionTransitionConflictError);
    expect(txInvalidCompleted.execution.update).not.toHaveBeenCalled();
    expect(txInvalidCompleted.executionEvent.create).not.toHaveBeenCalled();
  });

  it('enforces tenant-scoped reads and non-enumerating errors in ExecutionEventRepository', async () => {
    const prismaNoMember = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const repoNoMember = new ExecutionEventRepository(prismaNoMember);

    await expect(repoNoMember.listExecutionEvents(actor, 'exec-1')).rejects.toThrow(
      AccessDeniedError,
    );

    const prismaCrossTenant = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.MEMBER }) },
      execution: { findFirst: vi.fn().mockResolvedValue(null) },
      executionEvent: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const repoCrossTenant = new ExecutionEventRepository(prismaCrossTenant);

    await expect(repoCrossTenant.listExecutionEvents(actor, 'exec-other')).rejects.toThrow(
      ResourceNotFoundError,
    );
    await expect(repoCrossTenant.getExecutionEvent(actor, 'exec-1', 'evt-other')).rejects.toThrow(
      ResourceNotFoundError,
    );
  });

  it('validates worker execution lease durations, tokens, and fencing conflicts cleanly', async () => {
    expect(validateExecutionLeaseDurationMs(undefined)).toBe(DEFAULT_EXECUTION_LEASE_DURATION_MS);
    expect(validateExecutionLeaseDurationMs(MIN_EXECUTION_LEASE_DURATION_MS)).toBe(
      MIN_EXECUTION_LEASE_DURATION_MS,
    );
    expect(validateExecutionLeaseDurationMs(MAX_EXECUTION_LEASE_DURATION_MS)).toBe(
      MAX_EXECUTION_LEASE_DURATION_MS,
    );
    for (const badMs of [0, -5, 999, MAX_EXECUTION_LEASE_DURATION_MS + 1, 1.5, '1000']) {
      expect(() => validateExecutionLeaseDurationMs(badMs)).toThrow(ValidationFailedError);
    }

    expect(() => validateExpectedExecutionLeaseToken('not-a-uuid')).toThrow(ValidationFailedError);
    expect(EXECUTION_LEASE_RECLAIMED_EVENT_TYPE).toBe('EXECUTION_LEASE_RECLAIMED');

    const staleToken = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const txStaleComplete = {
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: 'exec-1',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          status: ExecutionStatus.RUNNING,
          triggerType: 'MANUAL',
          leaseOwner: 'worker-other',
          leaseToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          leaseExpiresAt: new Date(Date.now() + 60_000),
          isLeaseActive: true,
          dbNow: new Date(),
        },
      ]),
      execution: { update: vi.fn() },
      executionEvent: { create: vi.fn() },
    };

    const repo = new ExecutionLifecycleRepository({
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(txStaleComplete)),
    } as unknown as PrismaClient);

    const conflictErr = await repo
      .completeExecution(runtime, {
        executionId: 'exec-1',
        expectedLeaseToken: staleToken,
        output: { ok: true },
      })
      .catch((e: unknown) => e);
    expect(conflictErr).toBeInstanceOf(ExecutionTransitionConflictError);
    expect((conflictErr as ExecutionTransitionConflictError).reason).toBe('LEASE_CONFLICT');
    expect(txStaleComplete.execution.update).not.toHaveBeenCalled();
  });
});
