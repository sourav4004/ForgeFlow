import { hostname } from 'node:os';
import {
  DEFAULT_CLAIM_BATCH_SIZE,
  DEFAULT_EXECUTION_LEASE_DURATION_MS,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  MAX_CLAIM_BATCH_SIZE,
  MAX_EXECUTION_LEASE_DURATION_MS,
  MAX_LEASE_DURATION_MS,
  MAX_OUTBOX_MAX_ATTEMPTS,
  MAX_WORKER_ID_LENGTH,
  MIN_CLAIM_BATCH_SIZE,
  MIN_EXECUTION_LEASE_DURATION_MS,
  MIN_LEASE_DURATION_MS,
  MIN_OUTBOX_MAX_ATTEMPTS,
  WORKER_ID_PATTERN,
} from '@flowforge/database';

import {
  MIN_EXECUTION_HEARTBEAT_INTERVAL_MS,
  resolveExecutionHeartbeatIntervalMs,
} from '../runtime/execution-lease-heartbeat.js';

export const DEFAULT_FLOWFORGE_QUEUE_NAME = 'flowforge-executions';
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_WORKER_CONCURRENCY = 4;
export const DEFAULT_EXECUTION_SWEEP_INTERVAL_MS = 15_000;
export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 30_000;

export const MIN_POLL_INTERVAL_MS = 50;
export const MAX_POLL_INTERVAL_MS = 60_000;
export const MIN_WORKER_CONCURRENCY = 1;
export const MAX_WORKER_CONCURRENCY = 50;
export const MIN_SWEEP_INTERVAL_MS = 100;
export const MAX_SWEEP_INTERVAL_MS = 300_000;
export const MIN_LLM_REQUEST_TIMEOUT_MS = 1_000;
export const MAX_LLM_REQUEST_TIMEOUT_MS = 300_000;

const QUEUE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const GEMINI_MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,100}$/;

export interface WorkerLlmConfig {
  readonly provider: 'gemini';
  readonly apiKey: string;
  readonly model: string;
  readonly requestTimeoutMs: number;
}

export interface WorkerConfig {
  readonly nodeEnv: string;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly queueName: string;
  readonly workerId: string;
  readonly concurrency: number;
  readonly outboxPollIntervalMs: number;
  readonly outboxBatchSize: number;
  readonly outboxLeaseDurationMs: number;
  readonly outboxMaxAttempts: number;
  readonly executionLeaseDurationMs: number;
  readonly executionHeartbeatIntervalMs: number;
  readonly executionSweepIntervalMs: number;
  readonly llm: WorkerLlmConfig | null;
}

export class WorkerConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkerConfigError';
  }
}

function readRequiredString(env: NodeJS.ProcessEnv, key: string): string {
  const raw = env[key]?.trim();
  if (!raw) {
    throw new WorkerConfigError(`Missing required worker environment variable '${key}'.`);
  }
  return raw;
}

function validateUrlProtocol(
  rawUrl: string,
  envName: string,
  allowedProtocols: readonly string[],
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new WorkerConfigError(`Invalid URL format for '${envName}'.`, { cause: err });
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new WorkerConfigError(
      `Unsupported protocol '${parsed.protocol}' in '${envName}'. Expected one of: ${allowedProtocols.join(', ')}.`,
    );
  }

  return rawUrl;
}

function readBoundedInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) {
    return defaultValue;
  }

  if (!/^-?\d+$/.test(raw)) {
    throw new WorkerConfigError(`Environment variable '${key}' must be an integer.`);
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new WorkerConfigError(
      `Environment variable '${key}' must be an integer between ${min} and ${max}.`,
    );
  }

  return parsed;
}

function defaultWorkerId(): string {
  const safeHost = hostname()
    .replace(/[^A-Za-z0-9._:/@-]/g, '-')
    .slice(0, 80);
  const candidate = `worker-${safeHost || 'host'}-${process.pid}`;
  return candidate.slice(0, MAX_WORKER_ID_LENGTH);
}

/**
 * Validates all worker runtime, PostgreSQL, Redis, and BullMQ configuration strictly at startup.
 */
export function loadAndValidateWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  const databaseUrl = validateUrlProtocol(readRequiredString(env, 'DATABASE_URL'), 'DATABASE_URL', [
    'postgresql:',
    'postgres:',
  ]);
  const redisUrl = validateUrlProtocol(readRequiredString(env, 'REDIS_URL'), 'REDIS_URL', [
    'redis:',
    'rediss:',
  ]);

  const queueName = env.FLOWFORGE_QUEUE_NAME?.trim() || DEFAULT_FLOWFORGE_QUEUE_NAME;
  if (!QUEUE_NAME_PATTERN.test(queueName)) {
    throw new WorkerConfigError(
      `Invalid FLOWFORGE_QUEUE_NAME '${queueName}'. Expected 1..100 characters matching [A-Za-z0-9._-].`,
    );
  }

  const workerId = env.WORKER_ID?.trim() || defaultWorkerId();
  if (!WORKER_ID_PATTERN.test(workerId)) {
    throw new WorkerConfigError(
      `Invalid WORKER_ID '${workerId}'. Must be 1..${MAX_WORKER_ID_LENGTH} characters matching [A-Za-z0-9._:/@-].`,
    );
  }

  const executionLeaseDurationMs = readBoundedInteger(
    env,
    'EXECUTION_LEASE_DURATION_MS',
    DEFAULT_EXECUTION_LEASE_DURATION_MS,
    MIN_EXECUTION_LEASE_DURATION_MS,
    MAX_EXECUTION_LEASE_DURATION_MS,
  );
  const rawHeartbeat = env.EXECUTION_HEARTBEAT_INTERVAL_MS?.trim();
  let executionHeartbeatIntervalMs: number;
  if (rawHeartbeat) {
    const parsedHeartbeat = readBoundedInteger(
      env,
      'EXECUTION_HEARTBEAT_INTERVAL_MS',
      Math.max(MIN_EXECUTION_HEARTBEAT_INTERVAL_MS, Math.floor(executionLeaseDurationMs / 3)),
      MIN_EXECUTION_HEARTBEAT_INTERVAL_MS,
      MAX_EXECUTION_LEASE_DURATION_MS,
    );
    try {
      executionHeartbeatIntervalMs = resolveExecutionHeartbeatIntervalMs(
        executionLeaseDurationMs,
        parsedHeartbeat,
      );
    } catch (err) {
      throw new WorkerConfigError(
        `Invalid EXECUTION_HEARTBEAT_INTERVAL_MS: ${(err as Error).message}`,
        { cause: err },
      );
    }
  } else {
    executionHeartbeatIntervalMs = resolveExecutionHeartbeatIntervalMs(executionLeaseDurationMs);
  }

  return {
    nodeEnv,
    databaseUrl,
    redisUrl,
    queueName,
    workerId,
    concurrency: readBoundedInteger(
      env,
      'WORKER_CONCURRENCY',
      DEFAULT_WORKER_CONCURRENCY,
      MIN_WORKER_CONCURRENCY,
      MAX_WORKER_CONCURRENCY,
    ),
    outboxPollIntervalMs: readBoundedInteger(
      env,
      'OUTBOX_POLL_INTERVAL_MS',
      DEFAULT_OUTBOX_POLL_INTERVAL_MS,
      MIN_POLL_INTERVAL_MS,
      MAX_POLL_INTERVAL_MS,
    ),
    outboxBatchSize: readBoundedInteger(
      env,
      'OUTBOX_BATCH_SIZE',
      DEFAULT_CLAIM_BATCH_SIZE,
      MIN_CLAIM_BATCH_SIZE,
      MAX_CLAIM_BATCH_SIZE,
    ),
    outboxLeaseDurationMs: readBoundedInteger(
      env,
      'OUTBOX_LEASE_DURATION_MS',
      DEFAULT_LEASE_DURATION_MS,
      MIN_LEASE_DURATION_MS,
      MAX_LEASE_DURATION_MS,
    ),
    outboxMaxAttempts: readBoundedInteger(
      env,
      'OUTBOX_MAX_ATTEMPTS',
      DEFAULT_OUTBOX_MAX_ATTEMPTS,
      MIN_OUTBOX_MAX_ATTEMPTS,
      MAX_OUTBOX_MAX_ATTEMPTS,
    ),
    executionLeaseDurationMs,
    executionHeartbeatIntervalMs,
    executionSweepIntervalMs: readBoundedInteger(
      env,
      'EXECUTION_SWEEP_INTERVAL_MS',
      DEFAULT_EXECUTION_SWEEP_INTERVAL_MS,
      MIN_SWEEP_INTERVAL_MS,
      MAX_SWEEP_INTERVAL_MS,
    ),
    llm: loadOptionalWorkerLlmConfig(env),
  };
}

function loadOptionalWorkerLlmConfig(env: NodeJS.ProcessEnv): WorkerLlmConfig | null {
  const apiKey = env.GEMINI_API_KEY?.trim() || '';
  const model = env.GEMINI_MODEL?.trim() || '';
  const hasTimeoutEnv = Boolean(env.LLM_REQUEST_TIMEOUT_MS?.trim());

  if (!apiKey && !model) {
    if (hasTimeoutEnv) {
      readBoundedInteger(
        env,
        'LLM_REQUEST_TIMEOUT_MS',
        DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        MIN_LLM_REQUEST_TIMEOUT_MS,
        MAX_LLM_REQUEST_TIMEOUT_MS,
      );
    }
    return null;
  }

  if (!apiKey) {
    throw new WorkerConfigError(
      "Missing required worker environment variable 'GEMINI_API_KEY' when 'GEMINI_MODEL' is configured.",
    );
  }
  if (!model) {
    throw new WorkerConfigError(
      "Missing required worker environment variable 'GEMINI_MODEL' when 'GEMINI_API_KEY' is configured.",
    );
  }
  if (!GEMINI_MODEL_PATTERN.test(model)) {
    throw new WorkerConfigError(
      "Invalid 'GEMINI_MODEL'. Expected 1..100 characters matching [A-Za-z0-9._:/-].",
    );
  }

  return {
    provider: 'gemini',
    apiKey,
    model,
    requestTimeoutMs: readBoundedInteger(
      env,
      'LLM_REQUEST_TIMEOUT_MS',
      DEFAULT_LLM_REQUEST_TIMEOUT_MS,
      MIN_LLM_REQUEST_TIMEOUT_MS,
      MAX_LLM_REQUEST_TIMEOUT_MS,
    ),
  };
}

/**
 * Redacts credentials from URLs prior to emitting startup diagnostics.
 */
export function redactConnectionUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[REDACTED_URL]';
  }
}
