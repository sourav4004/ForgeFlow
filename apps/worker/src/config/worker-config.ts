import { hostname } from 'node:os';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DEFAULT_MAX_PDF_PAGES,
  DOCUMENT_EMBEDDING_DIMENSIONS,
} from '@flowforge/contracts';
import {
  DEFAULT_CLAIM_BATCH_SIZE,
  DEFAULT_EXECUTION_LEASE_DURATION_MS,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DocumentStorageError,
  MAX_CLAIM_BATCH_SIZE,
  MAX_EXECUTION_LEASE_DURATION_MS,
  MAX_LEASE_DURATION_MS,
  MAX_OUTBOX_MAX_ATTEMPTS,
  MAX_WORKER_ID_LENGTH,
  MIN_CLAIM_BATCH_SIZE,
  MIN_EXECUTION_LEASE_DURATION_MS,
  MIN_LEASE_DURATION_MS,
  MIN_OUTBOX_MAX_ATTEMPTS,
  validateStorageRootPath,
  WORKER_ID_PATTERN,
} from '@flowforge/database';

import {
  MIN_EXECUTION_HEARTBEAT_INTERVAL_MS,
  resolveExecutionHeartbeatIntervalMs,
} from '../runtime/execution-lease-heartbeat.js';

export const DEFAULT_FLOWFORGE_QUEUE_NAME = 'flowforge-executions';
export const DEFAULT_INGESTION_QUEUE_NAME = 'flowforge-document-ingestion';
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

export interface WorkerEmbeddingConfig {
  readonly provider: 'gemini';
  readonly apiKey: string;
  readonly model: string;
  readonly dimensions: number;
  readonly requestTimeoutMs: number;
}

export interface WorkerConfig {
  readonly nodeEnv: string;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly queueName: string;
  readonly ingestionQueueName: string;
  readonly storageRoot: string | null;
  readonly documentMaxPdfPages: number;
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
  readonly embedding: WorkerEmbeddingConfig | null;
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

  const ingestionQueueName =
    env.FLOWFORGE_INGESTION_QUEUE_NAME?.trim() || DEFAULT_INGESTION_QUEUE_NAME;
  if (!QUEUE_NAME_PATTERN.test(ingestionQueueName)) {
    throw new WorkerConfigError(
      `Invalid FLOWFORGE_INGESTION_QUEUE_NAME '${ingestionQueueName}'. Expected 1..100 characters matching [A-Za-z0-9._-].`,
    );
  }
  if (ingestionQueueName === queueName + '-research') {
    throw new WorkerConfigError('Ingestion and agent queue names must be distinct.');
  }
  if (queueName === ingestionQueueName) {
    throw new WorkerConfigError(
      `FLOWFORGE_QUEUE_NAME and FLOWFORGE_INGESTION_QUEUE_NAME must not resolve to the same BullMQ queue ('${queueName}').`,
    );
  }

  const rawStorageRoot = env.FLOWFORGE_STORAGE_ROOT?.trim() || '';
  let storageRoot: string | null = null;
  if (rawStorageRoot) {
    try {
      storageRoot = validateStorageRootPath(rawStorageRoot);
    } catch (error) {
      throw new WorkerConfigError(
        error instanceof DocumentStorageError
          ? error.message
          : 'FLOWFORGE_STORAGE_ROOT is invalid.',
        { cause: error },
      );
    }
  }

  const documentMaxPdfPages = readBoundedInteger(
    env,
    'DOCUMENT_MAX_PDF_PAGES',
    DEFAULT_MAX_PDF_PAGES,
    1,
    2_000,
  );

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

  const llm = loadOptionalWorkerLlmConfig(env);
  const embedding = loadOptionalWorkerEmbeddingConfig(env, llm);

  return {
    nodeEnv,
    databaseUrl,
    redisUrl,
    queueName,
    ingestionQueueName,
    storageRoot,
    documentMaxPdfPages,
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
    llm,
    embedding,
  };
}

function loadOptionalWorkerEmbeddingConfig(
  env: NodeJS.ProcessEnv,
  llm: WorkerLlmConfig | null,
): WorkerEmbeddingConfig | null {
  const apiKey = llm?.apiKey ?? env.GEMINI_API_KEY?.trim() ?? '';
  const rawDimensions = env.GEMINI_EMBEDDING_DIMENSIONS?.trim();
  const dimensions = rawDimensions
    ? readBoundedInteger(
        env,
        'GEMINI_EMBEDDING_DIMENSIONS',
        DOCUMENT_EMBEDDING_DIMENSIONS,
        1,
        3_072,
      )
    : DOCUMENT_EMBEDDING_DIMENSIONS;

  if (dimensions !== DOCUMENT_EMBEDDING_DIMENSIONS) {
    throw new WorkerConfigError(
      `Unsupported GEMINI_EMBEDDING_DIMENSIONS '${dimensions}'. Schema vector column requires exactly ${DOCUMENT_EMBEDDING_DIMENSIONS}.`,
    );
  }

  const rawModel = env.GEMINI_EMBEDDING_MODEL?.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL;
  if (!GEMINI_MODEL_PATTERN.test(rawModel)) {
    throw new WorkerConfigError(
      "Invalid 'GEMINI_EMBEDDING_MODEL'. Expected 1..100 characters matching [A-Za-z0-9._:/-].",
    );
  }

  if (!apiKey) {
    return null;
  }

  return {
    provider: 'gemini',
    apiKey,
    model: rawModel,
    dimensions,
    requestTimeoutMs:
      llm?.requestTimeoutMs ??
      readBoundedInteger(
        env,
        'LLM_REQUEST_TIMEOUT_MS',
        DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        MIN_LLM_REQUEST_TIMEOUT_MS,
        MAX_LLM_REQUEST_TIMEOUT_MS,
      ),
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
