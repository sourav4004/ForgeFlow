import { ValidationFailedError } from '../errors/repository-errors.js';
import { type OutboxRetryPolicyOptions } from './outbox-lease-types.js';

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const MIN_OUTBOX_MAX_ATTEMPTS = 1;
export const MAX_OUTBOX_MAX_ATTEMPTS = 25;

export const DEFAULT_OUTBOX_BASE_DELAY_MS = 1_000;
export const MIN_OUTBOX_BASE_DELAY_MS = 0;
export const DEFAULT_OUTBOX_MAX_DELAY_MS = 300_000;
export const MAX_OUTBOX_CONFIGURED_DELAY_MS = 86_400_000;
export const MAX_OUTBOX_BACKOFF_EXPONENT = 30;
export const MAX_OUTBOX_JITTER_RATIO = 0.5;

export interface NormalizedOutboxRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
}

export type OutboxRetryDecision =
  | {
      readonly outcome: 'retry';
      readonly nextRetryCount: number;
      readonly delayMs: number;
    }
  | {
      readonly outcome: 'terminal_failed';
      readonly nextRetryCount: number;
      readonly delayMs: null;
    };

export function validateMaxAttempts(maxAttempts: unknown): number {
  if (maxAttempts === undefined) {
    return DEFAULT_OUTBOX_MAX_ATTEMPTS;
  }

  if (
    typeof maxAttempts !== 'number' ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < MIN_OUTBOX_MAX_ATTEMPTS ||
    maxAttempts > MAX_OUTBOX_MAX_ATTEMPTS
  ) {
    throw new ValidationFailedError('Invalid maxAttempts.', [
      {
        path: ['maxAttempts'],
        message: `maxAttempts must be an integer between ${MIN_OUTBOX_MAX_ATTEMPTS} and ${MAX_OUTBOX_MAX_ATTEMPTS}.`,
      },
    ]);
  }

  return maxAttempts;
}

export function normalizeOutboxRetryPolicy(
  options: OutboxRetryPolicyOptions = {},
): NormalizedOutboxRetryPolicy {
  const maxAttempts = validateMaxAttempts(options.maxAttempts);

  const baseDelayMs = options.baseDelayMs ?? DEFAULT_OUTBOX_BASE_DELAY_MS;
  if (
    typeof baseDelayMs !== 'number' ||
    !Number.isInteger(baseDelayMs) ||
    baseDelayMs < MIN_OUTBOX_BASE_DELAY_MS ||
    baseDelayMs > MAX_OUTBOX_CONFIGURED_DELAY_MS
  ) {
    throw new ValidationFailedError('Invalid baseDelayMs.', [
      {
        path: ['retryPolicy', 'baseDelayMs'],
        message: `baseDelayMs must be an integer between ${MIN_OUTBOX_BASE_DELAY_MS} and ${MAX_OUTBOX_CONFIGURED_DELAY_MS}.`,
      },
    ]);
  }

  const maxDelayMs = options.maxDelayMs ?? Math.max(DEFAULT_OUTBOX_MAX_DELAY_MS, baseDelayMs);
  if (
    typeof maxDelayMs !== 'number' ||
    !Number.isInteger(maxDelayMs) ||
    maxDelayMs < baseDelayMs ||
    maxDelayMs > MAX_OUTBOX_CONFIGURED_DELAY_MS
  ) {
    throw new ValidationFailedError('Invalid maxDelayMs.', [
      {
        path: ['retryPolicy', 'maxDelayMs'],
        message: `maxDelayMs must be an integer between baseDelayMs (${baseDelayMs}) and ${MAX_OUTBOX_CONFIGURED_DELAY_MS}.`,
      },
    ]);
  }

  const jitterRatio = options.jitterRatio ?? 0;
  if (
    typeof jitterRatio !== 'number' ||
    !Number.isFinite(jitterRatio) ||
    jitterRatio < 0 ||
    jitterRatio > MAX_OUTBOX_JITTER_RATIO
  ) {
    throw new ValidationFailedError('Invalid jitterRatio.', [
      {
        path: ['retryPolicy', 'jitterRatio'],
        message: `jitterRatio must be a finite number between 0 and ${MAX_OUTBOX_JITTER_RATIO}.`,
      },
    ]);
  }

  return {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    jitterRatio,
  };
}

/**
 * Computes bounded, overflow-safe exponential backoff delay for retry number `nextRetryCount` (>= 1).
 * Optional `jitterUnitSample` should fall in [0, 1); values outside [0, 1) are clamped safely.
 */
export function computeRetryDelayMs(
  nextRetryCount: number,
  policy: NormalizedOutboxRetryPolicy,
  jitterUnitSample = 0.5,
): number {
  if (!Number.isInteger(nextRetryCount) || nextRetryCount < 1) {
    return 0;
  }

  const exponent = Math.min(nextRetryCount - 1, MAX_OUTBOX_BACKOFF_EXPONENT);
  const exponential = policy.baseDelayMs * Math.pow(2, exponent);
  const cappedDelay = Math.min(policy.maxDelayMs, exponential);

  if (policy.jitterRatio === 0 || cappedDelay === 0) {
    return Math.round(cappedDelay);
  }

  const clampedSample = Math.min(
    1,
    Math.max(0, Number.isFinite(jitterUnitSample) ? jitterUnitSample : 0.5),
  );
  const multiplier = 1 + (clampedSample * 2 - 1) * policy.jitterRatio;
  const jittered = Math.round(cappedDelay * multiplier);

  return Math.min(policy.maxDelayMs, Math.max(0, jittered));
}

/**
 * Pure retry state transition decision.
 *
 * Contract:
 * - `currentRetryCount` counts failed or crash-abandoned prior delivery attempts (initial claim runs at 0).
 * - Failing attempt increases `nextRetryCount = currentRetryCount + 1`.
 * - If `!retryable` or `nextRetryCount >= policy.maxAttempts`, transitions cleanly to terminal `FAILED`.
 */
export function computeOutboxRetryDecision(params: {
  readonly currentRetryCount: number;
  readonly retryable?: boolean;
  readonly policy?: NormalizedOutboxRetryPolicy;
  readonly jitterUnitSample?: number;
}): OutboxRetryDecision {
  const policy = params.policy ?? normalizeOutboxRetryPolicy();
  const safeCurrent = Math.max(0, Math.trunc(params.currentRetryCount));
  const nextRetryCount = Math.min(Number.MAX_SAFE_INTEGER, safeCurrent + 1);
  const isRetryable = params.retryable !== false;

  if (!isRetryable || nextRetryCount >= policy.maxAttempts) {
    return {
      outcome: 'terminal_failed',
      nextRetryCount,
      delayMs: null,
    };
  }

  return {
    outcome: 'retry',
    nextRetryCount,
    delayMs: computeRetryDelayMs(nextRetryCount, policy, params.jitterUnitSample),
  };
}
