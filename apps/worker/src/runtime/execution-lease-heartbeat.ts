import {
  ExecutionTransitionConflictError,
  ResourceNotFoundError,
  type ExecutionLifecycleRepository,
  type TrustedExecutionRuntimeContext,
} from '@flowforge/database';
import { ExecutionLeaseLostError } from './runtime-errors.js';
import type { RuntimeLogger } from './runtime-types.js';

export const MIN_EXECUTION_HEARTBEAT_INTERVAL_MS = 100;
export const DEFAULT_MAX_HEARTBEAT_TRANSIENT_FAILURES = 5;

export interface ExecutionLeaseHeartbeatOptions {
  readonly lifecycleRepo: Pick<ExecutionLifecycleRepository, 'renewExecutionLease'>;
  readonly runtime: TrustedExecutionRuntimeContext;
  readonly executionId: string;
  readonly leaseToken: string;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs?: number;
  readonly maxConsecutiveTransientFailures?: number;
  readonly logger?: RuntimeLogger;
  readonly onLeaseLost?: (error: ExecutionLeaseLostError) => void;
}

const NOOP_LOGGER: RuntimeLogger = {
  info: () => undefined,
  error: () => undefined,
};

/**
 * Resolves and validates the heartbeat interval strictly below `leaseDurationMs`.
 */
export function resolveExecutionHeartbeatIntervalMs(
  leaseDurationMs: number,
  configuredIntervalMs?: number,
): number {
  if (!Number.isInteger(leaseDurationMs) || leaseDurationMs < 1_000) {
    throw new Error('leaseDurationMs must be an integer >= 1000ms.');
  }

  if (configuredIntervalMs === undefined) {
    return Math.max(MIN_EXECUTION_HEARTBEAT_INTERVAL_MS, Math.floor(leaseDurationMs / 3));
  }

  if (
    !Number.isInteger(configuredIntervalMs) ||
    configuredIntervalMs < MIN_EXECUTION_HEARTBEAT_INTERVAL_MS ||
    configuredIntervalMs >= leaseDurationMs
  ) {
    throw new Error(
      `executionHeartbeatIntervalMs must be an integer >= ${MIN_EXECUTION_HEARTBEAT_INTERVAL_MS} and strictly less than leaseDurationMs (${leaseDurationMs}).`,
    );
  }

  return configuredIntervalMs;
}

/**
 * Maintains an active PostgreSQL-backed execution lease using non-overlapping renewals.
 * Distinguishes definitive lease loss (aborts work immediately) from transient DB failures
 * (bounded retry until either recovery succeeds or retry budget expires).
 */
export class ExecutionLeaseHeartbeat {
  private readonly lifecycleRepo: Pick<ExecutionLifecycleRepository, 'renewExecutionLease'>;
  private readonly runtime: TrustedExecutionRuntimeContext;
  private readonly executionId: string;
  private readonly leaseToken: string;
  private readonly leaseDurationMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxConsecutiveTransientFailures: number;
  private readonly logger: RuntimeLogger;
  private readonly onLeaseLost: ((error: ExecutionLeaseLostError) => void) | undefined;
  private readonly abortController = new AbortController();

  private started = false;
  private stopped = false;
  private leaseLost = false;
  private leaseLostError: ExecutionLeaseLostError | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inflightRenewal: Promise<void> | null = null;
  private consecutiveTransientFailures = 0;
  private renewalCount = 0;

  constructor(options: ExecutionLeaseHeartbeatOptions) {
    this.lifecycleRepo = options.lifecycleRepo;
    this.runtime = options.runtime;
    this.executionId = options.executionId;
    this.leaseToken = options.leaseToken;
    this.leaseDurationMs = options.leaseDurationMs;
    this.heartbeatIntervalMs = resolveExecutionHeartbeatIntervalMs(
      options.leaseDurationMs,
      options.heartbeatIntervalMs,
    );
    this.maxConsecutiveTransientFailures =
      options.maxConsecutiveTransientFailures ?? DEFAULT_MAX_HEARTBEAT_TRANSIENT_FAILURES;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onLeaseLost = options.onLeaseLost;
  }

  public get signal(): AbortSignal {
    return this.abortController.signal;
  }

  public isLeaseLost(): boolean {
    return this.leaseLost;
  }

  public getLeaseLostError(): ExecutionLeaseLostError | null {
    return this.leaseLostError;
  }

  public getRenewalCount(): number {
    return this.renewalCount;
  }

  public assertLeaseHeld(): void {
    if (this.leaseLost) {
      throw (
        this.leaseLostError ??
        new ExecutionLeaseLostError('Execution worker lease is no longer held.')
      );
    }
  }

  public start(): void {
    if (this.started || this.stopped || this.leaseLost) {
      return;
    }
    this.started = true;
    this.scheduleNextTick(this.heartbeatIntervalMs);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflightRenewal !== null) {
      await this.inflightRenewal.catch(() => undefined);
    }
  }

  /**
   * Executes one immediate renewal tick without overlapping any active renewal request.
   */
  public async renewOnce(): Promise<void> {
    if (this.stopped || this.leaseLost) {
      return;
    }
    if (this.inflightRenewal !== null) {
      return this.inflightRenewal;
    }

    const renewal = this.performRenewal().finally(() => {
      if (this.inflightRenewal === renewal) {
        this.inflightRenewal = null;
      }
    });
    this.inflightRenewal = renewal;
    return renewal;
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.stopped || this.leaseLost || this.timer !== null) {
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.renewOnce().then((_res) => {
        // Scheduling for the next interval happens inside performRenewal outcome handling.
      });
    }, delayMs);
    this.timer.unref();
  }

  private async performRenewal(): Promise<void> {
    if (this.stopped || this.leaseLost) {
      return;
    }

    try {
      await this.lifecycleRepo.renewExecutionLease(this.runtime, {
        executionId: this.executionId,
        leaseToken: this.leaseToken,
        leaseDurationMs: this.leaseDurationMs,
      });

      this.consecutiveTransientFailures = 0;
      this.renewalCount += 1;
      if (!this.stopped && !this.leaseLost) {
        this.scheduleNextTick(this.heartbeatIntervalMs);
      }
    } catch (error) {
      if (this.stopped) {
        return;
      }

      if (
        error instanceof ExecutionTransitionConflictError &&
        error.reason === 'ALREADY_TERMINAL'
      ) {
        // Execution completed or failed concurrently; stop heartbeat cleanly without false error.
        this.stopped = true;
        return;
      }

      if (
        error instanceof ResourceNotFoundError ||
        (error instanceof ExecutionTransitionConflictError &&
          (error.reason === 'LEASE_CONFLICT' || error.reason === 'INVALID_TRANSITION'))
      ) {
        this.markLeaseLost(
          new ExecutionLeaseLostError('Execution worker lease was lost during heartbeat renewal.', {
            cause: error,
          }),
        );
        return;
      }

      this.consecutiveTransientFailures += 1;
      this.logger.error('Transient execution lease heartbeat renewal failure', {
        executionId: this.executionId,
        workerId: this.runtime.workerId,
        consecutiveTransientFailures: this.consecutiveTransientFailures,
        maxConsecutiveTransientFailures: this.maxConsecutiveTransientFailures,
        error: error instanceof Error ? error.message : String(error),
      });

      if (this.consecutiveTransientFailures >= this.maxConsecutiveTransientFailures) {
        this.markLeaseLost(
          new ExecutionLeaseLostError(
            `Execution lease heartbeat failed ${this.consecutiveTransientFailures} consecutive times; halting execution.`,
            { cause: error },
          ),
        );
        return;
      }

      const retryDelayMs = Math.max(
        50,
        Math.min(this.heartbeatIntervalMs, Math.floor(this.leaseDurationMs / 6)),
      );
      this.scheduleNextTick(retryDelayMs);
    }
  }

  private markLeaseLost(error: ExecutionLeaseLostError): void {
    if (this.leaseLost) {
      return;
    }
    this.leaseLost = true;
    this.leaseLostError = error;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.abortController.abort(error);
    this.logger.error('Execution worker lease lost; aborting further writes', {
      executionId: this.executionId,
      workerId: this.runtime.workerId,
      error: error.message,
    });
    this.onLeaseLost?.(error);
  }
}
