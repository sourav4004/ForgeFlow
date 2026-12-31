import {
  DEFAULT_RETRIEVAL_TOP_K,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  RAG_COSINE_SCORE_TOLERANCE,
  RAG_DEFAULT_EMPTY_CONTEXT,
  RAG_DEFAULT_MAX_CONTEXT_CHARS,
  RAG_MAX_CONTEXT_CHARS_MAX,
  RAG_QUERY_LITERAL_MAX_LENGTH,
  RagRetrievalResultSchema,
  type RagNodeConfig,
  type RagQueryBinding,
  type RagRetrievedChunk,
} from '@flowforge/contracts';
import {
  RepositoryError,
  ValidationFailedError,
  type DocumentRetrievalRepository,
  type Prisma,
  type RetrievedDocumentChunk,
} from '@flowforge/database';
import {
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  EmbeddingProviderError,
  redactSensitiveText,
  TRANSIENT_NETWORK_ERROR_CODES,
  type EmbeddingProvider,
} from '../llm/gemini-embedding-provider.js';
import {
  ExecutionLeaseLostError,
  InvalidNodeInputError,
  MissingDataReferenceError,
  RagProviderNotConfiguredError,
  RagProviderRequestError,
  RagRetrievalError,
} from './runtime-errors.js';
import {
  type NodeExecutionContext,
  type NodeExecutor,
  type ResolvedNodeInputs,
} from './runtime-types.js';
import { cloneAndBoundJsonValue, resolveValueReference } from './value-resolver.js';

export const RAG_CONTEXT_SEPARATOR = '\n\n---\n\n' as const;
export const RAG_TRANSIENT_MAX_ATTEMPTS = 3;
export const RAG_RETRY_BASE_DELAY_MS = 200;
export const RAG_RETRY_MAX_DELAY_MS = 2_000;

export interface RagNodeExecutorOptions {
  readonly retrievalRepo: Pick<DocumentRetrievalRepository, 'searchSimilarChunks'>;
  readonly embeddingProvider: EmbeddingProvider | null;
  readonly embeddingRequestTimeoutMs?: number;
  readonly maxTransientAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomFn?: () => number;
}

/**
 * Deterministic tenant-isolated executor for the `RAG` workflow node.
 *
 * SECURITY & RELIABILITY INVARIANTS:
 * - Derives `workspaceId` strictly from authoritative `NodeExecutionContext.workspaceId`
 *   (never from node configuration, workflow input, or upstream node outputs).
 * - Validates resolved query bindings strictly (non-empty, string-only, no null bytes,
 *   bounded to `RAG_QUERY_LITERAL_MAX_LENGTH`).
 * - Generates query embeddings via the worker-only `EmbeddingProvider` and queries pgvector
 *   exclusively through `DocumentRetrievalRepository.searchSimilarChunks`.
 * - Verifies embedding model/dimensions and cosine score consistency on every returned row.
 * - Assembles bounded context deterministically in repository rank order, counting headers
 *   and separators against `maxContextChars` (capped at `RAG_MAX_CONTEXT_CHARS_MAX`).
 * - Never leaks credentials, SQL statements, storage keys, or raw provider errors.
 */
export class RagNodeExecutor implements NodeExecutor<RagNodeConfig> {
  public readonly nodeType = 'RAG' as const;

  private readonly retrievalRepo: Pick<DocumentRetrievalRepository, 'searchSimilarChunks'>;
  private readonly embeddingProvider: EmbeddingProvider | null;
  private readonly embeddingRequestTimeoutMs: number;
  private readonly maxTransientAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(options: RagNodeExecutorOptions) {
    this.retrievalRepo = options.retrievalRepo;
    this.embeddingProvider = options.embeddingProvider;
    this.embeddingRequestTimeoutMs =
      options.embeddingRequestTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
    this.maxTransientAttempts = Math.max(
      1,
      Math.min(5, Math.floor(options.maxTransientAttempts ?? RAG_TRANSIENT_MAX_ATTEMPTS)),
    );
    this.retryBaseDelayMs = Math.max(
      0,
      Math.floor(options.retryBaseDelayMs ?? RAG_RETRY_BASE_DELAY_MS),
    );
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      Math.floor(options.retryMaxDelayMs ?? RAG_RETRY_MAX_DELAY_MS),
    );
    this.sleepFn = options.sleepFn ?? defaultSleepWithAbort;
    this.randomFn = options.randomFn ?? Math.random;
  }

  public async execute(
    context: NodeExecutionContext,
    configuration: RagNodeConfig,
    resolvedInputs: ResolvedNodeInputs,
  ): Promise<Prisma.JsonValue> {
    if (context.signal?.aborted) {
      throw new ExecutionLeaseLostError('Execution lease lost before starting RAG retrieval.');
    }

    if (
      typeof context.workspaceId !== 'string' ||
      context.workspaceId.trim().length === 0 ||
      context.workspaceId.includes('\0')
    ) {
      throw new InvalidNodeInputError(
        `Node '${context.nodeId}' requires a valid authoritative workspaceId.`,
      );
    }

    const queryText = resolveRagQueryText(configuration.query, resolvedInputs);

    if (!this.embeddingProvider) {
      throw new RagProviderNotConfiguredError(
        'Embedding provider is not configured on this worker. Set GEMINI_API_KEY and GEMINI_EMBEDDING_MODEL in the worker environment.',
      );
    }

    const embeddingModel = this.embeddingProvider.model;
    const embeddingDimensions = this.embeddingProvider.dimensions;
    if (
      typeof embeddingModel !== 'string' ||
      embeddingModel.trim().length === 0 ||
      embeddingModel.includes('\0') ||
      embeddingDimensions !== DOCUMENT_EMBEDDING_DIMENSIONS
    ) {
      throw new RagProviderNotConfiguredError(
        `Worker embedding provider configuration is invalid for RAG retrieval (expected ${DOCUMENT_EMBEDDING_DIMENSIONS} dimensions).`,
      );
    }

    const queryEmbedding = await this.executeWithTransientRetry(
      context.signal,
      async () => {
        try {
          return await this.embeddingProvider!.embedQuery(queryText, {
            timeoutMs: this.embeddingRequestTimeoutMs,
            ...(context.signal ? { signal: context.signal } : {}),
          });
        } catch (error) {
          if (context.signal?.aborted) {
            throw new ExecutionLeaseLostError('Execution lease lost during RAG query embedding.');
          }

          if (error instanceof EmbeddingProviderError) {
            throw new RagProviderRequestError(redactSensitiveText(error.message), {
              providerCode: error.code,
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
              retryable: isExplicitlyTransientEmbeddingError(error),
            });
          }

          // Fail closed on unknown / untyped / programming errors lacking explicit transient evidence.
          throw new RagProviderRequestError('Query embedding request failed unexpectedly.', {
            retryable: false,
          });
        }
      },
      (err) => err instanceof RagProviderRequestError && err.retryable,
    );

    if (context.signal?.aborted) {
      throw new ExecutionLeaseLostError('Execution lease lost after RAG query embedding.');
    }

    assertValidEmbeddingVector(queryEmbedding, embeddingDimensions);

    const topK = configuration.topK ?? DEFAULT_RETRIEVAL_TOP_K;
    const rows: readonly RetrievedDocumentChunk[] = await this.executeWithTransientRetry(
      context.signal,
      async () => {
        try {
          return await this.retrievalRepo.searchSimilarChunks({
            workspaceId: context.workspaceId,
            embeddingModel,
            embeddingDimensions,
            queryEmbedding,
            topK,
            ...(configuration.documentIds !== undefined
              ? { documentIds: configuration.documentIds }
              : {}),
            ...(configuration.minSimilarity !== undefined
              ? { minSimilarity: configuration.minSimilarity }
              : {}),
          });
        } catch (error) {
          if (context.signal?.aborted) {
            throw new ExecutionLeaseLostError(
              'Execution lease lost during RAG similarity retrieval.',
            );
          }

          if (error instanceof ValidationFailedError) {
            throw new RagRetrievalError('Document retrieval rejected invalid search parameters.', {
              retryable: false,
            });
          }

          if (error instanceof RepositoryError) {
            throw new RagRetrievalError('Document similarity retrieval failed.', {
              retryable: false,
            });
          }

          // Fail closed: retry only established transient Prisma / PostgreSQL / socket error codes.
          throw new RagRetrievalError('Document similarity retrieval failed.', {
            retryable: isTransientDatabaseError(error),
          });
        }
      },
      (err) => err instanceof RagRetrievalError && err.retryable,
    );

    if (context.signal?.aborted) {
      throw new ExecutionLeaseLostError('Execution lease lost after RAG similarity retrieval.');
    }

    // Validate embedding metadata and score invariants across ALL returned rows first so
    // an isolation or scoring defect is never hidden behind context-budget truncation.
    const normalizedScores: { distance: number; similarity: number }[] = [];
    for (const row of rows) {
      if (
        row.embeddingModel !== embeddingModel ||
        row.embeddingDimensions !== embeddingDimensions
      ) {
        throw new RagRetrievalError(
          'Document retrieval returned a chunk with incompatible embedding metadata.',
          { retryable: false },
        );
      }

      const scores = normalizeCosineScores(row.distance);
      if (
        typeof row.similarity !== 'number' ||
        !Number.isFinite(row.similarity) ||
        Math.abs(row.similarity - (1 - row.distance)) > RAG_COSINE_SCORE_TOLERANCE
      ) {
        throw new RagRetrievalError(
          'Document retrieval returned inconsistent distance and similarity scores.',
          { retryable: false },
        );
      }
      normalizedScores.push(scores);
    }

    const effectiveMaxContextChars = Math.min(
      configuration.maxContextChars ?? RAG_DEFAULT_MAX_CONTEXT_CHARS,
      RAG_MAX_CONTEXT_CHARS_MAX,
    );

    let assembledContext: string = RAG_DEFAULT_EMPTY_CONTEXT;
    let totalContentChars = 0;
    let truncated = false;
    const selectedChunks: RagRetrievedChunk[] = [];

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const scores = normalizedScores[i]!;
      const block = formatRagContextBlock(selectedChunks.length, row);
      const candidateContext =
        selectedChunks.length === 0 ? block : `${assembledContext}${RAG_CONTEXT_SEPARATOR}${block}`;

      if (
        candidateContext.length > effectiveMaxContextChars ||
        totalContentChars + row.content.length > RAG_MAX_CONTEXT_CHARS_MAX
      ) {
        truncated = true;
        break;
      }

      selectedChunks.push({
        chunkId: row.id,
        documentId: row.documentId,
        documentDisplayName: row.documentDisplayName,
        originalFilename: row.originalFilename,
        mimeType: row.mimeType as RagRetrievedChunk['mimeType'],
        chunkIndex: row.chunkIndex,
        content: row.content,
        pageNumber: row.pageNumber,
        startOffset: row.startOffset,
        endOffset: row.endOffset,
        heading: row.heading,
        contentHash: row.contentHash,
        distance: scores.distance,
        similarity: scores.similarity,
      });
      assembledContext = candidateContext;
      totalContentChars += row.content.length;
    }

    const rawResult = {
      context: selectedChunks.length === 0 ? RAG_DEFAULT_EMPTY_CONTEXT : assembledContext,
      chunks: selectedChunks,
      retrievedCount: selectedChunks.length,
      isEmpty: selectedChunks.length === 0,
      truncated,
      embeddingModel,
      embeddingDimensions,
    };

    const parsed = RagRetrievalResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new RagRetrievalError('Assembled RAG retrieval output failed contract validation.', {
        retryable: false,
      });
    }

    return cloneAndBoundJsonValue(parsed.data, `node '${context.nodeId}' output`);
  }

  private async executeWithTransientRetry<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
    isRetryable: (error: unknown) => boolean,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxTransientAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw new ExecutionLeaseLostError('Execution lease lost before RAG operation attempt.');
      }
      try {
        return await operation();
      } catch (error) {
        if (signal?.aborted || error instanceof ExecutionLeaseLostError) {
          throw error instanceof ExecutionLeaseLostError
            ? error
            : new ExecutionLeaseLostError('Execution lease lost during RAG operation.');
        }
        lastError = error;
        if (attempt >= this.maxTransientAttempts || !isRetryable(error)) {
          throw error;
        }
        const delayMs = computeEqualJitterBackoffMs(
          attempt,
          this.retryBaseDelayMs,
          this.retryMaxDelayMs,
          this.randomFn,
        );
        await this.sleepFn(delayMs, signal);
      }
    }
    throw lastError;
  }
}

const TRANSIENT_PRISMA_ERROR_CODES: ReadonlySet<string> = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
  'P2034',
]);

const TRANSIENT_PG_SQLSTATES: ReadonlySet<string> = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '40001',
  '40P01',
  '53300',
  '55P03',
  '57P01',
  '57P02',
  '57P03',
]);

function isExplicitlyTransientEmbeddingError(error: EmbeddingProviderError): boolean {
  if (!error.retryable) {
    return false;
  }
  if (error.code === 'EMBEDDING_TIMEOUT') {
    return true;
  }
  if (error.code === 'EMBEDDING_RATE_LIMITED') {
    return error.httpStatus === undefined || error.httpStatus === 429;
  }
  if (error.code === 'EMBEDDING_PROVIDER_UNAVAILABLE') {
    if (error.httpStatus !== undefined && error.httpStatus >= 500 && error.httpStatus <= 599) {
      return true;
    }
    return error.httpStatus === undefined && error.transientNetwork;
  }
  return false;
}

/**
 * Checks strictly for established transient Prisma, PostgreSQL SQLSTATE, or Node socket error
 * codes across nested driver-adapter `meta` / `cause` links (bounded depth, cycle-safe).
 * Unknown, domain, syntax, permission, and programming errors return `false`.
 */
export function isTransientDatabaseError(
  error: unknown,
  depth = 0,
  seen = new Set<unknown>(),
): boolean {
  if (depth > 4 || error === null || typeof error !== 'object' || seen.has(error)) {
    return false;
  }
  if (error instanceof RepositoryError) {
    return false;
  }
  seen.add(error);

  const rec = error as {
    readonly code?: unknown;
    readonly errorCode?: unknown;
    readonly originalCode?: unknown;
    readonly meta?: {
      readonly code?: unknown;
      readonly driverAdapterError?: { readonly cause?: unknown };
    };
    readonly cause?: unknown;
  };

  for (const candidate of [rec.code, rec.errorCode, rec.originalCode, rec.meta?.code]) {
    if (
      typeof candidate === 'string' &&
      (TRANSIENT_PRISMA_ERROR_CODES.has(candidate) ||
        TRANSIENT_PG_SQLSTATES.has(candidate) ||
        TRANSIENT_NETWORK_ERROR_CODES.has(candidate))
    ) {
      return true;
    }
  }

  if (
    rec.meta?.driverAdapterError?.cause !== undefined &&
    isTransientDatabaseError(rec.meta.driverAdapterError.cause, depth + 1, seen)
  ) {
    return true;
  }
  if (rec.cause !== undefined && isTransientDatabaseError(rec.cause, depth + 1, seen)) {
    return true;
  }
  return false;
}

function computeEqualJitterBackoffMs(
  failedAttempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number,
): number {
  if (baseDelayMs <= 0 || maxDelayMs <= 0) {
    return 0;
  }
  const expCap = Math.min(maxDelayMs, baseDelayMs * 2 ** (failedAttempt - 1));
  const rawUnit = randomFn();
  const unit = Number.isFinite(rawUnit) ? Math.min(1, Math.max(0, rawUnit)) : 0.5;
  return Math.max(0, Math.min(maxDelayMs, Math.floor(expCap * (0.5 + 0.5 * unit))));
}

async function defaultSleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new ExecutionLeaseLostError('Execution lease lost during RAG retry backoff.');
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ExecutionLeaseLostError('Execution lease lost during RAG retry backoff.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Resolves a RAG query binding strictly to a validated, non-empty, bounded string.
 * Rejects non-string values, whitespace-only text, null bytes, and oversized strings.
 */
export function resolveRagQueryText(
  binding: RagQueryBinding,
  resolvedInputs: ResolvedNodeInputs,
): string {
  if (binding.type === 'literal') {
    return validateResolvedQueryString(binding.value, 'RAG query literal');
  }

  const traversal = resolveValueReference(binding.reference, resolvedInputs);
  if (!traversal.found || traversal.value === undefined) {
    const label =
      binding.reference.source === 'input'
        ? `input.${binding.reference.field}`
        : `node_output.${binding.reference.nodeId}`;
    throw new MissingDataReferenceError(`Missing required RAG query reference '${label}'.`);
  }

  return validateResolvedQueryString(traversal.value, 'RAG query reference');
}

function validateResolvedQueryString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new InvalidNodeInputError(`${label} must resolve to a string.`);
  }
  if (value.includes('\0')) {
    throw new InvalidNodeInputError(`${label} must not contain null bytes.`);
  }
  if (value.trim().length === 0) {
    throw new InvalidNodeInputError(`${label} must not be empty or whitespace-only.`);
  }
  if (value.length > RAG_QUERY_LITERAL_MAX_LENGTH) {
    throw new InvalidNodeInputError(
      `${label} must not exceed ${RAG_QUERY_LITERAL_MAX_LENGTH} characters.`,
    );
  }
  return value;
}

function assertValidEmbeddingVector(vector: unknown, expectedDimensions: number): void {
  if (!Array.isArray(vector) || vector.length !== expectedDimensions) {
    throw new RagProviderRequestError(
      `Query embedding dimension mismatch: expected ${expectedDimensions}, received ${Array.isArray(vector) ? vector.length : 'non-array'}.`,
      { providerCode: 'EMBEDDING_DIMENSION_MISMATCH', retryable: false },
    );
  }

  let hasNonZero = false;
  for (let i = 0; i < expectedDimensions; i += 1) {
    const value = vector[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RagProviderRequestError(
        `Query embedding contains a non-finite value at index ${i}.`,
        { providerCode: 'EMBEDDING_INVALID_RESPONSE', retryable: false },
      );
    }
    if (value !== 0) {
      hasNonZero = true;
    }
  }

  if (!hasNonZero) {
    throw new RagProviderRequestError('Query embedding returned all zeros.', {
      providerCode: 'EMBEDDING_INVALID_RESPONSE',
      retryable: false,
    });
  }
}

function normalizeCosineScores(distance: number): { distance: number; similarity: number } {
  if (typeof distance !== 'number' || !Number.isFinite(distance)) {
    throw new RagRetrievalError('Document retrieval returned a non-finite cosine distance.', {
      retryable: false,
    });
  }

  if (distance < -RAG_COSINE_SCORE_TOLERANCE || distance > 2 + RAG_COSINE_SCORE_TOLERANCE) {
    throw new RagRetrievalError('Document retrieval returned an out-of-range cosine distance.', {
      retryable: false,
    });
  }

  const clampedDistance =
    distance < 0 ? 0 : distance > 2 ? 2 : Object.is(distance, -0) ? 0 : distance;
  const rawSimilarity = 1 - clampedDistance;
  const similarity = Object.is(rawSimilarity, -0) ? 0 : rawSimilarity;
  return { distance: clampedDistance, similarity };
}

function sanitizeHeaderSegment(raw: string): string {
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x7c || code === 0x5b || code === 0x5d) {
      cleaned += ' ';
    } else {
      cleaned += raw[i];
    }
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

export interface RagContextSourceItem {
  readonly documentDisplayName: string;
  readonly pageNumber: number | null;
  readonly chunkIndex: number;
  readonly content: string;
}

export function formatRagContextBlock(index: number, row: RagContextSourceItem): string {
  const safeName = sanitizeHeaderSegment(row.documentDisplayName) || 'Untitled Document';
  const pagePart = row.pageNumber !== null ? ` | p.${row.pageNumber}` : '';
  const header = `[Source ${index + 1} | ${safeName}${pagePart} | chunk ${row.chunkIndex}]`;
  return `${header}\n${row.content}`;
}

export function assembleRagContextFromChunks(chunks: readonly RagContextSourceItem[]): string {
  return chunks
    .map((chunk, index) => formatRagContextBlock(index, chunk))
    .join(RAG_CONTEXT_SEPARATOR);
}
