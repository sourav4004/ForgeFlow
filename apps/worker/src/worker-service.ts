import {
  createPrismaClient,
  ExecutionLifecycleRepository,
  LlmInvocationRepository,
  NodeExecutionRepository,
  OutboxDeliveryRepository,
  type PrismaClient,
} from '@flowforge/database';
import { Queue } from 'bullmq';
import { redactConnectionUrl, type WorkerConfig } from './config/worker-config.js';
import { ExecutionQueueWorker } from './consumer/execution-job-processor.js';
import { GeminiLlmProvider } from './llm/gemini-provider.js';
import { createBullMqConnectionOptions } from './queue/execution-queue-contracts.js';
import { ExecutionOutboxRelay } from './relay/outbox-relay.js';
import { DeterministicWorkflowRunner } from './runtime/deterministic-workflow-runner.js';
import type { RuntimeLogger } from './runtime/runtime-types.js';

export function createStructuredWorkerLogger(): RuntimeLogger {
  return {
    info: (message, meta) => {
      console.log(
        JSON.stringify({
          level: 'info',
          timestamp: new Date().toISOString(),
          message,
          ...(meta ? { meta } : {}),
        }),
      );
    },
    error: (message, meta) => {
      console.error(
        JSON.stringify({
          level: 'error',
          timestamp: new Date().toISOString(),
          message,
          ...(meta ? { meta } : {}),
        }),
      );
    },
  };
}

/**
 * Top-level asynchronous worker runtime combining:
 * - Outbox relay (`ExecutionOutboxRelay`) polling PostgreSQL and dispatching to BullMQ
 * - BullMQ consumer (`ExecutionQueueWorker`) executing published workflows via `DeterministicWorkflowRunner`
 * - Bounded expired `RUNNING` lease recovery sweep for crash resilience
 */
export class FlowForgeWorkerService {
  private readonly prisma: PrismaClient;
  private readonly queue: Queue;
  private readonly relay: ExecutionOutboxRelay;
  private readonly consumer: ExecutionQueueWorker;
  private readonly lifecycleRepo: ExecutionLifecycleRepository;
  private readonly runner: DeterministicWorkflowRunner;
  private readonly logger: RuntimeLogger;
  private readonly config: WorkerConfig;

  private running = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private inflightSweep: Promise<number> | null = null;

  constructor(config: WorkerConfig, logger: RuntimeLogger = createStructuredWorkerLogger()) {
    this.config = config;
    this.logger = logger;
    this.prisma = createPrismaClient({ connectionString: config.databaseUrl });
    const connection = createBullMqConnectionOptions(config.redisUrl);

    this.queue = new Queue(config.queueName, { connection });
    this.lifecycleRepo = new ExecutionLifecycleRepository(this.prisma);
    const nodeRepo = new NodeExecutionRepository(this.prisma);
    const llmInvocationRepo = new LlmInvocationRepository(this.prisma);
    const outboxRepo = new OutboxDeliveryRepository(this.prisma);
    const llmProvider = config.llm
      ? new GeminiLlmProvider({
          apiKey: config.llm.apiKey,
          model: config.llm.model,
        })
      : null;

    this.runner = new DeterministicWorkflowRunner({
      prisma: this.prisma,
      workerId: config.workerId,
      lifecycleRepo: this.lifecycleRepo,
      nodeRepo,
      llmInvocationRepo,
      llmProvider,
      ...(config.llm ? { llmRequestTimeoutMs: config.llm.requestTimeoutMs } : {}),
      logger: this.logger,
    });

    this.relay = new ExecutionOutboxRelay({
      outboxRepo,
      queue: this.queue,
      leaseOwner: config.workerId,
      batchSize: config.outboxBatchSize,
      leaseDurationMs: config.outboxLeaseDurationMs,
      maxAttempts: config.outboxMaxAttempts,
      pollIntervalMs: config.outboxPollIntervalMs,
      logger: this.logger,
    });

    this.consumer = new ExecutionQueueWorker({
      queueName: config.queueName,
      connection,
      runner: this.runner,
      concurrency: config.concurrency,
      executionLeaseDurationMs: config.executionLeaseDurationMs,
      executionHeartbeatIntervalMs: config.executionHeartbeatIntervalMs,
      recoverExpiredLease: true,
      logger: this.logger,
    });
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }

    await this.prisma.$queryRaw`SELECT 1`;
    await this.queue.waitUntilReady();
    await this.consumer.waitUntilReady();

    this.running = true;
    this.relay.start();
    this.scheduleNextSweep(this.config.executionSweepIntervalMs);

    this.logger.info('FlowForge async worker started', {
      workerId: this.config.workerId,
      queueName: this.config.queueName,
      concurrency: this.config.concurrency,
      database: redactConnectionUrl(this.config.databaseUrl),
      redis: redactConnectionUrl(this.config.redisUrl),
      llmEnabled: this.config.llm !== null,
      ...(this.config.llm
        ? { llmProvider: this.config.llm.provider, llmModel: this.config.llm.model }
        : {}),
    });
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.sweepTimer !== null) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }

    await this.relay.stop();
    if (this.inflightSweep !== null) {
      await this.inflightSweep;
    }
    await this.consumer.close();
    await this.queue.close();
    await this.prisma.$disconnect();

    this.logger.info('FlowForge async worker stopped cleanly', {
      workerId: this.config.workerId,
    });
  }

  public async sweepExpiredRunningExecutions(): Promise<number> {
    if (this.inflightSweep !== null) {
      return this.inflightSweep;
    }

    const sweep = this.executeExpiredExecutionSweep().finally(() => {
      if (this.inflightSweep === sweep) {
        this.inflightSweep = null;
      }
    });
    this.inflightSweep = sweep;
    return sweep;
  }

  private scheduleNextSweep(delayMs: number): void {
    if (!this.running || this.sweepTimer !== null) {
      return;
    }

    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      void this.sweepExpiredRunningExecutions()
        .catch((err) => {
          this.logger.error('Expired execution lease sweep failed', {
            workerId: this.config.workerId,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (this.running) {
            this.scheduleNextSweep(this.config.executionSweepIntervalMs);
          }
        });
    }, delayMs);
    this.sweepTimer.unref();
  }

  private async executeExpiredExecutionSweep(): Promise<number> {
    const expiredIds = await this.lifecycleRepo.findExpiredRunningExecutionIds(20);
    let recoveredCount = 0;

    for (const executionId of expiredIds) {
      try {
        const result = await this.runner.runExecution(executionId, {
          leaseDurationMs: this.config.executionLeaseDurationMs,
          executionHeartbeatIntervalMs: this.config.executionHeartbeatIntervalMs,
          recoverExpiredLease: true,
        });
        if (result.outcome === 'completed') {
          recoveredCount += 1;
        }
      } catch (err) {
        this.logger.error('Expired execution recovery failed', {
          executionId,
          workerId: this.config.workerId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return recoveredCount;
  }
}
