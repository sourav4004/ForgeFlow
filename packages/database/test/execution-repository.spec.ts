import { describe, expect, it, vi } from 'vitest';
import {
  AccessDeniedError,
  buildExecutionRequestedOutboxPayload,
  classifyOutboxUniqueConflict,
  ConflictError,
  computeExecutionRequestFingerprint,
  DEFAULT_PAGE_LIMIT,
  deriveNamespacedOutboxIdempotencyKey,
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  EXECUTION_REQUESTED_PAYLOAD_VERSION,
  ExecutionRepository,
  ExecutionStatus,
  insertExecutionRequestedOutboxEvent,
  isOutboxIdempotencyConflict,
  MAX_EXECUTION_INPUT_BYTES,
  MAX_EXECUTION_INPUT_DEPTH,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_PAGE_LIMIT,
  OutboxStatus,
  parseAndValidateExecutionJsonInput,
  Prisma,
  ResourceNotFoundError,
  ValidationFailedError,
  validateExecutionTriggerType,
  validateIdempotencyKey,
  WorkflowRuntimeUnsupportedError,
  WorkspaceRole,
  type CreateExecutionRequestInput,
  type PrismaClient,
} from '../src/index.js';

const VALID_LINEAR_DEFINITION = {
  nodes: [
    {
      id: 'input-1',
      type: 'INPUT',
      position: { x: 0, y: 0 },
      config: { fields: [{ name: 'hello', type: 'string', required: false }] },
    },
    {
      id: 'tx-1',
      type: 'TRANSFORM',
      position: { x: 200, y: 0 },
      config: {
        rules: [
          { operation: 'json_set', targetKey: 'ok', value: { type: 'literal', value: true } },
        ],
      },
    },
    {
      id: 'output-1',
      type: 'OUTPUT',
      position: { x: 400, y: 0 },
      config: {
        payloadMapping: {
          ok: {
            type: 'reference',
            reference: { source: 'node_output', nodeId: 'tx-1', path: ['ok'] },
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

function createPrismaKnownError(
  code: string,
  meta?: Record<string, unknown>,
  message = 'Prisma known error',
): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: '7.9.1',
    ...(meta !== undefined ? { meta } : {}),
  });
}

describe('Execution validation and outbox helpers', () => {
  describe('validateExecutionTriggerType', () => {
    it('defaults omitted triggerType to MANUAL and accepts explicit MANUAL', () => {
      expect(validateExecutionTriggerType(undefined)).toBe('MANUAL');
      expect(validateExecutionTriggerType('MANUAL')).toBe('MANUAL');
    });

    it('rejects unsupported trigger types including WEBHOOK, CRON, SCHEDULE, and non-strings', () => {
      for (const bad of ['WEBHOOK', 'CRON', 'SCHEDULE', 'manual', '', null, 123]) {
        expect(() => validateExecutionTriggerType(bad)).toThrow(ValidationFailedError);
      }
    });
  });

  describe('validateIdempotencyKey & deriveNamespacedOutboxIdempotencyKey', () => {
    it('accepts non-empty valid bounded keys up to max length', () => {
      expect(validateIdempotencyKey('req_123:abc-XYZ.01')).toBe('req_123:abc-XYZ.01');
      expect(validateIdempotencyKey('k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH))).toBe(
        'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH),
      );
    });

    it('rejects omitted, undefined, null, empty, whitespace, oversized, non-string, or invalid-character keys', () => {
      for (const bad of [
        undefined,
        null,
        '',
        '   ',
        'bad key with space',
        'key/with/slash',
        'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1),
        42,
        {},
        [],
      ]) {
        expect(() => validateIdempotencyKey(bad)).toThrow(ValidationFailedError);
      }
    });

    it('produces deterministic, fixed-length, workspace-isolated outbox keys', () => {
      const k1 = deriveNamespacedOutboxIdempotencyKey('ws-a', 'same-key');
      const k2 = deriveNamespacedOutboxIdempotencyKey('ws-a', 'same-key');
      const kOther = deriveNamespacedOutboxIdempotencyKey('ws-b', 'same-key');

      expect(k1).toBe(k2);
      expect(k1).not.toBe(kOther);
      expect(k1).toMatch(/^exec_req_v1:[0-9a-f]{64}$/);
      expect(kOther).toMatch(/^exec_req_v1:[0-9a-f]{64}$/);
    });
  });

  describe('parseAndValidateExecutionJsonInput', () => {
    it('distinguishes omitted input (Prisma.DbNull) from explicit null (Prisma.JsonNull) and empty object', () => {
      const omitted = parseAndValidateExecutionJsonInput({});
      const explicitUndefined = parseAndValidateExecutionJsonInput({ input: undefined });
      const explicitNull = parseAndValidateExecutionJsonInput({ input: null });
      const emptyObj = parseAndValidateExecutionJsonInput({ input: {} });

      expect(omitted.persistenceValue).toBe(Prisma.DbNull);
      expect(omitted.canonicalDescriptor).toEqual({ present: false });

      expect(explicitUndefined.persistenceValue).toBe(Prisma.DbNull);
      expect(explicitUndefined.canonicalDescriptor).toEqual({ present: false });

      expect(explicitNull.persistenceValue).toBe(Prisma.JsonNull);
      expect(explicitNull.canonicalDescriptor).toEqual({ present: true, canonicalJson: 'null' });

      expect(emptyObj.persistenceValue).toEqual({});
      expect(emptyObj.canonicalDescriptor).toEqual({ present: true, canonicalJson: '{}' });
    });

    it('canonicalizes object key order identically and normalizes -0 to 0', () => {
      const first = parseAndValidateExecutionJsonInput({
        input: { b: -0, a: [{ z: 1, m: true }] },
      });
      const second = parseAndValidateExecutionJsonInput({
        input: { a: [{ m: true, z: 1 }], b: 0 },
      });

      expect(first.canonicalDescriptor).toEqual(second.canonicalDescriptor);
      expect(first.canonicalDescriptor).toEqual({
        present: true,
        canonicalJson: '{"a":[{"m":true,"z":1}],"b":0}',
      });
    });

    it('rejects non-JSON values, non-plain objects, circular objects, and sparse arrays', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      const sparse = new Array(2);
      sparse[0] = 'ok';

      const badValues: unknown[] = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        10n,
        Symbol('s'),
        () => 'fn',
        new Date('2026-01-01T00:00:00Z'),
        new Map([['a', 1]]),
        /regex/,
        { nested: undefined },
        [1, undefined],
        circular,
        sparse,
      ];

      for (const bad of badValues) {
        expect(() => parseAndValidateExecutionJsonInput({ input: bad })).toThrow(
          ValidationFailedError,
        );
      }
    });

    it('enforces maximum nesting depth and maximum UTF-8 serialized byte size', () => {
      let deep: unknown = 'leaf';
      for (let i = 0; i <= MAX_EXECUTION_INPUT_DEPTH + 1; i += 1) {
        deep = { child: deep };
      }
      expect(() => parseAndValidateExecutionJsonInput({ input: deep })).toThrow(
        ValidationFailedError,
      );

      const oversized = { text: 'a'.repeat(MAX_EXECUTION_INPUT_BYTES) };
      expect(() => parseAndValidateExecutionJsonInput({ input: oversized })).toThrow(
        ValidationFailedError,
      );
    });
  });

  describe('computeExecutionRequestFingerprint', () => {
    it('changes fingerprint when actor, version, triggerType, or input changes', () => {
      const base = computeExecutionRequestFingerprint({
        actorUserId: 'user-1',
        workspaceId: 'ws-1',
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        triggerType: 'MANUAL',
        inputDescriptor: { present: true, canonicalJson: '{"x":1}' },
      });

      expect(
        computeExecutionRequestFingerprint({
          actorUserId: 'user-2',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          triggerType: 'MANUAL',
          inputDescriptor: { present: true, canonicalJson: '{"x":1}' },
        }),
      ).not.toBe(base);

      expect(
        computeExecutionRequestFingerprint({
          actorUserId: 'user-1',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-2',
          triggerType: 'MANUAL',
          inputDescriptor: { present: true, canonicalJson: '{"x":1}' },
        }),
      ).not.toBe(base);

      expect(
        computeExecutionRequestFingerprint({
          actorUserId: 'user-1',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          triggerType: 'MANUAL',
          inputDescriptor: { present: false },
        }),
      ).not.toBe(base);
    });
  });

  describe('Outbox payload builder, writer, and P2002 classification', () => {
    it('builds versioned payload without duplicating execution input and inserts PENDING row with nextRetryAt', async () => {
      const payload = buildExecutionRequestedOutboxPayload({
        executionId: 'exec-1',
        workspaceId: 'ws-1',
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        triggerType: 'MANUAL',
        requestedByUserId: 'user-1',
        requestFingerprint: 'fp-123',
      });

      expect(payload).toEqual({
        schemaVersion: EXECUTION_REQUESTED_PAYLOAD_VERSION,
        executionId: 'exec-1',
        workspaceId: 'ws-1',
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        triggerType: 'MANUAL',
        requestedByUserId: 'user-1',
        requestFingerprint: 'fp-123',
      });
      expect('input' in payload).toBe(false);

      const dueAt = new Date('2026-12-01T10:00:00.000Z');
      const createMock = vi.fn().mockResolvedValue({
        id: 'outbox-1',
        eventType: EXECUTION_REQUESTED_EVENT_TYPE,
        status: OutboxStatus.PENDING,
        retryCount: 0,
        nextRetryAt: dueAt,
        createdAt: dueAt,
      });

      const txMock = { outboxEvent: { create: createMock } } as unknown as PrismaClient;
      const inserted = await insertExecutionRequestedOutboxEvent(txMock, {
        executionId: 'exec-1',
        workspaceId: 'ws-1',
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        triggerType: 'MANUAL',
        requestedByUserId: 'user-1',
        requestFingerprint: 'fp-123',
        idempotencyKey: 'exec_req_v1:abc',
        nextRetryAt: dueAt,
      });

      expect(inserted.id).toBe('outbox-1');
      expect(createMock).toHaveBeenCalledWith({
        data: {
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: 'exec-1',
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload,
          idempotencyKey: 'exec_req_v1:abc',
          status: OutboxStatus.PENDING,
          retryCount: 0,
          nextRetryAt: dueAt,
        },
        select: {
          id: true,
          eventType: true,
          status: true,
          retryCount: true,
          nextRetryAt: true,
          createdAt: true,
        },
      });
    });

    it('rejects empty or whitespace idempotencyKey before calling outboxEvent.create', async () => {
      const createMock = vi.fn();
      const txMock = { outboxEvent: { create: createMock } } as unknown as PrismaClient;

      await expect(
        insertExecutionRequestedOutboxEvent(txMock, {
          executionId: 'exec-1',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          triggerType: 'MANUAL',
          requestedByUserId: 'user-1',
          requestFingerprint: 'fp-123',
          idempotencyKey: '   ',
          nextRetryAt: new Date(),
        }),
      ).rejects.toThrow(ValidationFailedError);

      expect(createMock).not.toHaveBeenCalled();
    });

    it('classifies P2002 conflicts using structured metadata without relying solely on error text', () => {
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2002', { target: ['idempotencyKey'] }),
        ),
      ).toBe('confirmed');
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2002', {
            modelName: 'OutboxEvent',
            driverAdapterError: { cause: { constraint: { fields: ['"idempotencyKey"'] } } },
          }),
        ),
      ).toBe('confirmed');
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2002', {
            driverAdapterError: {
              cause: { constraint: { index: 'OutboxEvent_idempotencyKey_key' } },
            },
          }),
        ),
      ).toBe('confirmed');

      // Message-only P2002 without structured metadata is never trusted as confirmed from text alone
      const messageOnlyError = createPrismaKnownError(
        'P2002',
        undefined,
        'Unique constraint failed on OutboxEvent_idempotencyKey_key',
      );
      expect(isOutboxIdempotencyConflict(messageOnlyError)).toBe(false);
      expect(classifyOutboxUniqueConflict(messageOnlyError)).toBe('candidate_unstructured_p2002');
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2002', { driverAdapterError: { unexpected: true } }),
        ),
      ).toBe('candidate_unstructured_p2002');

      // Unrelated structured constraints are rejected as non-idempotency conflicts
      expect(
        classifyOutboxUniqueConflict(createPrismaKnownError('P2002', { target: ['email'] })),
      ).toBe('not_idempotency_conflict');
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2002', {
            modelName: 'Execution',
            driverAdapterError: { cause: { constraint: { fields: ['idempotencyKey'] } } },
          }),
        ),
      ).toBe('not_idempotency_conflict');
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2002', {
            modelName: 'OutboxEvent',
            driverAdapterError: {
              cause: { constraint: { fields: ['aggregateType', 'aggregateId'] } },
            },
          }),
        ),
      ).toBe('not_idempotency_conflict');
      expect(
        classifyOutboxUniqueConflict(
          createPrismaKnownError('P2025', { target: ['idempotencyKey'] }),
        ),
      ).toBe('not_idempotency_conflict');
      expect(classifyOutboxUniqueConflict(new Error('other'))).toBe('not_idempotency_conflict');
    });
  });
});

describe('ExecutionRepository (mocked unit behavior)', () => {
  const actor = { actorUserId: 'user-1', workspaceId: 'ws-1' };

  it('rejects missing, invalid actor/resource IDs, unsupported triggerType, and missing/invalid idempotencyKey before invoking Prisma delegates', async () => {
    const prismaMock = {
      $transaction: vi.fn(),
      workspaceMember: { findUnique: vi.fn() },
      workflowVersion: { findFirst: vi.fn() },
      execution: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
      outboxEvent: { create: vi.fn(), findUnique: vi.fn() },
    } as unknown as PrismaClient;

    const repo = new ExecutionRepository(prismaMock);

    await expect(
      repo.createExecutionRequest(
        { actorUserId: '', workspaceId: 'ws-1' },
        { workflowId: 'wf-1', workflowVersionId: 'ver-1', idempotencyKey: 'valid-key-1' },
      ),
    ).rejects.toThrow(AccessDeniedError);

    for (const invalidKey of [undefined, null, '', '   ', 'bad key', 'k'.repeat(129), 99]) {
      const badInput = {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        ...(invalidKey !== undefined ? { idempotencyKey: invalidKey } : {}),
      } as unknown as CreateExecutionRequestInput;

      await expect(repo.createExecutionRequest(actor, badInput)).rejects.toThrow(
        ValidationFailedError,
      );
    }

    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        triggerType: 'WEBHOOK',
        idempotencyKey: 'valid-key-1',
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(
      repo.listExecutions(actor, { limit: DEFAULT_PAGE_LIMIT + MAX_PAGE_LIMIT }),
    ).rejects.toThrow(ValidationFailedError);

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.workspaceMember.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.workflowVersion.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.execution.create).not.toHaveBeenCalled();
    expect(prismaMock.outboxEvent.create).not.toHaveBeenCalled();
  });

  it('recovers concurrent P2002 conflicts via re-authorization and full identity/fingerprint verification', async () => {
    const createdAt = new Date('2026-12-01T10:00:00.000Z');
    const fingerprint = computeExecutionRequestFingerprint({
      actorUserId: actor.actorUserId,
      workspaceId: actor.workspaceId,
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      triggerType: 'MANUAL',
      inputDescriptor: { present: true, canonicalJson: '{"hello":"world"}' },
    });

    const existingExecution = {
      id: 'exec-winner',
      workspaceId: actor.workspaceId,
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      status: ExecutionStatus.PENDING,
      triggerType: 'MANUAL',
      input: { hello: 'world' },
      output: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt,
    };

    const txConflict = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: VALID_LINEAR_DEFINITION,
        }),
      },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(
          createPrismaKnownError('P2002', {
            driverAdapterError: { cause: { constraint: { fields: ['idempotencyKey'] } } },
          }),
        ),
      },
      execution: { create: vi.fn().mockResolvedValue(existingExecution) },
    };

    const txRecovery = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'outbox-winner',
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: 'exec-winner',
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload: {
            schemaVersion: EXECUTION_REQUESTED_PAYLOAD_VERSION,
            executionId: 'exec-winner',
            workspaceId: actor.workspaceId,
            workflowId: 'wf-1',
            workflowVersionId: 'ver-1',
            triggerType: 'MANUAL',
            requestedByUserId: actor.actorUserId,
            requestFingerprint: fingerprint,
          },
        }),
      },
      execution: { findFirst: vi.fn().mockResolvedValue(existingExecution) },
    };

    const transactionMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txConflict))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txRecovery));

    const repo = new ExecutionRepository({
      $transaction: transactionMock,
    } as unknown as PrismaClient);

    const result = await repo.createExecutionRequest(actor, {
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      input: { hello: 'world' },
      idempotencyKey: 'concurrent-retry-1',
    });

    expect(result.status).toBe('reused_existing');
    expect(result.execution.id).toBe('exec-winner');
    expect(result.outboxEventId).toBe('outbox-winner');
    expect(transactionMock).toHaveBeenCalledTimes(2);
    expect(txRecovery.workspaceMember.findUnique).toHaveBeenCalledTimes(1);
    expect(txRecovery.execution.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'exec-winner',
          workspaceId: actor.workspaceId,
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          triggerType: 'MANUAL',
        },
      }),
    );
  });

  it('handles missing/malformed P2002 metadata fail-closed: only replays on exact authorized proof and rejects missing/revoked/unrelated cases', async () => {
    const fingerprint = computeExecutionRequestFingerprint({
      actorUserId: actor.actorUserId,
      workspaceId: actor.workspaceId,
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      triggerType: 'MANUAL',
      inputDescriptor: { present: false },
    });

    const existingExecution = {
      id: 'exec-winner',
      workspaceId: actor.workspaceId,
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      status: ExecutionStatus.PENDING,
      triggerType: 'MANUAL',
      input: null,
      output: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
    };

    const txUnstructuredConflict = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: VALID_LINEAR_DEFINITION,
        }),
      },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi
          .fn()
          .mockRejectedValue(
            createPrismaKnownError('P2002', { malformed: 'unknown-shape' }, 'ambiguous conflict'),
          ),
      },
      execution: { create: vi.fn().mockResolvedValue(existingExecution) },
    };

    const txMissingRow = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      outboxEvent: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const txUnauthorized = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const txExactMatch = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'outbox-winner',
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: 'exec-winner',
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload: {
            schemaVersion: EXECUTION_REQUESTED_PAYLOAD_VERSION,
            executionId: 'exec-winner',
            workspaceId: actor.workspaceId,
            workflowId: 'wf-1',
            workflowVersionId: 'ver-1',
            triggerType: 'MANUAL',
            requestedByUserId: actor.actorUserId,
            requestFingerprint: fingerprint,
          },
        }),
      },
      execution: { findFirst: vi.fn().mockResolvedValue(existingExecution) },
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txUnstructuredConflict),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txMissingRow))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txUnstructuredConflict),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txUnauthorized))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txUnstructuredConflict),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txExactMatch));

    const repo = new ExecutionRepository({ $transaction: txMock } as unknown as PrismaClient);

    // 1. Malformed metadata with no matching OutboxEvent -> ConflictError (no replay)
    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        idempotencyKey: 'unstructured-1',
      }),
    ).rejects.toThrow(ConflictError);

    // 2. Malformed metadata where actor membership vanished -> AccessDeniedError (no replay)
    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        idempotencyKey: 'unstructured-2',
      }),
    ).rejects.toThrow(AccessDeniedError);

    // 3. Malformed metadata where independent authorized DB proof matches -> reused_existing
    const recovered = await repo.createExecutionRequest(actor, {
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      idempotencyKey: 'unstructured-3',
    });
    expect(recovered.status).toBe('reused_existing');
    expect(recovered.execution.id).toBe('exec-winner');
  });

  it('never enters replay recovery for unrelated structured P2002 constraints or infrastructure errors', async () => {
    const unrelatedP2002 = createPrismaKnownError('P2002', {
      modelName: 'OutboxEvent',
      driverAdapterError: { cause: { constraint: { fields: ['aggregateType', 'aggregateId'] } } },
    });

    const txUnrelated = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: VALID_LINEAR_DEFINITION,
        }),
      },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(unrelatedP2002),
      },
      execution: {
        create: vi.fn().mockResolvedValue({ id: 'exec-1', createdAt: new Date() }),
      },
    };

    const txInfra = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: VALID_LINEAR_DEFINITION,
        }),
      },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      execution: {
        create: vi.fn().mockRejectedValue(new Error('connection reset by peer')),
      },
    };

    const transactionMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txUnrelated))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txInfra));

    const repo = new ExecutionRepository({
      $transaction: transactionMock,
    } as unknown as PrismaClient);

    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        idempotencyKey: 'unrelated-constraint-key',
      }),
    ).rejects.toThrow(ConflictError);

    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        idempotencyKey: 'infra-error-key',
      }),
    ).rejects.toThrow('connection reset by peer');

    // Recovery transaction must NOT have been started for either error
    expect(transactionMock).toHaveBeenCalledTimes(2);
  });

  it('rejects new execution requests for unsupported workflow versions without inserting Execution or OutboxEvent, while still allowing matching idempotent replay', async () => {
    const unsupportedDefinition = {
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'topic', type: 'string', required: true }] },
        },
        {
          id: 'output-1',
          type: 'OUTPUT',
          position: { x: 300, y: 0 },
          config: { payloadMapping: { summary: { type: 'literal', value: 'x' } } },
        },
      ],
      edges: [{ id: 'e1', source: 'input-1', target: 'output-1' }],
    };

    const executionCreate = vi.fn();
    const outboxCreate = vi.fn();
    const txReject = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: unsupportedDefinition,
        }),
      },
      outboxEvent: { findUnique: vi.fn().mockResolvedValue(null), create: outboxCreate },
      execution: { create: executionCreate },
    };

    const repoReject = new ExecutionRepository({
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(txReject)),
    } as unknown as PrismaClient);

    await expect(
      repoReject.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        input: { topic: 'hello' },
        idempotencyKey: 'unsupported-new-key',
      }),
    ).rejects.toThrow(WorkflowRuntimeUnsupportedError);
    expect(executionCreate).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();

    const fingerprint = computeExecutionRequestFingerprint({
      actorUserId: actor.actorUserId,
      workspaceId: actor.workspaceId,
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      triggerType: 'MANUAL',
      inputDescriptor: { present: false },
    });
    const txReplay = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: unsupportedDefinition,
        }),
      },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'outbox-legacy',
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: 'exec-legacy',
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload: {
            schemaVersion: EXECUTION_REQUESTED_PAYLOAD_VERSION,
            executionId: 'exec-legacy',
            workspaceId: actor.workspaceId,
            workflowId: 'wf-1',
            workflowVersionId: 'ver-1',
            triggerType: 'MANUAL',
            requestedByUserId: actor.actorUserId,
            requestFingerprint: fingerprint,
          },
        }),
      },
      execution: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'exec-legacy',
          workspaceId: actor.workspaceId,
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          status: ExecutionStatus.COMPLETED,
          triggerType: 'MANUAL',
          input: null,
          output: { ok: true },
          error: null,
          startedAt: new Date(),
          completedAt: new Date(),
          createdAt: new Date(),
        }),
      },
    };
    const repoReplay = new ExecutionRepository({
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(txReplay)),
    } as unknown as PrismaClient);

    const replayed = await repoReplay.createExecutionRequest(actor, {
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      idempotencyKey: 'legacy-replay-key',
    });
    expect(replayed.status).toBe('reused_existing');
    expect(replayed.execution.status).toBe(ExecutionStatus.COMPLETED);
  });

  it('rejects P2002 recovery with ConflictError on fingerprint mismatch and AccessDeniedError if membership was revoked', async () => {
    const p2002 = createPrismaKnownError('P2002', { target: ['idempotencyKey'] });

    const txConflict = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.ADMIN }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-1',
          workflowId: 'wf-1',
          definition: VALID_LINEAR_DEFINITION,
        }),
      },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(p2002),
      },
      execution: {
        create: vi.fn().mockResolvedValue({ id: 'exec-aborted', createdAt: new Date() }),
      },
    };

    const txMismatch = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.ADMIN }) },
      outboxEvent: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'outbox-winner',
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: 'exec-winner',
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload: {
            schemaVersion: EXECUTION_REQUESTED_PAYLOAD_VERSION,
            executionId: 'exec-winner',
            workspaceId: actor.workspaceId,
            workflowId: 'wf-1',
            workflowVersionId: 'ver-1',
            triggerType: 'MANUAL',
            requestedByUserId: actor.actorUserId,
            requestFingerprint: 'different-fingerprint',
          },
        }),
      },
    };

    const txRevoked = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.MEMBER }) },
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txConflict))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txMismatch))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txConflict))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txRevoked));

    const repo = new ExecutionRepository({ $transaction: txMock } as unknown as PrismaClient);

    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        idempotencyKey: 'conflict-key',
      }),
    ).rejects.toThrow(ConflictError);

    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-1',
        workflowVersionId: 'ver-1',
        idempotencyKey: 'conflict-key',
      }),
    ).rejects.toThrow(AccessDeniedError);
  });

  it('enforces tenant-scoped getExecutionById returning ResourceNotFoundError across workspaces', async () => {
    const findFirstMock = vi.fn().mockResolvedValue(null);
    const repo = new ExecutionRepository({
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.MEMBER }) },
      execution: { findFirst: findFirstMock },
    } as unknown as PrismaClient);

    await expect(repo.getExecutionById(actor, 'exec-foreign')).rejects.toThrow(
      ResourceNotFoundError,
    );
    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'exec-foreign', workspaceId: actor.workspaceId },
      }),
    );
  });

  it('rejects valid publishable RAG workflow versions at execution admission with WorkflowRuntimeUnsupportedError', async () => {
    const ragDefinition = {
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
          position: { x: 200, y: 0 },
          config: {
            query: {
              type: 'reference',
              reference: { source: 'input', field: 'question', path: [] },
            },
          },
        },
        {
          id: 'llm-1',
          type: 'LLM',
          position: { x: 400, y: 0 },
          config: {
            provider: 'gemini',
            prompt: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
            },
          },
        },
        {
          id: 'output-1',
          type: 'OUTPUT',
          position: { x: 600, y: 0 },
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
        { id: 'e2', source: 'rag-1', target: 'llm-1' },
        { id: 'e3', source: 'llm-1', target: 'output-1' },
      ],
    };

    const executionCreate = vi.fn();
    const outboxCreate = vi.fn();
    const tx = {
      workspaceMember: { findUnique: vi.fn().mockResolvedValue({ role: WorkspaceRole.OWNER }) },
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'ver-rag-1',
          workflowId: 'wf-rag-1',
          definition: ragDefinition,
        }),
      },
      outboxEvent: { findUnique: vi.fn().mockResolvedValue(null), create: outboxCreate },
      execution: { create: executionCreate },
    };

    const repo = new ExecutionRepository({
      $transaction: vi.fn(async (cb: (client: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaClient);

    await expect(
      repo.createExecutionRequest(actor, {
        workflowId: 'wf-rag-1',
        workflowVersionId: 'ver-rag-1',
        idempotencyKey: 'rag-blocked-key',
      }),
    ).rejects.toThrow(WorkflowRuntimeUnsupportedError);

    expect(executionCreate).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();
  });
});
