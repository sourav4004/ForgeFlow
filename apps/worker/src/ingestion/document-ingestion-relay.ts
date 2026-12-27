import {
  DOCUMENT_AGGREGATE_TYPE,
  DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
  OutboxDeliveryRepository,
  OutboxLeaseConflictError,
  type OutboxRetryPolicyOptions,
} from '@flowforge/database';
import type { JobsOptions } from 'bullmq';
import { redactSensitiveText } from '../llm/gemini-embedding-provider.js';
import type { RuntimeLogger } from '../runtime/runtime-types.js';
import {
  buildDocumentIngestionBullMqJobId,
  buildDocumentIngestionJobData,
  DEFAULT_DOCUMENT_INGESTION_JOB_OPTIONS,
  DOCUMENT_INGESTION_JOB_NAME,
  type DocumentIngestionQueueJobData,
} from './document-ingestion-queue.js';

export interface DocumentIngestionQueueDispatcher {
  add(name: string, data: DocumentIngestionQueueJobData, opts?: JobsOptions): Promise<unknown>;
}

export interface DocumentIngestionOutboxRelayDependencies {
  readonly outboxRepo: OutboxDeliveryRepository;
  readonly queue: DocumentIngestionQueueDispatcher;
  readonly leaseOwner: string;
  readonly batchSize?: number;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
  readonly pollIntervalMs?: number;
  readonly retryPolicy?: OutboxRetryPolicyOptions;
  readonly jobOptions?: JobsOptions;
  readonly logger?: RuntimeLogger;
}

const NOOP_LOGGER: RuntimeLogger = {
  info: () => undefined,
  error: () => undefined,
};

/**
 * Polls `DOCUMENT_INGESTION_REQUESTED` outbox rows using existing C3B lease claiming,
 * enqueues minimal identifier-only jobs to BullMQ BEFORE marking `PROCESSED`, and
 * schedules bounded retries on Redis submission failure.
 */
export class DocumentIngestionOutboxRelay {
  private readonly outboxRepo: OutboxDeliveryRepository;
  private readonly queue: DocumentIngestionQueueDispatcher;
  private readonly leaseOwner: string;
  private readonly batchSize: number;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly retryPolicy: OutboxRetryPolicyOptions;
  private readonly jobOptions: JobsOptions;
  private readonly logger: RuntimeLogger;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inflightCycle: Promise<{ claimedCount: number; dispatchedCount: number }> | null = null;

  constructor(deps: DocumentIngestionOutboxRelayDependencies) {
    this.outboxRepo = deps.outboxRepo;
    this.queue = deps.queue;
    this.leaseOwner = deps.leaseOwner;
    this.batchSize = deps.batchSize ?? 10;
    this.leaseDurationMs = deps.leaseDurationMs ?? 30_000;
    this.maxAttempts = deps.maxAttempts ?? 5;
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_000;
    this.retryPolicy = deps.retryPolicy ?? { maxAttempts: this.maxAttempts };
    this.jobOptions = deps.jobOptions ?? DEFAULT_DOCUMENT_INGESTION_JOB_OPTIONS;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNextPoll(0);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflightCycle !== null) {
      await this.inflightCycle;
    }
  }

  public async runOnce(): Promise<{ claimedCount: number; dispatchedCount: number }> {
    if (this.inflightCycle !== null) {
      return this.inflightCycle;
    }
    const cycle = this.executeCycle().finally(() => {
      if (this.inflightCycle === cycle) {
        this.inflightCycle = null;
      }
    });
    this.inflightCycle = cycle;
    return cycle;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.running || this.timer !== null) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce()
        .catch((err) => {
          this.logger.error('Document ingestion outbox relay cycle failed', {
            leaseOwner: this.leaseOwner,
            error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
          });
        })
        .finally(() => {
          if (this.running) {
            this.scheduleNextPoll(this.pollIntervalMs);
          }
        });
    }, delayMs);
    this.timer.unref();
  }

  private async executeCycle(): Promise<{ claimedCount: number; dispatchedCount: number }> {
    const claimResult = await this.outboxRepo.claimDueOutboxEvents({
      leaseOwner: this.leaseOwner,
      batchSize: this.batchSize,
      leaseDurationMs: this.leaseDurationMs,
      maxAttempts: this.maxAttempts,
      eventTypes: [DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE],
    });

    let dispatchedCount = 0;

    for (const event of claimResult.claimed) {
      if (
        event.eventType !== DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE ||
        event.aggregateType !== DOCUMENT_AGGREGATE_TYPE
      ) {
        await this.safelyMarkFailed(
          event.id,
          event.leaseToken,
          false,
          `Unsupported document outbox event ${event.eventType}/${event.aggregateType}.`,
        );
        continue;
      }

      const documentId = extractAuthoritativeDocumentId(event.aggregateId, event.payload);
      if (documentId === null) {
        await this.safelyMarkFailed(
          event.id,
          event.leaseToken,
          false,
          'Corrupt DOCUMENT_INGESTION_REQUESTED outbox payload: invalid documentId.',
        );
        continue;
      }

      const jobData = buildDocumentIngestionJobData({
        outboxEventId: event.id,
        documentId,
      });
      const jobId = buildDocumentIngestionBullMqJobId(event.id);

      try {
        await this.queue.add(DOCUMENT_INGESTION_JOB_NAME, jobData, {
          ...this.jobOptions,
          jobId,
        });
      } catch (queueError) {
        await this.safelyMarkFailed(event.id, event.leaseToken, true, queueError);
        continue;
      }

      try {
        await this.outboxRepo.markOutboxDeliverySucceeded({
          eventId: event.id,
          leaseOwner: this.leaseOwner,
          leaseToken: event.leaseToken,
        });
        dispatchedCount += 1;
      } catch (ackError) {
        if (ackError instanceof OutboxLeaseConflictError) {
          this.logger.error('Document outbox lease conflict after queue submission', {
            outboxEventId: event.id,
            documentId,
            reason: ackError.reason,
          });
        } else {
          throw ackError;
        }
      }
    }

    return {
      claimedCount: claimResult.claimed.length,
      dispatchedCount,
    };
  }

  private async safelyMarkFailed(
    eventId: string,
    leaseToken: string,
    retryable: boolean,
    error: unknown,
  ): Promise<void> {
    try {
      await this.outboxRepo.markOutboxDeliveryFailed({
        eventId,
        leaseOwner: this.leaseOwner,
        leaseToken,
        retryable,
        error,
        retryPolicy: this.retryPolicy,
      });
    } catch (ackError) {
      if (!(ackError instanceof OutboxLeaseConflictError)) {
        throw ackError;
      }
    }
  }
}

function extractAuthoritativeDocumentId(aggregateId: string, payload: unknown): string | null {
  if (typeof aggregateId !== 'string' || aggregateId.trim().length === 0) {
    return null;
  }
  if (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    'documentId' in payload &&
    typeof (payload as { documentId?: unknown }).documentId === 'string' &&
    (payload as { documentId: string }).documentId !== aggregateId
  ) {
    return null;
  }
  return aggregateId;
}
