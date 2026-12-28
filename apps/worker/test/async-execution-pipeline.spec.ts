import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  OutboxLeaseConflictError,
  OutboxStatus,
  type ClaimedOutboxEvent,
  type OutboxDeliveryRepository,
} from '@flowforge/database';
import {
  loadAndValidateWorkerConfig,
  redactConnectionUrl,
  WorkerConfigError,
} from '../src/config/worker-config.js';
import { processExecutionQueueJob } from '../src/consumer/execution-job-processor.js';
import {
  buildExecutionBullMqJobId,
  buildExecutionQueueJobData,
  createBullMqConnectionOptions,
  DEFAULT_EXECUTION_JOB_OPTIONS,
  EXECUTION_JOB_NAME,
  EXECUTION_JOB_SCHEMA_VERSION,
  MalformedQueueJobError,
  parseExecutionQueueJobData,
} from '../src/queue/execution-queue-contracts.js';
import {
  assertTestRedisUrl,
  getTestRedisUrl,
  UnsafeTestRedisError,
} from '../src/queue/redis-test-safety.js';
import { ExecutionOutboxRelay, type ExecutionQueueDispatcher } from '../src/relay/outbox-relay.js';
import {
  ExecutionLeaseHeartbeat,
  ExecutionLeaseLostError,
  resolveExecutionHeartbeatIntervalMs,
  RuntimePersistenceError,
  TransformExecutionError,
  UnsupportedWorkflowShapeError,
  type ExecuteWorkflowCompletedResult,
  type ExecuteWorkflowRejectedAdmissionResult,
} from '../src/runtime/index.js';
import { ExecutionStatus, ExecutionTransitionConflictError } from '@flowforge/database';

function createClaimedEvent(overrides: Partial<ClaimedOutboxEvent> = {}): ClaimedOutboxEvent {
  const now = new Date();
  return {
    id: 'outbox_123:event',
    aggregateType: EXECUTION_AGGREGATE_TYPE,
    aggregateId: 'exec_abc_123',
    eventType: EXECUTION_REQUESTED_EVENT_TYPE,
    payload: {
      executionId: 'exec_abc_123',
      workspaceId: 'ws_1',
      workflowId: 'wf_1',
      workflowVersionId: 'ver_1',
    },
    status: OutboxStatus.PROCESSING,
    retryCount: 0,
    lastError: null,
    nextRetryAt: null,
    leaseOwner: 'worker-relay-1',
    leaseToken: randomUUID(),
    leaseExpiresAt: new Date(now.getTime() + 30_000),
    idempotencyKey: 'exec-req:v1:hash',
    createdAt: now,
    updatedAt: now,
    attemptNumber: 1,
    reclaimedFromExpiredLease: false,
    ...overrides,
  };
}

function createMockOutboxRepo(eventsToClaim: ClaimedOutboxEvent[]): {
  readonly repo: OutboxDeliveryRepository;
  readonly claimMock: ReturnType<typeof vi.fn>;
  readonly succeedMock: ReturnType<typeof vi.fn>;
  readonly failMock: ReturnType<typeof vi.fn>;
} {
  const claimMock = vi.fn(async () => ({
    claimed: eventsToClaim,
    exhaustedFinalizedCount: 0,
  }));
  const succeedMock = vi.fn(async () => ({
    event: { ...eventsToClaim[0]!, status: OutboxStatus.PROCESSED },
  }));
  const failMock = vi.fn(async () => ({
    event: { ...eventsToClaim[0]!, status: OutboxStatus.PENDING },
    outcome: 'scheduled_retry' as const,
  }));

  const repo = {
    claimDueOutboxEvents: claimMock,
    markOutboxDeliverySucceeded: succeedMock,
    markOutboxDeliveryFailed: failMock,
  } as unknown as OutboxDeliveryRepository;

  return { repo, claimMock, succeedMock, failMock };
}

describe('Phase 3D-A Worker Config, Redis Safety, Queue Contracts, Relay & Consumer (Offline)', () => {
  describe('Worker configuration & Redis safety guards', () => {
    it('validates PostgreSQL/Redis URLs and bounded tuning parameters cleanly', () => {
      const config = loadAndValidateWorkerConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:secret@127.0.0.1:5432/flowforge_dev',
        REDIS_URL: 'redis://:redispass@127.0.0.1:6379/0',
        FLOWFORGE_QUEUE_NAME: 'flowforge-executions',
        WORKER_ID: 'worker-node-01',
        WORKER_CONCURRENCY: '8',
        OUTBOX_POLL_INTERVAL_MS: '500',
        OUTBOX_BATCH_SIZE: '25',
        OUTBOX_LEASE_DURATION_MS: '30000',
        OUTBOX_MAX_ATTEMPTS: '6',
        EXECUTION_LEASE_DURATION_MS: '45000',
        EXECUTION_SWEEP_INTERVAL_MS: '10000',
      });

      expect(config).toEqual({
        nodeEnv: 'production',
        databaseUrl: 'postgresql://user:secret@127.0.0.1:5432/flowforge_dev',
        redisUrl: 'redis://:redispass@127.0.0.1:6379/0',
        queueName: 'flowforge-executions',
        ingestionQueueName: 'flowforge-document-ingestion',
        storageRoot: null,
        documentMaxPdfPages: 200,
        workerId: 'worker-node-01',
        concurrency: 8,
        outboxPollIntervalMs: 500,
        outboxBatchSize: 25,
        outboxLeaseDurationMs: 30_000,
        outboxMaxAttempts: 6,
        executionLeaseDurationMs: 45_000,
        executionHeartbeatIntervalMs: 15_000,
        executionSweepIntervalMs: 10_000,
        llm: null,
        embedding: null,
      });

      expect(redactConnectionUrl(config.databaseUrl)).toBe(
        'postgresql://127.0.0.1:5432/flowforge_dev',
      );
      expect(redactConnectionUrl(config.redisUrl)).toBe('redis://127.0.0.1:6379/0');
      expect(redactConnectionUrl('not a url')).toBe('[REDACTED_URL]');
    });

    it('rejects invalid URLs, bad queue names, and out-of-bounds integer parameters', () => {
      expect(() =>
        loadAndValidateWorkerConfig({
          DATABASE_URL: 'http://localhost:5432/db',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
        }),
      ).toThrow(WorkerConfigError);

      expect(() =>
        loadAndValidateWorkerConfig({
          DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/flowforge_dev',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          WORKER_CONCURRENCY: '999',
        }),
      ).toThrow(WorkerConfigError);

      expect(() =>
        loadAndValidateWorkerConfig({
          DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/flowforge_dev',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          FLOWFORGE_QUEUE_NAME: 'bad:queue name!',
        }),
      ).toThrow(WorkerConfigError);

      expect(() =>
        loadAndValidateWorkerConfig({
          DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/flowforge_dev',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          FLOWFORGE_QUEUE_NAME: 'shared-queue',
          FLOWFORGE_INGESTION_QUEUE_NAME: 'shared-queue',
        }),
      ).toThrow(WorkerConfigError);

      expect(() =>
        loadAndValidateWorkerConfig({
          DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/flowforge_dev',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          EXECUTION_LEASE_DURATION_MS: '10000',
          EXECUTION_HEARTBEAT_INTERVAL_MS: '10000',
        }),
      ).toThrow(WorkerConfigError);
    });

    it('requires explicit FLOWFORGE_TEST_REDIS_URL isolated to DB >= 1 and blocks DB 0 and PostgreSQL ports', () => {
      expect(() =>
        getTestRedisUrl({
          REDIS_URL: 'redis://127.0.0.1:6379/0',
        }),
      ).toThrow(UnsafeTestRedisError);

      expect(() => assertTestRedisUrl('redis://127.0.0.1:6379/0')).toThrow(UnsafeTestRedisError);
      expect(() => assertTestRedisUrl('redis://127.0.0.1:5000/1')).toThrow(UnsafeTestRedisError);
      expect(() => assertTestRedisUrl('redis://127.0.0.1:5432/1')).toThrow(UnsafeTestRedisError);
      expect(() => assertTestRedisUrl('redis://prod.redis.example.com:6379/1')).toThrow(
        UnsafeTestRedisError,
      );

      expect(
        getTestRedisUrl({
          FLOWFORGE_TEST_REDIS_URL: 'redis://127.0.0.1:6379/1',
        }),
      ).toBe('redis://127.0.0.1:6379/1');
    });
  });

  describe('Queue contracts & BullMQ connection mapping', () => {
    it('builds minimal authoritative job payload without credentials or graph definitions and sanitizes jobId', () => {
      const payload = buildExecutionQueueJobData({
        outboxEventId: 'tenant:evt_01',
        executionId: 'exec_99',
      });

      expect(payload).toEqual({
        schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
        outboxEventId: 'tenant:evt_01',
        executionId: 'exec_99',
      });
      expect(Object.keys(payload)).toEqual(['schemaVersion', 'outboxEventId', 'executionId']);
      expect(buildExecutionBullMqJobId('tenant:evt_01')).toBe('exec-tenant_evt_01');
      expect(buildExecutionBullMqJobId('tenant:evt_01')).not.toContain(':');

      expect(() =>
        parseExecutionQueueJobData({
          schemaVersion: 99,
          outboxEventId: 'evt_1',
          executionId: 'exec_1',
        }),
      ).toThrow(MalformedQueueJobError);
      expect(() => parseExecutionQueueJobData(null)).toThrow(MalformedQueueJobError);
      expect(() =>
        parseExecutionQueueJobData({
          schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
          outboxEventId: '',
          executionId: 'exec_1',
        }),
      ).toThrow(MalformedQueueJobError);

      expect(createBullMqConnectionOptions('rediss://user%40org:pass%231@redis:6379/2')).toEqual({
        host: 'redis',
        port: 6379,
        db: 2,
        username: 'user@org',
        password: 'pass#1',
        tls: {},
        maxRetriesPerRequest: null,
      });
    });
  });

  describe('ExecutionOutboxRelay (Part 8A)', () => {
    it('dispatches minimal queue job BEFORE acknowledging PROCESSED and filters EXECUTION_REQUESTED', async () => {
      const callOrder: string[] = [];
      const event = createClaimedEvent({
        id: 'evt:outbox:42',
        aggregateId: 'exec-42',
        payload: { executionId: 'exec-42' },
      });

      const { repo, claimMock, succeedMock, failMock } = createMockOutboxRepo([event]);
      claimMock.mockImplementationOnce(async () => {
        callOrder.push('claim');
        return { claimed: [event], exhaustedFinalizedCount: 0 };
      });
      succeedMock.mockImplementationOnce(async () => {
        callOrder.push('ack_processed');
        return { event: { ...event, status: OutboxStatus.PROCESSED } };
      });

      const queue: ExecutionQueueDispatcher = {
        add: vi.fn(async () => {
          callOrder.push('queue_add');
          return { id: 'exec-evt_outbox_42' };
        }),
      };

      const relay = new ExecutionOutboxRelay({
        outboxRepo: repo,
        queue,
        leaseOwner: 'relay-worker-a',
      });

      const summary = await relay.runOnce();

      expect(summary).toEqual({
        claimedCount: 1,
        dispatchedCount: 1,
        failedDispatchCount: 0,
        leaseConflictCount: 0,
        exhaustedFinalizedCount: 0,
      });
      expect(callOrder).toEqual(['claim', 'queue_add', 'ack_processed']);
      expect(claimMock).toHaveBeenCalledWith(
        expect.objectContaining({
          leaseOwner: 'relay-worker-a',
          eventTypes: [EXECUTION_REQUESTED_EVENT_TYPE],
        }),
      );
      expect(queue.add).toHaveBeenCalledWith(
        EXECUTION_JOB_NAME,
        {
          schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
          outboxEventId: 'evt:outbox:42',
          executionId: 'exec-42',
        },
        {
          ...DEFAULT_EXECUTION_JOB_OPTIONS,
          jobId: 'exec-evt_outbox_42',
        },
      );
      expect(failMock).not.toHaveBeenCalled();
    });

    it('schedules retryable failure and NEVER marks PROCESSED when Redis queue submission throws', async () => {
      const event = createClaimedEvent({
        id: 'evt_fail_1',
        aggregateId: 'exec_fail_1',
        payload: { executionId: 'exec_fail_1' },
      });
      const { repo, succeedMock, failMock } = createMockOutboxRepo([event]);
      const redisErr = new Error('ECONNREFUSED 127.0.0.1:6379');
      const queue: ExecutionQueueDispatcher = {
        add: vi.fn(async () => {
          throw redisErr;
        }),
      };

      const relay = new ExecutionOutboxRelay({
        outboxRepo: repo,
        queue,
        leaseOwner: 'relay-worker-b',
        retryPolicy: { maxAttempts: 4 },
      });

      const summary = await relay.runOnce();

      expect(summary).toEqual({
        claimedCount: 1,
        dispatchedCount: 0,
        failedDispatchCount: 1,
        leaseConflictCount: 0,
        exhaustedFinalizedCount: 0,
      });
      expect(succeedMock).not.toHaveBeenCalled();
      expect(failMock).toHaveBeenCalledWith({
        eventId: 'evt_fail_1',
        leaseOwner: 'relay-worker-b',
        leaseToken: event.leaseToken,
        error: redisErr,
        retryable: true,
        retryPolicy: { maxAttempts: 4 },
      });
    });

    it('handles OutboxLeaseConflictError gracefully when lease expires between queue add and DB ack', async () => {
      const event = createClaimedEvent({
        id: 'evt_stale_ack',
        aggregateId: 'exec_stale_ack',
        payload: { executionId: 'exec_stale_ack' },
      });
      const { repo, succeedMock } = createMockOutboxRepo([event]);
      succeedMock.mockRejectedValueOnce(
        new OutboxLeaseConflictError('LEASE_EXPIRED', 'Lease expired prior to ack.'),
      );

      const queue: ExecutionQueueDispatcher = {
        add: vi.fn(async () => ({ id: 'exec-evt_stale_ack' })),
      };
      const logger = { info: vi.fn(), error: vi.fn() };

      const relay = new ExecutionOutboxRelay({
        outboxRepo: repo,
        queue,
        leaseOwner: 'relay-slow',
        logger,
      });

      const summary = await relay.runOnce();

      expect(summary).toEqual({
        claimedCount: 1,
        dispatchedCount: 0,
        failedDispatchCount: 0,
        leaseConflictCount: 1,
        exhaustedFinalizedCount: 0,
      });
      expect(logger.error).toHaveBeenCalledWith(
        'Outbox lease conflict after queue submission',
        expect.objectContaining({
          outboxEventId: 'evt_stale_ack',
          executionId: 'exec_stale_ack',
          reason: 'LEASE_EXPIRED',
        }),
      );
    });

    it('marks corrupt payloads as non-retryable failure without dispatching to BullMQ', async () => {
      const corruptEvent = createClaimedEvent({
        id: 'evt_corrupt',
        aggregateId: 'exec_expected',
        payload: { executionId: 'exec_mismatched' },
      });
      const { repo, succeedMock, failMock } = createMockOutboxRepo([corruptEvent]);
      const queue: ExecutionQueueDispatcher = {
        add: vi.fn(),
      };

      const relay = new ExecutionOutboxRelay({
        outboxRepo: repo,
        queue,
        leaseOwner: 'relay-worker-c',
      });

      const summary = await relay.runOnce();

      expect(summary.failedDispatchCount).toBe(1);
      expect(summary.dispatchedCount).toBe(0);
      expect(queue.add).not.toHaveBeenCalled();
      expect(succeedMock).not.toHaveBeenCalled();
      expect(failMock).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: 'evt_corrupt',
          retryable: false,
        }),
      );
    });
  });

  describe('processExecutionQueueJob (Part 8B)', () => {
    it('completes valid execution jobs via DeterministicWorkflowRunner and safely skips duplicate/terminal jobs', async () => {
      const completedResult = {
        outcome: 'completed',
        execution: { id: 'exec_1', status: 'COMPLETED' },
      } as unknown as ExecuteWorkflowCompletedResult;
      const duplicateResult: ExecuteWorkflowRejectedAdmissionResult = {
        outcome: 'rejected_admission',
        reason: 'ALREADY_TERMINAL',
        executionId: 'exec_2',
        currentStatus: 'COMPLETED',
      };

      const runner = {
        runExecution: vi
          .fn()
          .mockResolvedValueOnce(completedResult)
          .mockResolvedValueOnce(duplicateResult),
      };

      const validOutcome = await processExecutionQueueJob(
        {
          schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
          outboxEventId: 'evt_1',
          executionId: 'exec_1',
        },
        {
          runner,
          executionLeaseDurationMs: 60_000,
        },
      );
      expect(validOutcome).toEqual({
        action: 'completed',
        executionId: 'exec_1',
        outboxEventId: 'evt_1',
        status: 'COMPLETED',
      });
      expect(Object.keys(validOutcome).sort()).toEqual([
        'action',
        'executionId',
        'outboxEventId',
        'status',
      ]);
      expect('result' in validOutcome).toBe(false);
      expect('output' in validOutcome).toBe(false);
      expect(runner.runExecution).toHaveBeenNthCalledWith(1, 'exec_1', {
        leaseDurationMs: 60_000,
        recoverExpiredLease: true,
      });

      const dupOutcome = await processExecutionQueueJob(
        {
          schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
          outboxEventId: 'evt_2',
          executionId: 'exec_2',
        },
        {
          runner,
          executionLeaseDurationMs: 60_000,
        },
      );
      expect(dupOutcome).toEqual({
        action: 'skipped_duplicate',
        executionId: 'exec_2',
        outboxEventId: 'evt_2',
        status: 'COMPLETED',
        reason: 'ALREADY_TERMINAL',
      });
      expect('result' in dupOutcome).toBe(false);
    });

    it('rejects malformed payloads and deterministic workflow errors with UnrecoverableError, while retrying persistence errors', async () => {
      const runner = {
        runExecution: vi
          .fn()
          .mockRejectedValueOnce(new TransformExecutionError('Division by zero'))
          .mockRejectedValueOnce(
            new UnsupportedWorkflowShapeError('Only linear workflows supported'),
          )
          .mockRejectedValueOnce(
            new RuntimePersistenceError('RUNTIME_PERSISTENCE_FAILED', 'Connection lost'),
          ),
      };

      await expect(
        processExecutionQueueJob(
          { schemaVersion: 'bad' },
          { runner, executionLeaseDurationMs: 30_000 },
        ),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(runner.runExecution).not.toHaveBeenCalled();

      await expect(
        processExecutionQueueJob(
          { schemaVersion: 1, outboxEventId: 'evt_a', executionId: 'exec_a' },
          { runner, executionLeaseDurationMs: 30_000 },
        ),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      await expect(
        processExecutionQueueJob(
          { schemaVersion: 1, outboxEventId: 'evt_b', executionId: 'exec_b' },
          { runner, executionLeaseDurationMs: 30_000 },
        ),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      await expect(
        processExecutionQueueJob(
          { schemaVersion: 1, outboxEventId: 'evt_c', executionId: 'exec_c' },
          { runner, executionLeaseDurationMs: 30_000 },
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RuntimePersistenceError && !(err instanceof UnrecoverableError),
      );

      runner.runExecution.mockRejectedValueOnce(new ExecutionLeaseLostError('Lease stolen'));
      await expect(
        processExecutionQueueJob(
          { schemaVersion: 1, outboxEventId: 'evt_lost', executionId: 'exec_lost' },
          { runner, executionLeaseDurationMs: 30_000 },
        ),
      ).rejects.toBeInstanceOf(UnrecoverableError);
    });
  });

  describe('ExecutionLeaseHeartbeat lifecycle & failure classification (Part 7)', () => {
    it('validates heartbeat interval strictly below leaseDurationMs', () => {
      expect(resolveExecutionHeartbeatIntervalMs(60_000)).toBe(20_000);
      expect(resolveExecutionHeartbeatIntervalMs(1_500, 300)).toBe(300);
      expect(() => resolveExecutionHeartbeatIntervalMs(1_000, 1_000)).toThrow();
      expect(() => resolveExecutionHeartbeatIntervalMs(1_000, 50)).toThrow();
    });

    it('renews without overlap, ignores ALREADY_TERMINAL cleanly, retries transient DB errors, and marks lease lost on LEASE_CONFLICT', async () => {
      let releaseRenewal: (() => void) | null = null;
      const renewMock = vi.fn().mockImplementation(
        () =>
          new Promise<unknown>((resolve) => {
            releaseRenewal = () =>
              resolve({
                leaseOwner: 'worker-hb',
                leaseToken: '11111111-1111-4111-8111-111111111111',
                leaseExpiresAt: new Date(Date.now() + 30_000),
              });
          }),
      );

      const hb = new ExecutionLeaseHeartbeat({
        lifecycleRepo: { renewExecutionLease: renewMock },
        runtime: { workerId: 'worker-hb' },
        executionId: 'exec-hb',
        leaseToken: '11111111-1111-4111-8111-111111111111',
        leaseDurationMs: 2_000,
        heartbeatIntervalMs: 500,
      });

      const p1 = hb.renewOnce();
      const p2 = hb.renewOnce();
      expect(renewMock).toHaveBeenCalledTimes(1);
      releaseRenewal!();
      await Promise.all([p1, p2]);
      expect(hb.getRenewalCount()).toBe(1);
      await hb.stop();

      const terminalHb = new ExecutionLeaseHeartbeat({
        lifecycleRepo: {
          renewExecutionLease: vi
            .fn()
            .mockRejectedValueOnce(
              new ExecutionTransitionConflictError(
                'ALREADY_TERMINAL',
                ExecutionStatus.COMPLETED,
                ExecutionStatus.RUNNING,
                'Already finished',
              ),
            ),
        },
        runtime: { workerId: 'worker-hb' },
        executionId: 'exec-done',
        leaseToken: '11111111-1111-4111-8111-111111111111',
        leaseDurationMs: 2_000,
        heartbeatIntervalMs: 500,
      });
      await terminalHb.renewOnce();
      expect(terminalHb.isLeaseLost()).toBe(false);
      expect(terminalHb.signal.aborted).toBe(false);
      await terminalHb.stop();

      const transientRenew = vi
        .fn()
        .mockRejectedValueOnce(new Error('temporary connection reset'))
        .mockResolvedValueOnce({
          leaseOwner: 'worker-hb',
          leaseToken: '11111111-1111-4111-8111-111111111111',
          leaseExpiresAt: new Date(Date.now() + 30_000),
        })
        .mockRejectedValueOnce(
          new ExecutionTransitionConflictError(
            'LEASE_CONFLICT',
            ExecutionStatus.RUNNING,
            ExecutionStatus.RUNNING,
            'Lease reclaimed',
          ),
        );
      const onLeaseLost = vi.fn();
      const recoverHb = new ExecutionLeaseHeartbeat({
        lifecycleRepo: { renewExecutionLease: transientRenew },
        runtime: { workerId: 'worker-hb' },
        executionId: 'exec-trans',
        leaseToken: '11111111-1111-4111-8111-111111111111',
        leaseDurationMs: 2_000,
        heartbeatIntervalMs: 500,
        maxConsecutiveTransientFailures: 3,
        onLeaseLost,
      });
      await recoverHb.renewOnce();
      expect(recoverHb.isLeaseLost()).toBe(false);
      await recoverHb.renewOnce();
      expect(recoverHb.getRenewalCount()).toBe(1);
      await recoverHb.renewOnce();
      expect(recoverHb.isLeaseLost()).toBe(true);
      expect(recoverHb.signal.aborted).toBe(true);
      expect(onLeaseLost).toHaveBeenCalledTimes(1);
      expect(() => recoverHb.assertLeaseHeld()).toThrow(ExecutionLeaseLostError);
      await recoverHb.stop();
    });
  });
});
