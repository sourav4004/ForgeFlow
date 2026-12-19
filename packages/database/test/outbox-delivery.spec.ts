import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  computeOutboxRetryDecision,
  computeRetryDelayMs,
  DEFAULT_CLAIM_BATCH_SIZE,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_OUTBOX_ERROR_SUMMARY,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  EXECUTION_REQUESTED_EVENT_TYPE,
  MAX_CLAIM_BATCH_SIZE,
  MAX_LEASE_DURATION_MS,
  MAX_LEASE_OWNER_LENGTH,
  MAX_OUTBOX_CONFIGURED_DELAY_MS,
  MAX_OUTBOX_ERROR_LENGTH,
  MAX_OUTBOX_MAX_ATTEMPTS,
  MIN_CLAIM_BATCH_SIZE,
  MIN_LEASE_DURATION_MS,
  normalizeOutboxRetryPolicy,
  OutboxDeliveryRepository,
  OutboxLeaseConflictError,
  OutboxStatus,
  ResourceNotFoundError,
  sanitizeOutboxErrorMessage,
  ValidationFailedError,
  validateClaimBatchSize,
  validateClaimEventTypes,
  validateLeaseDurationMs,
  validateLeaseOwner,
  validateLeaseToken,
  validateMaxAttempts,
  type PrismaClient,
} from '../src/index.js';

describe('Outbox lease validation, retry policy, and sanitization', () => {
  describe('validateClaimBatchSize, validateLeaseDurationMs, validateLeaseOwner, validateLeaseToken', () => {
    it('validates batchSize defaults and integer bounds', () => {
      expect(validateClaimBatchSize(undefined)).toBe(DEFAULT_CLAIM_BATCH_SIZE);
      expect(validateClaimBatchSize(MIN_CLAIM_BATCH_SIZE)).toBe(MIN_CLAIM_BATCH_SIZE);
      expect(validateClaimBatchSize(MAX_CLAIM_BATCH_SIZE)).toBe(MAX_CLAIM_BATCH_SIZE);

      for (const bad of [0, -1, 1.5, MAX_CLAIM_BATCH_SIZE + 1, Number.NaN, '10', null]) {
        expect(() => validateClaimBatchSize(bad)).toThrow(ValidationFailedError);
      }
    });

    it('validates leaseDurationMs defaults and integer bounds', () => {
      expect(validateLeaseDurationMs(undefined)).toBe(DEFAULT_LEASE_DURATION_MS);
      expect(validateLeaseDurationMs(MIN_LEASE_DURATION_MS)).toBe(MIN_LEASE_DURATION_MS);
      expect(validateLeaseDurationMs(MAX_LEASE_DURATION_MS)).toBe(MAX_LEASE_DURATION_MS);

      for (const bad of [
        0,
        -500,
        MIN_LEASE_DURATION_MS - 1,
        MAX_LEASE_DURATION_MS + 1,
        1200.5,
        '30000',
        null,
      ]) {
        expect(() => validateLeaseDurationMs(bad)).toThrow(ValidationFailedError);
      }
    });

    it('validates leaseOwner length and allowed characters', () => {
      expect(validateLeaseOwner('worker-pod-1:pid/42@host.local')).toBe(
        'worker-pod-1:pid/42@host.local',
      );
      expect(validateLeaseOwner('w'.repeat(MAX_LEASE_OWNER_LENGTH))).toBe(
        'w'.repeat(MAX_LEASE_OWNER_LENGTH),
      );

      for (const bad of [
        undefined,
        null,
        '',
        '   ',
        'worker with spaces',
        'w'.repeat(MAX_LEASE_OWNER_LENGTH + 1),
        123,
      ]) {
        expect(() => validateLeaseOwner(bad)).toThrow(ValidationFailedError);
      }
    });

    it('validates UUID leaseToken format', () => {
      const valid = randomUUID();
      expect(validateLeaseToken(valid)).toBe(valid);

      for (const bad of [undefined, null, '', 'not-a-uuid', '12345', 42]) {
        expect(() => validateLeaseToken(bad)).toThrow(ValidationFailedError);
      }
    });
  });

  describe('Retry backoff policy & max-attempt exhaustion', () => {
    it('validates maxAttempts and retry policy options', () => {
      expect(validateMaxAttempts(undefined)).toBe(DEFAULT_OUTBOX_MAX_ATTEMPTS);
      expect(validateMaxAttempts(MAX_OUTBOX_MAX_ATTEMPTS)).toBe(MAX_OUTBOX_MAX_ATTEMPTS);

      for (const bad of [0, -1, 2.5, MAX_OUTBOX_MAX_ATTEMPTS + 1, '5', null]) {
        expect(() => validateMaxAttempts(bad)).toThrow(ValidationFailedError);
      }

      expect(() => normalizeOutboxRetryPolicy({ baseDelayMs: -1 })).toThrow(ValidationFailedError);
      expect(() => normalizeOutboxRetryPolicy({ baseDelayMs: 5000, maxDelayMs: 1000 })).toThrow(
        ValidationFailedError,
      );
      expect(() =>
        normalizeOutboxRetryPolicy({ maxDelayMs: MAX_OUTBOX_CONFIGURED_DELAY_MS + 1 }),
      ).toThrow(ValidationFailedError);
      expect(() => normalizeOutboxRetryPolicy({ jitterRatio: 0.75 })).toThrow(
        ValidationFailedError,
      );
    });

    it('computes bounded overflow-safe exponential backoff delays', () => {
      const policy = normalizeOutboxRetryPolicy({
        maxAttempts: 5,
        baseDelayMs: 1000,
        maxDelayMs: 10000,
        jitterRatio: 0,
      });

      expect(computeRetryDelayMs(1, policy)).toBe(1000);
      expect(computeRetryDelayMs(2, policy)).toBe(2000);
      expect(computeRetryDelayMs(3, policy)).toBe(4000);
      expect(computeRetryDelayMs(4, policy)).toBe(8000);
      expect(computeRetryDelayMs(5, policy)).toBe(10000);
      expect(computeRetryDelayMs(99999, policy)).toBe(10000);
      expect(computeRetryDelayMs(0, policy)).toBe(0);

      const jitterPolicy = normalizeOutboxRetryPolicy({
        maxAttempts: 5,
        baseDelayMs: 1000,
        maxDelayMs: 10000,
        jitterRatio: 0.2,
      });
      expect(computeRetryDelayMs(1, jitterPolicy, 0)).toBe(800);
      expect(computeRetryDelayMs(1, jitterPolicy, 1)).toBe(1200);
      expect(computeRetryDelayMs(10, jitterPolicy, 1)).toBe(10000);
    });

    it('enforces retryCount progression, maxAttempts exhaustion, and non-retryable terminal failure', () => {
      const policy = normalizeOutboxRetryPolicy({
        maxAttempts: 3,
        baseDelayMs: 1000,
        maxDelayMs: 10000,
      });

      // Attempt 1 (retryCount=0) fails -> retryCount=1, scheduled retry
      expect(computeOutboxRetryDecision({ currentRetryCount: 0, policy })).toEqual({
        outcome: 'retry',
        nextRetryCount: 1,
        delayMs: 1000,
      });

      // Attempt 2 (retryCount=1) fails -> retryCount=2, scheduled retry
      expect(computeOutboxRetryDecision({ currentRetryCount: 1, policy })).toEqual({
        outcome: 'retry',
        nextRetryCount: 2,
        delayMs: 2000,
      });

      // Attempt 3 (retryCount=2) fails -> retryCount=3 >= maxAttempts(3), terminal FAILED
      expect(computeOutboxRetryDecision({ currentRetryCount: 2, policy })).toEqual({
        outcome: 'terminal_failed',
        nextRetryCount: 3,
        delayMs: null,
      });

      // Non-retryable failure terminates immediately on Attempt 1
      expect(
        computeOutboxRetryDecision({ currentRetryCount: 0, retryable: false, policy }),
      ).toEqual({
        outcome: 'terminal_failed',
        nextRetryCount: 1,
        delayMs: null,
      });
    });
  });

  describe('sanitizeOutboxErrorMessage', () => {
    it('strips stack traces, connection URIs, bearer tokens, secrets, SQL fragments, and bounds length', () => {
      const secretErr = new Error(
        'Failed connecting postgresql://user:supersecret@db.internal:5432/prod Bearer secret.jwt.token password=my_pw SELECT * FROM "Execution" WHERE id=\'1\'\n    at Object.<anonymous> (/app/src/worker.ts:42:10)',
      );

      const sanitized = sanitizeOutboxErrorMessage(secretErr);
      expect(sanitized).not.toContain('supersecret');
      expect(sanitized).not.toContain('secret.jwt.token');
      expect(sanitized).not.toContain('my_pw');
      expect(sanitized).not.toContain('worker.ts');
      expect(sanitized).not.toContain('SELECT * FROM');
      expect(sanitized).toContain('postgresql://[REDACTED]');
      expect(sanitized).toContain('Bearer [REDACTED]');
      expect(sanitized).toContain('password=[REDACTED]');
      expect(sanitized).toContain('[REDACTED_SQL]');

      const oversized = sanitizeOutboxErrorMessage('x'.repeat(MAX_OUTBOX_ERROR_LENGTH + 100));
      expect(oversized.length).toBeLessThanOrEqual(MAX_OUTBOX_ERROR_LENGTH);
      expect(oversized.endsWith('...')).toBe(true);

      expect(sanitizeOutboxErrorMessage('')).toBe(DEFAULT_OUTBOX_ERROR_SUMMARY);
      expect(sanitizeOutboxErrorMessage({ unrelated: true })).toBe(DEFAULT_OUTBOX_ERROR_SUMMARY);
    });
  });
});

describe('OutboxDeliveryRepository (mocked unit behavior)', () => {
  it('validates claim, ack, fail, and read inputs before opening Prisma transactions', async () => {
    const prismaMock = {
      $transaction: vi.fn(),
      outboxEvent: { findUnique: vi.fn() },
    } as unknown as PrismaClient;

    const repo = new OutboxDeliveryRepository(prismaMock);

    await expect(repo.claimDueOutboxEvents({ leaseOwner: 'bad owner' })).rejects.toThrow(
      ValidationFailedError,
    );
    await expect(
      repo.claimDueOutboxEvents({ leaseOwner: 'worker-1', batchSize: 0 }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.claimDueOutboxEvents({ leaseOwner: 'worker-1', leaseDurationMs: 100 }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.markOutboxDeliverySucceeded({
        eventId: 'event-1',
        leaseOwner: 'worker-1',
        leaseToken: 'invalid-token',
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(
      repo.markOutboxDeliveryFailed({
        eventId: '',
        leaseOwner: 'worker-1',
        leaseToken: randomUUID(),
        error: 'boom',
      }),
    ).rejects.toThrow(ValidationFailedError);
    await expect(repo.getOutboxDeliveryState('')).rejects.toThrow(ValidationFailedError);

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.outboxEvent.findUnique).not.toHaveBeenCalled();
  });

  it('rejects unknown events, invalid tokens, expired leases, and terminal states cleanly without mutating idempotency', async () => {
    const token = randomUUID();
    const eventId = randomUUID();

    // 1. Unknown event
    const txMissing = {
      $queryRaw: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]),
    };
    // 2. Wrong lease token / mismatched owner
    const txMismatch = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: eventId,
            status: OutboxStatus.PROCESSING,
            leaseOwner: 'worker-other',
            leaseToken: randomUUID(),
            isLeaseActive: true,
          },
        ]),
    };
    // 3. Expired lease
    const txExpired = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: eventId,
            status: OutboxStatus.PROCESSING,
            leaseOwner: 'worker-1',
            leaseToken: token,
            isLeaseActive: false,
          },
        ]),
    };
    // 4. Already terminal state (PROCESSED)
    const txTerminal = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: eventId,
            status: OutboxStatus.PROCESSED,
            leaseOwner: null,
            leaseToken: null,
            isLeaseActive: false,
          },
        ]),
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txMissing))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txMismatch))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txExpired))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txTerminal));

    const repo = new OutboxDeliveryRepository({ $transaction: txMock } as unknown as PrismaClient);

    await expect(
      repo.markOutboxDeliverySucceeded({ eventId, leaseOwner: 'worker-1', leaseToken: token }),
    ).rejects.toThrow(ResourceNotFoundError);

    const mismatchErr = await repo
      .markOutboxDeliverySucceeded({ eventId, leaseOwner: 'worker-1', leaseToken: token })
      .catch((e: unknown) => e);
    expect(mismatchErr).toBeInstanceOf(OutboxLeaseConflictError);
    expect((mismatchErr as OutboxLeaseConflictError).reason).toBe('LEASE_MISMATCH');

    const expiredErr = await repo
      .markOutboxDeliverySucceeded({ eventId, leaseOwner: 'worker-1', leaseToken: token })
      .catch((e: unknown) => e);
    expect(expiredErr).toBeInstanceOf(OutboxLeaseConflictError);
    expect((expiredErr as OutboxLeaseConflictError).reason).toBe('LEASE_EXPIRED');

    const terminalErr = await repo
      .markOutboxDeliverySucceeded({ eventId, leaseOwner: 'worker-1', leaseToken: token })
      .catch((e: unknown) => e);
    expect(terminalErr).toBeInstanceOf(OutboxLeaseConflictError);
    expect((terminalErr as OutboxLeaseConflictError).reason).toBe('ALREADY_TERMINAL');
  });

  it('rejects markOutboxDeliveryFailed on invalid state, mismatched token, or expired lease before modifying retryCount', async () => {
    const token = randomUUID();
    const eventId = randomUUID();

    const txPending = {
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: eventId,
          status: OutboxStatus.PENDING,
          retryCount: 0,
          leaseOwner: null,
          leaseToken: null,
          isLeaseActive: false,
        },
      ]),
    };

    const txExpired = {
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: eventId,
          status: OutboxStatus.PROCESSING,
          retryCount: 1,
          leaseOwner: 'worker-1',
          leaseToken: token,
          isLeaseActive: false,
        },
      ]),
    };

    const txMock = vi
      .fn()
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txPending))
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => cb(txExpired));

    const repo = new OutboxDeliveryRepository({ $transaction: txMock } as unknown as PrismaClient);

    const pendingErr = await repo
      .markOutboxDeliveryFailed({
        eventId,
        leaseOwner: 'worker-1',
        leaseToken: token,
        error: 'network timeout',
      })
      .catch((e: unknown) => e);
    expect(pendingErr).toBeInstanceOf(OutboxLeaseConflictError);
    expect((pendingErr as OutboxLeaseConflictError).reason).toBe('NOT_CLAIMED');
    expect(txPending.$queryRaw).toHaveBeenCalledTimes(1);

    const expiredErr = await repo
      .markOutboxDeliveryFailed({
        eventId,
        leaseOwner: 'worker-1',
        leaseToken: token,
        error: 'network timeout',
      })
      .catch((e: unknown) => e);
    expect(expiredErr).toBeInstanceOf(OutboxLeaseConflictError);
    expect((expiredErr as OutboxLeaseConflictError).reason).toBe('LEASE_EXPIRED');
    expect(txExpired.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('validates optional eventTypes filter cleanly before opening database transactions', async () => {
    expect(validateClaimEventTypes(undefined)).toBeUndefined();
    expect(validateClaimEventTypes([EXECUTION_REQUESTED_EVENT_TYPE])).toEqual([
      EXECUTION_REQUESTED_EVENT_TYPE,
    ]);
    expect(validateClaimEventTypes(['EVENT_A', 'EVENT_A'])).toEqual(['EVENT_A']);

    for (const badFilter of [[], [''], ['invalid lowercase'], [123]]) {
      expect(() => validateClaimEventTypes(badFilter)).toThrow(ValidationFailedError);
    }

    const prismaMock = { $transaction: vi.fn() } as unknown as PrismaClient;
    const repo = new OutboxDeliveryRepository(prismaMock);
    await expect(
      repo.claimDueOutboxEvents({ leaseOwner: 'relay-1', eventTypes: [] }),
    ).rejects.toThrow(ValidationFailedError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});
