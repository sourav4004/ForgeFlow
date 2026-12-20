import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import {
  MalformedQueueJobError,
  parseExecutionQueueJobData,
} from '../queue/execution-queue-contracts.js';
import type { DeterministicWorkflowRunner } from '../runtime/deterministic-workflow-runner.js';
import { WorkflowRuntimeError } from '../runtime/runtime-errors.js';
import type { ExecuteWorkflowResult, RuntimeLogger } from '../runtime/runtime-types.js';

export interface ProcessExecutionJobDependencies {
  readonly runner: Pick<DeterministicWorkflowRunner, 'runExecution'>;
  readonly executionLeaseDurationMs: number;
  readonly executionHeartbeatIntervalMs?: number;
  readonly recoverExpiredLease?: boolean;
  readonly logger?: RuntimeLogger;
}

export type ExecutionJobOutcome =
  | { readonly action: 'completed'; readonly result: ExecuteWorkflowResult }
  | { readonly action: 'skipped_duplicate'; readonly result: ExecuteWorkflowResult };

const NON_RETRYABLE_RUNTIME_ERROR_CODES = new Set([
  'UNSUPPORTED_WORKFLOW_SHAPE',
  'INVALID_PUBLISHED_DEFINITION',
  'UNSUPPORTED_NODE_OPERATION',
  'INVALID_NODE_INPUT',
  'MISSING_DATA_REFERENCE',
  'TRANSFORM_EXECUTION_FAILED',
  'LLM_PROVIDER_NOT_CONFIGURED',
  'LLM_PROVIDER_FAILED',
  'LLM_OUTCOME_UNKNOWN',
  'EXECUTION_LEASE_LOST',
  'RESOURCE_NOT_FOUND',
]);

const NOOP_LOGGER: RuntimeLogger = {
  info: () => undefined,
  error: () => undefined,
};

/**
 * Processes a single BullMQ workflow execution job cleanly:
 * - Validates job shape (malformed jobs throw `UnrecoverableError` to prevent infinite retries).
 * - Reloads authoritative execution, published version, and checkpoints from PostgreSQL via `DeterministicWorkflowRunner`.
 * - Treats terminal / active-RUNNING duplicates safely (`skipped_duplicate`) without overwriting completed runs.
 * - Classifies deterministic workflow errors (`FAILED` in DB) as `UnrecoverableError`, while allowing transient
 *   infrastructure failures (`RUNTIME_PERSISTENCE_FAILED`) to trigger bounded BullMQ retries.
 */
export async function processExecutionQueueJob(
  rawJobData: unknown,
  deps: ProcessExecutionJobDependencies,
): Promise<ExecutionJobOutcome> {
  const logger = deps.logger ?? NOOP_LOGGER;

  let jobData;
  try {
    jobData = parseExecutionQueueJobData(rawJobData);
  } catch (err) {
    if (err instanceof MalformedQueueJobError) {
      logger.error('Rejected malformed queue job payload', { message: err.message });
      throw new UnrecoverableError(err.message);
    }
    throw err;
  }

  try {
    const result = await deps.runner.runExecution(jobData.executionId, {
      leaseDurationMs: deps.executionLeaseDurationMs,
      ...(deps.executionHeartbeatIntervalMs !== undefined
        ? { executionHeartbeatIntervalMs: deps.executionHeartbeatIntervalMs }
        : {}),
      recoverExpiredLease: deps.recoverExpiredLease ?? true,
    });

    if (result.outcome === 'rejected_admission') {
      logger.info('Skipped duplicate or non-admissible execution job', {
        executionId: jobData.executionId,
        outboxEventId: jobData.outboxEventId,
        reason: result.reason,
        currentStatus: result.currentStatus,
      });
      return { action: 'skipped_duplicate', result };
    }

    return { action: 'completed', result };
  } catch (error) {
    if (error instanceof WorkflowRuntimeError) {
      if (NON_RETRYABLE_RUNTIME_ERROR_CODES.has(error.code)) {
        logger.error('Deterministic workflow execution error reached terminal handling', {
          executionId: jobData.executionId,
          code: error.code,
          message: error.message,
        });
        throw new UnrecoverableError(`[${error.code}] ${error.message}`);
      }

      if (error.code === 'EXECUTION_LIFECYCLE_CONFLICT' || error.code === 'NODE_STATE_CONFLICT') {
        logger.error('Execution state/lease conflict during job processing', {
          executionId: jobData.executionId,
          code: error.code,
          message: error.message,
        });
        throw error;
      }
    }

    logger.error('Infrastructure error during execution job processing (eligible for retry)', {
      executionId: jobData.executionId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export interface ExecutionQueueWorkerOptions {
  readonly queueName: string;
  readonly connection: ConnectionOptions;
  readonly runner: Pick<DeterministicWorkflowRunner, 'runExecution'>;
  readonly concurrency: number;
  readonly executionLeaseDurationMs: number;
  readonly executionHeartbeatIntervalMs?: number;
  readonly recoverExpiredLease?: boolean;
  readonly logger?: RuntimeLogger;
}

/**
 * Managed BullMQ Worker consuming workflow execution jobs with bounded concurrency and clean shutdown.
 */
export class ExecutionQueueWorker {
  public readonly worker: Worker<unknown, ExecutionJobOutcome>;
  private readonly logger: RuntimeLogger;

  constructor(options: ExecutionQueueWorkerOptions) {
    this.logger = options.logger ?? NOOP_LOGGER;

    this.worker = new Worker<unknown, ExecutionJobOutcome>(
      options.queueName,
      async (job: Job<unknown>) =>
        processExecutionQueueJob(job.data, {
          runner: options.runner,
          executionLeaseDurationMs: options.executionLeaseDurationMs,
          ...(options.executionHeartbeatIntervalMs !== undefined
            ? { executionHeartbeatIntervalMs: options.executionHeartbeatIntervalMs }
            : {}),
          ...(options.recoverExpiredLease !== undefined
            ? { recoverExpiredLease: options.recoverExpiredLease }
            : {}),
          logger: this.logger,
        }),
      {
        connection: options.connection,
        concurrency: options.concurrency,
        lockDuration: Math.max(options.executionLeaseDurationMs, 10_000),
        stalledInterval: Math.max(Math.floor(options.executionLeaseDurationMs / 2), 2_000),
      },
    );

    this.worker.on('failed', (job, err) => {
      this.logger.error('BullMQ job marked failed', {
        jobId: job?.id ?? null,
        attemptsMade: job?.attemptsMade ?? 0,
        error: err.message,
      });
    });

    this.worker.on('error', (err) => {
      this.logger.error('BullMQ worker runtime error', {
        error: err.message,
      });
    });
  }

  public async waitUntilReady(): Promise<void> {
    await this.worker.waitUntilReady();
  }

  public async close(): Promise<void> {
    await this.worker.close();
  }
}
