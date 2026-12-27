import {
  DocumentStatus,
  type DocumentIngestionStateRecord,
  type MarkExpiredDocumentRecoveryExhaustedInput,
  type MarkExpiredDocumentRecoveryExhaustedResult,
} from '@flowforge/database';
import type { JobsOptions } from 'bullmq';
import { MalformedQueueJobError } from '../queue/execution-queue-contracts.js';

export const DEFAULT_INGESTION_QUEUE_NAME = 'flowforge-document-ingestion';
export const DOCUMENT_INGESTION_JOB_NAME = 'ingest-document' as const;
export const DOCUMENT_INGESTION_JOB_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_RECOVERY_CYCLES = 3;

const QUEUE_ENTITY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const TERMINAL_BULLMQ_JOB_STATES: ReadonlySet<string> = new Set(['completed', 'failed']);

/**
 * Minimal identifier-only BullMQ job payload for document ingestion.
 * Never carries file bytes, text content, disk paths, API keys, or vectors.
 */
export interface DocumentIngestionQueueJobData {
  readonly schemaVersion: typeof DOCUMENT_INGESTION_JOB_SCHEMA_VERSION;
  readonly outboxEventId: string;
  readonly documentId: string;
}

export function buildDocumentIngestionJobData(input: {
  readonly outboxEventId: string;
  readonly documentId: string;
}): DocumentIngestionQueueJobData {
  return parseDocumentIngestionJobData({
    schemaVersion: DOCUMENT_INGESTION_JOB_SCHEMA_VERSION,
    outboxEventId: input.outboxEventId,
    documentId: input.documentId,
  });
}

export function parseDocumentIngestionJobData(raw: unknown): DocumentIngestionQueueJobData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedQueueJobError('Document ingestion job payload must be a plain object.');
  }

  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== DOCUMENT_INGESTION_JOB_SCHEMA_VERSION) {
    // Static allowlisted message: never echo untrusted payload fields into BullMQ failedReason or logs.
    throw new MalformedQueueJobError('Unsupported document ingestion job schemaVersion.');
  }
  if (
    typeof record.outboxEventId !== 'string' ||
    !QUEUE_ENTITY_ID_PATTERN.test(record.outboxEventId)
  ) {
    throw new MalformedQueueJobError('Document ingestion job has an invalid outboxEventId.');
  }
  if (typeof record.documentId !== 'string' || !QUEUE_ENTITY_ID_PATTERN.test(record.documentId)) {
    throw new MalformedQueueJobError('Document ingestion job has an invalid documentId.');
  }

  return {
    schemaVersion: DOCUMENT_INGESTION_JOB_SCHEMA_VERSION,
    outboxEventId: record.outboxEventId,
    documentId: record.documentId,
  };
}

export function buildDocumentIngestionBullMqJobId(outboxEventId: string): string {
  if (!QUEUE_ENTITY_ID_PATTERN.test(outboxEventId)) {
    throw new MalformedQueueJobError('Invalid outboxEventId for BullMQ jobId.');
  }
  return `doc-${outboxEventId.replace(/:/g, '_')}`;
}

export function buildDocumentRecoveryBullMqJobId(documentId: string, cycle = 1): string {
  if (!QUEUE_ENTITY_ID_PATTERN.test(documentId)) {
    throw new MalformedQueueJobError('Invalid documentId for recovery BullMQ jobId.');
  }
  const safeCycle = Math.max(1, Math.floor(cycle));
  const base = `doc-recover-${documentId.replace(/:/g, '_')}`;
  return safeCycle === 1 ? base : `${base}-r${safeCycle}`;
}

export function buildDocumentRecoveryJobData(
  documentId: string,
  cycle = 1,
): DocumentIngestionQueueJobData {
  const safeCycle = Math.max(1, Math.floor(cycle));
  const outboxEventId =
    safeCycle === 1 ? `recovery-${documentId}` : `recovery-${documentId}-r${safeCycle}`;
  return buildDocumentIngestionJobData({
    outboxEventId,
    documentId,
  });
}

export function isDocumentRecoveryJobId(jobId: string | undefined | null): boolean {
  return typeof jobId === 'string' && jobId.startsWith('doc-recover-');
}

export interface DocumentRecoveryQueueLike {
  getJob(jobId: string): Promise<{ getState(): Promise<string> } | undefined | null>;
  add(name: string, data: DocumentIngestionQueueJobData, opts?: JobsOptions): Promise<unknown>;
}

export interface DocumentRecoveryRepositoryLike {
  getDocumentIngestionState(documentId: string): Promise<DocumentIngestionStateRecord | null>;
  markExpiredDocumentRecoveryExhausted(
    input: MarkExpiredDocumentRecoveryExhaustedInput,
  ): Promise<MarkExpiredDocumentRecoveryExhaustedResult>;
}

export type ScheduleDocumentRecoveryResult =
  | {
      readonly action: 'scheduled';
      readonly documentId: string;
      readonly jobId: string;
      readonly cycle: number;
    }
  | {
      readonly action: 'already_scheduled';
      readonly documentId: string;
      readonly jobId: string;
      readonly cycle: number;
      readonly state: string;
    }
  | { readonly action: 'skipped_not_found'; readonly documentId: string }
  | { readonly action: 'skipped_ready'; readonly documentId: string }
  | { readonly action: 'skipped_failed'; readonly documentId: string }
  | { readonly action: 'skipped_active_lease'; readonly documentId: string }
  | { readonly action: 'skipped_not_expired_processing'; readonly documentId: string }
  | {
      readonly action: 'skipped_exhaustion_race';
      readonly documentId: string;
      readonly reason: string;
    }
  | {
      readonly action: 'exhausted_marked_failed';
      readonly documentId: string;
      readonly cycles: number;
    };

export interface ScheduleExpiredDocumentRecoveryParams {
  readonly queue: DocumentRecoveryQueueLike;
  readonly documentRepo: DocumentRecoveryRepositoryLike;
  readonly documentId: string;
  readonly workerId?: string;
  readonly leaseDurationMs?: number;
  readonly maxRecoveryCycles?: number;
  readonly jobOptions?: JobsOptions;
}

export const DEFAULT_DOCUMENT_INGESTION_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2_000,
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

export const DEFAULT_DOCUMENT_RECOVERY_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2_000,
  },
  removeOnComplete: {
    count: 1_000,
    age: 86_400,
  },
  removeOnFail: {
    count: 1_000,
    age: 86_400,
  },
};

/**
 * Durable, bounded recovery scheduler for expired `PROCESSING` documents.
 *
 * Guarantees:
 * - Always checks authoritative PostgreSQL document status and DB-clock lease activity first;
 *   never treats retained Redis `completed` or `failed` job history as proof of DB completion.
 * - Preserves `READY` / `FAILED` terminal records and active competing worker leases.
 * - Inspects the COMPLETE bounded set of deterministic cycle job IDs (`doc-recover-${id}`,
 *   `-r2`, `-r3`) before deciding to schedule: if ANY non-terminal job exists in any cycle,
 *   returns `already_scheduled` without creating an earlier missing cycle.
 * - Never restarts from cycle 1 when an earlier terminal Redis job was evicted/removed while
 *   a later cycle is retained: selects `highestTerminalCycle + 1`, and proceeds directly to
 *   atomic exhaustion when the final bounded cycle (`maxCycles`) is already terminal.
 * - Exhaustion executes in a single locked database transaction via
 *   `markExpiredDocumentRecoveryExhausted`, matching the originally observed expired lease
 *   identity (`leaseOwner`, `leaseToken`) so `PENDING_INGESTION`, `READY`, `FAILED`, renewed
 *   leases, and replaced leases (even if also expired) are never overwritten.
 *
 * Limitation (no DB migration in this phase): if Redis loses ALL recovery job history across
 * every cycle `1..maxCycles` simultaneously while PostgreSQL remains expired `PROCESSING`,
 * the scheduler cannot distinguish that from a fresh expired document and will start at cycle 1.
 */
export async function scheduleExpiredDocumentRecovery(
  params: ScheduleExpiredDocumentRecoveryParams,
): Promise<ScheduleDocumentRecoveryResult> {
  const maxCycles = Math.max(
    1,
    Math.min(10, Math.floor(params.maxRecoveryCycles ?? DEFAULT_MAX_RECOVERY_CYCLES)),
  );
  const jobOptions = params.jobOptions ?? DEFAULT_DOCUMENT_RECOVERY_JOB_OPTIONS;

  const state = await params.documentRepo.getDocumentIngestionState(params.documentId);
  if (!state) {
    return { action: 'skipped_not_found', documentId: params.documentId };
  }
  if (state.status === DocumentStatus.READY) {
    return { action: 'skipped_ready', documentId: params.documentId };
  }
  if (state.status === DocumentStatus.FAILED) {
    return { action: 'skipped_failed', documentId: params.documentId };
  }
  if (state.status !== DocumentStatus.PROCESSING) {
    return { action: 'skipped_not_expired_processing', documentId: params.documentId };
  }
  if (state.isLeaseActive) {
    return { action: 'skipped_active_lease', documentId: params.documentId };
  }

  let highestTerminalCycle = 0;

  for (let cycle = 1; cycle <= maxCycles; cycle += 1) {
    const jobId = buildDocumentRecoveryBullMqJobId(params.documentId, cycle);
    const existing = await params.queue.getJob(jobId);
    if (!existing) {
      continue;
    }
    const jobState = await existing.getState();
    if (!TERMINAL_BULLMQ_JOB_STATES.has(jobState)) {
      return {
        action: 'already_scheduled',
        documentId: params.documentId,
        jobId,
        cycle,
        state: jobState,
      };
    }
    highestTerminalCycle = cycle;
  }

  const nextCycle = highestTerminalCycle + 1;
  if (nextCycle <= maxCycles) {
    const jobId = buildDocumentRecoveryBullMqJobId(params.documentId, nextCycle);
    await params.queue.add(
      DOCUMENT_INGESTION_JOB_NAME,
      buildDocumentRecoveryJobData(params.documentId, nextCycle),
      {
        ...jobOptions,
        jobId,
      },
    );
    return { action: 'scheduled', documentId: params.documentId, jobId, cycle: nextCycle };
  }

  // Final bounded cycle has reached terminal BullMQ state while DB remains expired PROCESSING.
  // Execute a single transactional fenced exhaustion bound to the exact observed expired lease.
  const exhaustion = await params.documentRepo.markExpiredDocumentRecoveryExhausted({
    documentId: params.documentId,
    expectedLeaseOwner: state.leaseOwner,
    expectedLeaseToken: state.leaseToken,
    failureCode: 'RECOVERY_EXHAUSTED',
    failureMessage: 'Document ingestion exhausted maximum bounded recovery cycles.',
  });
  if (exhaustion.outcome !== 'marked_failed') {
    return {
      action: 'skipped_exhaustion_race',
      documentId: params.documentId,
      reason: exhaustion.outcome,
    };
  }

  return {
    action: 'exhausted_marked_failed',
    documentId: params.documentId,
    cycles: maxCycles,
  };
}
