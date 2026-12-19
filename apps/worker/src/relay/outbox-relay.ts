import {
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  OutboxDeliveryRepository,
  OutboxLeaseConflictError,
  type OutboxRetryPolicyOptions,
} from '@flowforge/database';
import type { JobsOptions } from 'bullmq';
import {
  buildExecutionBullMqJobId,
  buildExecutionQueueJobData,
  DEFAULT_EXECUTION_JOB_OPTIONS,
  EXECUTION_JOB_NAME,
  type ExecutionQueueJobData,
} from '../queue/execution-queue-contracts.js';
import type { RuntimeLogger } from '../runtime/runtime-types.js';

export interface ExecutionQueueDispatcher {
  add(name: string, data: ExecutionQueueJobData, opts?: JobsOptions): Promise<unknown>;
}

export interface ExecutionOutboxRelayDependencies {
  readonly outboxRepo: OutboxDeliveryRepository;
  readonly queue: ExecutionQueueDispatcher;
  readonly leaseOwner: string;
  readonly batchSize?: number;
  readonly leaseDurationMs?: number;
  readonly maxAttempts?: number;
  readonly pollIntervalMs?: number;
  readonly retryPolicy?: OutboxRetryPolicyOptions;
  readonly jobOptions?: JobsOptions;
  readonly logger?: RuntimeLogger;
}

export interface OutboxRelayCycleSummary {
  readonly claimedCount: number;
  readonly dispatchedCount: number;
  readonly failedDispatchCount: number;
  readonly leaseConflictCount: number;
  readonly exhaustedFinalizedCount: number;
}

const NOOP_LOGGER: RuntimeLogger = {
  info: () => undefined,
  error: () => undefined,
};

/**
 * Polls PostgreSQL `OutboxEvent` rows using C3B lease claiming (`FOR UPDATE SKIP LOCKED`),
 * dispatches minimal references (`outboxEventId`, `executionId`) to BullMQ BEFORE marking
 * `PROCESSED`, and schedules bounded retries via C3B backoff upon Redis dispatch failures.
 */
export class ExecutionOutboxRelay {
  private readonly outboxRepo: OutboxDeliveryRepository;
  private readonly queue: ExecutionQueueDispatcher;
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
  private inflightCycle: Promise<OutboxRelayCycleSummary> | null = null;

  constructor(deps: ExecutionOutboxRelayDependencies) {
    this.outboxRepo = deps.outboxRepo;
    this.queue = deps.queue;
    this.leaseOwner = deps.leaseOwner;
    this.batchSize = deps.batchSize ?? 10;
    this.leaseDurationMs = deps.leaseDurationMs ?? 30_000;
    this.maxAttempts = deps.maxAttempts ?? 5;
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_000;
    this.retryPolicy = deps.retryPolicy ?? { maxAttempts: this.maxAttempts };
    this.jobOptions = deps.jobOptions ?? DEFAULT_EXECUTION_JOB_OPTIONS;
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

  public async runOnce(): Promise<OutboxRelayCycleSummary> {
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
          this.logger.error('Outbox relay cycle failed', {
            leaseOwner: this.leaseOwner,
            error: err instanceof Error ? err.message : String(err),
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

  private async executeCycle(): Promise<OutboxRelayCycleSummary> {
    const claimResult = await this.outboxRepo.claimDueOutboxEvents({
      leaseOwner: this.leaseOwner,
      batchSize: this.batchSize,
      leaseDurationMs: this.leaseDurationMs,
      maxAttempts: this.maxAttempts,
      eventTypes: [EXECUTION_REQUESTED_EVENT_TYPE],
    });

    let dispatchedCount = 0;
    let failedDispatchCount = 0;
    let leaseConflictCount = 0;

    for (const event of claimResult.claimed) {
      if (
        event.eventType !== EXECUTION_REQUESTED_EVENT_TYPE ||
        event.aggregateType !== EXECUTION_AGGREGATE_TYPE
      ) {
        try {
          await this.outboxRepo.markOutboxDeliveryFailed({
            eventId: event.id,
            leaseOwner: this.leaseOwner,
            leaseToken: event.leaseToken,
            retryable: false,
            error: `Unsupported outbox event ${event.eventType}/${event.aggregateType}.`,
            retryPolicy: this.retryPolicy,
          });
          failedDispatchCount += 1;
        } catch (err) {
          if (err instanceof OutboxLeaseConflictError) {
            leaseConflictCount += 1;
          } else {
            throw err;
          }
        }
        continue;
      }

      const executionId = extractAuthoritativeExecutionId(event.aggregateId, event.payload);
      if (executionId === null) {
        try {
          await this.outboxRepo.markOutboxDeliveryFailed({
            eventId: event.id,
            leaseOwner: this.leaseOwner,
            leaseToken: event.leaseToken,
            retryable: false,
            error: 'Corrupt EXECUTION_REQUESTED outbox payload: invalid executionId.',
            retryPolicy: this.retryPolicy,
          });
          failedDispatchCount += 1;
        } catch (err) {
          if (err instanceof OutboxLeaseConflictError) {
            leaseConflictCount += 1;
          } else {
            throw err;
          }
        }
        continue;
      }

      const jobData = buildExecutionQueueJobData({
        outboxEventId: event.id,
        executionId,
      });
      const jobId = buildExecutionBullMqJobId(event.id);

      try {
        // Dispatch to BullMQ FIRST; never acknowledge PROCESSED before queue acceptance.
        await this.queue.add(EXECUTION_JOB_NAME, jobData, {
          ...this.jobOptions,
          jobId,
        });
      } catch (queueError) {
        try {
          await this.outboxRepo.markOutboxDeliveryFailed({
            eventId: event.id,
            leaseOwner: this.leaseOwner,
            leaseToken: event.leaseToken,
            error: queueError,
            retryable: true,
            retryPolicy: this.retryPolicy,
          });
          failedDispatchCount += 1;
        } catch (ackError) {
          if (ackError instanceof OutboxLeaseConflictError) {
            leaseConflictCount += 1;
          } else {
            throw ackError;
          }
        }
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
          // Stale lease conflict after Redis acceptance: do not crash relay; worker DB admission deduplicates.
          leaseConflictCount += 1;
          this.logger.error('Outbox lease conflict after queue submission', {
            outboxEventId: event.id,
            executionId,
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
      failedDispatchCount,
      leaseConflictCount,
      exhaustedFinalizedCount: claimResult.exhaustedFinalizedCount,
    };
  }
}

function extractAuthoritativeExecutionId(aggregateId: string, payload: unknown): string | null {
  if (typeof aggregateId !== 'string' || aggregateId.trim().length === 0) {
    return null;
  }
  if (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    'executionId' in payload &&
    typeof (payload as { executionId?: unknown }).executionId === 'string' &&
    (payload as { executionId: string }).executionId !== aggregateId
  ) {
    return null;
  }
  return aggregateId;
}
