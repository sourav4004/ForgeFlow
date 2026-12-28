import { inspect } from 'node:util';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
} from '@flowforge/contracts';
import {
  DOCUMENT_AGGREGATE_TYPE,
  DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
  DocumentLeaseConflictError,
  DocumentStatus,
  DocumentStorageError,
  ValidationFailedError,
  type DocumentStorage,
  type OutboxDeliveryRepository,
} from '@flowforge/database';
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import * as unpdfActual from 'unpdf';

const unpdfOverrides: {
  getDocumentProxy?: (...args: unknown[]) => Promise<unknown>;
  extractText?: (...args: unknown[]) => Promise<unknown>;
} = {};

vi.mock('unpdf', async () => {
  const actual = await vi.importActual<typeof unpdfActual>('unpdf');
  return {
    ...actual,
    getDocumentProxy: (...args: Parameters<typeof actual.getDocumentProxy>) =>
      unpdfOverrides.getDocumentProxy
        ? (unpdfOverrides.getDocumentProxy(...args) as ReturnType<typeof actual.getDocumentProxy>)
        : actual.getDocumentProxy(...args),
    extractText: (...args: Parameters<typeof actual.extractText>) =>
      unpdfOverrides.extractText
        ? (unpdfOverrides.extractText(...args) as ReturnType<typeof actual.extractText>)
        : actual.extractText(...args),
  };
});

import {
  buildDocumentIngestionBullMqJobId,
  buildDocumentIngestionJobData,
  buildDocumentRecoveryBullMqJobId,
  buildDocumentRecoveryJobData,
  chunkDocumentPages,
  computeDeterministicChunkId,
  DocumentDatabaseError,
  DocumentExtractionError,
  DocumentFinalizationError,
  DocumentIngestionOutboxRelay,
  DocumentIngestionProcessor,
  DocumentRecoveryDeferredError,
  extractDocumentPages,
  isDocumentRecoveryJobId,
  parseDocumentIngestionJobData,
  processDocumentIngestionJob,
  resolveIsFinalBullMqAttempt,
  sanitizeWorkerQueueError,
  scheduleExpiredDocumentRecovery,
} from '../src/ingestion/index.js';
import {
  EmbeddingProviderError,
  formatDocumentEmbeddingInput,
  formatQueryEmbeddingInput,
  GeminiEmbeddingProvider,
  redactApiKey,
  redactSensitiveText,
  type EmbeddingProvider,
} from '../src/llm/index.js';

/**
 * Generates a tiny valid single-page PDF with an optional text stream using standard PDF 1.4 objects.
 */
function buildSyntheticPdf(text?: string): Buffer {
  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  if (text) {
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const content = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
    objects.push(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    );
    objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
    objects.push(
      `5 0 obj\n<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}endstream\nendobj\n`,
    );
  } else {
    objects.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n');
  }

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'ascii'));
    body += obj;
  }
  const xrefStart = Buffer.byteLength(body, 'ascii');
  body += `xref\n0 ${offsets.length}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

function makeUnitVector(seed = 1): number[] {
  const vec = new Array<number>(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0);
  vec[seed % DOCUMENT_EMBEDDING_DIMENSIONS] = 1;
  return vec;
}

describe('@flowforge/worker - Document Extraction', () => {
  it('extracts text from UTF-8 TXT and Markdown files', async () => {
    const res = await extractDocumentPages(
      Buffer.from('# Title\r\n\r\nParagraph line.   \r\n', 'utf8'),
      'text/markdown',
    );
    expect(res.pageCount).toBeNull();
    expect(res.pages).toHaveLength(1);
    expect(res.pages[0]!.text).toBe('# Title\n\nParagraph line.');
    expect(res.extractedCharacterCount).toBe('# Title\n\nParagraph line.'.length);
  });

  it('rejects invalid UTF-8 and empty text documents', async () => {
    await expect(
      extractDocumentPages(Buffer.from([0xff, 0xfe]), 'text/plain'),
    ).rejects.toMatchObject({ code: 'INVALID_UTF8' });

    await expect(
      extractDocumentPages(Buffer.from('   \n\t ', 'utf8'), 'text/plain'),
    ).rejects.toMatchObject({ code: 'EMPTY_EXTRACTED_TEXT' });
  });

  it('extracts text from a real PDF, rejects blank/scanned PDF with OCR_NOT_SUPPORTED, and enforces page limits', async () => {
    const pdfWithText = buildSyntheticPdf('FlowForge RAG Pipeline Test');
    const extracted = await extractDocumentPages(pdfWithText, 'application/pdf');
    expect(extracted.pageCount).toBe(1);
    expect(extracted.pages[0]!.pageNumber).toBe(1);
    expect(extracted.pages[0]!.text).toContain('FlowForge RAG Pipeline Test');

    const scannedPdf = buildSyntheticPdf(undefined);
    await expect(extractDocumentPages(scannedPdf, 'application/pdf')).rejects.toMatchObject({
      code: 'OCR_NOT_SUPPORTED',
    });

    await expect(
      extractDocumentPages(pdfWithText, 'application/pdf', { maxPdfPages: 0 }),
    ).rejects.toBeInstanceOf(DocumentExtractionError);
  });

  it('rejects corrupt PDFs with INVALID_PDF', async () => {
    await expect(
      extractDocumentPages(Buffer.from('%PDF-1.4\ncorrupt', 'ascii'), 'application/pdf'),
    ).rejects.toMatchObject({ code: 'INVALID_PDF' });
  });

  it('checks PDF page count BEFORE calling extractText and destroys proxy on rejection and success', async () => {
    const destroySpy = vi.fn(async () => undefined);
    const extractSpy = vi.fn(async () => ({ totalPages: 5, text: ['a', 'b', 'c', 'd', 'e'] }));
    unpdfOverrides.getDocumentProxy = async () => ({
      numPages: 5,
      loadingTask: { destroy: destroySpy },
    });
    unpdfOverrides.extractText = extractSpy;

    try {
      await expect(
        extractDocumentPages(Buffer.from('%PDF-1.4', 'ascii'), 'application/pdf', {
          maxPdfPages: 4,
        }),
      ).rejects.toMatchObject({ code: 'PDF_PAGE_LIMIT_EXCEEDED' });

      expect(extractSpy).not.toHaveBeenCalled();
      expect(destroySpy).toHaveBeenCalledTimes(1);

      // Exactly at limit (maxPdfPages = 5) proceeds and still destroys proxy
      const okRes = await extractDocumentPages(
        Buffer.from('%PDF-1.4', 'ascii'),
        'application/pdf',
        { maxPdfPages: 5 },
      );
      expect(okRes.pageCount).toBe(5);
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(destroySpy).toHaveBeenCalledTimes(2);
    } finally {
      delete unpdfOverrides.getDocumentProxy;
      delete unpdfOverrides.extractText;
    }
  });
});

describe('@flowforge/worker - Document Chunking', () => {
  it('produces deterministic IDs, tracks Markdown headings, preserves overlap, and emits no empty chunks', () => {
    const pages = [
      {
        pageNumber: 1,
        text: '# Security Policy\n\nKeys rotate every ninety days.\n\n# Operations\n\nBackups run nightly with pg_dump verification.',
      },
    ];
    const chunksA = chunkDocumentPages(pages, {
      documentId: 'doc-123',
      maxChunkChars: 90,
      overlapChars: 15,
    });
    const chunksB = chunkDocumentPages(pages, {
      documentId: 'doc-123',
      maxChunkChars: 90,
      overlapChars: 15,
    });

    expect(chunksA).toEqual(chunksB);
    expect(chunksA.length).toBeGreaterThanOrEqual(2);
    expect(chunksA.every((c) => c.content.trim().length > 0)).toBe(true);
    expect(chunksA[0]!.heading).toBe('Security Policy');
    expect(chunksA[chunksA.length - 1]!.heading).toBe('Operations');
    expect(chunksA[0]!.id).toBe(computeDeterministicChunkId('doc-123', 0, chunksA[0]!.contentHash));
  });

  it('splits oversized single paragraphs without losing content or exceeding maxChunkChars', () => {
    const longText = Array.from(
      { length: 40 },
      (_, i) => `Sentence number ${i} explains flow.`,
    ).join(' ');
    const chunks = chunkDocumentPages([{ pageNumber: 2, text: longText }], {
      documentId: 'doc-long',
      maxChunkChars: 200,
      overlapChars: 30,
    });

    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.pageNumber === 2 && c.content.length <= 200)).toBe(true);
    expect(chunks[chunks.length - 1]!.content).toContain('Sentence number 39');
  });
});

describe('@flowforge/worker - GeminiEmbeddingProvider', () => {
  it('formats gemini-embedding-2 task prefixes and embeds one chunk per call preserving order', async () => {
    expect(formatQueryEmbeddingInput('  What is retention?  ')).toBe(
      'task: question answering | query: What is retention?',
    );
    expect(formatDocumentEmbeddingInput('Handbook', '90 days')).toBe(
      'title: Handbook | text: 90 days',
    );

    const calls: Array<{
      model: string;
      contents: string;
      outputDimensionality: number;
      retryAttempts: number | undefined;
    }> = [];
    const provider = new GeminiEmbeddingProvider({
      apiKey: 'fake-test-key-123456',
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      clientFactory: () => ({
        models: {
          async embedContent(params) {
            calls.push({
              model: params.model,
              contents: params.contents,
              outputDimensionality: params.config.outputDimensionality,
              retryAttempts: params.config.httpOptions?.retryOptions?.attempts,
            });
            // Delay first chunk longer to verify ordering survives concurrent workers
            const index = params.contents.includes('chunk-0') ? 0 : 1;
            if (index === 0) {
              await new Promise((r) => setTimeout(r, 15));
            }
            return { embeddings: [{ values: makeUnitVector(index) }] };
          },
        },
      }),
    });

    const vectors = await provider.embedDocumentChunks([
      { title: 'Doc', content: 'chunk-0' },
      { title: 'Doc', content: 'chunk-1' },
    ]);

    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.retryAttempts === 1)).toBe(true);
    expect(calls.every((c) => c.model === 'gemini-embedding-2')).toBe(true);
    expect(calls.every((c) => c.outputDimensionality === 768)).toBe(true);
    expect(vectors[0]![0]).toBe(1);
    expect(vectors[1]![1]).toBe(1);

    const queryVec = await provider.embedQuery('retention?');
    expect(queryVec).toHaveLength(768);
    expect(calls[2]!.contents).toBe('task: question answering | query: retention?');
  });

  it('rejects wrong dimensions, non-finite values, all-zero vectors, and multiple embeddings', async () => {
    const makeProvider = (values: unknown) =>
      new GeminiEmbeddingProvider({
        apiKey: 'secret-key-xyz',
        clientFactory: () => ({
          models: {
            async embedContent() {
              return values as { embeddings?: Array<{ values?: number[] }> };
            },
          },
        }),
      });

    await expect(
      makeProvider({ embeddings: [{ values: [1, 2, 3] }] }).embedQuery('q'),
    ).rejects.toMatchObject({
      code: 'EMBEDDING_DIMENSION_MISMATCH',
      retryable: false,
    });
    await expect(
      makeProvider({
        embeddings: [{ values: makeUnitVector(0).map((v, i) => (i === 5 ? NaN : v)) }],
      }).embedQuery('q'),
    ).rejects.toMatchObject({ code: 'EMBEDDING_INVALID_RESPONSE', retryable: false });
    await expect(
      makeProvider({ embeddings: [{ values: new Array(768).fill(0) }] }).embedQuery('q'),
    ).rejects.toMatchObject({ code: 'EMBEDDING_INVALID_RESPONSE', retryable: false });
    await expect(
      makeProvider({
        embeddings: [{ values: makeUnitVector(0) }, { values: makeUnitVector(1) }],
      }).embedQuery('q'),
    ).rejects.toMatchObject({ code: 'EMBEDDING_INVALID_RESPONSE', retryable: false });
  });

  it('classifies HTTP errors, timeout, abort, and redacts API keys', async () => {
    const secret = 'AIzaSyFakeKeyForRedactionTest1234567890';
    const makeErrorProvider = (err: unknown) =>
      new GeminiEmbeddingProvider({
        apiKey: secret,
        clientFactory: () => ({
          models: {
            async embedContent() {
              throw err;
            },
          },
        }),
      });

    await expect(
      makeErrorProvider(Object.assign(new Error(`Denied ${secret}`), { status: 401 })).embedQuery(
        'q',
      ),
    ).rejects.toMatchObject({ code: 'EMBEDDING_AUTH_FAILED', retryable: false });

    await expect(
      makeErrorProvider(Object.assign(new Error('Missing'), { status: 404 })).embedQuery('q'),
    ).rejects.toMatchObject({ code: 'EMBEDDING_MODEL_NOT_FOUND', retryable: false });

    await expect(
      makeErrorProvider(Object.assign(new Error('Limit'), { status: 429 })).embedQuery('q'),
    ).rejects.toMatchObject({ code: 'EMBEDDING_RATE_LIMITED', retryable: true });

    await expect(
      makeErrorProvider(Object.assign(new Error('Down'), { status: 503 })).embedQuery('q'),
    ).rejects.toMatchObject({ code: 'EMBEDDING_PROVIDER_UNAVAILABLE', retryable: true });

    try {
      await makeErrorProvider(
        Object.assign(new Error(`Bad request with key ${secret}`), { status: 400 }),
      ).embedQuery('q');
      expect.fail('Expected EMBEDDING_BAD_REQUEST');
    } catch (err) {
      expect(err).toBeInstanceOf(EmbeddingProviderError);
      expect((err as EmbeddingProviderError).message).not.toContain(secret);
      expect((err as EmbeddingProviderError).message).toContain('[REDACTED_KEY]');
    }

    const slowProvider = new GeminiEmbeddingProvider({
      apiKey: secret,
      clientFactory: () => ({
        models: {
          async embedContent(params) {
            return new Promise((_, reject) => {
              params.config.abortSignal.addEventListener('abort', () =>
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
              );
            });
          },
        },
      }),
    });
    await expect(slowProvider.embedQuery('q', { timeoutMs: 30 })).rejects.toMatchObject({
      code: 'EMBEDDING_TIMEOUT',
      retryable: true,
    });

    const controller = new AbortController();
    controller.abort();
    await expect(slowProvider.embedQuery('q', { signal: controller.signal })).rejects.toMatchObject(
      {
        code: 'EMBEDDING_ABORTED',
        retryable: true,
      },
    );
  });

  it('aborts sibling embedding requests on first fatal error, preserves original error, stops scheduling, and redacts AQ./nested secrets', async () => {
    const aqFake = 'AQ.FakeSyntheticTokenForRedactionTest123456';
    const nestedErr = Object.assign(new Error(`Rejected token`), {
      status: 400,
      cause: new Error(`upstream x-goog-api-key=${aqFake} https://example.test?key=OtherFakeKey99`),
    });
    const cleaned = redactApiKey(nestedErr, aqFake);
    expect(cleaned).not.toContain(aqFake);
    expect(cleaned).not.toContain('OtherFakeKey99');
    expect(cleaned).toContain('[REDACTED_KEY]');

    const badProvider = new GeminiEmbeddingProvider({
      apiKey: aqFake,
      clientFactory: () => ({
        models: {
          async embedContent() {
            throw nestedErr;
          },
        },
      }),
    });
    const caughtBad = await badProvider.embedQuery('q').catch((e: unknown) => e);
    expect(caughtBad).toBeInstanceOf(EmbeddingProviderError);
    expect((caughtBad as EmbeddingProviderError).message).not.toContain(aqFake);
    expect((caughtBad as EmbeddingProviderError).message).not.toContain('OtherFakeKey99');
    expect((caughtBad as EmbeddingProviderError).message).toContain('[REDACTED_KEY]');

    let startedCalls = 0;
    let siblingAborted = false;
    const cancellingProvider = new GeminiEmbeddingProvider({
      apiKey: aqFake,
      clientFactory: () => ({
        models: {
          async embedContent(params) {
            startedCalls += 1;
            const callIdx = startedCalls;
            if (callIdx === 1) {
              await new Promise((r) => setTimeout(r, 15));
              throw Object.assign(new Error('Unauthorized'), { status: 401 });
            }
            return new Promise((_, reject) => {
              params.config.abortSignal.addEventListener('abort', () => {
                siblingAborted = true;
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              });
            });
          },
        },
      }),
    });

    const batchErr = await cancellingProvider
      .embedDocumentChunks(
        Array.from({ length: 6 }, (_, i) => ({ title: 'Doc', content: `chunk-${i}` })),
        { concurrency: 2 },
      )
      .catch((e: unknown) => e);

    expect(batchErr).toBeInstanceOf(EmbeddingProviderError);
    expect((batchErr as EmbeddingProviderError).code).toBe('EMBEDDING_AUTH_FAILED');
    expect(siblingAborted).toBe(true);
    expect(startedCalls).toBe(2);
  });

  it('never leaks synthetic secrets via message, cause, util.inspect, JSON, or logs across all HTTP statuses, timeout, abort, and network errors (R5)', async () => {
    const secret = 'AIzaSySyntheticLeakCheckToken99999999999';
    const aqSecret = 'AQ.SyntheticAuthSecretToken88888888888';
    const bearerSecret = 'Bearer sk-synthetic-bearer-777777';
    const dbUrlSecret = 'postgresql://admin:supersecretpw@db.internal:5432/prod';

    const makeSecretError = (status: number | undefined, name = 'ProviderSdkError') => {
      const deepCause = new Error(
        `nested x-goog-api-key=${aqSecret} ?key=${secret} ${bearerSecret} ${dbUrlSecret}`,
      );
      const err = Object.assign(new Error(`Request failed with ${secret} ${aqSecret}`), {
        name: `${name}_${aqSecret}`,
        ...(status !== undefined ? { status } : {}),
        cause: deepCause,
        headers: { 'x-goog-api-key': secret, authorization: bearerSecret },
        config: { url: `https://generativelanguage.googleapis.com?key=${secret}` },
        body: { error: { message: `raw body ${aqSecret}` } },
      });
      return err;
    };

    const assertClean = (value: unknown, label: string) => {
      const inspected = inspect(value, { depth: 10, showHidden: true });
      const serialized = JSON.stringify(
        value,
        value instanceof Error ? Object.getOwnPropertyNames(value) : undefined,
      );
      for (const hay of [inspected, serialized]) {
        expect(hay, `${label} leaked AIza`).not.toContain(secret);
        expect(hay, `${label} leaked AQ`).not.toContain(aqSecret);
        expect(hay, `${label} leaked Bearer`).not.toContain('sk-synthetic-bearer-777777');
        expect(hay, `${label} leaked DB password`).not.toContain('supersecretpw');
      }
    };

    const statusCases: ReadonlyArray<{
      readonly status: number;
      readonly code: string;
      readonly retryable: boolean;
    }> = [
      { status: 400, code: 'EMBEDDING_BAD_REQUEST', retryable: false },
      { status: 401, code: 'EMBEDDING_AUTH_FAILED', retryable: false },
      { status: 403, code: 'EMBEDDING_AUTH_FAILED', retryable: false },
      { status: 404, code: 'EMBEDDING_MODEL_NOT_FOUND', retryable: false },
      { status: 429, code: 'EMBEDDING_RATE_LIMITED', retryable: true },
      { status: 500, code: 'EMBEDDING_PROVIDER_UNAVAILABLE', retryable: true },
      { status: 503, code: 'EMBEDDING_PROVIDER_UNAVAILABLE', retryable: true },
    ];

    for (const tc of statusCases) {
      const provider = new GeminiEmbeddingProvider({
        apiKey: secret,
        clientFactory: () => ({
          models: {
            async embedContent() {
              throw makeSecretError(tc.status);
            },
          },
        }),
      });
      const caught = (await provider
        .embedQuery('hello')
        .catch((e: unknown) => e)) as EmbeddingProviderError;
      expect(caught).toBeInstanceOf(EmbeddingProviderError);
      expect(caught.code).toBe(tc.code);
      expect(caught.retryable).toBe(tc.retryable);
      expect(caught.httpStatus).toBe(tc.status);
      expect(caught.cause).toBeUndefined();
      assertClean(caught, `HTTP ${tc.status}`);
      assertClean(caught.message, `HTTP ${tc.status} message`);
      expect(redactSensitiveText(caught.message, secret)).not.toContain(secret);
    }

    // Timeout
    const timeoutProvider = new GeminiEmbeddingProvider({
      apiKey: secret,
      clientFactory: () => ({
        models: {
          async embedContent(params) {
            return new Promise((_, reject) => {
              params.config.abortSignal.addEventListener('abort', () =>
                reject(makeSecretError(undefined, 'AbortError')),
              );
            });
          },
        },
      }),
    });
    const timeoutErr = (await timeoutProvider
      .embedQuery('hello', { timeoutMs: 25 })
      .catch((e: unknown) => e)) as EmbeddingProviderError;
    expect(timeoutErr.code).toBe('EMBEDDING_TIMEOUT');
    expect(timeoutErr.retryable).toBe(true);
    expect(timeoutErr.cause).toBeUndefined();
    assertClean(timeoutErr, 'timeout');

    // Cancellation / abort
    const ac = new AbortController();
    ac.abort(makeSecretError(undefined, 'AbortError'));
    const abortErr = (await timeoutProvider
      .embedQuery('hello', { signal: ac.signal })
      .catch((e: unknown) => e)) as EmbeddingProviderError;
    expect(abortErr.code).toBe('EMBEDDING_ABORTED');
    expect(abortErr.retryable).toBe(true);
    expect(abortErr.cause).toBeUndefined();
    assertClean(abortErr, 'abort');

    // Unexpected network error (no HTTP status)
    const netProvider = new GeminiEmbeddingProvider({
      apiKey: secret,
      clientFactory: () => ({
        models: {
          async embedContent() {
            throw makeSecretError(undefined, 'TypeError');
          },
        },
      }),
    });
    const netErr = (await netProvider
      .embedQuery('hello')
      .catch((e: unknown) => e)) as EmbeddingProviderError;
    expect(netErr.code).toBe('EMBEDDING_PROVIDER_UNAVAILABLE');
    expect(netErr.retryable).toBe(true);
    expect(netErr.httpStatus).toBeUndefined();
    expect(netErr.cause).toBeUndefined();
    assertClean(netErr, 'network');

    // Unexpected non-EmbeddingProviderError thrown by an embedding adapter -> sanitized in processor, logs & persisted failure
    const logs: unknown[] = [];
    const persistedMessages: string[] = [];
    const proc = new DocumentIngestionProcessor({
      workerId: 'w-r5',
      documentRepo: {
        claimDocumentForIngestion: vi.fn().mockResolvedValue({
          outcome: 'claimed',
          leaseToken: '11111111-1111-4111-8111-111111111111',
          document: {
            id: 'doc-r5',
            workspaceId: 'ws-1',
            uploadedById: 'usr-1',
            displayName: 'R5',
            originalFilename: 'r5.txt',
            mimeType: 'text/plain' as const,
            fileSizeBytes: 12,
            sha256: 'a'.repeat(64),
            storageKey: '11111111-1111-4111-8111-111111111111.bin',
            status: DocumentStatus.PROCESSING,
            pageCount: null,
            extractedCharacterCount: null,
            chunkCount: 0,
            embeddingModel: null,
            embeddingDimensions: null,
            parserVersion: null,
            failureCode: null,
            failureMessage: null,
            leaseOwner: 'w-r5',
            leaseToken: '11111111-1111-4111-8111-111111111111',
            leaseExpiresAt: new Date(Date.now() + 60_000),
            createdAt: new Date(),
            updatedAt: new Date(),
            completedAt: null,
          },
        }),
        renewDocumentLease: vi.fn().mockResolvedValue(new Date()),
        markDocumentFailed: vi.fn(async (_w, input: { failureMessage: string }) => {
          persistedMessages.push(input.failureMessage);
          return {};
        }),
        releaseDocumentLeaseForRetry: vi.fn(),
        finalizeDocumentReadyWithChunks: vi.fn(),
      } as never,
      storage: {
        put: vi.fn(),
        get: vi.fn().mockResolvedValue(Buffer.from('Secret redaction payload.', 'utf8')),
        delete: vi.fn(),
      },
      embeddingProvider: {
        model: DEFAULT_GEMINI_EMBEDDING_MODEL,
        dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        embedDocumentChunks: vi.fn().mockRejectedValue(makeSecretError(undefined, 'SocketError')),
        embedQuery: vi.fn(),
      },
      logger: {
        info: (_m, meta) => logs.push(meta),
        error: (_m, meta) => logs.push(meta),
      },
    });
    const procErr = await proc.processDocument('doc-r5').catch((e: unknown) => e);
    assertClean(procErr, 'processor unexpected embedding error');
    assertClean(persistedMessages, 'persisted failureMessage');
    assertClean(logs, 'worker logs');
  });
});

describe('@flowforge/worker - Document Ingestion Queue, Relay & Processor', () => {
  it('validates minimal identifier-only queue payloads strictly', () => {
    const data = buildDocumentIngestionJobData({ outboxEventId: 'evt-1', documentId: 'doc-1' });
    expect(parseDocumentIngestionJobData(data)).toEqual({
      schemaVersion: 1,
      outboxEventId: 'evt-1',
      documentId: 'doc-1',
    });
    expect(buildDocumentIngestionBullMqJobId('evt:1')).toBe('doc-evt_1');
    expect(() =>
      parseDocumentIngestionJobData({ schemaVersion: 2, outboxEventId: 'a', documentId: 'b' }),
    ).toThrow();
    expect(() =>
      parseDocumentIngestionJobData({ schemaVersion: 1, outboxEventId: '', documentId: 'b' }),
    ).toThrow();
  });

  it('enqueues to BullMQ before acking outbox and schedules retry when Redis submission fails', async () => {
    const callOrder: string[] = [];
    const outboxRepo = {
      claimDueOutboxEvents: vi.fn().mockResolvedValue({
        claimed: [
          {
            id: 'evt-10',
            aggregateType: DOCUMENT_AGGREGATE_TYPE,
            aggregateId: 'doc-10',
            eventType: DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
            payload: { schemaVersion: 1, documentId: 'doc-10' },
            leaseToken: 'lease-1',
          },
        ],
      }),
      markOutboxDeliverySucceeded: vi.fn(async () => {
        callOrder.push('ack');
      }),
      markOutboxDeliveryFailed: vi.fn(async () => {
        callOrder.push('fail');
      }),
    } as unknown as OutboxDeliveryRepository;

    const queue = {
      add: vi.fn(async () => {
        callOrder.push('enqueue');
      }),
    };

    const relay = new DocumentIngestionOutboxRelay({
      outboxRepo,
      queue,
      leaseOwner: 'worker-relay',
    });
    const okResult = await relay.runOnce();
    expect(okResult).toEqual({ claimedCount: 1, dispatchedCount: 1 });
    expect(callOrder).toEqual(['enqueue', 'ack']);

    // Failure case: queue.add throws -> ack MUST NOT be called, retryable failure recorded
    callOrder.length = 0;
    queue.add.mockRejectedValueOnce(new Error('Redis down'));
    const failResult = await relay.runOnce();
    expect(failResult).toEqual({ claimedCount: 1, dispatchedCount: 0 });
    expect(callOrder).toEqual(['fail']);
    expect(outboxRepo.markOutboxDeliveryFailed).toHaveBeenCalledWith(
      expect.objectContaining({ retryable: true, eventId: 'evt-10' }),
    );
  });

  it('handles permanent failure, retryable provider error, and stale lease loss cleanly in processor', async () => {
    const baseDoc = {
      id: 'doc-1',
      workspaceId: 'ws-1',
      uploadedById: 'usr-1',
      displayName: 'Guide',
      originalFilename: 'guide.txt',
      mimeType: 'text/plain' as const,
      fileSizeBytes: 20,
      sha256: 'a'.repeat(64),
      storageKey: '11111111-1111-1111-1111-111111111111.bin',
      status: DocumentStatus.PROCESSING,
      pageCount: null,
      extractedCharacterCount: null,
      chunkCount: 0,
      embeddingModel: null,
      embeddingDimensions: null,
      parserVersion: null,
      failureCode: null,
      failureMessage: null,
      leaseOwner: 'w1',
      leaseToken: 'tok-1',
      leaseExpiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };

    const storage: DocumentStorage = {
      put: vi.fn(),
      get: vi.fn().mockResolvedValue(Buffer.from('Hello RAG world!', 'utf8')),
      delete: vi.fn(),
    };

    // 1. Missing storage artifact -> permanent failure + UnrecoverableError
    const markDocumentFailed = vi
      .fn()
      .mockResolvedValue({ ...baseDoc, status: DocumentStatus.FAILED });
    const releaseDocumentLeaseForRetry = vi.fn().mockResolvedValue(undefined);
    const repo = {
      claimDocumentForIngestion: vi.fn().mockResolvedValue({
        outcome: 'claimed',
        document: baseDoc,
        leaseToken: 'tok-1',
      }),
      renewDocumentLease: vi.fn().mockResolvedValue(new Date()),
      finalizeDocumentReadyWithChunks: vi.fn(),
      markDocumentFailed,
      releaseDocumentLeaseForRetry,
    };

    const missingStorage: DocumentStorage = {
      put: vi.fn(),
      get: vi.fn().mockRejectedValue(new DocumentStorageError('STORAGE_FILE_NOT_FOUND', 'missing')),
      delete: vi.fn(),
    };

    const procMissing = new DocumentIngestionProcessor({
      workerId: 'w1',
      documentRepo: repo as never,
      storage: missingStorage,
      embeddingProvider: {
        model: DEFAULT_GEMINI_EMBEDDING_MODEL,
        dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        embedDocumentChunks: vi.fn(),
        embedQuery: vi.fn(),
      },
    });
    await expect(procMissing.processDocument('doc-1')).rejects.toBeInstanceOf(UnrecoverableError);
    expect(markDocumentFailed).toHaveBeenCalledWith(
      'w1',
      expect.objectContaining({ failureCode: 'STORAGE_FILE_NOT_FOUND' }),
    );

    // 2. Retryable embedding error -> releases lease for BullMQ retry (NOT UnrecoverableError)
    const retryableProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockRejectedValue(
        new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', '429', {
          retryable: true,
          httpStatus: 429,
        }),
      ),
      embedQuery: vi.fn(),
    };
    const procRetry = new DocumentIngestionProcessor({
      workerId: 'w1',
      documentRepo: repo as never,
      storage,
      embeddingProvider: retryableProvider,
    });
    // Explicit guaranteed retry context (isFinalAttempt: false) releases lease for BullMQ retry
    await expect(
      procRetry.processDocument('doc-1', { isFinalAttempt: false }),
    ).rejects.toBeInstanceOf(EmbeddingProviderError);
    expect(releaseDocumentLeaseForRetry).toHaveBeenCalledWith(
      'w1',
      'doc-1',
      'tok-1',
      'EMBEDDING_RATE_LIMITED',
      '429',
    );

    // Omitting retry options MUST fail safe to isFinalAttempt: true (markDocumentFailed, never strand in PENDING_INGESTION)
    markDocumentFailed.mockClear();
    releaseDocumentLeaseForRetry.mockClear();
    await expect(procRetry.processDocument('doc-1')).rejects.toBeInstanceOf(EmbeddingProviderError);
    expect(markDocumentFailed).toHaveBeenCalledTimes(1);
    expect(releaseDocumentLeaseForRetry).not.toHaveBeenCalled();

    // 3. Stale lease loss on finalize -> UnrecoverableError
    repo.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(
      new DocumentLeaseConflictError('LEASE_CONFLICT', 'lost'),
    );
    const okProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([makeUnitVector(0)]),
      embedQuery: vi.fn(),
    };
    const procStale = new DocumentIngestionProcessor({
      workerId: 'w1',
      documentRepo: repo as never,
      storage,
      embeddingProvider: okProvider,
    });
    await expect(procStale.processDocument('doc-1')).rejects.toBeInstanceOf(UnrecoverableError);

    // 4. Malformed queue payload converts to UnrecoverableError
    await expect(processDocumentIngestionJob({ bad: true }, procStale)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });

  it('derives final BullMQ attempt semantics accurately and transitions retryable failures directly to FAILED on final attempt', async () => {
    expect(resolveIsFinalBullMqAttempt({ attemptsMade: 0, opts: { attempts: 3 } })).toBe(false);
    expect(resolveIsFinalBullMqAttempt({ attemptsMade: 1, opts: { attempts: 3 } })).toBe(false);
    expect(resolveIsFinalBullMqAttempt({ attemptsMade: 2, opts: { attempts: 3 } })).toBe(true);
    expect(resolveIsFinalBullMqAttempt({ attemptsMade: 0, opts: { attempts: 1 } })).toBe(true);
    expect(resolveIsFinalBullMqAttempt({ attemptsMade: 0, opts: {} })).toBe(true);

    const baseDoc = {
      id: 'doc-final',
      workspaceId: 'ws-1',
      uploadedById: 'usr-1',
      displayName: 'Guide',
      originalFilename: 'guide.txt',
      mimeType: 'text/plain' as const,
      fileSizeBytes: 20,
      sha256: 'a'.repeat(64),
      storageKey: '22222222-2222-2222-2222-222222222222.bin',
      status: DocumentStatus.PROCESSING,
      pageCount: null,
      extractedCharacterCount: null,
      chunkCount: 0,
      embeddingModel: null,
      embeddingDimensions: null,
      parserVersion: null,
      failureCode: null,
      failureMessage: null,
      leaseOwner: 'w1',
      leaseToken: 'tok-f',
      leaseExpiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };

    const storage: DocumentStorage = {
      put: vi.fn(),
      get: vi.fn().mockResolvedValue(Buffer.from('Retry exhaustion test text', 'utf8')),
      delete: vi.fn(),
    };
    const markDocumentFailed = vi
      .fn()
      .mockResolvedValue({ ...baseDoc, status: DocumentStatus.FAILED });
    const releaseDocumentLeaseForRetry = vi.fn().mockResolvedValue(undefined);
    const repo = {
      claimDocumentForIngestion: vi.fn().mockResolvedValue({
        outcome: 'claimed',
        document: baseDoc,
        leaseToken: 'tok-f',
      }),
      renewDocumentLease: vi.fn().mockResolvedValue(new Date()),
      finalizeDocumentReadyWithChunks: vi.fn(),
      markDocumentFailed,
      releaseDocumentLeaseForRetry,
    };
    const retryableProvider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockRejectedValue(
        new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', '429 limit', {
          retryable: true,
          httpStatus: 429,
        }),
      ),
      embedQuery: vi.fn(),
    };

    const proc = new DocumentIngestionProcessor({
      workerId: 'w1',
      documentRepo: repo as never,
      storage,
      embeddingProvider: retryableProvider,
    });

    // Final attempt -> markDocumentFailed directly (0 calls to releaseDocumentLeaseForRetry)
    await expect(
      processDocumentIngestionJob(
        { schemaVersion: 1, outboxEventId: 'evt-f', documentId: 'doc-final' },
        proc,
        { isFinalAttempt: true },
      ),
    ).rejects.toBeInstanceOf(EmbeddingProviderError);
    expect(markDocumentFailed).toHaveBeenCalledTimes(1);
    expect(releaseDocumentLeaseForRetry).not.toHaveBeenCalled();

    // Already READY vs already FAILED return distinct skip outcomes
    repo.claimDocumentForIngestion.mockResolvedValueOnce({ outcome: 'skipped_ready' });
    expect(await proc.processDocument('doc-final')).toEqual({
      action: 'skipped',
      reason: 'skipped_ready',
      documentId: 'doc-final',
    });
    repo.claimDocumentForIngestion.mockResolvedValueOnce({ outcome: 'skipped_failed' });
    expect(await proc.processDocument('doc-final')).toEqual({
      action: 'skipped',
      reason: 'skipped_failed',
      documentId: 'doc-final',
    });

    // Corrupt relay payload fails non-retryably without touching queue.add
    const outboxRepo = {
      claimDueOutboxEvents: vi.fn().mockResolvedValue({
        claimed: [
          {
            id: 'evt-corrupt',
            aggregateType: DOCUMENT_AGGREGATE_TYPE,
            aggregateId: 'doc-a',
            eventType: DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
            payload: { schemaVersion: 1, documentId: 'doc-mismatched' },
            leaseToken: 'lease-c',
          },
        ],
      }),
      markOutboxDeliverySucceeded: vi.fn(),
      markOutboxDeliveryFailed: vi.fn().mockResolvedValue(undefined),
    } as unknown as OutboxDeliveryRepository;
    const queue = { add: vi.fn() };
    const relay = new DocumentIngestionOutboxRelay({
      outboxRepo,
      queue,
      leaseOwner: 'worker-relay',
    });
    const res = await relay.runOnce();
    expect(res).toEqual({ claimedCount: 1, dispatchedCount: 0 });
    expect(queue.add).not.toHaveBeenCalled();
    expect(outboxRepo.markOutboxDeliveryFailed).toHaveBeenCalledWith(
      expect.objectContaining({ retryable: false, eventId: 'evt-corrupt' }),
    );
  });

  it('enforces durable multi-cycle recovery, respects DB terminal/active states, and marks RECOVERY_EXHAUSTED (Fix A)', async () => {
    const docId = 'doc-recover-1';
    expect(buildDocumentRecoveryBullMqJobId(docId, 1)).toBe('doc-recover-doc-recover-1');
    expect(buildDocumentRecoveryBullMqJobId(docId, 2)).toBe('doc-recover-doc-recover-1-r2');
    expect(buildDocumentRecoveryBullMqJobId(docId, 3)).toBe('doc-recover-doc-recover-1-r3');
    expect(isDocumentRecoveryJobId('doc-recover-doc-recover-1')).toBe(true);
    expect(isDocumentRecoveryJobId('doc-evt-1')).toBe(false);
    expect(buildDocumentRecoveryJobData(docId, 2)).toEqual({
      schemaVersion: 1,
      outboxEventId: 'recovery-doc-recover-1-r2',
      documentId: docId,
    });

    const baseSummary = {
      id: docId,
      workspaceId: 'ws-1',
      uploadedById: 'usr-1',
      displayName: 'Recovery Doc',
      originalFilename: 'rec.txt',
      mimeType: 'text/plain' as const,
      fileSizeBytes: 24,
      sha256: 'a'.repeat(64),
      status: DocumentStatus.PROCESSING,
      pageCount: null,
      extractedCharacterCount: null,
      chunkCount: 0,
      embeddingModel: null,
      embeddingDimensions: null,
      parserVersion: null,
      failureCode: null,
      failureMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };

    const makeMockRepo = (
      state: {
        status: DocumentStatus;
        isLeaseActive: boolean;
        leaseOwner?: string | null;
        leaseToken?: string | null;
      } | null,
    ) => ({
      getDocumentIngestionState: vi.fn().mockResolvedValue(
        state
          ? {
              status: state.status,
              leaseOwner: state.leaseOwner ?? null,
              leaseToken: state.leaseToken ?? null,
              isLeaseActive: state.isLeaseActive,
              summary: { ...baseSummary, status: state.status },
            }
          : null,
      ),
      markExpiredDocumentRecoveryExhausted: vi.fn().mockResolvedValue({
        outcome: 'marked_failed',
        document: { ...baseSummary, status: DocumentStatus.FAILED },
      }),
    });

    // 1. All cycles absent -> schedules cycle 1
    const jobs = new Map<string, string>();
    const queue = {
      getJob: vi.fn(async (id: string) => {
        const st = jobs.get(id);
        return st ? { getState: async () => st } : undefined;
      }),
      add: vi.fn(async (_n: string, _d: unknown, opts?: { jobId?: string }) => {
        if (opts?.jobId && !jobs.has(opts.jobId)) {
          jobs.set(opts.jobId, 'waiting');
        }
      }),
    };
    const expiredRepo = makeMockRepo({
      status: DocumentStatus.PROCESSING,
      isLeaseActive: false,
      leaseOwner: 'dead-worker',
      leaseToken: '11111111-1111-4111-8111-111111111111',
    });
    const r1 = await scheduleExpiredDocumentRecovery({
      queue,
      documentRepo: expiredRepo,
      documentId: docId,
      workerId: 'w-sweep',
      leaseDurationMs: 20_000,
    });
    expect(r1).toEqual({
      action: 'scheduled',
      documentId: docId,
      jobId: 'doc-recover-doc-recover-1',
      cycle: 1,
    });

    // 2. Active/non-terminal job prevents duplicate scheduling
    for (const activeState of ['waiting', 'active', 'delayed'] as const) {
      jobs.set('doc-recover-doc-recover-1', activeState);
      const dup = await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: expiredRepo,
        documentId: docId,
      });
      expect(dup).toEqual({
        action: 'already_scheduled',
        documentId: docId,
        jobId: 'doc-recover-doc-recover-1',
        cycle: 1,
        state: activeState,
      });
    }

    // 3. Retained completed job with expired PROCESSING MUST advance to cycle 2 (not already_scheduled!)
    jobs.set('doc-recover-doc-recover-1', 'completed');
    const r2 = await scheduleExpiredDocumentRecovery({
      queue,
      documentRepo: expiredRepo,
      documentId: docId,
    });
    expect(r2).toEqual({
      action: 'scheduled',
      documentId: docId,
      jobId: 'doc-recover-doc-recover-1-r2',
      cycle: 2,
    });

    // 4. Retained failed job on cycle 2 with expired PROCESSING advances to cycle 3
    jobs.set('doc-recover-doc-recover-1-r2', 'failed');
    const r3 = await scheduleExpiredDocumentRecovery({
      queue,
      documentRepo: expiredRepo,
      documentId: docId,
    });
    expect(r3).toEqual({
      action: 'scheduled',
      documentId: docId,
      jobId: 'doc-recover-doc-recover-1-r3',
      cycle: 3,
    });

    // 5. All 3 cycles retained terminal -> single atomic markExpiredDocumentRecoveryExhausted bound to observed lease
    jobs.set('doc-recover-doc-recover-1-r3', 'completed');
    const exhausted = await scheduleExpiredDocumentRecovery({
      queue,
      documentRepo: expiredRepo,
      documentId: docId,
    });
    expect(exhausted).toEqual({
      action: 'exhausted_marked_failed',
      documentId: docId,
      cycles: 3,
    });
    expect(expiredRepo.markExpiredDocumentRecoveryExhausted).toHaveBeenCalledWith({
      documentId: docId,
      expectedLeaseOwner: 'dead-worker',
      expectedLeaseToken: '11111111-1111-4111-8111-111111111111',
      failureCode: 'RECOVERY_EXHAUSTED',
      failureMessage: 'Document ingestion exhausted maximum bounded recovery cycles.',
    });

    // 5b. Exhaustion race returning skipped_* propagates explicit skipped_exhaustion_race
    expiredRepo.markExpiredDocumentRecoveryExhausted.mockResolvedValueOnce({
      outcome: 'skipped_not_processing',
      currentStatus: DocumentStatus.PENDING_INGESTION,
    });
    expect(
      await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: expiredRepo,
        documentId: docId,
      }),
    ).toEqual({
      action: 'skipped_exhaustion_race',
      documentId: docId,
      reason: 'skipped_not_processing',
    });

    // 5c. Fix 1 — Full-set cycle selection with missing earlier cycles & retained later cycles
    const gapCases: ReadonlyArray<{
      readonly label: string;
      readonly stateMap: Readonly<Record<number, string>>;
      readonly expected: unknown;
    }> = [
      {
        label: 'missing cycle 1, delayed cycle 2',
        stateMap: { 2: 'delayed' },
        expected: {
          action: 'already_scheduled',
          documentId: docId,
          jobId: 'doc-recover-doc-recover-1-r2',
          cycle: 2,
          state: 'delayed',
        },
      },
      {
        label: 'missing cycle 1, active cycle 3',
        stateMap: { 3: 'active' },
        expected: {
          action: 'already_scheduled',
          documentId: docId,
          jobId: 'doc-recover-doc-recover-1-r3',
          cycle: 3,
          state: 'active',
        },
      },
      {
        label: 'missing cycle 2, waiting cycle 3',
        stateMap: { 1: 'failed', 3: 'waiting' },
        expected: {
          action: 'already_scheduled',
          documentId: docId,
          jobId: 'doc-recover-doc-recover-1-r3',
          cycle: 3,
          state: 'waiting',
        },
      },
      {
        label: 'terminal cycle 1, missing cycle 2, active cycle 3',
        stateMap: { 1: 'completed', 3: 'active' },
        expected: {
          action: 'already_scheduled',
          documentId: docId,
          jobId: 'doc-recover-doc-recover-1-r3',
          cycle: 3,
          state: 'active',
        },
      },
      {
        label:
          'missing cycle 1, terminal cycle 2, missing cycle 3 -> schedules cycle 3 (never restarts cycle 1)',
        stateMap: { 2: 'failed' },
        expected: {
          action: 'scheduled',
          documentId: docId,
          jobId: 'doc-recover-doc-recover-1-r3',
          cycle: 3,
        },
      },
      {
        label:
          'missing earlier cycles with terminal final cycle 3 -> exhausts immediately (never restarts cycle 1)',
        stateMap: { 3: 'completed' },
        expected: {
          action: 'exhausted_marked_failed',
          documentId: docId,
          cycles: 3,
        },
      },
    ];

    for (const tc of gapCases) {
      jobs.clear();
      queue.add.mockClear();
      for (const [cycleStr, jobState] of Object.entries(tc.stateMap)) {
        jobs.set(buildDocumentRecoveryBullMqJobId(docId, Number(cycleStr)), jobState);
      }
      const outcome = await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: expiredRepo,
        documentId: docId,
      });
      expect(outcome, tc.label).toEqual(tc.expected);
      if ((tc.expected as { action: string }).action !== 'scheduled') {
        expect(queue.add, `${tc.label} must not enqueue`).not.toHaveBeenCalled();
      } else {
        expect(queue.add).toHaveBeenCalledTimes(1);
      }
    }

    // 5d. Concurrent schedulers with missing cycle 1 & terminal cycle 2 both target cycle 3
    jobs.clear();
    queue.add.mockClear();
    jobs.set(buildDocumentRecoveryBullMqJobId(docId, 2), 'failed');
    const [conc1, conc2] = await Promise.all([
      scheduleExpiredDocumentRecovery({ queue, documentRepo: expiredRepo, documentId: docId }),
      scheduleExpiredDocumentRecovery({ queue, documentRepo: expiredRepo, documentId: docId }),
    ]);
    expect(conc1).toMatchObject({ action: 'scheduled', cycle: 3 });
    expect(conc2).toMatchObject({ action: 'scheduled', cycle: 3 });
    expect(jobs.has(buildDocumentRecoveryBullMqJobId(docId, 1))).toBe(false);

    // 6. Terminal READY, terminal FAILED, active competing lease, and missing doc never enqueue
    queue.add.mockClear();
    expect(
      await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: makeMockRepo({ status: DocumentStatus.READY, isLeaseActive: false }),
        documentId: docId,
      }),
    ).toEqual({ action: 'skipped_ready', documentId: docId });
    expect(
      await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: makeMockRepo({ status: DocumentStatus.FAILED, isLeaseActive: false }),
        documentId: docId,
      }),
    ).toEqual({ action: 'skipped_failed', documentId: docId });
    expect(
      await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: makeMockRepo({
          status: DocumentStatus.PROCESSING,
          isLeaseActive: true,
          leaseOwner: 'other-worker',
        }),
        documentId: docId,
      }),
    ).toEqual({ action: 'skipped_active_lease', documentId: docId });
    expect(
      await scheduleExpiredDocumentRecovery({
        queue,
        documentRepo: makeMockRepo(null),
        documentId: docId,
      }),
    ).toEqual({ action: 'skipped_not_found', documentId: docId });
    expect(queue.add).not.toHaveBeenCalled();

    // 7. Recovery job hitting active unexpired lease NEVER falsely completes as skipped
    const activeLeaseProc = new DocumentIngestionProcessor({
      workerId: 'w-rec',
      documentRepo: {
        claimDocumentForIngestion: vi.fn().mockResolvedValue({ outcome: 'skipped_active_lease' }),
      } as never,
      storage: null,
      embeddingProvider: null,
    });
    await expect(
      activeLeaseProc.processDocument(docId, { isFinalAttempt: false, retryOnActiveLease: true }),
    ).rejects.toBeInstanceOf(DocumentRecoveryDeferredError);
    await expect(
      activeLeaseProc.processDocument(docId, { isFinalAttempt: true, retryOnActiveLease: true }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('sanitizes DB errors across claim, renew, release, markFailed, finalization, unexpected ORM, malformed payload, and nested causes (Fix C)', async () => {
    const dbSecret = 'postgresql://dbadmin:UltraSecretPgPass987@pg.internal:5432/flowforge_prod';
    const rawKey = 'AIzaSySyntheticDbBoundarySecret6543210';
    const makeNestedDbError = (prefix: string) =>
      Object.assign(new Error(`${prefix} ${dbSecret} ${rawKey}`), {
        cause: new Error(`nested pg driver detail ${dbSecret}`),
        meta: { url: dbSecret },
      });

    const assertZeroSecrets = (val: unknown, label: string) => {
      const inspected = inspect(val, { depth: 10, showHidden: true });
      const serialized = JSON.stringify(
        val,
        val instanceof Error ? Object.getOwnPropertyNames(val) : undefined,
      );
      for (const hay of [inspected, serialized]) {
        expect(hay, `${label} leaked password`).not.toContain('UltraSecretPgPass987');
        expect(hay, `${label} leaked key`).not.toContain(rawKey);
        expect(hay, `${label} leaked internal host`).not.toContain('pg.internal');
      }
      if (val instanceof Error) {
        expect(val.cause, `${label} retained raw cause`).toBeUndefined();
      }
    };

    const tok = '44444444-4444-4444-8444-444444444444';
    const docRecord = {
      id: 'doc-c',
      workspaceId: 'ws-1',
      uploadedById: 'usr-1',
      displayName: 'Sanitize DB',
      originalFilename: 'san.txt',
      mimeType: 'text/plain' as const,
      fileSizeBytes: 20,
      sha256: 'a'.repeat(64),
      storageKey: '55555555-5555-4555-8555-555555555555.bin',
      status: DocumentStatus.PROCESSING,
      pageCount: null,
      extractedCharacterCount: null,
      chunkCount: 0,
      embeddingModel: null,
      embeddingDimensions: null,
      parserVersion: null,
      failureCode: null,
      failureMessage: null,
      leaseOwner: 'w-c',
      leaseToken: tok,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };

    const logs: unknown[] = [];
    const logger = {
      info: (_m: string, meta?: Record<string, unknown>) => logs.push(meta),
      error: (_m: string, meta?: Record<string, unknown>) => logs.push(meta),
    };
    const storage: DocumentStorage = {
      put: vi.fn(),
      get: vi.fn().mockResolvedValue(Buffer.from('DB sanitization check body.', 'utf8')),
      delete: vi.fn(),
    };
    const okEmbed: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([makeUnitVector(0)]),
      embedQuery: vi.fn(),
    };

    // 1. claimDocumentForIngestion failure
    const claimErr = await new DocumentIngestionProcessor({
      workerId: 'w-c',
      documentRepo: {
        claimDocumentForIngestion: vi.fn().mockRejectedValueOnce(makeNestedDbError('claim failed')),
      } as never,
      storage,
      embeddingProvider: okEmbed,
      logger,
    })
      .processDocument('doc-c')
      .catch((e) => e);
    expect(claimErr).toBeInstanceOf(DocumentDatabaseError);
    expect((claimErr as DocumentDatabaseError).code).toBe('CLAIM_DB_ERROR');
    expect((claimErr as DocumentDatabaseError).retryable).toBe(true);
    assertZeroSecrets(claimErr, 'claim');

    // 2. markDocumentFailed failure (e.g. missing storage on permanent failure)
    const markErr = await new DocumentIngestionProcessor({
      workerId: 'w-c',
      documentRepo: {
        claimDocumentForIngestion: vi.fn().mockResolvedValue({
          outcome: 'claimed',
          document: docRecord,
          leaseToken: tok,
        }),
        renewDocumentLease: vi.fn().mockRejectedValue(makeNestedDbError('renew failed')),
        markDocumentFailed: vi.fn().mockRejectedValueOnce(makeNestedDbError('mark failed')),
      } as never,
      storage: null,
      embeddingProvider: okEmbed,
      logger,
    })
      .processDocument('doc-c', { isFinalAttempt: true })
      .catch((e) => e);
    expect(markErr).toBeInstanceOf(DocumentDatabaseError);
    expect((markErr as DocumentDatabaseError).code).toBe('PERSIST_FAILURE_DB_ERROR');
    expect((markErr as DocumentDatabaseError).retryable).toBe(true);
    assertZeroSecrets(markErr, 'markDocumentFailed');

    // 3. releaseDocumentLeaseForRetry failure
    const relErr = await new DocumentIngestionProcessor({
      workerId: 'w-c',
      documentRepo: {
        claimDocumentForIngestion: vi.fn().mockResolvedValue({
          outcome: 'claimed',
          document: docRecord,
          leaseToken: tok,
        }),
        renewDocumentLease: vi.fn().mockResolvedValue(new Date()),
        releaseDocumentLeaseForRetry: vi
          .fn()
          .mockRejectedValueOnce(makeNestedDbError('release failed')),
      } as never,
      storage,
      embeddingProvider: {
        model: DEFAULT_GEMINI_EMBEDDING_MODEL,
        dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        embedDocumentChunks: vi.fn().mockRejectedValue(
          new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', '429', {
            retryable: true,
            httpStatus: 429,
          }),
        ),
        embedQuery: vi.fn(),
      },
      logger,
    })
      .processDocument('doc-c', { isFinalAttempt: false })
      .catch((e) => e);
    expect(relErr).toBeInstanceOf(DocumentDatabaseError);
    expect((relErr as DocumentDatabaseError).code).toBe('PERSIST_FAILURE_DB_ERROR');
    expect((relErr as DocumentDatabaseError).retryable).toBe(true);
    assertZeroSecrets(relErr, 'releaseDocumentLeaseForRetry');

    // 4. Finalization DB failure
    const finErr = await new DocumentIngestionProcessor({
      workerId: 'w-c',
      documentRepo: {
        claimDocumentForIngestion: vi.fn().mockResolvedValue({
          outcome: 'claimed',
          document: docRecord,
          leaseToken: tok,
        }),
        renewDocumentLease: vi.fn().mockResolvedValue(new Date()),
        finalizeDocumentReadyWithChunks: vi
          .fn()
          .mockRejectedValueOnce(makeNestedDbError('finalize failed')),
        getDocumentIngestionState: vi.fn().mockRejectedValueOnce(makeNestedDbError('state failed')),
      } as never,
      storage,
      embeddingProvider: okEmbed,
      logger,
    })
      .processDocument('doc-c', { isFinalAttempt: false })
      .catch((e) => e);
    expect(finErr).toBeInstanceOf(DocumentFinalizationError);
    assertZeroSecrets(finErr, 'finalization');

    // 5. Unexpected ORM error directly through processDocumentIngestionJob boundary
    const ormErr = await processDocumentIngestionJob(
      { schemaVersion: 1, outboxEventId: 'evt-1', documentId: 'doc-c' },
      {
        processDocument: vi.fn().mockRejectedValueOnce(makeNestedDbError('PrismaClientUnknown')),
      },
    ).catch((e) => e);
    expect(ormErr).toBeInstanceOf(DocumentDatabaseError);
    expect((ormErr as DocumentDatabaseError).code).toBe('UNEXPECTED_WORKER_ERROR');
    expect((ormErr as DocumentDatabaseError).retryable).toBe(true);
    assertZeroSecrets(ormErr, 'unexpected ORM');

    // 6. Malformed queue payload carrying secret inside schemaVersion
    const malErr = await processDocumentIngestionJob(
      { schemaVersion: dbSecret, outboxEventId: 'evt-1', documentId: 'doc-c' },
      { processDocument: vi.fn() },
    ).catch((e) => e);
    expect(malErr).toBeInstanceOf(UnrecoverableError);
    expect((malErr as Error).message).toBe('Unsupported document ingestion job schemaVersion.');
    assertZeroSecrets(malErr, 'malformed payload');

    // 7. sanitizeWorkerQueueError preserves UnrecoverableError & DocumentLeaseConflictError cleanly
    const leaseSan = sanitizeWorkerQueueError(
      new DocumentLeaseConflictError('LEASE_CONFLICT', `lost ${dbSecret}`),
    );
    expect(leaseSan).toBeInstanceOf(UnrecoverableError);
    assertZeroSecrets(leaseSan, 'lease conflict');

    assertZeroSecrets(logs, 'worker logs');
  });

  it('handles finalization DB errors, ambiguous commits, lost leases, DB unavailability, validation errors, and active-lease duplicates cleanly (R4)', async () => {
    const tok = '22222222-2222-4222-8222-222222222222';
    const baseDoc = {
      id: 'doc-r4',
      workspaceId: 'ws-1',
      uploadedById: 'usr-1',
      displayName: 'R4 Doc',
      originalFilename: 'r4.txt',
      mimeType: 'text/plain' as const,
      fileSizeBytes: 24,
      sha256: 'a'.repeat(64),
      storageKey: '33333333-3333-4333-8333-333333333333.bin',
      status: DocumentStatus.PROCESSING,
      pageCount: null,
      extractedCharacterCount: null,
      chunkCount: 0,
      embeddingModel: null,
      embeddingDimensions: null,
      parserVersion: null,
      failureCode: null,
      failureMessage: null,
      leaseOwner: 'w-r4',
      leaseToken: tok,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };
    const readySummary = {
      ...baseDoc,
      status: DocumentStatus.READY,
      chunkCount: 1,
      embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
      embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      completedAt: new Date(),
    };
    const storage: DocumentStorage = {
      put: vi.fn(),
      get: vi.fn().mockResolvedValue(Buffer.from('Finalization test body.', 'utf8')),
      delete: vi.fn(),
    };
    const provider: EmbeddingProvider = {
      model: DEFAULT_GEMINI_EMBEDDING_MODEL,
      dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      embedDocumentChunks: vi.fn().mockResolvedValue([makeUnitVector(0)]),
      embedQuery: vi.fn(),
    };

    const makeRepo = () => ({
      claimDocumentForIngestion: vi.fn().mockResolvedValue({
        outcome: 'claimed',
        document: baseDoc,
        leaseToken: tok,
      }),
      renewDocumentLease: vi.fn().mockResolvedValue(new Date()),
      finalizeDocumentReadyWithChunks: vi.fn(),
      getDocumentIngestionState: vi.fn(),
      markDocumentFailed: vi.fn().mockResolvedValue({ ...baseDoc, status: DocumentStatus.FAILED }),
      releaseDocumentLeaseForRetry: vi.fn().mockResolvedValue(undefined),
    });

    // 1. Failed finalization (non-final attempt) -> releases lease, throws sanitized retryable error -> retry succeeds
    const repo1 = makeRepo();
    repo1.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(
      new Error('deadlock postgresql://user:secretpw@db:5432/flowforge_test'),
    );
    repo1.getDocumentIngestionState.mockResolvedValueOnce({
      status: DocumentStatus.PROCESSING,
      leaseOwner: 'w-r4',
      leaseToken: tok,
      isLeaseActive: true,
      summary: baseDoc,
    });
    const proc1 = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo1 as never,
      storage,
      embeddingProvider: provider,
    });
    const err1 = await proc1.processDocument('doc-r4', { isFinalAttempt: false }).catch((e) => e);
    expect(err1).toBeInstanceOf(DocumentFinalizationError);
    expect((err1 as DocumentFinalizationError).retryable).toBe(true);
    expect((err1 as Error).message).not.toContain('secretpw');
    expect(repo1.releaseDocumentLeaseForRetry).toHaveBeenCalledTimes(1);
    expect(repo1.markDocumentFailed).not.toHaveBeenCalled();

    repo1.finalizeDocumentReadyWithChunks.mockResolvedValueOnce(readySummary);
    const retryOk = await proc1.processDocument('doc-r4', { isFinalAttempt: false });
    expect(retryOk).toEqual({ action: 'completed', document: readySummary });

    // 2. Final-attempt finalization failure -> marks FAILED with sanitized message + UnrecoverableError
    const repo2 = makeRepo();
    repo2.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(
      new Error('connection reset postgres://u:pw@host:5432/db'),
    );
    repo2.getDocumentIngestionState.mockResolvedValueOnce({
      status: DocumentStatus.PROCESSING,
      leaseOwner: 'w-r4',
      leaseToken: tok,
      isLeaseActive: true,
      summary: baseDoc,
    });
    const proc2 = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo2 as never,
      storage,
      embeddingProvider: provider,
    });
    await expect(proc2.processDocument('doc-r4', { isFinalAttempt: true })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(repo2.markDocumentFailed).toHaveBeenCalledWith(
      'w-r4',
      expect.objectContaining({
        failureCode: 'FINALIZATION_DB_ERROR',
      }),
    );
    expect(repo2.markDocumentFailed.mock.calls[0]![1].failureMessage).not.toContain('pw@host');

    // 3. Lost lease during finalization (authoritative state shows different owner) -> never overwrites
    const repo3 = makeRepo();
    repo3.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(new Error('network blip'));
    repo3.getDocumentIngestionState.mockResolvedValueOnce({
      status: DocumentStatus.PROCESSING,
      leaseOwner: 'other-worker',
      leaseToken: 'other-tok',
      isLeaseActive: true,
      summary: baseDoc,
    });
    const proc3 = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo3 as never,
      storage,
      embeddingProvider: provider,
    });
    await expect(proc3.processDocument('doc-r4', { isFinalAttempt: false })).rejects.toThrow(
      /DOCUMENT_LEASE_LOST/,
    );
    expect(repo3.releaseDocumentLeaseForRetry).not.toHaveBeenCalled();
    expect(repo3.markDocumentFailed).not.toHaveBeenCalled();

    // 4. Ambiguous transaction outcome (finalize threw, re-read sees READY) -> preserves READY & completes
    const repo4 = makeRepo();
    repo4.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(new Error('socket hang up'));
    repo4.getDocumentIngestionState.mockResolvedValueOnce({
      status: DocumentStatus.READY,
      leaseOwner: null,
      leaseToken: null,
      isLeaseActive: false,
      summary: readySummary,
    });
    const proc4 = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo4 as never,
      storage,
      embeddingProvider: provider,
    });
    expect(await proc4.processDocument('doc-r4', { isFinalAttempt: true })).toEqual({
      action: 'completed',
      document: readySummary,
    });
    expect(repo4.markDocumentFailed).not.toHaveBeenCalled();
    expect(repo4.releaseDocumentLeaseForRetry).not.toHaveBeenCalled();

    // 5a. PostgreSQL unreachable during authoritative re-read -> retryable FINALIZATION_STATE_UNKNOWN
    const repo5a = makeRepo();
    repo5a.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(new Error('ECONNRESET'));
    repo5a.getDocumentIngestionState.mockRejectedValueOnce(new Error('DB down'));
    const proc5a = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo5a as never,
      storage,
      embeddingProvider: provider,
    });
    const err5a = await proc5a.processDocument('doc-r4', { isFinalAttempt: false }).catch((e) => e);
    expect(err5a).toBeInstanceOf(DocumentFinalizationError);
    expect((err5a as DocumentFinalizationError).code).toBe('FINALIZATION_STATE_UNKNOWN');
    expect((err5a as DocumentFinalizationError).retryable).toBe(true);

    // 5b. PostgreSQL unavailable during failure persistence -> retryable FINALIZATION_DB_ERROR
    const repo5b = makeRepo();
    repo5b.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(new Error('tx failed'));
    repo5b.getDocumentIngestionState.mockResolvedValueOnce({
      status: DocumentStatus.PROCESSING,
      leaseOwner: 'w-r4',
      leaseToken: tok,
      isLeaseActive: true,
      summary: baseDoc,
    });
    repo5b.releaseDocumentLeaseForRetry.mockRejectedValueOnce(new Error('DB vanished'));
    const proc5b = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo5b as never,
      storage,
      embeddingProvider: provider,
    });
    const err5b = await proc5b.processDocument('doc-r4', { isFinalAttempt: false }).catch((e) => e);
    expect(err5b).toBeInstanceOf(DocumentFinalizationError);
    expect((err5b as DocumentFinalizationError).code).toBe('FINALIZATION_DB_ERROR');
    expect((err5b as DocumentFinalizationError).retryable).toBe(true);

    // 6. ValidationFailedError during finalization -> markDocumentFailed + UnrecoverableError
    const repo6 = makeRepo();
    repo6.finalizeDocumentReadyWithChunks.mockRejectedValueOnce(
      new ValidationFailedError('Duplicate chunkIndex', []),
    );
    const proc6 = new DocumentIngestionProcessor({
      workerId: 'w-r4',
      documentRepo: repo6 as never,
      storage,
      embeddingProvider: provider,
    });
    await expect(proc6.processDocument('doc-r4', { isFinalAttempt: false })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(repo6.markDocumentFailed).toHaveBeenCalledWith(
      'w-r4',
      expect.objectContaining({ failureCode: 'FINALIZATION_VALIDATION_ERROR' }),
    );

    // 7. Duplicate delivery while another valid worker holds an active lease -> skipped_active_lease
    const repo7 = makeRepo();
    repo7.claimDocumentForIngestion.mockResolvedValueOnce({ outcome: 'skipped_active_lease' });
    const proc7 = new DocumentIngestionProcessor({
      workerId: 'w-dup',
      documentRepo: repo7 as never,
      storage,
      embeddingProvider: provider,
    });
    expect(await proc7.processDocument('doc-r4', { isFinalAttempt: false })).toEqual({
      action: 'skipped',
      reason: 'skipped_active_lease',
      documentId: 'doc-r4',
    });
    expect(repo7.finalizeDocumentReadyWithChunks).not.toHaveBeenCalled();
    expect(repo7.markDocumentFailed).not.toHaveBeenCalled();
  });
});
