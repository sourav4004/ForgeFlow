import type { ConnectionOptions, JobsOptions } from 'bullmq';

export const EXECUTION_JOB_NAME = 'execute-workflow' as const;
export const EXECUTION_JOB_SCHEMA_VERSION = 1 as const;

const QUEUE_ENTITY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Minimal authoritative reference payload placed onto BullMQ.
 * Intentionally excludes credentials, tokens, roles, workspace names, and graph JSON.
 */
export interface ExecutionQueueJobData {
  readonly schemaVersion: typeof EXECUTION_JOB_SCHEMA_VERSION;
  readonly outboxEventId: string;
  readonly executionId: string;
}

export class MalformedQueueJobError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MalformedQueueJobError';
  }
}

export function buildExecutionQueueJobData(input: {
  readonly outboxEventId: string;
  readonly executionId: string;
}): ExecutionQueueJobData {
  return parseExecutionQueueJobData({
    schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
    outboxEventId: input.outboxEventId,
    executionId: input.executionId,
  });
}

export function parseExecutionQueueJobData(raw: unknown): ExecutionQueueJobData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedQueueJobError('Queue job payload must be a non-null plain object.');
  }

  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== EXECUTION_JOB_SCHEMA_VERSION) {
    throw new MalformedQueueJobError(
      `Unsupported queue job schemaVersion '${String(record.schemaVersion)}'.`,
    );
  }

  const outboxEventId = record.outboxEventId;
  if (typeof outboxEventId !== 'string' || !QUEUE_ENTITY_ID_PATTERN.test(outboxEventId)) {
    throw new MalformedQueueJobError('Queue job payload has an invalid outboxEventId.');
  }

  const executionId = record.executionId;
  if (typeof executionId !== 'string' || !QUEUE_ENTITY_ID_PATTERN.test(executionId)) {
    throw new MalformedQueueJobError('Queue job payload has an invalid executionId.');
  }

  return {
    schemaVersion: EXECUTION_JOB_SCHEMA_VERSION,
    outboxEventId,
    executionId,
  };
}

/**
 * Builds a deterministic BullMQ job identifier without forbidden `:` separators.
 */
export function buildExecutionBullMqJobId(outboxEventId: string): string {
  if (typeof outboxEventId !== 'string' || !QUEUE_ENTITY_ID_PATTERN.test(outboxEventId)) {
    throw new MalformedQueueJobError('Cannot derive BullMQ jobId from invalid outboxEventId.');
  }
  const sanitized = outboxEventId.replace(/:/g, '_');
  return `exec-${sanitized}`;
}

export const DEFAULT_EXECUTION_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: {
    type: 'exponential',
    delay: 1_000,
  },
  removeOnComplete: {
    count: 1_000,
    age: 3_600,
  },
  removeOnFail: {
    count: 1_000,
    age: 86_400,
  },
};

/**
 * Converts a validated `redis://` or `rediss://` URL into BullMQ/ioredis ConnectionOptions
 * with `maxRetriesPerRequest: null` as required by BullMQ blocking workers.
 */
export function createBullMqConnectionOptions(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  const dbPath = parsed.pathname.replace(/^\/+/, '');
  const db = dbPath.length > 0 ? Number.parseInt(dbPath, 10) : 0;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Redis port '${parsed.port}'.`);
  }
  if (!Number.isInteger(db) || db < 0) {
    throw new Error(`Invalid Redis database index '${dbPath}'.`);
  }

  return {
    host: parsed.hostname || '127.0.0.1',
    port,
    db,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}
