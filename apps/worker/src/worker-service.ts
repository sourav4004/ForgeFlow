import { readAgentMode } from '@flowforge/contracts';
import { AgentDelivery } from './agent/delivery.js';
import { AgentRunner } from './agent/runner.js';
import { DemoAgentProvider, DemoEmbeddingProvider, GeminiAgentProvider } from './agent/provider.js';
import {
  createPrismaClient,
  DocumentRepository,
  DocumentRetrievalRepository,
  ExecutionLifecycleRepository,
  LlmInvocationRepository,
  LocalPrivateDocumentStorage,
  NodeExecutionRepository,
  OutboxDeliveryRepository,
  type ExpiredDocumentScanCursor,
  type PrismaClient,
} from '@flowforge/database';
import { Queue } from 'bullmq';
import { redactConnectionUrl, type WorkerConfig } from './config/worker-config.js';
import { ExecutionQueueWorker } from './consumer/execution-job-processor.js';
import {
  DocumentIngestionOutboxRelay,
  DocumentIngestionProcessor,
  DocumentIngestionQueueWorker,
  scheduleExpiredDocumentRecovery,
} from './ingestion/index.js';
import { GeminiEmbeddingProvider, redactSensitiveText } from './llm/gemini-embedding-provider.js';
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
  private readonly agent: AgentDelivery;
  private readonly prisma: PrismaClient;
  private readonly queue: Queue;
  private readonly ingestionQueue: Queue;
  private readonly relay: ExecutionOutboxRelay;
  private readonly ingestionRelay: DocumentIngestionOutboxRelay;
  private readonly consumer: ExecutionQueueWorker;
  private readonly ingestionConsumer: DocumentIngestionQueueWorker;
  private readonly lifecycleRepo: ExecutionLifecycleRepository;
  private readonly documentRepo: DocumentRepository;
  private readonly runner: DeterministicWorkflowRunner;
  private readonly ingestionProcessor: DocumentIngestionProcessor;
  private readonly logger: RuntimeLogger;
  private readonly config: WorkerConfig;

  private running = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private inflightSweep: Promise<number> | null = null;
  private expiredDocScanCursor: ExpiredDocumentScanCursor | null = null;

  constructor(config: WorkerConfig, logger: RuntimeLogger = createStructuredWorkerLogger()) {
    this.config = config;
    this.logger = logger;
    this.prisma = createPrismaClient({ connectionString: config.databaseUrl });
    const connection = createBullMqConnectionOptions(config.redisUrl);

    this.queue = new Queue(config.queueName, { connection });
    this.ingestionQueue = new Queue(config.ingestionQueueName, { connection });
    this.lifecycleRepo = new ExecutionLifecycleRepository(this.prisma);
    this.documentRepo = new DocumentRepository(this.prisma);
    const nodeRepo = new NodeExecutionRepository(this.prisma);
    const llmInvocationRepo = new LlmInvocationRepository(this.prisma);
    const retrievalRepo = new DocumentRetrievalRepository(this.prisma);
    const outboxRepo = new OutboxDeliveryRepository(this.prisma);
    const demo = readAgentMode(process.env) === 'demo';
    const llmProvider =
      !demo && config.llm
        ? new GeminiLlmProvider({
            apiKey: config.llm.apiKey,
            model: config.llm.model,
          })
        : null;
    const embeddingProvider = demo
      ? new DemoEmbeddingProvider()
      : config.embedding
        ? new GeminiEmbeddingProvider({
            apiKey: config.embedding.apiKey,
            model: config.embedding.model,
            dimensions: config.embedding.dimensions,
          })
        : null;
    const agentProvider = demo
      ? new DemoAgentProvider()
      : config.llm
        ? new GeminiAgentProvider({
            apiKey: config.llm.apiKey,
            model: config.llm.model,
            onDiagnostic: (event) => logger.error('Agent response rejected', { ...event }),
          })
        : null;
    this.agent = new AgentDelivery(
      this.prisma,
      config,
      new AgentRunner(this.prisma, config.workerId, agentProvider, embeddingProvider),
      logger,
    );
    const documentStorage = config.storageRoot
      ? new LocalPrivateDocumentStorage(config.storageRoot)
      : null;

    this.runner = new DeterministicWorkflowRunner({
      prisma: this.prisma,
      workerId: config.workerId,
      lifecycleRepo: this.lifecycleRepo,
      nodeRepo,
      llmInvocationRepo,
      llmProvider,
      ...(config.llm ? { llmRequestTimeoutMs: config.llm.requestTimeoutMs } : {}),
      retrievalRepo,
      embeddingProvider,
      ...(config.embedding ? { embeddingRequestTimeoutMs: config.embedding.requestTimeoutMs } : {}),
      logger: this.logger,
    });

    this.ingestionProcessor = new DocumentIngestionProcessor({
      workerId: config.workerId,
      documentRepo: this.documentRepo,
      storage: documentStorage,
      embeddingProvider,
      leaseDurationMs: config.executionLeaseDurationMs,
      maxPdfPages: config.documentMaxPdfPages,
      embeddingTimeoutMs: config.embedding?.requestTimeoutMs ?? 30_000,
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

    this.ingestionRelay = new DocumentIngestionOutboxRelay({
      outboxRepo,
      queue: this.ingestionQueue,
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

    this.ingestionConsumer = new DocumentIngestionQueueWorker({
      queueName: config.ingestionQueueName,
      connection,
      processor: this.ingestionProcessor,
      concurrency: Math.min(config.concurrency, 2),
      leaseDurationMs: config.executionLeaseDurationMs,
      logger: this.logger,
    });
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }

    await this.prisma.$queryRaw`SELECT 1`;
    await this.queue.waitUntilReady();
    await this.ingestionQueue.waitUntilReady();
    await this.consumer.waitUntilReady();
    await this.ingestionConsumer.waitUntilReady();

    this.running = true;
    await this.agent.start();
    this.relay.start();
    this.ingestionRelay.start();
    this.scheduleNextSweep(this.config.executionSweepIntervalMs);

    this.logger.info('FlowForge async worker started', {
      workerId: this.config.workerId,
      queueName: this.config.queueName,
      ingestionQueueName: this.config.ingestionQueueName,
      concurrency: this.config.concurrency,
      database: redactConnectionUrl(this.config.databaseUrl),
      redis: redactConnectionUrl(this.config.redisUrl),
      llmEnabled: this.config.llm !== null,
      embeddingEnabled: this.config.embedding !== null,
      storageConfigured: this.config.storageRoot !== null,
      ...(this.config.llm
        ? { llmProvider: this.config.llm.provider, llmModel: this.config.llm.model }
        : {}),
      ...(this.config.embedding
        ? {
            embeddingModel: this.config.embedding.model,
            embeddingDimensions: this.config.embedding.dimensions,
          }
        : {}),
    });
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.sweepTimer !== null) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }

    await this.agent.stop();
    await this.relay.stop();
    await this.ingestionRelay.stop();
    if (this.inflightSweep !== null) {
      await this.inflightSweep;
    }
    await this.consumer.close();
    await this.ingestionConsumer.close();
    await this.queue.close();
    await this.ingestionQueue.close();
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
            error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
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
          error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    const expiredDocPageSize = 10;
    let expiredDocs = await this.documentRepo.findExpiredProcessingDocuments(
      expiredDocPageSize,
      this.expiredDocScanCursor,
    );
    if (expiredDocs.length === 0 && this.expiredDocScanCursor !== null) {
      this.expiredDocScanCursor = null;
      expiredDocs = await this.documentRepo.findExpiredProcessingDocuments(
        expiredDocPageSize,
        null,
      );
    }

    if (expiredDocs.length === expiredDocPageSize) {
      const last = expiredDocs[expiredDocs.length - 1]!;
      this.expiredDocScanCursor = {
        leaseExpiresAt: last.leaseExpiresAt,
        id: last.id,
      };
    } else {
      this.expiredDocScanCursor = null;
    }

    for (const entry of expiredDocs) {
      try {
        const result = await scheduleExpiredDocumentRecovery({
          queue: this.ingestionQueue,
          documentRepo: this.documentRepo,
          documentId: entry.id,
          workerId: this.config.workerId,
          leaseDurationMs: this.config.executionLeaseDurationMs,
        });
        if (result.action === 'scheduled') {
          recoveredCount += 1;
          this.logger.info('Scheduled bounded BullMQ recovery job for expired document lease', {
            documentId: entry.id,
            jobId: result.jobId,
            cycle: result.cycle,
            workerId: this.config.workerId,
          });
        } else if (result.action === 'exhausted_marked_failed') {
          this.logger.error('Marked expired document FAILED after exhausting recovery cycles', {
            documentId: entry.id,
            cycles: result.cycles,
            workerId: this.config.workerId,
          });
        }
      } catch (err) {
        this.logger.error('Expired document ingestion recovery scheduling failed', {
          documentId: entry.id,
          workerId: this.config.workerId,
          error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    return recoveredCount;
  }
}
