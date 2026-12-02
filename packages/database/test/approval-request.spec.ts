import { describe, expect, it, vi } from 'vitest';
import {
  AccessDeniedError,
  APPROVAL_EVENT_TYPES,
  ApprovalConflictError,
  ApprovalRepository,
  ApprovalStatus,
  assertApprovalNotExpired,
  assertValidApprovalTransition,
  buildApprovalEventPayload,
  canTransitionApprovalStatus,
  DEFAULT_PAGE_LIMIT,
  derivePublishedApprovalPrompt,
  EXECUTION_EVENT_PAYLOAD_VERSION,
  ExecutionStatus,
  getAllowedRolesForPermission,
  getApprovalDecisionEventType,
  hasWorkspacePermission,
  isTerminalApprovalStatus,
  MAX_APPROVAL_ACTION_METADATA_BYTES,
  MAX_APPROVAL_ACTION_METADATA_DEPTH,
  MAX_APPROVAL_PROMPT_LENGTH,
  MAX_APPROVAL_REASON_LENGTH,
  MAX_PAGE_LIMIT,
  NodeExecutionStatus,
  parseAndValidateApprovalDecisionPayload,
  parseAndValidateApprovalMetadata,
  PERMITTED_APPROVAL_TRANSITIONS,
  Prisma,
  ResourceNotFoundError,
  sanitizeApprovalText,
  TERMINAL_APPROVAL_STATUSES,
  validateApprovalExpiresInMinutes,
  validateApprovalPrompt,
  validateApprovalStatusFilter,
  ValidationFailedError,
  WorkspaceRole,
  type PrismaClient,
  type TrustedExecutionRuntimeContext,
} from '../src/index.js';

describe('ApprovalRequest state machine, permissions, and validation', () => {
  describe('PERMITTED_APPROVAL_TRANSITIONS & ApprovalConflictError', () => {
    it('permits only PENDING -> APPROVED | REJECTED and treats resolved/deferred states as non-transitionable', () => {
      expect(APPROVAL_EVENT_TYPES).toEqual([
        'APPROVAL_REQUESTED',
        'APPROVAL_APPROVED',
        'APPROVAL_REJECTED',
      ]);

      expect(canTransitionApprovalStatus(ApprovalStatus.PENDING, ApprovalStatus.APPROVED)).toBe(
        true,
      );
      expect(canTransitionApprovalStatus(ApprovalStatus.PENDING, ApprovalStatus.REJECTED)).toBe(
        true,
      );
      expect(canTransitionApprovalStatus(ApprovalStatus.PENDING, ApprovalStatus.EXPIRED)).toBe(
        false,
      );
      expect(canTransitionApprovalStatus(ApprovalStatus.APPROVED, ApprovalStatus.REJECTED)).toBe(
        false,
      );
      expect(canTransitionApprovalStatus(ApprovalStatus.REJECTED, ApprovalStatus.APPROVED)).toBe(
        false,
      );

      expect(PERMITTED_APPROVAL_TRANSITIONS[ApprovalStatus.APPROVED]).toEqual([]);
      expect(PERMITTED_APPROVAL_TRANSITIONS[ApprovalStatus.REJECTED]).toEqual([]);
      expect(PERMITTED_APPROVAL_TRANSITIONS[ApprovalStatus.EXPIRED]).toEqual([]);
      expect(PERMITTED_APPROVAL_TRANSITIONS[ApprovalStatus.CANCELLED]).toEqual([]);

      expect(isTerminalApprovalStatus(ApprovalStatus.APPROVED)).toBe(true);
      expect(TERMINAL_APPROVAL_STATUSES.has(ApprovalStatus.REJECTED)).toBe(true);

      const catchConflict = (fn: () => void): ApprovalConflictError => {
        try {
          fn();
        } catch (err) {
          expect(err).toBeInstanceOf(ApprovalConflictError);
          return err as ApprovalConflictError;
        }
        throw new Error('Expected ApprovalConflictError');
      };

      expect(
        catchConflict(() =>
          assertValidApprovalTransition(ApprovalStatus.APPROVED, ApprovalStatus.REJECTED),
        ).reason,
      ).toBe('ALREADY_APPROVED');

      expect(
        catchConflict(() =>
          assertValidApprovalTransition(ApprovalStatus.REJECTED, ApprovalStatus.APPROVED),
        ).reason,
      ).toBe('ALREADY_REJECTED');

      expect(
        catchConflict(() =>
          assertValidApprovalTransition(ApprovalStatus.EXPIRED, ApprovalStatus.APPROVED),
        ).reason,
      ).toBe('DEFERRED_STATE');

      const now = new Date('2026-12-02T12:00:00.000Z');
      expect(
        catchConflict(() => assertApprovalNotExpired(new Date('2026-12-02T12:00:00.000Z'), now))
          .reason,
      ).toBe('APPROVAL_EXPIRED');
      expect(() =>
        assertApprovalNotExpired(new Date('2026-12-02T12:05:00.000Z'), now),
      ).not.toThrow();

      expect(getApprovalDecisionEventType(ApprovalStatus.APPROVED)).toBe('APPROVAL_APPROVED');
      expect(getApprovalDecisionEventType(ApprovalStatus.REJECTED)).toBe('APPROVAL_REJECTED');
      expect(() => getApprovalDecisionEventType(ApprovalStatus.CANCELLED)).toThrow(
        ApprovalConflictError,
      );
    });
  });

  describe('Workspace approval permissions', () => {
    it('allows OWNER/ADMIN/MEMBER for approval:read and restricts approval:decide to OWNER/ADMIN', () => {
      expect(hasWorkspacePermission(WorkspaceRole.OWNER, 'approval:read')).toBe(true);
      expect(hasWorkspacePermission(WorkspaceRole.ADMIN, 'approval:read')).toBe(true);
      expect(hasWorkspacePermission(WorkspaceRole.MEMBER, 'approval:read')).toBe(true);

      expect(hasWorkspacePermission(WorkspaceRole.OWNER, 'approval:decide')).toBe(true);
      expect(hasWorkspacePermission(WorkspaceRole.ADMIN, 'approval:decide')).toBe(true);
      expect(hasWorkspacePermission(WorkspaceRole.MEMBER, 'approval:decide')).toBe(false);
      expect(getAllowedRolesForPermission('approval:decide')).toEqual([
        WorkspaceRole.OWNER,
        WorkspaceRole.ADMIN,
      ]);
    });
  });

  describe('Prompt, reason, expiration, metadata, and audit payload validation', () => {
    it('sanitizes text safely, strips control characters/secrets, and preserves ordinary text', () => {
      expect(
        sanitizeApprovalText(
          'Deploy release v1.2 after PR checks pass.\nAll tests verified.',
          'reason',
          MAX_APPROVAL_REASON_LENGTH,
        ),
      ).toBe('Deploy release v1.2 after PR checks pass.\nAll tests verified.');

      const dirty =
        'Approve\u0000 step with Bearer tok_secret_123 and password=supersecret\n  at run (/app/index.ts:12)';
      const cleaned = validateApprovalPrompt(dirty);
      expect(cleaned).not.toContain('tok_secret_123');
      expect(cleaned).not.toContain('supersecret');
      expect(cleaned).not.toContain('\u0000');
      expect(cleaned).not.toContain('/app/index.ts');

      expect(derivePublishedApprovalPrompt('Deploy Prod', 'Verify checks')).toBe(
        'Deploy Prod\n\nVerify checks',
      );

      for (const bad of [
        '',
        '   ',
        '\u0000\u0007',
        123,
        null,
        'a'.repeat(MAX_APPROVAL_PROMPT_LENGTH + 1),
      ]) {
        expect(() => validateApprovalPrompt(bad)).toThrow(ValidationFailedError);
      }

      expect(validateApprovalExpiresInMinutes(undefined, 60)).toBe(60);
      expect(validateApprovalExpiresInMinutes(120, 60)).toBe(120);
      for (const badMinutes of [0, -5, 1.5, 10081, '60', null]) {
        expect(() => validateApprovalExpiresInMinutes(badMinutes, 60)).toThrow(
          ValidationFailedError,
        );
      }

      expect(validateApprovalStatusFilter(ApprovalStatus.PENDING)).toBe(ApprovalStatus.PENDING);
      expect(() => validateApprovalStatusFilter('UNKNOWN')).toThrow(ValidationFailedError);
    });

    it('bounds decision JSON metadata and preserves DbNull vs explicit JsonNull', () => {
      expect(parseAndValidateApprovalMetadata({}).persistenceValue).toBe(Prisma.DbNull);
      expect(parseAndValidateApprovalMetadata({ metadata: null }).persistenceValue).toBe(
        Prisma.JsonNull,
      );

      const omitted = parseAndValidateApprovalDecisionPayload({});
      expect(omitted.persistenceValue).toBe(Prisma.DbNull);
      expect(omitted.hasDecisionPayload).toBe(false);

      const explicitNullMeta = parseAndValidateApprovalDecisionPayload({ metadata: null });
      expect(explicitNullMeta.persistenceValue).toEqual({ metadata: null });
      expect(explicitNullMeta.hasDecisionPayload).toBe(true);

      const withReasonAndMeta = parseAndValidateApprovalDecisionPayload({
        reason: 'Approved with ticket reference',
        metadata: { ticket: 'FF-42', neg: -0 },
      });
      expect(withReasonAndMeta.persistenceValue).toEqual({
        reason: 'Approved with ticket reference',
        metadata: { ticket: 'FF-42', neg: 0 },
      });

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      for (const badMeta of [
        Number.NaN,
        new Date(),
        () => 'fn',
        circular,
        { k: undefined },
        { big: 'x'.repeat(MAX_APPROVAL_ACTION_METADATA_BYTES) },
      ]) {
        expect(() => parseAndValidateApprovalDecisionPayload({ metadata: badMeta })).toThrow(
          ValidationFailedError,
        );
      }

      let deep: unknown = 'leaf';
      for (let i = 0; i <= MAX_APPROVAL_ACTION_METADATA_DEPTH + 1; i += 1) {
        deep = { next: deep };
      }
      expect(() => parseAndValidateApprovalDecisionPayload({ metadata: deep })).toThrow(
        ValidationFailedError,
      );
    });

    it('builds versioned approval audit payloads without raw secrets or tokens', () => {
      const payload = buildApprovalEventPayload({
        approvalRequestId: 'appr-1',
        nodeId: 'gate-1',
        nodeExecutionId: 'node-exec-1',
        nodeAttempt: 2,
        fromStatus: ApprovalStatus.PENDING,
        toStatus: ApprovalStatus.APPROVED,
        actorUserId: 'user-owner',
        assignedToUserId: null,
        hasDecisionPayload: true,
        reasonSummary: 'Approved PR deployment',
      });

      expect(payload).toEqual({
        schemaVersion: EXECUTION_EVENT_PAYLOAD_VERSION,
        approvalRequestId: 'appr-1',
        nodeId: 'gate-1',
        nodeExecutionId: 'node-exec-1',
        nodeAttempt: 2,
        fromStatus: ApprovalStatus.PENDING,
        toStatus: ApprovalStatus.APPROVED,
        actorUserId: 'user-owner',
        assignedToUserId: null,
        hasDecisionPayload: true,
        reasonSummary: 'Approved PR deployment',
      });
    });
  });
});

describe('ApprovalRepository (mocked unit behavior)', () => {
  const runtime: TrustedExecutionRuntimeContext = { workerId: 'approval-worker-1' };
  const actor = { actorUserId: 'user-1', workspaceId: 'ws-1' };

  const validApprovalGraph = {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [] },
      },
      {
        id: 'appr-1',
        type: 'APPROVAL',
        position: { x: 150, y: 0 },
        config: {
          title: 'Production Deployment Gate',
          description: 'Confirm rollout',
          policy: { roles: ['OWNER', 'ADMIN'] },
          timeoutMinutes: 60,
          timeoutAction: 'EXPIRE',
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 300, y: 0 },
        config: { payloadMapping: { ok: { type: 'literal', value: true } } },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'appr-1' },
      { id: 'edge-2', source: 'appr-1', target: 'output-1' },
    ],
  };

  it('validates runtime, actor, IDs, expectedAttempt, decision inputs, and pagination before hitting Prisma', async () => {
    const prismaMock = {
      $transaction: vi.fn(),
      workspaceMember: { findUnique: vi.fn() },
      approvalRequest: { findFirst: vi.fn(), findMany: vi.fn() },
    } as unknown as PrismaClient;

    const repo = new ApprovalRepository(prismaMock);

    await expect(
      repo.createApprovalRequest(
        { workerId: '' },
        { executionId: 'e1', nodeId: 'appr-1', expectedAttempt: 1 },
      ),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.createApprovalRequest(runtime, {
        executionId: '',
        nodeId: 'appr-1',
        expectedAttempt: 1,
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.createApprovalRequest(runtime, {
        executionId: 'e1',
        nodeId: 'appr-1',
        expectedAttempt: 0,
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.createApprovalRequest(runtime, {
        executionId: 'e1',
        nodeId: 'appr-1',
        expectedAttempt: 1,
        prompt: '   ',
      }),
    ).rejects.toThrow(ValidationFailedError);

    await expect(
      repo.approveRequest(
        { actorUserId: '', workspaceId: 'ws-1' },
        { approvalRequestId: 'appr-1' },
      ),
    ).rejects.toThrow(AccessDeniedError);
    await expect(
      repo.rejectRequest(actor, { approvalRequestId: '', reason: 'bad' }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.approveRequest(actor, { approvalRequestId: 'appr-1', reason: '   ' }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.listApprovalRequests(actor, { limit: DEFAULT_PAGE_LIMIT + MAX_PAGE_LIMIT }),
    ).rejects.toThrow(ValidationFailedError);

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.workspaceMember.findUnique).not.toHaveBeenCalled();
  });

  it('rejects non-RUNNING execution, non-APPROVAL node, obsolete attempt, wrong assignee, and unauthorized gate role with zero writes', async () => {
    const parentCompleted = {
      id: 'exec-1',
      workspaceId: 'ws-1',
      workflowId: 'wf-1',
      workflowVersionId: 'ver-1',
      status: ExecutionStatus.COMPLETED,
      dbNow: new Date(),
    };
    const parentRunning = { ...parentCompleted, status: ExecutionStatus.RUNNING };

    const txParentNotRunning = {
      $queryRaw: vi.fn().mockResolvedValueOnce([parentCompleted]),
      approvalRequest: { create: vi.fn() },
    };

    const txUnsupportedNode = {
      $queryRaw: vi.fn().mockResolvedValueOnce([parentRunning]),
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({ definition: validApprovalGraph }),
      },
      approvalRequest: { create: vi.fn() },
    };

    const txObsoleteAttempt = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([parentRunning])
        .mockResolvedValueOnce([
          {
            id: 'ne-1',
            nodeId: 'appr-1',
            nodeType: 'APPROVAL',
            status: NodeExecutionStatus.RUNNING,
            attempt: 2,
          },
        ]),
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({ definition: validApprovalGraph }),
      },
      approvalRequest: { create: vi.fn() },
    };

    const txWrongAssigneeDecision = {
      workspaceMember: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'mem-1',
          workspaceId: 'ws-1',
          userId: 'user-owner',
          role: WorkspaceRole.OWNER,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      approvalRequest: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'appr-1',
          executionId: 'exec-1',
          nodeExecutionId: 'ne-1',
        }),
        update: vi.fn(),
      },
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([parentRunning])
        .mockResolvedValueOnce([
          {
            id: 'ne-1',
            nodeId: 'appr-1',
            nodeType: 'APPROVAL',
            status: NodeExecutionStatus.RUNNING,
            attempt: 1,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'appr-1',
            nodeAttempt: 1,
            status: ApprovalStatus.PENDING,
            prompt: 'Approve',
            assignedToUserId: 'other-owner',
            expiresAt: null,
          },
        ]),
      workflowVersion: {
        findFirst: vi.fn().mockResolvedValue({ definition: validApprovalGraph }),
      },
      executionEvent: { create: vi.fn() },
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txParentNotRunning),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txUnsupportedNode),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txObsoleteAttempt),
      )
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(txWrongAssigneeDecision),
      );

    const repo = new ApprovalRepository({ $transaction: txMock } as unknown as PrismaClient);

    const execErr = await repo
      .createApprovalRequest(runtime, {
        executionId: 'exec-1',
        nodeId: 'appr-1',
        expectedAttempt: 1,
      })
      .catch((e: unknown) => e);
    expect(execErr).toBeInstanceOf(ApprovalConflictError);
    expect((execErr as ApprovalConflictError).reason).toBe('EXECUTION_NOT_RUNNING');
    expect(txParentNotRunning.approvalRequest.create).not.toHaveBeenCalled();

    const gateErr = await repo
      .createApprovalRequest(runtime, {
        executionId: 'exec-1',
        nodeId: 'input-1',
        expectedAttempt: 1,
      })
      .catch((e: unknown) => e);
    expect(gateErr).toBeInstanceOf(ApprovalConflictError);
    expect((gateErr as ApprovalConflictError).reason).toBe('UNSUPPORTED_APPROVAL_GATE');

    const attemptErr = await repo
      .createApprovalRequest(runtime, {
        executionId: 'exec-1',
        nodeId: 'appr-1',
        expectedAttempt: 1,
      })
      .catch((e: unknown) => e);
    expect(attemptErr).toBeInstanceOf(ApprovalConflictError);
    expect((attemptErr as ApprovalConflictError).reason).toBe('OBSOLETE_ATTEMPT');

    await expect(
      repo.approveRequest(
        { actorUserId: 'user-owner', workspaceId: 'ws-1' },
        { approvalRequestId: 'appr-1', reason: 'override' },
      ),
    ).rejects.toThrow(AccessDeniedError);
    expect(txWrongAssigneeDecision.approvalRequest.update).not.toHaveBeenCalled();
    expect(txWrongAssigneeDecision.executionEvent.create).not.toHaveBeenCalled();
  });

  it('enforces safe read projections and non-enumerating missing errors', async () => {
    const prismaMock = {
      workspaceMember: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'm1',
          workspaceId: 'ws-1',
          userId: 'user-1',
          role: WorkspaceRole.MEMBER,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      approvalRequest: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;

    const repo = new ApprovalRepository(prismaMock);
    await expect(repo.getApprovalRequest(actor, 'foreign-id')).rejects.toThrow(
      ResourceNotFoundError,
    );
  });
});
