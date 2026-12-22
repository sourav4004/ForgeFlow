import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  assertTestDatabaseUrl,
  createPrismaClient,
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  ExecutionRepository,
  ExecutionStatus,
  getTestDatabaseUrl,
  OutboxDeliveryRepository,
  OutboxLeaseConflictError,
  OutboxStatus,
  UUID_TOKEN_PATTERN,
  verifyLiveTestDatabaseIdentity,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRole,
  type PrismaClient,
} from '../../src/index.js';

function createPublishReadyGraph(outputLiteral: string): WorkflowGraph {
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
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 150, y: 0 },
        config: {
          rules: [
            {
              operation: 'json_set',
              targetKey: 'summary',
              value: { type: 'literal', value: outputLiteral },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 300, y: 0 },
        config: {
          payloadMapping: {
            summary: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['summary'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'tx-1' },
      { id: 'edge-2', source: 'tx-1', target: 'output-1' },
    ],
  };
}

describe('Outbox Claiming, Leases, Retries & Crash Recovery (Live PostgreSQL 17)', () => {
  const connectionUrl = getTestDatabaseUrl();
  const runSuffix = randomUUID().slice(0, 8);

  let client: PrismaClient;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let executionRepo: ExecutionRepository;
  let outboxRepo: OutboxDeliveryRepository;

  const extraClients: PrismaClient[] = [];
  const createdUserIds = new Set<string>();
  const createdWorkspaceIds = new Set<string>();
  const createdWorkflowIds = new Set<string>();
  const createdOutboxIds = new Set<string>();

  let userOwnerId: string;
  let workspaceId: string;
  let workflowId: string;
  let workflowVersionId: string;

  async function createQueuedExecution(tag: string, inputPayload: unknown = { tag }) {
    const res = await executionRepo.createExecutionRequest(
      { actorUserId: userOwnerId, workspaceId },
      {
        workflowId,
        workflowVersionId,
        input: inputPayload,
        idempotencyKey: `c3b-${tag}-${runSuffix}`,
      },
    );
    createdOutboxIds.add(res.outboxEventId);
    return res;
  }

  async function drainTestOwnedOutboxRows(): Promise<void> {
    if (createdOutboxIds.size === 0) {
      return;
    }
    await client.outboxEvent.updateMany({
      where: {
        id: { in: Array.from(createdOutboxIds) },
        status: { in: [OutboxStatus.PENDING, OutboxStatus.PROCESSING] },
      },
      data: {
        status: OutboxStatus.PROCESSED,
        nextRetryAt: null,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    });
  }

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
    executionRepo = new ExecutionRepository(client);
    outboxRepo = new OutboxDeliveryRepository(client);

    const owner = await client.user.create({
      data: { email: `outbox-owner-${runSuffix}@test.flowforge.internal`, name: 'Outbox Owner' },
    });
    createdUserIds.add(owner.id);
    userOwnerId = owner.id;

    const ws = await client.workspace.create({
      data: { name: `Outbox WS ${runSuffix}`, slug: `outbox-ws-${runSuffix}` },
    });
    createdWorkspaceIds.add(ws.id);
    workspaceId = ws.id;

    await client.workspaceMember.create({
      data: { workspaceId, userId: userOwnerId, role: WorkspaceRole.OWNER },
    });

    const wf = await workflowRepo.createWorkflowDraft(
      { actorUserId: userOwnerId, workspaceId },
      { name: `Outbox WF ${runSuffix}`, draftGraph: createPublishReadyGraph('outbox-v1') },
    );
    createdWorkflowIds.add(wf.id);
    workflowId = wf.id;

    const pub = await pubRepo.publishWorkflow(
      { actorUserId: userOwnerId, workspaceId },
      workflowId,
    );
    workflowVersionId = pub.workflowVersionId;
  });

  afterAll(async () => {
    try {
      await Promise.all(extraClients.map((c) => c.$disconnect().catch(() => undefined)));

      if (createdOutboxIds.size > 0) {
        await client.outboxEvent.deleteMany({
          where: { id: { in: Array.from(createdOutboxIds) } },
        });
      }

      if (createdWorkspaceIds.size > 0) {
        const wsIds = Array.from(createdWorkspaceIds);
        const executions = await client.execution.findMany({
          where: { workspaceId: { in: wsIds } },
          select: { id: true },
        });
        const executionIds = executions.map((row) => row.id);

        if (executionIds.length > 0) {
          await client.outboxEvent.deleteMany({
            where: {
              aggregateType: EXECUTION_AGGREGATE_TYPE,
              aggregateId: { in: executionIds },
            },
          });
          await client.execution.deleteMany({
            where: { id: { in: executionIds } },
          });
        }
      }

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

  describe('A. Atomic Claiming, Ordering & Bounds', () => {
    it('claims due PENDING events deterministically within batchSize, skips future events, and blocks re-claiming unexpired leases', async () => {
      const dueOlder = await client.outboxEvent.create({
        data: {
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: `agg-older-${runSuffix}`,
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload: { order: 1 },
          status: OutboxStatus.PENDING,
          retryCount: 0,
          nextRetryAt: new Date(Date.now() - 20_000),
          idempotencyKey: `claim-older-${runSuffix}`,
        },
      });
      createdOutboxIds.add(dueOlder.id);

      const dueNewer = await createQueuedExecution('claim-newer');
      const dueThird = await createQueuedExecution('claim-third');

      const futureEvent = await client.outboxEvent.create({
        data: {
          aggregateType: EXECUTION_AGGREGATE_TYPE,
          aggregateId: `agg-future-${runSuffix}`,
          eventType: EXECUTION_REQUESTED_EVENT_TYPE,
          payload: { order: 99 },
          status: OutboxStatus.PENDING,
          retryCount: 0,
          nextRetryAt: new Date(Date.now() + 60_000),
          idempotencyKey: `claim-future-${runSuffix}`,
        },
      });
      createdOutboxIds.add(futureEvent.id);

      // Claim bounded batchSize=2
      const claim1 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'relay-worker-1',
        batchSize: 2,
        leaseDurationMs: 30_000,
      });

      expect(claim1.exhaustedFinalizedCount).toBe(0);
      expect(claim1.claimed).toHaveLength(2);
      expect(claim1.claimed.map((e) => e.id)).toEqual([dueOlder.id, dueNewer.outboxEventId]);

      for (const claimed of claim1.claimed) {
        expect(claimed.status).toBe(OutboxStatus.PROCESSING);
        expect(claimed.leaseOwner).toBe('relay-worker-1');
        expect(claimed.leaseToken).toMatch(UUID_TOKEN_PATTERN);
        expect(claimed.leaseExpiresAt.getTime()).toBeGreaterThan(Date.now() - 5_000);
        expect(claimed.attemptNumber).toBe(1);
        expect(claimed.retryCount).toBe(0);
        expect(claimed.reclaimedFromExpiredLease).toBe(false);
      }

      expect(claim1.claimed[0]?.leaseToken).not.toBe(claim1.claimed[1]?.leaseToken);

      // Competing worker claims next batch: skips the 2 unexpired PROCESSING rows & future row, gets only dueThird
      const claim2 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'relay-worker-2',
        batchSize: 10,
        leaseDurationMs: 30_000,
      });

      expect(claim2.claimed).toHaveLength(1);
      expect(claim2.claimed[0]?.id).toBe(dueThird.outboxEventId);
      expect(claim2.claimed[0]?.leaseOwner).toBe('relay-worker-2');

      // Nothing left claimable while unexpired & futureEvent untouched
      const claim3 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'relay-worker-3',
        batchSize: 10,
      });
      expect(claim3.claimed).toHaveLength(0);

      const persistedFuture = await outboxRepo.getOutboxDeliveryState(futureEvent.id);
      expect(persistedFuture?.status).toBe(OutboxStatus.PENDING);
      expect(persistedFuture?.leaseToken).toBeNull();

      await drainTestOwnedOutboxRows();
    });
  });

  describe('B. Multi-Client Live PostgreSQL 17 Concurrency (FOR UPDATE SKIP LOCKED)', () => {
    it('ensures only 1 of 5 concurrent clients claims a single available event', async () => {
      const target = await createQueuedExecution('race-single');

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new OutboxDeliveryRepository(c);
        }),
      );

      const results = await Promise.all(
        repos.map((repo, idx) =>
          repo.claimDueOutboxEvents({
            leaseOwner: `concurrent-worker-${idx}`,
            batchSize: 5,
            leaseDurationMs: 30_000,
          }),
        ),
      );

      const allClaimed = results.flatMap((r) => r.claimed);
      expect(allClaimed).toHaveLength(1);
      expect(allClaimed[0]?.id).toBe(target.outboxEventId);

      await drainTestOwnedOutboxRows();
    });

    it('partitions a 15-event queue across 5 concurrent workers with zero duplicate claims or lost events', async () => {
      const created = await Promise.all(
        Array.from({ length: 15 }, (_, idx) => createQueuedExecution(`queue-${idx}`)),
      );
      const expectedIds = new Set(created.map((r) => r.outboxEventId));

      const repos = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const c = createPrismaClient({ connectionString: connectionUrl });
          await c.$connect();
          extraClients.push(c);
          return new OutboxDeliveryRepository(c);
        }),
      );

      const results = await Promise.all(
        repos.map((repo, idx) =>
          repo.claimDueOutboxEvents({
            leaseOwner: `pool-worker-${idx}`,
            batchSize: 4,
            leaseDurationMs: 30_000,
          }),
        ),
      );

      const claimed = results.flatMap((r) => r.claimed);
      const claimedIds = claimed.map((e) => e.id);
      const uniqueClaimedIds = new Set(claimedIds);

      expect(claimed).toHaveLength(15);
      expect(uniqueClaimedIds.size).toBe(15);
      for (const id of expectedIds) {
        expect(uniqueClaimedIds.has(id)).toBe(true);
      }

      // Subsequent sweep while leases are active finds 0 available events
      const emptySweep = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'pool-worker-late',
        batchSize: 10,
      });
      expect(emptySweep.claimed).toHaveLength(0);

      await drainTestOwnedOutboxRows();
    });
  });

  describe('C & F. Acknowledgment, Lease Fencing, State Integrity & C3A Idempotency Preservation', () => {
    it('acknowledges valid active lease, rejects wrong/stale/expired/duplicate acks, leaves Execution PENDING, and preserves C3A idempotency', async () => {
      const req = await createQueuedExecution('ack-fencing', { payload: 'sensitive-input' });

      const { claimed } = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-ack-a',
        batchSize: 5,
      });
      expect(claimed).toHaveLength(1);
      const leased = claimed[0]!;

      // Wrong token rejected
      const wrongTokenErr = await outboxRepo
        .markOutboxDeliverySucceeded({
          eventId: leased.id,
          leaseOwner: 'worker-ack-a',
          leaseToken: randomUUID(),
        })
        .catch((e: unknown) => e);
      expect(wrongTokenErr).toBeInstanceOf(OutboxLeaseConflictError);
      expect((wrongTokenErr as OutboxLeaseConflictError).reason).toBe('LEASE_MISMATCH');

      // Wrong owner rejected
      const wrongOwnerErr = await outboxRepo
        .markOutboxDeliverySucceeded({
          eventId: leased.id,
          leaseOwner: 'worker-ack-b',
          leaseToken: leased.leaseToken,
        })
        .catch((e: unknown) => e);
      expect(wrongOwnerErr).toBeInstanceOf(OutboxLeaseConflictError);
      expect((wrongOwnerErr as OutboxLeaseConflictError).reason).toBe('LEASE_MISMATCH');

      // Simulate expired lease on test-owned row -> rejected cleanly
      await client.outboxEvent.update({
        where: { id: leased.id },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });
      const expiredErr = await outboxRepo
        .markOutboxDeliverySucceeded({
          eventId: leased.id,
          leaseOwner: 'worker-ack-a',
          leaseToken: leased.leaseToken,
        })
        .catch((e: unknown) => e);
      expect(expiredErr).toBeInstanceOf(OutboxLeaseConflictError);
      expect((expiredErr as OutboxLeaseConflictError).reason).toBe('LEASE_EXPIRED');

      // Restore unexpired lease on test-owned row and acknowledge cleanly
      await client.outboxEvent.update({
        where: { id: leased.id },
        data: { leaseExpiresAt: new Date(Date.now() + 30_000) },
      });

      const processed = await outboxRepo.markOutboxDeliverySucceeded({
        eventId: leased.id,
        leaseOwner: 'worker-ack-a',
        leaseToken: leased.leaseToken,
      });

      expect(processed.status).toBe(OutboxStatus.PROCESSED);
      expect(processed.retryCount).toBe(0);
      expect(processed.leaseOwner).toBeNull();
      expect(processed.leaseToken).toBeNull();
      expect(processed.leaseExpiresAt).toBeNull();
      expect(processed.nextRetryAt).toBeNull();
      expect(processed.payload).toEqual(leased.payload);
      expect(processed.idempotencyKey).toBe(leased.idempotencyKey);
      expect(processed.idempotencyKey).not.toBeNull();

      // Duplicate acknowledgment rejected without corrupting terminal state or retryCount
      const dupAckErr = await outboxRepo
        .markOutboxDeliverySucceeded({
          eventId: leased.id,
          leaseOwner: 'worker-ack-a',
          leaseToken: leased.leaseToken,
        })
        .catch((e: unknown) => e);
      expect(dupAckErr).toBeInstanceOf(OutboxLeaseConflictError);
      expect((dupAckErr as OutboxLeaseConflictError).reason).toBe('ALREADY_TERMINAL');

      // Cannot be claimed again once PROCESSED
      const afterAckClaim = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-ack-other',
        batchSize: 5,
      });
      expect(afterAckClaim.claimed).toHaveLength(0);

      // Execution row remains PENDING (not RUNNING / COMPLETED)
      const persistedExec = await executionRepo.getExecutionById(
        { actorUserId: userOwnerId, workspaceId },
        req.execution.id,
      );
      expect(persistedExec.status).toBe(ExecutionStatus.PENDING);
      expect(persistedExec.startedAt).toBeNull();
      expect(persistedExec.completedAt).toBeNull();

      // C3A idempotent execution-request replay still works after OutboxEvent is PROCESSED
      const replayed = await executionRepo.createExecutionRequest(
        { actorUserId: userOwnerId, workspaceId },
        {
          workflowId,
          workflowVersionId,
          input: { payload: 'sensitive-input' },
          idempotencyKey: `c3b-ack-fencing-${runSuffix}`,
        },
      );
      expect(replayed.status).toBe('reused_existing');
      expect(replayed.execution.id).toBe(req.execution.id);
      expect(replayed.outboxEventId).toBe(req.outboxEventId);
    });
  });

  describe('D. Failure Recording, Bounded Backoff & Max-Attempt Exhaustion', () => {
    it('schedules bounded exponential retry on failure, blocks premature claims, allows due retry reclaim, and stops at maxAttempts', async () => {
      const req = await createQueuedExecution('retry-lifecycle');
      const retryPolicy = {
        maxAttempts: 3,
        baseDelayMs: 5_000,
        maxDelayMs: 20_000,
        jitterRatio: 0,
      };

      // Attempt 1
      const c1 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-r1',
        batchSize: 5,
        maxAttempts: 3,
      });
      expect(c1.claimed).toHaveLength(1);
      const token1 = c1.claimed[0]!.leaseToken;

      const f1 = await outboxRepo.markOutboxDeliveryFailed({
        eventId: req.outboxEventId,
        leaseOwner: 'worker-r1',
        leaseToken: token1,
        error: new Error(
          'Transient error postgresql://user:secret@host:5432/db\n at fail (/src/a.ts:1)',
        ),
        retryPolicy,
      });

      expect(f1.outcome).toBe('scheduled_retry');
      expect(f1.event.status).toBe(OutboxStatus.PENDING);
      expect(f1.event.retryCount).toBe(1);
      expect(f1.event.leaseOwner).toBeNull();
      expect(f1.event.leaseToken).toBeNull();
      expect(f1.event.leaseExpiresAt).toBeNull();
      expect(f1.event.lastError).not.toContain('secret');
      expect(f1.event.lastError).not.toContain('src/a.ts');
      expect(f1.event.nextRetryAt).not.toBeNull();
      const delay1Ms = f1.event.nextRetryAt!.getTime() - f1.event.updatedAt.getTime();
      expect(delay1Ms).toBeGreaterThanOrEqual(4_000);
      expect(delay1Ms).toBeLessThanOrEqual(6_000);

      // Not claimable before nextRetryAt is due
      const prematureClaim = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-r2',
        batchSize: 5,
        maxAttempts: 3,
      });
      expect(prematureClaim.claimed).toHaveLength(0);

      // Stale token1 cannot re-fail or ack while PENDING
      const staleFailErr = await outboxRepo
        .markOutboxDeliveryFailed({
          eventId: req.outboxEventId,
          leaseOwner: 'worker-r1',
          leaseToken: token1,
          error: 'stale retry',
          retryPolicy,
        })
        .catch((e: unknown) => e);
      expect(staleFailErr).toBeInstanceOf(OutboxLeaseConflictError);
      expect((staleFailErr as OutboxLeaseConflictError).reason).toBe('NOT_CLAIMED');

      // Advance test-owned nextRetryAt to due -> reclaim as Attempt 2
      await client.outboxEvent.update({
        where: { id: req.outboxEventId },
        data: { nextRetryAt: new Date(Date.now() - 1_000) },
      });
      const c2 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-r2',
        batchSize: 5,
        maxAttempts: 3,
      });
      expect(c2.claimed).toHaveLength(1);
      expect(c2.claimed[0]!.attemptNumber).toBe(2);
      expect(c2.claimed[0]!.retryCount).toBe(1);

      const f2 = await outboxRepo.markOutboxDeliveryFailed({
        eventId: req.outboxEventId,
        leaseOwner: 'worker-r2',
        leaseToken: c2.claimed[0]!.leaseToken,
        error: 'second transient failure',
        retryPolicy,
      });
      expect(f2.outcome).toBe('scheduled_retry');
      expect(f2.event.retryCount).toBe(2);
      const delay2Ms = f2.event.nextRetryAt!.getTime() - f2.event.updatedAt.getTime();
      expect(delay2Ms).toBeGreaterThanOrEqual(9_000);
      expect(delay2Ms).toBeLessThanOrEqual(11_000);

      // Attempt 3 -> terminal FAILED on 3rd failure (retryCount === 3 === maxAttempts)
      await client.outboxEvent.update({
        where: { id: req.outboxEventId },
        data: { nextRetryAt: new Date(Date.now() - 1_000) },
      });
      const c3 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-r3',
        batchSize: 5,
        maxAttempts: 3,
      });
      expect(c3.claimed).toHaveLength(1);
      expect(c3.claimed[0]!.attemptNumber).toBe(3);

      const f3 = await outboxRepo.markOutboxDeliveryFailed({
        eventId: req.outboxEventId,
        leaseOwner: 'worker-r3',
        leaseToken: c3.claimed[0]!.leaseToken,
        error: 'final exhaustion error',
        retryPolicy,
      });
      expect(f3.outcome).toBe('terminal_failed');
      expect(f3.event.status).toBe(OutboxStatus.FAILED);
      expect(f3.event.retryCount).toBe(3);
      expect(f3.event.nextRetryAt).toBeNull();
      expect(f3.event.leaseOwner).toBeNull();
      expect(f3.event.leaseToken).toBeNull();
      expect(f3.event.leaseExpiresAt).toBeNull();
      expect(f3.event.lastError).toBe('final exhaustion error');
      expect(f3.event.idempotencyKey).not.toBeNull();

      // Terminal FAILED event is never reclaimed
      const postTerminalClaim = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'worker-r4',
        batchSize: 5,
        maxAttempts: 3,
      });
      expect(postTerminalClaim.claimed).toHaveLength(0);
    });
  });

  describe('E & F. Worker Crash Recovery, Stale Fencing & Rollback Atomicity', () => {
    it('recovers crashed worker leases after expiration, issues new token, fences crashed owner, and stops at maxAttempts', async () => {
      const req = await createQueuedExecution('crash-recovery');

      // Attempt 1: Worker A claims and crashes without acking
      const c1 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'crashed-worker-a',
        batchSize: 5,
        maxAttempts: 2,
      });
      expect(c1.claimed).toHaveLength(1);
      const tokenA = c1.claimed[0]!.leaseToken;

      // Before lease expires, Worker B cannot steal it
      const stealAttempt = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'recovery-worker-b',
        batchSize: 5,
        maxAttempts: 2,
      });
      expect(stealAttempt.claimed).toHaveLength(0);

      // Expire lease on test-owned row
      await client.outboxEvent.update({
        where: { id: req.outboxEventId },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });

      // Attempt 2: Worker B reclaims expired lease -> retryCount=1, attemptNumber=2, fresh leaseToken
      const c2 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'recovery-worker-b',
        batchSize: 5,
        maxAttempts: 2,
      });
      expect(c2.claimed).toHaveLength(1);
      const reclaimed = c2.claimed[0]!;
      expect(reclaimed.id).toBe(req.outboxEventId);
      expect(reclaimed.leaseOwner).toBe('recovery-worker-b');
      expect(reclaimed.leaseToken).not.toBe(tokenA);
      expect(reclaimed.retryCount).toBe(1);
      expect(reclaimed.attemptNumber).toBe(2);
      expect(reclaimed.reclaimedFromExpiredLease).toBe(true);

      // Original crashed Worker A wakes up with stale tokenA -> fenced cleanly
      const staleAckErr = await outboxRepo
        .markOutboxDeliverySucceeded({
          eventId: req.outboxEventId,
          leaseOwner: 'crashed-worker-a',
          leaseToken: tokenA,
        })
        .catch((e: unknown) => e);
      expect(staleAckErr).toBeInstanceOf(OutboxLeaseConflictError);
      expect((staleAckErr as OutboxLeaseConflictError).reason).toBe('LEASE_MISMATCH');

      // Worker B ALSO crashes -> lease expires -> next claim hits maxAttempts (2) -> finalized FAILED, never reclaimed
      await client.outboxEvent.update({
        where: { id: req.outboxEventId },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });
      const c3 = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'recovery-worker-c',
        batchSize: 5,
        maxAttempts: 2,
      });
      expect(c3.claimed).toHaveLength(0);
      expect(c3.exhaustedFinalizedCount).toBe(1);

      const finalState = await outboxRepo.getOutboxDeliveryState(req.outboxEventId);
      expect(finalState?.status).toBe(OutboxStatus.FAILED);
      expect(finalState?.retryCount).toBe(2);
      expect(finalState?.leaseToken).toBeNull();

      // Recovery never creates duplicate Execution or OutboxEvent rows
      const outboxCount = await client.outboxEvent.count({
        where: { aggregateType: EXECUTION_AGGREGATE_TYPE, aggregateId: req.execution.id },
      });
      expect(outboxCount).toBe(1);
    });

    it('rolls back failed transaction state leaving original outbox row and Execution untouched', async () => {
      const req = await createQueuedExecution('rollback-safety');

      await expect(
        client.$transaction(async (tx) => {
          await tx.outboxEvent.update({
            where: { id: req.outboxEventId },
            data: { status: OutboxStatus.PROCESSING, leaseOwner: 'tx-abort-worker' },
          });
          throw new Error('simulated mid-transaction failure');
        }),
      ).rejects.toThrow('simulated mid-transaction failure');

      const state = await outboxRepo.getOutboxDeliveryState(req.outboxEventId);
      expect(state?.status).toBe(OutboxStatus.PENDING);
      expect(state?.leaseOwner).toBeNull();
      expect(state?.leaseToken).toBeNull();

      await drainTestOwnedOutboxRows();
    });

    it('filters claimed outbox events strictly by optional eventTypes without touching unrelated events', async () => {
      const req = await createQueuedExecution('event-type-filter');
      const unrelatedEvent = await client.outboxEvent.create({
        data: {
          aggregateType: 'ApprovalRequest',
          aggregateId: randomUUID(),
          eventType: 'OTHER_INTERNAL_EVENT',
          payload: { info: 'keep-pending' },
          status: OutboxStatus.PENDING,
          nextRetryAt: new Date(Date.now() - 5_000),
        },
      });
      createdOutboxIds.add(unrelatedEvent.id);

      const claimed = await outboxRepo.claimDueOutboxEvents({
        leaseOwner: 'filtered-relay-1',
        batchSize: 10,
        eventTypes: ['EXECUTION_REQUESTED'],
      });
      expect(claimed.claimed.some((item) => item.id === req.outboxEventId)).toBe(true);
      expect(claimed.claimed.some((item) => item.id === unrelatedEvent.id)).toBe(false);

      const unrelatedAfter = await outboxRepo.getOutboxDeliveryState(unrelatedEvent.id);
      expect(unrelatedAfter?.status).toBe(OutboxStatus.PENDING);
      expect(unrelatedAfter?.leaseToken).toBeNull();

      await client.outboxEvent.update({
        where: { id: unrelatedEvent.id },
        data: { status: OutboxStatus.PROCESSED, nextRetryAt: null },
      });
      await drainTestOwnedOutboxRows();
    });
  });
});
