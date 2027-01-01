import { OutboxDeliveryRepository, type PrismaClient } from '@flowforge/database';
import { Queue, Worker } from 'bullmq';
import type { WorkerConfig } from '../config/worker-config.js';
import { createBullMqConnectionOptions } from '../queue/execution-queue-contracts.js';
import type { RuntimeLogger } from '../runtime/runtime-types.js';
import type { AgentRunner } from './runner.js';

const eventType = 'AGENT_RUN_REQUESTED';
const retention = { age: 3600, count: 500 };
// A separate job type on the existing Redis instance. No content crosses the queue.
export class AgentDelivery {
  readonly queue: Queue;
  private readonly worker: Worker;
  private readonly outbox: OutboxDeliveryRepository;
  private timer?: NodeJS.Timeout;
  private inflight: Promise<void> | undefined;
  constructor(
    private readonly db: PrismaClient,
    private readonly config: WorkerConfig,
    runner: AgentRunner,
    private readonly logger: RuntimeLogger,
  ) {
    const connection = createBullMqConnectionOptions(config.redisUrl);
    const name = config.queueName + '-research';
    this.outbox = new OutboxDeliveryRepository(db);
    this.queue = new Queue(name, {
      connection: { ...connection, maxRetriesPerRequest: 1, commandTimeout: 4000 },
      defaultJobOptions: { attempts: 1, removeOnComplete: retention, removeOnFail: retention },
    });
    this.worker = new Worker(
      name,
      async (job) => {
        const id: unknown = job.data?.runId;
        if (job.name !== 'research' || typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(id))
          throw new Error('Invalid agent job');
        try {
          await runner.run(id);
        } catch {
          throw new Error('Agent processing interrupted');
        }
        return { runId: id };
      },
      { connection, concurrency: Math.min(2, config.concurrency) },
    );
    this.worker.on('error', () => logger.error('Agent queue unavailable'));
    this.queue.on('error', () => logger.error('Agent relay unavailable'));
  }
  async start() {
    await Promise.all([this.worker.waitUntilReady(), this.queue.waitUntilReady()]);
    this.timer = setInterval(() => {
      if (!this.inflight)
        this.inflight = this.tick()
          .catch(() => this.logger.error('Agent delivery interrupted'))
          .finally(() => {
            this.inflight = undefined;
          });
    }, this.config.outboxPollIntervalMs);
  }
  async tick() {
    const {
      workerId: leaseOwner,
      outboxMaxAttempts: maxAttempts,
      outboxBatchSize: batchSize,
    } = this.config;
    await this.db.agentRun.updateMany({
      where: { status: 'PENDING', deadline: { lte: new Date() } },
      data: { status: 'FAILED', stopReason: 'DEADLINE', completedAt: new Date() },
    });
    const { claimed } = await this.outbox.claimDueOutboxEvents({
      leaseOwner,
      batchSize,
      leaseDurationMs: this.config.outboxLeaseDurationMs,
      maxAttempts,
      eventTypes: [eventType],
    });
    for (const event of claimed) {
      const lease = { leaseOwner, leaseToken: event.leaseToken, eventId: event.id };
      const runId = event.aggregateId;
      const valid =
        event.aggregateType === 'AgentRun' &&
        event.eventType === eventType &&
        (event.payload as { runId?: unknown } | null)?.runId === runId;
      try {
        if (!valid) throw new Error('Invalid event');
        await this.queue.add('research', { runId }, { jobId: 'run-' + event.id });
      } catch {
        const result = await this.outbox.markOutboxDeliveryFailed({
          ...lease,
          error: new Error('Agent delivery failed'),
          retryable: valid,
          retryPolicy: { maxAttempts },
        });
        if (result.outcome === 'terminal_failed' && valid)
          await this.db.agentRun.updateMany({
            where: { id: runId, status: 'PENDING' },
            data: { status: 'FAILED', stopReason: 'DELIVERY_FAILED', completedAt: new Date() },
          });
        continue;
      }
      await this.outbox.markOutboxDeliverySucceeded(lease);
    }
    // Recovery is lease-fenced. A delivery skipped by a competing worker is harmless.
    const now = Date.now();
    const stale = await this.db.agentRun.findMany({
      where: {
        OR: [
          { status: 'RUNNING', leaseExpiresAt: { lte: new Date(now) } },
          { status: 'PENDING', createdAt: { lt: new Date(now - 15000) } },
        ],
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });
    for (const { id } of stale)
      await this.queue.add(
        'research',
        { runId: id },
        { jobId: 'recover-' + id + '-' + Math.floor(now / 10000) },
      );
  }
  async stop() {
    clearInterval(this.timer);
    await this.inflight;
    await this.worker.close();
    await this.queue.close();
  }
}
