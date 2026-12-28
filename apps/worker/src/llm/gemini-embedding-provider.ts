import { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
} from '@flowforge/contracts';

export const DEFAULT_EMBEDDING_CONCURRENCY = 3;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;

export interface EmbedDocumentChunkItem {
  readonly title: string;
  readonly content: string;
}

export interface EmbeddingProviderRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}

/**
 * Worker-only embedding provider abstraction returning validated per-item vectors.
 */
export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  embedDocumentChunks(
    chunks: readonly EmbedDocumentChunkItem[],
    options?: EmbeddingProviderRequestOptions,
  ): Promise<readonly (readonly number[])[]>;
  embedQuery(query: string, options?: EmbeddingProviderRequestOptions): Promise<readonly number[]>;
}

export type EmbeddingProviderErrorCode =
  | 'EMBEDDING_AUTH_FAILED'
  | 'EMBEDDING_MODEL_NOT_FOUND'
  | 'EMBEDDING_RATE_LIMITED'
  | 'EMBEDDING_BAD_REQUEST'
  | 'EMBEDDING_INVALID_RESPONSE'
  | 'EMBEDDING_DIMENSION_MISMATCH'
  | 'EMBEDDING_TIMEOUT'
  | 'EMBEDDING_ABORTED'
  | 'EMBEDDING_PROVIDER_UNAVAILABLE';

export class EmbeddingProviderError extends Error {
  public readonly code: EmbeddingProviderErrorCode;
  public readonly retryable: boolean;
  public readonly httpStatus: number | undefined;
  /**
   * True only when an error without an HTTP status carried an explicit transient network/socket
   * error code (e.g. `ECONNRESET`, `ETIMEDOUT`, `UND_ERR_*`). Lets fail-closed callers such as
   * `RagNodeExecutor` distinguish transient transport resets from unknown runtime errors while
   * preserving existing document-ingestion retry behavior on `retryable`.
   */
  public readonly transientNetwork: boolean;

  constructor(
    code: EmbeddingProviderErrorCode,
    message: string,
    options: ErrorOptions & {
      readonly retryable: boolean;
      readonly httpStatus?: number;
      readonly transientNetwork?: boolean;
    },
  ) {
    super(message, options);
    this.name = 'EmbeddingProviderError';
    this.code = code;
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus;
    this.transientNetwork = options.transientNetwork === true;
  }
}

export interface GeminiEmbedContentClientLike {
  readonly models: {
    embedContent(params: {
      readonly model: string;
      readonly contents: string;
      readonly config: {
        readonly outputDimensionality: number;
        readonly abortSignal: AbortSignal;
        readonly httpOptions?: {
          readonly retryOptions?: {
            readonly attempts?: number;
          };
        };
      };
    }): Promise<{
      readonly embeddings?: ReadonlyArray<{ readonly values?: readonly number[] }>;
    }>;
  };
}

export interface GeminiEmbeddingProviderOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly dimensions?: number;
  readonly clientFactory?: (apiKey: string) => GeminiEmbedContentClientLike;
}

/**
 * Official `@google/genai` `gemini-embedding-2` adapter.
 *
 * CRITICAL `gemini-embedding-2` CONTRACTS:
 * - Uses task-prefixed input text (`task: question answering | query: ...` and
 *   `title: ... | text: ...`) instead of legacy `taskType`.
 * - Embeds one chunk per `embedContent` call with bounded concurrency so multi-input
 *   aggregation can never collapse distinct chunks into one vector.
 * - Enforces exact 768 finite non-zero dimensions and never falls back to `gemini-embedding-001`.
 */
export class GeminiEmbeddingProvider implements EmbeddingProvider {
  public readonly model: string;
  public readonly dimensions: number;
  private readonly apiKey: string;
  private readonly client: GeminiEmbedContentClientLike;

  constructor(options: GeminiEmbeddingProviderOptions) {
    const apiKey = options.apiKey.trim();
    const model = (options.model ?? DEFAULT_GEMINI_EMBEDDING_MODEL).trim();
    const dimensions = options.dimensions ?? DOCUMENT_EMBEDDING_DIMENSIONS;

    if (!apiKey) {
      throw new Error('GeminiEmbeddingProvider requires a non-empty apiKey.');
    }
    if (!model) {
      throw new Error('GeminiEmbeddingProvider requires a non-empty model name.');
    }
    if (dimensions !== DOCUMENT_EMBEDDING_DIMENSIONS) {
      throw new Error(
        `GeminiEmbeddingProvider requires dimensions === ${DOCUMENT_EMBEDDING_DIMENSIONS} (received ${dimensions}).`,
      );
    }

    this.apiKey = apiKey;
    this.model = model;
    this.dimensions = dimensions;
    this.client = options.clientFactory
      ? options.clientFactory(apiKey)
      : (new GoogleGenAI({ apiKey }) as unknown as GeminiEmbedContentClientLike);
  }

  public async embedDocumentChunks(
    chunks: readonly EmbedDocumentChunkItem[],
    options?: EmbeddingProviderRequestOptions,
  ): Promise<readonly (readonly number[])[]> {
    if (chunks.length === 0) {
      return [];
    }

    if (options?.signal?.aborted) {
      throw new EmbeddingProviderError(
        'EMBEDDING_ABORTED',
        'Embedding request was cancelled before transmission.',
        { retryable: true },
      );
    }

    const concurrency = Math.max(
      1,
      Math.min(10, Math.floor(options?.concurrency ?? DEFAULT_EMBEDDING_CONCURRENCY)),
    );
    const results: (readonly number[])[] = new Array(chunks.length);
    const batchController = new AbortController();

    const onCallerAbort = () => {
      batchController.abort(
        options?.signal?.reason ?? new Error('Caller aborted embedding batch.'),
      );
    };
    if (options?.signal) {
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let nextIndex = 0;
    let firstError: unknown = null;
    let hasFatalError = false;

    const runWorker = async (): Promise<void> => {
      while (!hasFatalError && !batchController.signal.aborted && nextIndex < chunks.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        const item = chunks[currentIndex];
        if (!item) {
          continue;
        }
        try {
          const formatted = formatDocumentEmbeddingInput(item.title, item.content);
          results[currentIndex] = await this.embedSingleText(formatted, {
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            signal: batchController.signal,
          });
        } catch (error) {
          if (!hasFatalError) {
            firstError = error;
            hasFatalError = true;
            batchController.abort(new Error('Embedding batch aborted after fatal error.'));
          }
          return;
        }
      }
    };

    try {
      const workers: Promise<void>[] = [];
      for (let i = 0; i < Math.min(concurrency, chunks.length); i += 1) {
        workers.push(runWorker());
      }
      await Promise.allSettled(workers);
      if (hasFatalError) {
        throw firstError;
      }
      if (options?.signal?.aborted) {
        throw new EmbeddingProviderError(
          'EMBEDDING_ABORTED',
          'Embedding request was cancelled before completion.',
          { retryable: true },
        );
      }
      return results;
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  public async embedQuery(
    query: string,
    options?: EmbeddingProviderRequestOptions,
  ): Promise<readonly number[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new EmbeddingProviderError(
        'EMBEDDING_BAD_REQUEST',
        'Retrieval query must not be empty.',
        { retryable: false },
      );
    }
    return this.embedSingleText(formatQueryEmbeddingInput(trimmed), options);
  }

  private async embedSingleText(
    formattedInput: string,
    options?: EmbeddingProviderRequestOptions,
  ): Promise<readonly number[]> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
    if (options?.signal?.aborted) {
      throw new EmbeddingProviderError(
        'EMBEDDING_ABORTED',
        'Embedding request was cancelled before transmission.',
        { retryable: true },
      );
    }

    const abortController = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      abortController.abort(options?.signal?.reason ?? new Error('Caller aborted embedding.'));
    };
    if (options?.signal) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort(new Error(`Gemini embedding timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();

    try {
      const response = await this.client.models.embedContent({
        model: this.model,
        contents: formattedInput,
        config: {
          outputDimensionality: this.dimensions,
          abortSignal: abortController.signal,
          // Disable @google/genai's default 5-attempt internal retry loop so retry ownership
          // stays strictly single-layer in RagNodeExecutor / BullMQ (no multiplicative retries).
          httpOptions: {
            retryOptions: {
              attempts: 1,
            },
          },
        },
      });

      const embeddings = response?.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== 1) {
        throw new EmbeddingProviderError(
          'EMBEDDING_INVALID_RESPONSE',
          `Expected exactly 1 embedding per input item; received ${Array.isArray(embeddings) ? embeddings.length : 'none'}.`,
          { retryable: false },
        );
      }

      const values = embeddings[0]?.values;
      return validateReturnedEmbedding(values, this.dimensions);
    } catch (error) {
      throw classifyEmbeddingError(error, {
        apiKey: this.apiKey,
        timedOut,
        externallyAborted: Boolean(options?.signal?.aborted),
        timeoutMs,
      });
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

export function formatQueryEmbeddingInput(query: string): string {
  return `task: question answering | query: ${query.trim()}`;
}

export function formatDocumentEmbeddingInput(title: string, content: string): string {
  const safeTitle = title.trim() || 'Untitled Document';
  return `title: ${safeTitle} | text: ${content}`;
}

function validateReturnedEmbedding(values: unknown, expectedDimensions: number): readonly number[] {
  if (!Array.isArray(values) || values.length !== expectedDimensions) {
    throw new EmbeddingProviderError(
      'EMBEDDING_DIMENSION_MISMATCH',
      `Embedding dimension mismatch: expected ${expectedDimensions}, received ${Array.isArray(values) ? values.length : 'non-array'}.`,
      { retryable: false },
    );
  }

  let hasNonZero = false;
  const validated = new Array<number>(expectedDimensions);
  for (let i = 0; i < expectedDimensions; i += 1) {
    const val = values[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new EmbeddingProviderError(
        'EMBEDDING_INVALID_RESPONSE',
        `Embedding contains a non-finite value at index ${i}.`,
        { retryable: false },
      );
    }
    if (val !== 0) {
      hasNonZero = true;
    }
    validated[i] = val;
  }

  if (!hasNonZero) {
    throw new EmbeddingProviderError(
      'EMBEDDING_INVALID_RESPONSE',
      'Embedding vector returned all zeros.',
      { retryable: false },
    );
  }

  return validated;
}

function classifyEmbeddingError(
  error: unknown,
  ctx: {
    readonly apiKey: string;
    readonly timedOut: boolean;
    readonly externallyAborted: boolean;
    readonly timeoutMs: number;
  },
): EmbeddingProviderError {
  if (error instanceof EmbeddingProviderError) {
    return error;
  }
  // Never retain raw external provider error objects in `cause`: Node's util.inspect()
  // exposes nested causes, custom properties (headers, config, response bodies), and
  // synthetic or real credentials even when the outer error message is redacted.
  if (ctx.timedOut) {
    return new EmbeddingProviderError(
      'EMBEDDING_TIMEOUT',
      `Gemini embedding request timed out after ${ctx.timeoutMs}ms.`,
      { retryable: true },
    );
  }
  if (ctx.externallyAborted || isAbortError(error)) {
    return new EmbeddingProviderError(
      'EMBEDDING_ABORTED',
      'Gemini embedding request was aborted locally.',
      { retryable: true },
    );
  }

  const status = extractHttpStatus(error);
  const hasSecret = containsSensitiveSecret(error, ctx.apiKey);
  const marker = hasSecret ? ' [REDACTED_KEY]' : '';

  if (status === 401 || status === 403) {
    return new EmbeddingProviderError(
      'EMBEDDING_AUTH_FAILED',
      `Gemini embedding authentication/authorization failed (HTTP ${status}).${marker}`,
      { retryable: false, httpStatus: status },
    );
  }
  if (status === 404) {
    return new EmbeddingProviderError(
      'EMBEDDING_MODEL_NOT_FOUND',
      `Configured Gemini embedding model was not found or is unsupported (HTTP 404).${marker}`,
      { retryable: false, httpStatus: status },
    );
  }
  if (status === 400) {
    return new EmbeddingProviderError(
      'EMBEDDING_BAD_REQUEST',
      `Gemini embedding request was rejected as invalid (HTTP 400).${marker}`,
      { retryable: false, httpStatus: status },
    );
  }
  if (status === 429) {
    return new EmbeddingProviderError(
      'EMBEDDING_RATE_LIMITED',
      `Gemini embedding rate limit or quota exceeded (HTTP 429).${marker}`,
      { retryable: true, httpStatus: status },
    );
  }
  if (status !== undefined && status >= 500) {
    return new EmbeddingProviderError(
      'EMBEDDING_PROVIDER_UNAVAILABLE',
      `Gemini embedding service returned HTTP ${status}.${marker}`,
      { retryable: true, httpStatus: status },
    );
  }

  const transientNetwork = hasTransientNetworkCode(error);
  return new EmbeddingProviderError(
    'EMBEDDING_PROVIDER_UNAVAILABLE',
    `Gemini embedding request failed unexpectedly.${marker}`,
    { retryable: true, ...(transientNetwork ? { transientNetwork: true } : {}) },
  );
}

export const TRANSIENT_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export function hasTransientNetworkCode(
  error: unknown,
  depth = 0,
  seen = new Set<unknown>(),
): boolean {
  if (depth > 4 || error === null || typeof error !== 'object' || seen.has(error)) {
    return false;
  }
  seen.add(error);
  const rec = error as { readonly code?: unknown; readonly cause?: unknown };
  if (typeof rec.code === 'string' && TRANSIENT_NETWORK_ERROR_CODES.has(rec.code)) {
    return true;
  }
  if (rec.cause !== undefined) {
    return hasTransientNetworkCode(rec.cause, depth + 1, seen);
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown };
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

function extractHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const rec = error as { status?: unknown; statusCode?: unknown };
  if (typeof rec.status === 'number' && Number.isInteger(rec.status)) {
    return rec.status;
  }
  if (typeof rec.statusCode === 'number' && Number.isInteger(rec.statusCode)) {
    return rec.statusCode;
  }
  return undefined;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /AIza[0-9A-Za-z_-]{10,}/g,
  /AQ\.[0-9A-Za-z._-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /([?&]key=)[^&\s"'<>]+/gi,
  /(x-goog-api-key['"]?\s*[:=]\s*['"]?)[^'"\s,;<>]+/gi,
  /(postgres(?:ql)?:\/\/)[^@\s]+@/gi,
  /(rediss?:\/\/)[^@\s]+@/gi,
];

function collectErrorText(error: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (depth > 4 || error === null || error === undefined || seen.has(error)) {
    return '';
  }
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error !== 'object') {
    return '';
  }
  seen.add(error);
  const rec = error as {
    readonly name?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  const parts: string[] = [];
  if (typeof rec.name === 'string' && rec.name.length > 0 && rec.name !== 'Error') {
    parts.push(rec.name);
  }
  if (typeof rec.message === 'string' && rec.message.length > 0) {
    parts.push(rec.message);
  }
  if (rec.cause !== undefined) {
    const nested = collectErrorText(rec.cause, depth + 1, seen);
    if (nested) {
      parts.push(nested);
    }
  }
  return parts.join(' ');
}

function containsSensitiveSecret(error: unknown, apiKey: string): boolean {
  const combined = collectErrorText(error);
  if (!combined) {
    return false;
  }
  if (apiKey.length > 0 && combined.includes(apiKey)) {
    return true;
  }
  return SECRET_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(combined);
  });
}

export function redactSensitiveText(rawText: string, apiKey = ''): string {
  let cleaned = rawText.replace(/\s+/g, ' ').trim();
  if (apiKey.length > 0) {
    cleaned = cleaned.split(apiKey).join('[REDACTED_KEY]');
  }
  return cleaned
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED_KEY]')
    .replace(/([?&]key=)[^&\s"'<>]+/gi, '$1[REDACTED_KEY]')
    .replace(/(x-goog-api-key['"]?\s*[:=]\s*['"]?)[^'"\s,;<>]+/gi, '$1[REDACTED_KEY]')
    .replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/gi, '$1[REDACTED]@')
    .replace(/(rediss?:\/\/)[^@\s]+@/gi, '$1[REDACTED]@')
    .slice(0, 260);
}

export function redactApiKey(error: unknown, apiKey: string): string {
  const raw = collectErrorText(error) || 'Unexpected provider error.';
  return redactSensitiveText(raw, apiKey);
}
