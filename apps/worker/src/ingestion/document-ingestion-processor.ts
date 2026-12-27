import {
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_CHUNK_OVERLAP_CHARS,
  DEFAULT_MAX_PDF_PAGES,
  DOCUMENT_PARSER_VERSION,
} from '@flowforge/contracts';
import {
  DocumentLeaseConflictError,
  DocumentRepository,
  DocumentStatus,
  DocumentStorageError,
  ValidationFailedError,
  type DocumentStorage,
  type DocumentSummaryRecord,
} from '@flowforge/database';
import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import {
  EmbeddingProviderError,
  redactSensitiveText,
  type EmbeddingProvider,
} from '../llm/gemini-embedding-provider.js';
import { MalformedQueueJobError } from '../queue/execution-queue-contracts.js';
import type { RuntimeLogger } from '../runtime/runtime-types.js';
import { chunkDocumentPages } from './document-chunker.js';
import { DocumentExtractionError, extractDocumentPages } from './document-extractor.js';
import {
  isDocumentRecoveryJobId,
  parseDocumentIngestionJobData,
} from './document-ingestion-queue.js';

export interface DocumentIngestionProcessorDependencies {
  readonly workerId: string;
  readonly documentRepo: DocumentRepository;
  readonly storage: DocumentStorage | null;
  readonly embeddingProvider: EmbeddingProvider | null;
  readonly leaseDurationMs?: number;
  readonly maxPdfPages?: number;
  readonly maxChunkChars?: number;
  readonly chunkOverlapChars?: number;
  readonly embeddingTimeoutMs?: number;
  readonly logger?: RuntimeLogger;
}

export interface ProcessDocumentOptions {
  /**
   * True when no automatic retry attempt remains (e.g. final BullMQ attempt or `attempts <= 1`).
   * Defaults to `true` (fail-safe) so callers without a guaranteed retry queue never release a
   * document back to `PENDING_INGESTION` where it would remain permanently stranded.
   */
  readonly isFinalAttempt?: boolean;
  /**
   * True for recovery jobs (`doc-recover-*`) so encountering an active unexpired lease does not
   * falsely mark recovery `completed` while the database document remains unresolved `PROCESSING`.
   */
  readonly retryOnActiveLease?: boolean;
}

/**
 * Sanitized error thrown when document finalization or reconciliation encounters a database failure
 * so raw SQL, connection strings, or credentials never reach BullMQ `failedReason` or logs.
 */
export class DocumentFinalizationError extends Error {
  public readonly code: 'FINALIZATION_DB_ERROR' | 'FINALIZATION_STATE_UNKNOWN';
  public readonly retryable: boolean;

  constructor(
    code: DocumentFinalizationError['code'],
    message: string,
    options: { readonly retryable: boolean },
  ) {
    super(message);
    this.name = 'DocumentFinalizationError';
    this.code = code;
    this.retryable = options.retryable;
  }
}

/**
 * Allowlisted, cause-free database error class preventing raw Prisma/pg errors or connection
 * URLs from escaping the worker callback into BullMQ `failedReason` or logs while preserving retryability.
 */
export class DocumentDatabaseError extends Error {
  public readonly code: 'CLAIM_DB_ERROR' | 'PERSIST_FAILURE_DB_ERROR' | 'UNEXPECTED_WORKER_ERROR';
  public readonly retryable: boolean;

  constructor(
    code: DocumentDatabaseError['code'],
    message: string,
    options: { readonly retryable: boolean },
  ) {
    super(message);
    this.name = 'DocumentDatabaseError';
    this.code = code;
    this.retryable = options.retryable;
  }
}

/**
 * Thrown by a recovery job that observes an active unexpired lease so BullMQ never records a
 * premature `completed` state before the database document actually reaches a terminal state.
 */
export class DocumentRecoveryDeferredError extends Error {
  public readonly code = 'RECOVERY_ACTIVE_LEASE' as const;
  public readonly retryable = true;

  constructor(
    message = 'Document is currently held by an active unexpired lease; deferring recovery.',
  ) {
    super(message);
    this.name = 'DocumentRecoveryDeferredError';
  }
}

/**
 * Strict exception sanitization boundary executed before any error leaves the BullMQ worker
 * callback. Preserves retryable vs. unrecoverable classification and safe internal codes while
 * stripping raw causes, SQL details, ORM payloads, provider objects, and connection strings.
 */
export function sanitizeWorkerQueueError(error: unknown): Error {
  if (error instanceof UnrecoverableError) {
    return new UnrecoverableError(redactSensitiveText(error.message));
  }
  if (error instanceof MalformedQueueJobError) {
    return new UnrecoverableError(redactSensitiveText(error.message));
  }
  if (error instanceof DocumentLeaseConflictError) {
    return new UnrecoverableError(
      '[DOCUMENT_LEASE_LOST] Document ingestion lease is no longer valid.',
    );
  }
  if (error instanceof DocumentFinalizationError) {
    return new DocumentFinalizationError(error.code, redactSensitiveText(error.message), {
      retryable: error.retryable,
    });
  }
  if (error instanceof DocumentDatabaseError) {
    return new DocumentDatabaseError(error.code, redactSensitiveText(error.message), {
      retryable: error.retryable,
    });
  }
  if (error instanceof DocumentRecoveryDeferredError) {
    return new DocumentRecoveryDeferredError(redactSensitiveText(error.message));
  }
  if (error instanceof EmbeddingProviderError) {
    return new EmbeddingProviderError(error.code, redactSensitiveText(error.message), {
      retryable: error.retryable,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
    });
  }
  if (error instanceof DocumentStorageError) {
    return new DocumentStorageError(error.code, redactSensitiveText(error.message));
  }
  if (error instanceof DocumentExtractionError) {
    return new DocumentExtractionError(error.code, redactSensitiveText(error.message));
  }
  return new DocumentDatabaseError(
    'UNEXPECTED_WORKER_ERROR',
    'Unexpected database or worker error while processing document ingestion.',
    { retryable: true },
  );
}

/**
 * Computes whether the current BullMQ job attempt is the final configured attempt, matching
 * BullMQ's internal `this.attemptsMade + 1 < this.opts.attempts` retry condition.
 */
export function resolveIsFinalBullMqAttempt(job: {
  readonly attemptsMade?: number;
  readonly opts?: { readonly attempts?: number };
}): boolean {
  const configuredAttempts = job.opts?.attempts;
  const maxAttempts =
    typeof configuredAttempts === 'number' &&
    Number.isFinite(configuredAttempts) &&
    configuredAttempts >= 1
      ? Math.floor(configuredAttempts)
      : 1;
  const attemptsMade =
    typeof job.attemptsMade === 'number' &&
    Number.isFinite(job.attemptsMade) &&
    job.attemptsMade >= 0
      ? Math.floor(job.attemptsMade)
      : 0;
  return attemptsMade + 1 >= maxAttempts;
}

export type DocumentIngestionOutcome =
  | { readonly action: 'completed'; readonly document: DocumentSummaryRecord }
  | { readonly action: 'skipped'; readonly reason: string; readonly documentId: string };

const NOOP_LOGGER: RuntimeLogger = {
  info: () => undefined,
  error: () => undefined,
};

/**
 * Lease-fenced document ingestion pipeline:
 * claim -> read private file -> extract pages -> chunk -> embed via Gemini Embedding 2 ->
 * atomic upsert chunks + mark READY.
 */
export class DocumentIngestionProcessor {
  private readonly workerId: string;
  private readonly documentRepo: DocumentRepository;
  private readonly storage: DocumentStorage | null;
  private readonly embeddingProvider: EmbeddingProvider | null;
  private readonly leaseDurationMs: number;
  private readonly maxPdfPages: number;
  private readonly maxChunkChars: number;
  private readonly chunkOverlapChars: number;
  private readonly embeddingTimeoutMs: number;
  private readonly logger: RuntimeLogger;

  constructor(deps: DocumentIngestionProcessorDependencies) {
    this.workerId = deps.workerId;
    this.documentRepo = deps.documentRepo;
    this.storage = deps.storage;
    this.embeddingProvider = deps.embeddingProvider;
    this.leaseDurationMs = deps.leaseDurationMs ?? 60_000;
    this.maxPdfPages = deps.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES;
    this.maxChunkChars = deps.maxChunkChars ?? DEFAULT_CHUNK_MAX_CHARS;
    this.chunkOverlapChars = deps.chunkOverlapChars ?? DEFAULT_CHUNK_OVERLAP_CHARS;
    this.embeddingTimeoutMs = deps.embeddingTimeoutMs ?? 30_000;
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  public async processDocument(
    documentId: string,
    options?: ProcessDocumentOptions,
  ): Promise<DocumentIngestionOutcome> {
    // Fail-safe default: callers that do not explicitly guarantee a future retry must terminate
    // retryable failures in FAILED rather than stranding documents in PENDING_INGESTION.
    const isFinalAttempt = options?.isFinalAttempt ?? true;
    const retryOnActiveLease = options?.retryOnActiveLease === true;
    let claim;
    try {
      claim = await this.documentRepo.claimDocumentForIngestion(
        this.workerId,
        documentId,
        this.leaseDurationMs,
      );
    } catch (claimError) {
      if (claimError instanceof DocumentLeaseConflictError) {
        throw new UnrecoverableError(
          '[DOCUMENT_LEASE_LOST] Document ingestion lease is no longer valid.',
        );
      }
      this.logger.error('Database error while claiming document for ingestion', {
        documentId,
        workerId: this.workerId,
      });
      throw new DocumentDatabaseError(
        'CLAIM_DB_ERROR',
        'Database error while claiming document for ingestion.',
        { retryable: true },
      );
    }
    if (claim.outcome !== 'claimed' || !claim.document || !claim.leaseToken) {
      if (claim.outcome === 'skipped_active_lease' && retryOnActiveLease) {
        if (isFinalAttempt) {
          throw new UnrecoverableError(
            '[RECOVERY_ACTIVE_LEASE] Document is actively leased by another worker.',
          );
        }
        throw new DocumentRecoveryDeferredError();
      }
      return { action: 'skipped', reason: claim.outcome, documentId };
    }

    const doc = claim.document;
    const leaseToken = claim.leaseToken;
    const abortController = new AbortController();
    let leaseLost = false;
    let leaseTimer: NodeJS.Timeout | null = null;
    const renewIntervalMs = Math.max(250, Math.floor(this.leaseDurationMs / 3));

    const scheduleRenewal = () => {
      leaseTimer = setTimeout(() => {
        leaseTimer = null;
        void this.documentRepo
          .renewDocumentLease(this.workerId, doc.id, leaseToken, this.leaseDurationMs)
          .then(() => {
            if (!leaseLost && !abortController.signal.aborted) {
              scheduleRenewal();
            }
          })
          .catch((err) => {
            if (err instanceof DocumentLeaseConflictError) {
              leaseLost = true;
              abortController.abort(err);
              return;
            }
            if (!abortController.signal.aborted) {
              scheduleRenewal();
            }
          });
      }, renewIntervalMs);
      leaseTimer.unref();
    };
    scheduleRenewal();

    try {
      if (!this.storage) {
        await this.safelyMarkDocumentFailed({
          documentId: doc.id,
          expectedLeaseToken: leaseToken,
          failureCode: 'STORAGE_NOT_CONFIGURED',
          failureMessage:
            'Document storage is not configured on this worker (missing FLOWFORGE_STORAGE_ROOT).',
        });
        throw new UnrecoverableError('STORAGE_NOT_CONFIGURED');
      }

      if (!this.embeddingProvider) {
        await this.safelyMarkDocumentFailed({
          documentId: doc.id,
          expectedLeaseToken: leaseToken,
          failureCode: 'EMBEDDING_PROVIDER_NOT_CONFIGURED',
          failureMessage:
            'Gemini embedding provider is not configured on this worker (missing GEMINI_API_KEY).',
        });
        throw new UnrecoverableError('EMBEDDING_PROVIDER_NOT_CONFIGURED');
      }

      let fileBytes: Buffer;
      try {
        fileBytes = await this.storage.get(doc.storageKey);
      } catch (error) {
        if (leaseLost) {
          throw new UnrecoverableError('DOCUMENT_LEASE_LOST');
        }
        const msg =
          error instanceof DocumentStorageError
            ? error.message
            : 'Unable to read stored document artifact.';
        const permanent =
          error instanceof DocumentStorageError &&
          (error.code === 'STORAGE_FILE_NOT_FOUND' ||
            error.code === 'INVALID_STORAGE_KEY' ||
            error.code === 'PATH_ESCAPE_DETECTED');
        if (permanent) {
          await this.safelyMarkDocumentFailed({
            documentId: doc.id,
            expectedLeaseToken: leaseToken,
            failureCode: error.code,
            failureMessage: msg,
          });
          throw new UnrecoverableError(`[${error.code}] ${msg}`);
        }
        await this.persistRetryableOrTerminalFailure({
          documentId: doc.id,
          leaseToken,
          failureCode: 'STORAGE_IO_ERROR',
          failureMessage: msg,
          isFinalAttempt,
        });
        throw error instanceof DocumentStorageError
          ? new DocumentStorageError(error.code, redactSensitiveText(msg))
          : new DocumentStorageError('STORAGE_IO_ERROR', redactSensitiveText(msg));
      }

      let extracted;
      try {
        extracted = await extractDocumentPages(fileBytes, doc.mimeType, {
          maxPdfPages: this.maxPdfPages,
          signal: abortController.signal,
        });
      } catch (error) {
        if (error instanceof DocumentExtractionError) {
          if (error.code === 'EXTRACTION_ABORTED') {
            if (leaseLost) {
              throw new UnrecoverableError('DOCUMENT_LEASE_LOST');
            }
            await this.persistRetryableOrTerminalFailure({
              documentId: doc.id,
              leaseToken,
              failureCode: error.code,
              failureMessage: error.message,
              isFinalAttempt,
              parserVersion: DOCUMENT_PARSER_VERSION,
            });
            throw error;
          }
          await this.safelyMarkDocumentFailed({
            documentId: doc.id,
            expectedLeaseToken: leaseToken,
            failureCode: error.code,
            failureMessage: error.message,
            parserVersion: DOCUMENT_PARSER_VERSION,
          });
          throw new UnrecoverableError(`[${error.code}] ${error.message}`);
        }
        const safeMsg = 'Unexpected error while extracting document text.';
        await this.persistRetryableOrTerminalFailure({
          documentId: doc.id,
          leaseToken,
          failureCode: 'EXTRACTION_ERROR',
          failureMessage: safeMsg,
          isFinalAttempt,
          parserVersion: DOCUMENT_PARSER_VERSION,
        });
        throw new DocumentExtractionError('INVALID_PDF', safeMsg);
      }

      const chunks = chunkDocumentPages(extracted.pages, {
        documentId: doc.id,
        maxChunkChars: this.maxChunkChars,
        overlapChars: this.chunkOverlapChars,
      });

      if (chunks.length === 0) {
        await this.safelyMarkDocumentFailed({
          documentId: doc.id,
          expectedLeaseToken: leaseToken,
          failureCode: 'EMPTY_CHUNKS',
          failureMessage: 'Document yielded zero usable text chunks after extraction.',
          pageCount: extracted.pageCount,
          extractedCharacterCount: extracted.extractedCharacterCount,
          parserVersion: DOCUMENT_PARSER_VERSION,
        });
        throw new UnrecoverableError('[EMPTY_CHUNKS] Document yielded zero usable text chunks.');
      }

      let vectors: readonly (readonly number[])[];
      try {
        vectors = await this.embeddingProvider.embedDocumentChunks(
          chunks.map((chunk) => ({
            title: doc.displayName,
            content: chunk.content,
          })),
          {
            signal: abortController.signal,
            timeoutMs: this.embeddingTimeoutMs,
          },
        );
      } catch (error) {
        if (leaseLost) {
          throw new UnrecoverableError('DOCUMENT_LEASE_LOST');
        }
        if (error instanceof EmbeddingProviderError) {
          if (!error.retryable) {
            await this.safelyMarkDocumentFailed({
              documentId: doc.id,
              expectedLeaseToken: leaseToken,
              failureCode: error.code,
              failureMessage: error.message,
              pageCount: extracted.pageCount,
              extractedCharacterCount: extracted.extractedCharacterCount,
              parserVersion: DOCUMENT_PARSER_VERSION,
            });
            throw new UnrecoverableError(`[${error.code}] ${error.message}`);
          }
          await this.persistRetryableOrTerminalFailure({
            documentId: doc.id,
            leaseToken,
            failureCode: error.code,
            failureMessage: error.message,
            isFinalAttempt,
            pageCount: extracted.pageCount,
            extractedCharacterCount: extracted.extractedCharacterCount,
            parserVersion: DOCUMENT_PARSER_VERSION,
          });
          throw error;
        }
        await this.persistRetryableOrTerminalFailure({
          documentId: doc.id,
          leaseToken,
          failureCode: 'EMBEDDING_TRANSIENT_ERROR',
          failureMessage: 'Transient error generating document embeddings.',
          isFinalAttempt,
          pageCount: extracted.pageCount,
          extractedCharacterCount: extracted.extractedCharacterCount,
          parserVersion: DOCUMENT_PARSER_VERSION,
        });
        throw new EmbeddingProviderError(
          'EMBEDDING_PROVIDER_UNAVAILABLE',
          'Transient error generating document embeddings.',
          { retryable: true },
        );
      }

      if (leaseLost) {
        throw new UnrecoverableError('DOCUMENT_LEASE_LOST');
      }

      let readyDoc: DocumentSummaryRecord;
      try {
        readyDoc = await this.documentRepo.finalizeDocumentReadyWithChunks(this.workerId, {
          documentId: doc.id,
          expectedLeaseToken: leaseToken,
          pageCount: extracted.pageCount,
          extractedCharacterCount: extracted.extractedCharacterCount,
          embeddingModel: this.embeddingProvider.model,
          embeddingDimensions: this.embeddingProvider.dimensions,
          parserVersion: DOCUMENT_PARSER_VERSION,
          chunks: chunks.map((chunk, idx) => ({
            id: chunk.id,
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
            pageNumber: chunk.pageNumber,
            startOffset: chunk.startOffset,
            endOffset: chunk.endOffset,
            heading: chunk.heading,
            contentHash: chunk.contentHash,
            embeddingModel: this.embeddingProvider!.model,
            embeddingDimensions: this.embeddingProvider!.dimensions,
            embedding: vectors[idx]!,
          })),
        });
      } catch (finalizeError) {
        const reconciled = await this.handleFinalizationFailure({
          documentId: doc.id,
          leaseToken,
          finalizeError,
          isFinalAttempt,
          pageCount: extracted.pageCount,
          extractedCharacterCount: extracted.extractedCharacterCount,
        });
        if (reconciled !== null) {
          return reconciled;
        }
        throw new DocumentFinalizationError(
          'FINALIZATION_DB_ERROR',
          'Failed to persist finalized document chunks.',
          { retryable: !isFinalAttempt },
        );
      }

      this.logger.info('Completed document ingestion', {
        documentId: readyDoc.id,
        chunkCount: readyDoc.chunkCount,
        embeddingModel: readyDoc.embeddingModel,
        embeddingDimensions: readyDoc.embeddingDimensions,
      });

      return { action: 'completed', document: readyDoc };
    } catch (error) {
      if (error instanceof DocumentLeaseConflictError) {
        this.logger.error('Document ingestion lease lost; halting without overwriting state', {
          documentId: doc.id,
          workerId: this.workerId,
        });
        throw new UnrecoverableError(
          '[DOCUMENT_LEASE_LOST] Document ingestion lease is no longer valid.',
        );
      }
      throw sanitizeWorkerQueueError(error);
    } finally {
      abortController.abort();
      if (leaseTimer !== null) {
        clearTimeout(leaseTimer);
        leaseTimer = null;
      }
    }
  }

  private async handleFinalizationFailure(params: {
    readonly documentId: string;
    readonly leaseToken: string;
    readonly finalizeError: unknown;
    readonly isFinalAttempt: boolean;
    readonly pageCount: number | null;
    readonly extractedCharacterCount: number;
  }): Promise<DocumentIngestionOutcome | null> {
    if (params.finalizeError instanceof DocumentLeaseConflictError) {
      throw params.finalizeError;
    }

    if (params.finalizeError instanceof ValidationFailedError) {
      const safeMessage = redactSensitiveText(
        params.finalizeError.message || 'Document finalization validation failed.',
      );
      try {
        await this.documentRepo.markDocumentFailed(this.workerId, {
          documentId: params.documentId,
          expectedLeaseToken: params.leaseToken,
          failureCode: 'FINALIZATION_VALIDATION_ERROR',
          failureMessage: safeMessage,
          pageCount: params.pageCount,
          extractedCharacterCount: params.extractedCharacterCount,
          parserVersion: DOCUMENT_PARSER_VERSION,
        });
      } catch (markErr) {
        if (markErr instanceof DocumentLeaseConflictError) {
          throw markErr;
        }
        this.logger.error('Failed to persist validation failure during finalization', {
          documentId: params.documentId,
          workerId: this.workerId,
        });
      }
      throw new UnrecoverableError(`[FINALIZATION_VALIDATION_ERROR] ${safeMessage}`);
    }

    const sanitizedDbMessage = 'Database error while finalizing document chunks and READY state.';

    let authoritativeState;
    try {
      authoritativeState = await this.documentRepo.getDocumentIngestionState(params.documentId);
    } catch {
      // PostgreSQL is unreachable after an ambiguous finalize error. Never falsely report
      // success or clobber state; let BullMQ retry (and R3 sweep recover expired PROCESSING).
      this.logger.error(
        'PostgreSQL unreachable while reconciling document finalization outcome; deferring to retry/recovery',
        {
          documentId: params.documentId,
          workerId: this.workerId,
        },
      );
      throw new DocumentFinalizationError(
        'FINALIZATION_STATE_UNKNOWN',
        'Unable to verify document finalization outcome because PostgreSQL is unreachable.',
        { retryable: true },
      );
    }

    if (!authoritativeState) {
      throw new UnrecoverableError('[DOCUMENT_NOT_FOUND] Document vanished during finalization.');
    }

    if (authoritativeState.status === DocumentStatus.READY) {
      // Ambiguous commit actually succeeded: preserve READY without re-embedding or overwriting.
      this.logger.info('Reconciled ambiguous document finalization as committed READY', {
        documentId: params.documentId,
        chunkCount: authoritativeState.summary.chunkCount,
      });
      return { action: 'completed', document: authoritativeState.summary };
    }

    if (authoritativeState.status === DocumentStatus.FAILED) {
      throw new UnrecoverableError(
        '[FINALIZATION_ALREADY_FAILED] Document already transitioned to FAILED.',
      );
    }

    if (
      authoritativeState.status !== DocumentStatus.PROCESSING ||
      authoritativeState.leaseOwner !== this.workerId ||
      authoritativeState.leaseToken !== params.leaseToken
    ) {
      throw new UnrecoverableError(
        '[DOCUMENT_LEASE_LOST] Document lease changed before finalization error reconciliation.',
      );
    }

    // Transaction rolled back cleanly and we still hold the lease. Release to PENDING_INGESTION
    // (when BullMQ retry remains) so the next attempt claims it instead of hitting skipped_active_lease,
    // or mark FAILED on the final attempt.
    try {
      await this.persistRetryableOrTerminalFailure({
        documentId: params.documentId,
        leaseToken: params.leaseToken,
        failureCode: 'FINALIZATION_DB_ERROR',
        failureMessage: sanitizedDbMessage,
        isFinalAttempt: params.isFinalAttempt,
        pageCount: params.pageCount,
        extractedCharacterCount: params.extractedCharacterCount,
        parserVersion: DOCUMENT_PARSER_VERSION,
      });
    } catch (persistError) {
      if (persistError instanceof DocumentLeaseConflictError) {
        throw persistError;
      }
      this.logger.error(
        'Unable to persist document finalization failure state; lease expiry recovery will reclaim',
        {
          documentId: params.documentId,
          workerId: this.workerId,
        },
      );
      throw new DocumentFinalizationError('FINALIZATION_DB_ERROR', sanitizedDbMessage, {
        retryable: true,
      });
    }

    if (params.isFinalAttempt) {
      throw new UnrecoverableError(`[FINALIZATION_DB_ERROR] ${sanitizedDbMessage}`);
    }
    return null;
  }

  private async safelyMarkDocumentFailed(input: {
    readonly documentId: string;
    readonly expectedLeaseToken: string;
    readonly failureCode: string;
    readonly failureMessage: string;
    readonly pageCount?: number | null;
    readonly extractedCharacterCount?: number | null;
    readonly parserVersion?: string | null;
  }): Promise<void> {
    try {
      await this.documentRepo.markDocumentFailed(this.workerId, {
        ...input,
        failureMessage: redactSensitiveText(input.failureMessage).slice(0, 500),
      });
    } catch (err) {
      if (err instanceof DocumentLeaseConflictError) {
        throw err;
      }
      this.logger.error('Database error while marking document FAILED', {
        documentId: input.documentId,
        workerId: this.workerId,
        failureCode: input.failureCode,
      });
      throw new DocumentDatabaseError(
        'PERSIST_FAILURE_DB_ERROR',
        'Database error while persisting document failure state.',
        { retryable: true },
      );
    }
  }

  private async persistRetryableOrTerminalFailure(params: {
    readonly documentId: string;
    readonly leaseToken: string;
    readonly failureCode: string;
    readonly failureMessage: string;
    readonly isFinalAttempt: boolean;
    readonly pageCount?: number | null;
    readonly extractedCharacterCount?: number | null;
    readonly parserVersion?: string | null;
  }): Promise<void> {
    const safeMessage = redactSensitiveText(params.failureMessage).slice(0, 500);
    if (params.isFinalAttempt) {
      await this.safelyMarkDocumentFailed({
        documentId: params.documentId,
        expectedLeaseToken: params.leaseToken,
        failureCode: params.failureCode,
        failureMessage: safeMessage,
        ...(params.pageCount !== undefined ? { pageCount: params.pageCount } : {}),
        ...(params.extractedCharacterCount !== undefined
          ? { extractedCharacterCount: params.extractedCharacterCount }
          : {}),
        ...(params.parserVersion !== undefined ? { parserVersion: params.parserVersion } : {}),
      });
      return;
    }

    try {
      await this.documentRepo.releaseDocumentLeaseForRetry(
        this.workerId,
        params.documentId,
        params.leaseToken,
        params.failureCode,
        safeMessage,
      );
    } catch (err) {
      if (err instanceof DocumentLeaseConflictError) {
        throw err;
      }
      this.logger.error('Database error while releasing document lease for retry', {
        documentId: params.documentId,
        workerId: this.workerId,
        failureCode: params.failureCode,
      });
      throw new DocumentDatabaseError(
        'PERSIST_FAILURE_DB_ERROR',
        'Database error while releasing document lease for retry.',
        { retryable: true },
      );
    }
  }
}

export async function processDocumentIngestionJob(
  rawJobData: unknown,
  processor: Pick<DocumentIngestionProcessor, 'processDocument'>,
  options?: ProcessDocumentOptions,
): Promise<DocumentIngestionOutcome> {
  let parsed;
  try {
    parsed = parseDocumentIngestionJobData(rawJobData);
  } catch (err) {
    throw sanitizeWorkerQueueError(err);
  }
  try {
    return options !== undefined
      ? await processor.processDocument(parsed.documentId, options)
      : await processor.processDocument(parsed.documentId);
  } catch (err) {
    throw sanitizeWorkerQueueError(err);
  }
}

export interface DocumentIngestionQueueWorkerOptions {
  readonly queueName: string;
  readonly connection: ConnectionOptions;
  readonly processor: Pick<DocumentIngestionProcessor, 'processDocument'>;
  readonly concurrency: number;
  readonly leaseDurationMs: number;
  readonly logger?: RuntimeLogger;
}

export class DocumentIngestionQueueWorker {
  public readonly worker: Worker<unknown, DocumentIngestionOutcome>;

  constructor(options: DocumentIngestionQueueWorkerOptions) {
    const logger = options.logger ?? NOOP_LOGGER;
    this.worker = new Worker<unknown, DocumentIngestionOutcome>(
      options.queueName,
      async (job: Job<unknown>) => {
        try {
          return await processDocumentIngestionJob(job.data, options.processor, {
            isFinalAttempt: resolveIsFinalBullMqAttempt(job),
            retryOnActiveLease: isDocumentRecoveryJobId(job.id),
          });
        } catch (err) {
          throw sanitizeWorkerQueueError(err);
        }
      },
      {
        connection: options.connection,
        concurrency: options.concurrency,
        lockDuration: Math.max(options.leaseDurationMs, 10_000),
        stalledInterval: Math.max(Math.floor(options.leaseDurationMs / 2), 2_000),
      },
    );

    this.worker.on('failed', (job, err) => {
      logger.error('Document ingestion BullMQ job failed', {
        jobId: job?.id ?? null,
        attemptsMade: job?.attemptsMade ?? 0,
        error: redactSensitiveText(err.message),
      });
    });

    this.worker.on('error', (err) => {
      logger.error('Document ingestion BullMQ worker error', {
        error: redactSensitiveText(err.message),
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
