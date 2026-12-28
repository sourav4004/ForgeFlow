import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  RAG_MAX_CONTEXT_CHARS_MAX,
  RAG_QUERY_LITERAL_MAX_LENGTH,
  RAG_RESOLVED_PROMPT_MAX_CHARS,
  RagRetrievalResultSchema,
  type RagRetrievalResult,
  type WorkflowGraph,
} from '@flowforge/contracts';
import {
  AccessDeniedError,
  ConflictError,
  ExecutionStatus,
  NodeExecutionStatus,
  Prisma,
  ResourceNotFoundError,
  ValidationFailedError,
  type DocumentRetrievalRepository,
  type ExecutionLifecycleRepository,
  type LlmInvocationRepository,
  type NodeExecutionRepository,
  type PrismaClient,
  type RetrievedDocumentChunk,
} from '@flowforge/database';
import { UnrecoverableError } from 'bullmq';
import { processExecutionQueueJob } from '../src/consumer/execution-job-processor.js';
import {
  EmbeddingProviderError,
  GeminiEmbeddingProvider,
  type EmbeddingProvider,
} from '../src/llm/gemini-embedding-provider.js';
import type { LlmProvider } from '../src/llm/llm-provider-types.js';
import {
  DeterministicWorkflowRunner,
  ExecutionLeaseLostError,
  InvalidNodeInputError,
  MissingDataReferenceError,
  planLinearWorkflow,
  RAG_CONTEXT_SEPARATOR,
  RAG_RETRY_BASE_DELAY_MS,
  RAG_RETRY_MAX_DELAY_MS,
  RAG_TRANSIENT_MAX_ATTEMPTS,
  RagNodeExecutor,
  RagProviderNotConfiguredError,
  RagProviderRequestError,
  RagRetrievalError,
  resolveRagQueryText,
  toSanitizedExecutionFailureInput,
  UnsupportedWorkflowShapeError,
  type NodeExecutionContext,
  type ResolvedNodeInputs,
} from '../src/runtime/index.js';

function makeVector(seed = 1): number[] {
  const vec = new Array<number>(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0);
  vec[0] = seed;
  return vec;
}

function makeChunkRow(overrides: Partial<RetrievedDocumentChunk> = {}): RetrievedDocumentChunk {
  return {
    id: 'chunk-1',
    documentId: 'doc-1',
    documentDisplayName: 'Runbook Alpha',
    originalFilename: 'runbook-alpha.md',
    mimeType: 'text/markdown',
    chunkIndex: 0,
    content: 'Restart the queue relay when lease lag exceeds 60s.',
    pageNumber: 2,
    startOffset: 0,
    endOffset: 51,
    heading: 'Recovery',
    contentHash: 'a'.repeat(64),
    embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
    embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
    distance: 0.25,
    similarity: 0.75,
    ...overrides,
  };
}

function makeNodeContext(overrides: Partial<NodeExecutionContext> = {}): NodeExecutionContext {
  return {
    executionId: 'exec-1',
    workspaceId: 'ws-authoritative',
    workflowId: 'wf-1',
    workflowVersionId: 'wfv-1',
    workerId: 'worker-test',
    nodeId: 'rag-1',
    executionInput: { question: 'How do we recover lag?' },
    ...overrides,
  };
}

function makeResolvedInputs(
  inputOutput: Prisma.JsonValue = { question: 'How do we recover lag?' },
  extra: Record<string, Prisma.JsonValue> = {},
): ResolvedNodeInputs {
  const map = new Map<string, Prisma.JsonValue | null>();
  map.set('input-1', inputOutput);
  for (const [k, v] of Object.entries(extra)) {
    map.set(k, v);
  }
  return { inputNodeId: 'input-1', completedOutputs: map };
}

function makeFakeEmbeddingProvider(
  overrides: Partial<EmbeddingProvider> = {},
): EmbeddingProvider & { embedQuery: ReturnType<typeof vi.fn> } {
  const embedQuery = vi.fn().mockResolvedValue(makeVector(1));
  return {
    model: DEFAULT_GEMINI_EMBEDDING_MODEL,
    dimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
    embedDocumentChunks: vi.fn().mockResolvedValue([]),
    embedQuery,
    ...overrides,
  } as EmbeddingProvider & { embedQuery: ReturnType<typeof vi.fn> };
}

function makeFakeRetrievalRepo(rows: readonly RetrievedDocumentChunk[] = [makeChunkRow()]): Pick<
  DocumentRetrievalRepository,
  'searchSimilarChunks'
> & {
  searchSimilarChunks: ReturnType<typeof vi.fn>;
} {
  return {
    searchSimilarChunks: vi.fn().mockResolvedValue(rows),
  };
}

function makeGroundedGraph(
  ragConfig: {
    readonly documentIds?: string[];
    readonly topK?: number;
    readonly minSimilarity?: number;
    readonly maxContextChars?: number;
  } = {},
): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'question', type: 'string', required: true }] },
      },
      {
        id: 'rag-1',
        type: 'RAG',
        position: { x: 180, y: 0 },
        config: {
          query: {
            type: 'reference',
            reference: { source: 'input', field: 'question', path: [] },
          },
          ...(ragConfig.documentIds !== undefined ? { documentIds: ragConfig.documentIds } : {}),
          ...(ragConfig.topK !== undefined ? { topK: ragConfig.topK } : {}),
          ...(ragConfig.minSimilarity !== undefined
            ? { minSimilarity: ragConfig.minSimilarity }
            : {}),
          ...(ragConfig.maxContextChars !== undefined
            ? { maxContextChars: ragConfig.maxContextChars }
            : {}),
        },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 360, y: 0 },
        config: {
          rules: [
            {
              operation: 'template_string',
              targetKey: 'prompt',
              segments: [
                { type: 'text', text: '<context>\n' },
                {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
                },
                { type: 'text', text: '\n</context>\nQuestion: ' },
                { type: 'reference', reference: { source: 'input', field: 'question', path: [] } },
              ],
            },
          ],
        },
      },
      {
        id: 'llm-1',
        type: 'LLM',
        position: { x: 540, y: 0 },
        config: {
          provider: 'gemini',
          systemInstruction: 'Answer strictly from the provided question and context.',
          prompt: {
            type: 'reference',
            reference: { source: 'node_output', nodeId: 'tx-1', path: ['prompt'] },
          },
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 720, y: 0 },
        config: {
          payloadMapping: {
            answer: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
            },
            retrievedCount: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'rag-1', path: ['retrievedCount'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'rag-1' },
      { id: 'e2', source: 'rag-1', target: 'tx-1' },
      { id: 'e3', source: 'tx-1', target: 'llm-1' },
      { id: 'e4', source: 'llm-1', target: 'output-1' },
    ],
  };
}

describe('Phase 3E-B.2 RAG Worker Runtime (Offline)', () => {
  describe('planLinearWorkflow shape gating', () => {
    it('plans grounded INPUT -> RAG -> TRANSFORM -> LLM -> OUTPUT in topological order', () => {
      const plan = planLinearWorkflow(makeGroundedGraph({ topK: 3 }));
      expect(plan.orderedNodes.map((n) => n.type)).toEqual([
        'INPUT',
        'RAG',
        'TRANSFORM',
        'LLM',
        'OUTPUT',
      ]);
      expect(plan.ragNode?.id).toBe('rag-1');
      expect(plan.ragNode?.config.topK).toBe(3);
    });

    it('rejects INPUT -> RAG -> LLM -> OUTPUT and other non-enabled RAG shapes', () => {
      const fourNode: WorkflowGraph = {
        nodes: [
          {
            id: 'input-1',
            type: 'INPUT',
            position: { x: 0, y: 0 },
            config: { fields: [{ name: 'q', type: 'string', required: true }] },
          },
          {
            id: 'rag-1',
            type: 'RAG',
            position: { x: 200, y: 0 },
            config: {
              query: { type: 'reference', reference: { source: 'input', field: 'q', path: [] } },
            },
          },
          {
            id: 'llm-1',
            type: 'LLM',
            position: { x: 400, y: 0 },
            config: {
              provider: 'gemini',
              prompt: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
              },
            },
          },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 600, y: 0 },
            config: {
              payloadMapping: {
                answer: {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
                },
              },
            },
          },
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'rag-1' },
          { id: 'e2', source: 'rag-1', target: 'llm-1' },
          { id: 'e3', source: 'llm-1', target: 'output-1' },
        ],
      };

      expect(() => planLinearWorkflow(fourNode)).toThrow(UnsupportedWorkflowShapeError);
    });
  });

  describe('resolveRagQueryText', () => {
    it('resolves literal and input/node_output string queries cleanly', () => {
      expect(
        resolveRagQueryText(
          { type: 'literal', value: '  exact authored query  ' },
          makeResolvedInputs(),
        ),
      ).toBe('  exact authored query  ');

      expect(
        resolveRagQueryText(
          { type: 'reference', reference: { source: 'input', field: 'question', path: [] } },
          makeResolvedInputs({ question: 'from input' }),
        ),
      ).toBe('from input');

      expect(
        resolveRagQueryText(
          {
            type: 'reference',
            reference: { source: 'node_output', nodeId: 'prep', path: ['query'] },
          },
          makeResolvedInputs({}, { prep: { query: 'from upstream' } }),
        ),
      ).toBe('from upstream');
    });

    it('rejects missing references, non-strings, blanks, null bytes, and oversized strings', () => {
      expect(() =>
        resolveRagQueryText(
          { type: 'reference', reference: { source: 'input', field: 'missing', path: [] } },
          makeResolvedInputs({}),
        ),
      ).toThrow(MissingDataReferenceError);

      for (const bad of [null, 42, true, ['q'], { q: 1 }, '', '   \n\t  ', 'bad\0query']) {
        expect(() =>
          resolveRagQueryText(
            { type: 'reference', reference: { source: 'input', field: 'q', path: [] } },
            makeResolvedInputs({ q: bad }),
          ),
        ).toThrow(InvalidNodeInputError);
      }

      expect(() =>
        resolveRagQueryText(
          { type: 'reference', reference: { source: 'input', field: 'q', path: [] } },
          makeResolvedInputs({ q: 'x'.repeat(RAG_QUERY_LITERAL_MAX_LENGTH + 1) }),
        ),
      ).toThrow(InvalidNodeInputError);
    });
  });

  describe('RagNodeExecutor behavior and security invariants', () => {
    it('uses authoritative context.workspaceId, applies defaults, sanitizes headers, and strips repo-only fields', async () => {
      const provider = makeFakeEmbeddingProvider();
      const row = makeChunkRow({
        documentDisplayName: 'Runbook\n[Injected] | Pipe\tTitle',
        pageNumber: null,
        chunkIndex: 3,
      });
      const repo = makeFakeRetrievalRepo([row]);
      const executor = new RagNodeExecutor({
        retrievalRepo: repo,
        embeddingProvider: provider,
        embeddingRequestTimeoutMs: 5_000,
      });

      const result = (await executor.execute(
        makeNodeContext({
          workspaceId: 'ws-trusted',
          executionInput: { question: 'How?', workspaceId: 'ws-attacker' },
        }),
        {
          query: {
            type: 'reference',
            reference: { source: 'input', field: 'question', path: [] },
          },
          documentIds: ['doc-1'],
          minSimilarity: 0.3,
        },
        makeResolvedInputs({ question: 'How?', workspaceId: 'ws-attacker' }),
      )) as RagRetrievalResult;

      expect(provider.embedQuery).toHaveBeenCalledWith('How?', { timeoutMs: 5_000 });
      expect(repo.searchSimilarChunks).toHaveBeenCalledWith({
        workspaceId: 'ws-trusted',
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
        queryEmbedding: makeVector(1),
        topK: 5,
        documentIds: ['doc-1'],
        minSimilarity: 0.3,
      });

      const parsed = RagRetrievalResultSchema.parse(result);
      expect(parsed.isEmpty).toBe(false);
      expect(parsed.retrievedCount).toBe(1);
      expect(parsed.truncated).toBe(false);
      expect(parsed.context).toBe(
        `[Source 1 | Runbook Injected Pipe Title | chunk 3]\n${row.content}`,
      );
      expect(parsed.chunks[0]).toEqual({
        chunkId: 'chunk-1',
        documentId: 'doc-1',
        documentDisplayName: row.documentDisplayName,
        originalFilename: row.originalFilename,
        mimeType: row.mimeType,
        chunkIndex: 3,
        content: row.content,
        pageNumber: null,
        startOffset: row.startOffset,
        endOffset: row.endOffset,
        heading: row.heading,
        contentHash: row.contentHash,
        distance: 0.25,
        similarity: 0.75,
      });
      const rawChunkKeys = Object.keys(parsed.chunks[0]!);
      expect(rawChunkKeys).not.toContain('id');
      expect(rawChunkKeys).not.toContain('embeddingModel');
      expect(rawChunkKeys).not.toContain('embeddingDimensions');
      expect(rawChunkKeys).not.toContain('storageKey');
      expect(rawChunkKeys).not.toContain('embedding');
    });

    it('enforces exact maxContextChars including headers and separators and handles budget exhaustion', async () => {
      const provider = makeFakeEmbeddingProvider();
      const r1 = makeChunkRow({
        id: 'c1',
        documentDisplayName: 'DocA',
        pageNumber: 1,
        chunkIndex: 0,
        content: 'A'.repeat(20),
      });
      const r2 = makeChunkRow({
        id: 'c2',
        documentDisplayName: 'DocB',
        pageNumber: 2,
        chunkIndex: 1,
        content: 'B'.repeat(20),
      });
      const block1 = `[Source 1 | DocA | p.1 | chunk 0]\n${r1.content}`;
      const block2 = `[Source 2 | DocB | p.2 | chunk 1]\n${r2.content}`;
      const exactBothLength = block1.length + RAG_CONTEXT_SEPARATOR.length + block2.length;

      const repo = makeFakeRetrievalRepo([r1, r2]);
      const executor = new RagNodeExecutor({ retrievalRepo: repo, embeddingProvider: provider });

      const exactFit = RagRetrievalResultSchema.parse(
        await executor.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' }, maxContextChars: exactBothLength },
          makeResolvedInputs(),
        ),
      );
      expect(exactFit.retrievedCount).toBe(2);
      expect(exactFit.truncated).toBe(false);
      expect(exactFit.context).toBe(`${block1}${RAG_CONTEXT_SEPARATOR}${block2}`);

      const oneShort = RagRetrievalResultSchema.parse(
        await executor.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' }, maxContextChars: exactBothLength - 1 },
          makeResolvedInputs(),
        ),
      );
      expect(oneShort.retrievedCount).toBe(1);
      expect(oneShort.truncated).toBe(true);
      expect(oneShort.context).toBe(block1);

      const largeFirst = makeChunkRow({
        id: 'c-big',
        documentDisplayName: 'DocBig',
        content: 'Z'.repeat(300),
      });
      const exhaustedRepo = makeFakeRetrievalRepo([largeFirst]);
      const exhaustedExecutor = new RagNodeExecutor({
        retrievalRepo: exhaustedRepo,
        embeddingProvider: provider,
      });
      const exhausted = RagRetrievalResultSchema.parse(
        await exhaustedExecutor.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' }, maxContextChars: 200 },
          makeResolvedInputs(),
        ),
      );
      expect(exhausted).toEqual({
        context: '',
        chunks: [],
        retrievedCount: 0,
        isEmpty: true,
        truncated: true,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      });
    });

    it('returns non-error empty result when zero chunks match', async () => {
      const executor = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo([]),
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      const result = RagRetrievalResultSchema.parse(
        await executor.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'unmatched' } },
          makeResolvedInputs(),
        ),
      );
      expect(result).toEqual({
        context: '',
        chunks: [],
        retrievedCount: 0,
        isEmpty: true,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      });
    });

    it('enforces aggregate chunk content limit RAG_MAX_CONTEXT_CHARS_MAX', async () => {
      const bigChunks = Array.from({ length: 20 }, (_, i) =>
        makeChunkRow({
          id: `big-${i}`,
          documentDisplayName: 'D',
          pageNumber: null,
          chunkIndex: i,
          content: 'M'.repeat(1_800),
        }),
      );
      const executor = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(bigChunks),
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      const result = RagRetrievalResultSchema.parse(
        await executor.execute(
          makeNodeContext(),
          {
            query: { type: 'literal', value: 'q' },
            topK: 20,
            maxContextChars: RAG_MAX_CONTEXT_CHARS_MAX,
          },
          makeResolvedInputs(),
        ),
      );
      expect(result.truncated).toBe(true);
      expect(result.context.length).toBeLessThanOrEqual(RAG_MAX_CONTEXT_CHARS_MAX);
      const totalChars = result.chunks.reduce((sum, c) => sum + c.content.length, 0);
      expect(totalChars).toBeLessThanOrEqual(RAG_MAX_CONTEXT_CHARS_MAX);
    });

    it('clamps negligible cosine drift at boundaries and rejects larger drift or inconsistent scores', async () => {
      const provider = makeFakeEmbeddingProvider();
      const clampedRepo = makeFakeRetrievalRepo([
        makeChunkRow({ id: 'c0', distance: -1e-7, similarity: 1 + 1e-7 }),
        makeChunkRow({ id: 'c2', distance: 2 + 1e-7, similarity: -1 - 1e-7 }),
      ]);
      const clampedExec = new RagNodeExecutor({
        retrievalRepo: clampedRepo,
        embeddingProvider: provider,
      });
      const ok = RagRetrievalResultSchema.parse(
        await clampedExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      );
      expect(ok.chunks[0]).toMatchObject({ distance: 0, similarity: 1 });
      expect(ok.chunks[1]).toMatchObject({ distance: 2, similarity: -1 });

      for (const badRow of [
        makeChunkRow({ distance: -1e-5, similarity: 1 + 1e-5 }),
        makeChunkRow({ distance: 2 + 1e-5, similarity: -1 - 1e-5 }),
        makeChunkRow({ distance: Number.NaN, similarity: Number.NaN }),
        makeChunkRow({ distance: 0.2, similarity: 0.5 }),
        makeChunkRow({ embeddingModel: 'other-model' }),
        makeChunkRow({ embeddingDimensions: 1536 }),
      ]) {
        const badExec = new RagNodeExecutor({
          retrievalRepo: makeFakeRetrievalRepo([badRow]),
          embeddingProvider: provider,
        });
        await expect(
          badExec.execute(
            makeNodeContext(),
            { query: { type: 'literal', value: 'q' } },
            makeResolvedInputs(),
          ),
        ).rejects.toThrow(RagRetrievalError);
      }
    });

    it('rejects mismatched embedding metadata even on a later row that would otherwise be truncated', async () => {
      const executor = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo([
          makeChunkRow({ id: 'c1', content: 'A'.repeat(180) }),
          makeChunkRow({ id: 'c2', content: 'B'.repeat(180), embeddingModel: 'foreign-model' }),
        ]),
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      await expect(
        executor.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' }, maxContextChars: 240 },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(RagRetrievalError);
    });

    it('rejects unconfigured embedding provider, invalid workspaceId, and invalid returned vectors', async () => {
      const noProvider = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: null,
      });
      await expect(
        noProvider.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(RagProviderNotConfiguredError);

      await expect(
        noProvider.execute(
          makeNodeContext({ workspaceId: '   ' }),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(InvalidNodeInputError);

      const zeroVecProvider = makeFakeEmbeddingProvider({
        embedQuery: vi.fn().mockResolvedValue(new Array(DOCUMENT_EMBEDDING_DIMENSIONS).fill(0)),
      });
      const zeroExec = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: zeroVecProvider,
      });
      await expect(
        zeroExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(RagProviderRequestError);
    });

    it('redacts secrets, drops raw causes, and preserves retryable observability metadata', async () => {
      const secretKey = 'AIzaSyFakeSecretValue1234567890';
      const rateLimitErr = new EmbeddingProviderError(
        'EMBEDDING_RATE_LIMITED',
        `Rate limited with key ${secretKey}`,
        { retryable: true, httpStatus: 429 },
      );
      const authErr = new EmbeddingProviderError(
        'EMBEDDING_AUTH_FAILED',
        `Unauthorized with key ${secretKey}`,
        { retryable: false, httpStatus: 401 },
      );

      const rateLimitExec = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: makeFakeEmbeddingProvider({
          embedQuery: vi.fn().mockRejectedValue(rateLimitErr),
        }),
        retryBaseDelayMs: 0,
      });
      try {
        await rateLimitExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        );
        expect.fail('Expected RagProviderRequestError');
      } catch (err) {
        expect(err).toBeInstanceOf(RagProviderRequestError);
        const rpe = err as RagProviderRequestError;
        expect(rpe.message).not.toContain(secretKey);
        expect(rpe.message).toContain('[REDACTED_KEY]');
        expect(rpe.cause).toBeUndefined();
        expect(toSanitizedExecutionFailureInput(rpe)).toEqual({
          code: 'RAG_PROVIDER_FAILED',
          message: rpe.message,
          retryable: true,
          details: { providerCode: 'EMBEDDING_RATE_LIMITED', httpStatus: 429 },
        });
      }

      const authExec = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: makeFakeEmbeddingProvider({
          embedQuery: vi.fn().mockRejectedValue(authErr),
        }),
        retryBaseDelayMs: 0,
      });
      try {
        await authExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        );
        expect.fail('Expected RagProviderRequestError');
      } catch (err) {
        expect(toSanitizedExecutionFailureInput(err).retryable).toBe(false);
      }

      const dbErrExec = new RagNodeExecutor({
        retrievalRepo: {
          searchSimilarChunks: vi
            .fn()
            .mockRejectedValue(
              new Error('SELECT secret FROM postgresql://admin:pw@db:5432/flowforge_test'),
            ),
        },
        embeddingProvider: makeFakeEmbeddingProvider(),
        retryBaseDelayMs: 0,
      });
      try {
        await dbErrExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        );
        expect.fail('Expected RagRetrievalError');
      } catch (err) {
        expect(err).toBeInstanceOf(RagRetrievalError);
        const re = err as RagRetrievalError;
        expect(re.message).not.toContain('SELECT');
        expect(re.message).not.toContain('postgresql://');
        expect(re.cause).toBeUndefined();
        // Generic untyped errors fail closed (non-retryable, single attempt).
        expect(toSanitizedExecutionFailureInput(re)).toEqual({
          code: 'RAG_RETRIEVAL_FAILED',
          message: 'Document similarity retrieval failed.',
          retryable: false,
        });
      }

      const transientDbSearch = vi
        .fn()
        .mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError(
            'SELECT secret FROM postgresql://admin:pw@db:5432/flowforge_test',
            { code: 'P1001', clientVersion: '7.9.1' },
          ),
        );
      const transientDbExec = new RagNodeExecutor({
        retrievalRepo: { searchSimilarChunks: transientDbSearch },
        embeddingProvider: makeFakeEmbeddingProvider(),
        retryBaseDelayMs: 0,
      });
      try {
        await transientDbExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        );
        expect.fail('Expected RagRetrievalError');
      } catch (err) {
        expect(err).toBeInstanceOf(RagRetrievalError);
        const re = err as RagRetrievalError;
        expect(re.message).not.toContain('SELECT');
        expect(re.message).not.toContain('postgresql://');
        expect(re.cause).toBeUndefined();
        expect(transientDbSearch).toHaveBeenCalledTimes(RAG_TRANSIENT_MAX_ATTEMPTS);
        expect(toSanitizedExecutionFailureInput(re)).toEqual({
          code: 'RAG_RETRIEVAL_FAILED',
          message: 'Document similarity retrieval failed.',
          retryable: true,
        });
      }

      const validationErrExec = new RagNodeExecutor({
        retrievalRepo: {
          searchSimilarChunks: vi
            .fn()
            .mockRejectedValue(new ValidationFailedError('Bad filter', [])),
        },
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      try {
        await validationErrExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        );
        expect.fail('Expected RagRetrievalError');
      } catch (err) {
        expect(toSanitizedExecutionFailureInput(err)).toEqual({
          code: 'RAG_RETRIEVAL_FAILED',
          message: 'Document retrieval rejected invalid search parameters.',
          retryable: false,
        });
      }
    });

    it('throws ExecutionLeaseLostError when signal aborts before, during, or after embedding/retrieval', async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      const executor = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      await expect(
        executor.execute(
          makeNodeContext({ signal: preAborted.signal }),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(ExecutionLeaseLostError);

      const duringEmbed = new AbortController();
      const embedAbortExec = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: makeFakeEmbeddingProvider({
          embedQuery: vi.fn().mockImplementation(async () => {
            duringEmbed.abort();
            throw new Error('aborted');
          }),
        }),
      });
      await expect(
        embedAbortExec.execute(
          makeNodeContext({ signal: duringEmbed.signal }),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(ExecutionLeaseLostError);

      const duringDb = new AbortController();
      const dbAbortExec = new RagNodeExecutor({
        retrievalRepo: {
          searchSimilarChunks: vi.fn().mockImplementation(async () => {
            duringDb.abort();
            throw new Error('cancelled');
          }),
        },
        embeddingProvider: makeFakeEmbeddingProvider(),
      });
      await expect(
        dbAbortExec.execute(
          makeNodeContext({ signal: duringDb.signal }),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(ExecutionLeaseLostError);
    });
  });

  describe('processExecutionQueueJob classification for RAG errors', () => {
    it.each([
      new RagProviderNotConfiguredError('missing'),
      new RagProviderRequestError('failed', { retryable: true }),
      new RagRetrievalError('retrieval failed', { retryable: true }),
    ])('wraps terminal-persisted %s as UnrecoverableError', async (err) => {
      await expect(
        processExecutionQueueJob(
          {
            schemaVersion: 1,
            executionId: 'exec-1',
            outboxEventId: 'outbox-1',
            eventType: 'execution.requested',
          },
          {
            executionLeaseDurationMs: 30_000,
            runner: { runExecution: vi.fn().mockRejectedValue(err) },
          },
        ),
      ).rejects.toThrow(UnrecoverableError);
    });
  });

  describe('DeterministicWorkflowRunner checkpoint reuse for RAG', () => {
    it('reuses a COMPLETED RAG checkpoint during expired-lease recovery without re-embedding or re-querying', async () => {
      const graph = makeGroundedGraph();
      const ragCheckpointOutput: RagRetrievalResult = {
        context: '[Source 1 | Runbook Alpha | p.2 | chunk 0]\nCached chunk.',
        chunks: [
          {
            chunkId: 'chunk-1',
            documentId: 'doc-1',
            documentDisplayName: 'Runbook Alpha',
            originalFilename: 'runbook-alpha.md',
            mimeType: 'text/markdown',
            chunkIndex: 0,
            content: 'Cached chunk.',
            pageNumber: 2,
            startOffset: 0,
            endOffset: 13,
            heading: null,
            contentHash: 'b'.repeat(64),
            distance: 0.1,
            similarity: 0.9,
          },
        ],
        retrievedCount: 1,
        isEmpty: false,
        truncated: false,
        embeddingModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embeddingDimensions: DOCUMENT_EMBEDDING_DIMENSIONS,
      };

      const embeddingProvider = makeFakeEmbeddingProvider();
      const retrievalRepo = makeFakeRetrievalRepo();
      const llmProvider: LlmProvider = {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        generateText: vi.fn().mockResolvedValue({
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          text: 'Grounded answer',
          interactionId: 'int-1',
        }),
      };

      const baseExec = {
        id: 'exec-1',
        workspaceId: 'ws-1',
        workflowId: 'wf-1',
        workflowVersionId: 'wfv-1',
        status: ExecutionStatus.RUNNING,
        input: { question: 'How do we recover lag?' },
        output: null,
        error: null,
        startedAt: new Date(),
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        triggerType: 'MANUAL',
        idempotencyKey: 'key-1',
        triggeredById: 'user-1',
      };

      const prismaMock = {
        workflowVersion: {
          findFirst: vi.fn().mockResolvedValue({ id: 'wfv-1', definition: graph }),
        },
        nodeExecution: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'ne-input',
              executionId: 'exec-1',
              nodeId: 'input-1',
              nodeType: 'INPUT',
              status: NodeExecutionStatus.COMPLETED,
              attempt: 1,
              startedAt: new Date(),
              completedAt: new Date(),
              createdAt: new Date(),
              updatedAt: new Date(),
              input: null,
              output: { question: 'How do we recover lag?' },
              error: null,
            },
            {
              id: 'ne-rag',
              executionId: 'exec-1',
              nodeId: 'rag-1',
              nodeType: 'RAG',
              status: NodeExecutionStatus.COMPLETED,
              attempt: 1,
              startedAt: new Date(),
              completedAt: new Date(),
              createdAt: new Date(),
              updatedAt: new Date(),
              input: null,
              output: ragCheckpointOutput,
              error: null,
            },
          ]),
        },
      } as unknown as PrismaClient;

      const lifecycleRepo = {
        getExecutionLifecycleState: vi.fn().mockResolvedValue(baseExec),
        reclaimExpiredExecutionLease: vi.fn().mockResolvedValue({
          execution: baseExec,
          leaseToken: 'lease-2',
          event: { id: 'ev-reclaim' },
        }),
        completeExecution: vi.fn().mockImplementation(async (_r, input) => ({
          execution: { ...baseExec, status: ExecutionStatus.COMPLETED, output: input.output },
          event: { id: 'ev-complete' },
        })),
      } as unknown as ExecutionLifecycleRepository;

      const nodeRepo = {
        startNodeAttempt: vi.fn().mockImplementation(async (_r, input) => ({
          nodeExecution: {
            id: `ne-${input.nodeId}`,
            nodeId: input.nodeId,
            status: NodeExecutionStatus.RUNNING,
            attempt: 1,
            output: null,
          },
          event: { id: `ev-start-${input.nodeId}` },
        })),
        completeNodeAttempt: vi.fn().mockImplementation(async (_r, input) => ({
          nodeExecution: {
            id: `ne-${input.nodeId}`,
            nodeId: input.nodeId,
            status: NodeExecutionStatus.COMPLETED,
            attempt: 1,
            output: input.output,
          },
          event: { id: `ev-done-${input.nodeId}` },
        })),
      } as unknown as NodeExecutionRepository;

      const llmInvocationRepo = {
        getInvocationForNode: vi.fn().mockResolvedValue(null),
        beginInvocation: vi.fn().mockResolvedValue({ event: { id: 'ev-llm-begin' } }),
        recordInvocationResponse: vi.fn().mockResolvedValue({ event: { id: 'ev-llm-store' } }),
        completeInvocation: vi.fn().mockResolvedValue({ event: { id: 'ev-llm-done' } }),
      } as unknown as LlmInvocationRepository;

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'worker-recovery',
        lifecycleRepo,
        nodeRepo,
        llmInvocationRepo,
        llmProvider,
        retrievalRepo,
        embeddingProvider,
      });

      const outcome = await runner.runExecution('exec-1', { recoverExpiredLease: true });
      expect(outcome.outcome).toBe('completed');
      expect(embeddingProvider.embedQuery).not.toHaveBeenCalled();
      expect(retrievalRepo.searchSimilarChunks).not.toHaveBeenCalled();
      expect(llmProvider.generateText).toHaveBeenCalledTimes(1);
      const llmArgs = (llmProvider.generateText as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(llmArgs.prompt).toContain('Cached chunk.');
      expect(llmArgs.prompt).toContain('Question: How do we recover lag?');
      expect(llmArgs.systemInstruction).not.toContain('Cached chunk.');
      if (outcome.outcome === 'completed') {
        expect(outcome.output).toEqual({ answer: 'Grounded answer', retrievedCount: 1 });
      }
    });
  });

  describe('Phase 3E-B.2.1 bounded transient retries and resolved prompt budget', () => {
    it('retries transient embedding and DB failures separately with bounded equal-jitter backoff', async () => {
      const recordedDelays: number[] = [];
      const sleepFn = vi.fn(async (ms: number) => {
        recordedDelays.push(ms);
      });
      const embedQuery = vi
        .fn()
        .mockRejectedValueOnce(
          new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', '429', {
            retryable: true,
            httpStatus: 429,
          }),
        )
        .mockResolvedValueOnce(makeVector(1));
      const searchSimilarChunks = vi
        .fn()
        .mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError('Raw query failed', {
            code: 'P2010',
            clientVersion: '7.9.1',
            meta: { driverAdapterError: { cause: { originalCode: '57P01' } } },
          }),
        )
        .mockResolvedValueOnce([makeChunkRow()]);

      const executor = new RagNodeExecutor({
        retrievalRepo: { searchSimilarChunks },
        embeddingProvider: makeFakeEmbeddingProvider({ embedQuery }),
        maxTransientAttempts: RAG_TRANSIENT_MAX_ATTEMPTS,
        retryBaseDelayMs: RAG_RETRY_BASE_DELAY_MS,
        retryMaxDelayMs: RAG_RETRY_MAX_DELAY_MS,
        sleepFn,
        randomFn: () => 1,
      });

      const out = RagRetrievalResultSchema.parse(
        await executor.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      );
      expect(out.retrievedCount).toBe(1);
      expect(embedQuery).toHaveBeenCalledTimes(2);
      expect(searchSimilarChunks).toHaveBeenCalledTimes(2);
      expect(recordedDelays).toEqual([RAG_RETRY_BASE_DELAY_MS, RAG_RETRY_BASE_DELAY_MS]);

      // Exhaustion stops strictly at RAG_TRANSIENT_MAX_ATTEMPTS (3) with exponential cap.
      const exhaustDelays: number[] = [];
      const alwaysFailEmbed = vi.fn().mockRejectedValue(
        new EmbeddingProviderError('EMBEDDING_PROVIDER_UNAVAILABLE', '503', {
          retryable: true,
          httpStatus: 503,
        }),
      );
      const exhaustExec = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: makeFakeEmbeddingProvider({ embedQuery: alwaysFailEmbed }),
        sleepFn: async (ms) => {
          exhaustDelays.push(ms);
        },
        randomFn: () => 0.5,
      });
      await expect(
        exhaustExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(RagProviderRequestError);
      expect(alwaysFailEmbed).toHaveBeenCalledTimes(RAG_TRANSIENT_MAX_ATTEMPTS);
      expect(exhaustDelays).toEqual([150, 300]);
    });

    it('never retries permanent auth/validation/aborted failures and cancels retry backoff on signal abort', async () => {
      for (const nonRetryableCode of [
        'EMBEDDING_AUTH_FAILED',
        'EMBEDDING_MODEL_NOT_FOUND',
        'EMBEDDING_BAD_REQUEST',
        'EMBEDDING_ABORTED',
      ] as const) {
        const embedQuery = vi.fn().mockRejectedValue(
          new EmbeddingProviderError(nonRetryableCode, 'permanent', {
            retryable: nonRetryableCode === 'EMBEDDING_ABORTED',
          }),
        );
        const exec = new RagNodeExecutor({
          retrievalRepo: makeFakeRetrievalRepo(),
          embeddingProvider: makeFakeEmbeddingProvider({ embedQuery }),
          retryBaseDelayMs: 0,
        });
        await expect(
          exec.execute(
            makeNodeContext(),
            { query: { type: 'literal', value: 'q' } },
            makeResolvedInputs(),
          ),
        ).rejects.toThrow(RagProviderRequestError);
        expect(embedQuery).toHaveBeenCalledTimes(1);
      }

      const validationRepo = {
        searchSimilarChunks: vi.fn().mockRejectedValue(new ValidationFailedError('bad filter', [])),
      };
      const valExec = new RagNodeExecutor({
        retrievalRepo: validationRepo,
        embeddingProvider: makeFakeEmbeddingProvider(),
        retryBaseDelayMs: 0,
      });
      await expect(
        valExec.execute(
          makeNodeContext(),
          { query: { type: 'literal', value: 'q' } },
          makeResolvedInputs(),
        ),
      ).rejects.toThrow(RagRetrievalError);
      expect(validationRepo.searchSimilarChunks).toHaveBeenCalledTimes(1);

      // Phase 3E-B.2.2: Unknown/untyped embedding errors, untyped unavailable errors, and
      // permanent DB/programming errors must fail closed on attempt 1 (no retries).
      const nonRetryableEmbedErrors: unknown[] = [
        new EmbeddingProviderError('EMBEDDING_PROVIDER_UNAVAILABLE', 'unknown', {
          retryable: true,
        }),
        new EmbeddingProviderError('EMBEDDING_DIMENSION_MISMATCH', 'dim', { retryable: false }),
        new EmbeddingProviderError('EMBEDDING_INVALID_RESPONSE', 'bad json', { retryable: false }),
        new TypeError('Cannot read properties of undefined'),
        new Error('Unclassified provider boom'),
      ];
      for (const badEmbedErr of nonRetryableEmbedErrors) {
        const embedQuery = vi.fn().mockRejectedValue(badEmbedErr);
        const exec = new RagNodeExecutor({
          retrievalRepo: makeFakeRetrievalRepo(),
          embeddingProvider: makeFakeEmbeddingProvider({ embedQuery }),
          retryBaseDelayMs: 0,
        });
        await expect(
          exec.execute(
            makeNodeContext(),
            { query: { type: 'literal', value: 'q' } },
            makeResolvedInputs(),
          ),
        ).rejects.toThrow(RagProviderRequestError);
        expect(embedQuery).toHaveBeenCalledTimes(1);
      }

      // Transient embedding errors with explicit evidence retry exactly 3 times.
      const transientEmbedErrors: EmbeddingProviderError[] = [
        new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', '429', {
          retryable: true,
          httpStatus: 429,
        }),
        new EmbeddingProviderError('EMBEDDING_TIMEOUT', 'timeout', { retryable: true }),
        new EmbeddingProviderError('EMBEDDING_PROVIDER_UNAVAILABLE', '503', {
          retryable: true,
          httpStatus: 503,
        }),
        new EmbeddingProviderError('EMBEDDING_PROVIDER_UNAVAILABLE', 'reset', {
          retryable: true,
          transientNetwork: true,
        }),
      ];
      for (const transientErr of transientEmbedErrors) {
        const embedQuery = vi.fn().mockRejectedValue(transientErr);
        const exec = new RagNodeExecutor({
          retrievalRepo: makeFakeRetrievalRepo(),
          embeddingProvider: makeFakeEmbeddingProvider({ embedQuery }),
          retryBaseDelayMs: 0,
        });
        await expect(
          exec.execute(
            makeNodeContext(),
            { query: { type: 'literal', value: 'q' } },
            makeResolvedInputs(),
          ),
        ).rejects.toThrow(RagProviderRequestError);
        expect(embedQuery).toHaveBeenCalledTimes(RAG_TRANSIENT_MAX_ATTEMPTS);
      }

      // GeminiEmbeddingProvider marks real socket resets transientNetwork=true and plain TypeError false.
      const socketResetProvider = new GeminiEmbeddingProvider({
        apiKey: 'fake-key-123456',
        clientFactory: () => ({
          models: {
            embedContent: vi.fn().mockRejectedValue(
              Object.assign(new TypeError('fetch failed'), {
                cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
              }),
            ),
          },
        }),
      });
      const socketResetErr = (await socketResetProvider
        .embedQuery('q')
        .catch((e: unknown) => e)) as EmbeddingProviderError;
      expect(socketResetErr.transientNetwork).toBe(true);
      expect(socketResetErr.retryable).toBe(true);

      const plainTypeErrProvider = new GeminiEmbeddingProvider({
        apiKey: 'fake-key-123456',
        clientFactory: () => ({
          models: {
            embedContent: vi.fn().mockRejectedValue(new TypeError('Cannot read x of undefined')),
          },
        }),
      });
      const plainTypeErr = (await plainTypeErrProvider
        .embedQuery('q')
        .catch((e: unknown) => e)) as EmbeddingProviderError;
      expect(plainTypeErr.transientNetwork).toBe(false);
      expect(plainTypeErr.retryable).toBe(true); // Preserves document-ingestion retry behavior.

      // Non-retryable DB errors fail closed on attempt 1.
      const nonRetryableDbErrors: unknown[] = [
        new AccessDeniedError('denied'),
        new ResourceNotFoundError('missing'),
        new ConflictError('conflict'),
        new Prisma.PrismaClientKnownRequestError('auth', { code: 'P1000', clientVersion: '7.9.1' }),
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: '7.9.1',
        }),
        new Prisma.PrismaClientKnownRequestError('syntax', {
          code: 'P2010',
          clientVersion: '7.9.1',
          meta: { code: '42601' },
        }),
        new Prisma.PrismaClientKnownRequestError('invalid input', {
          code: 'P2010',
          clientVersion: '7.9.1',
          meta: { code: '22P02' },
        }),
        new Prisma.PrismaClientKnownRequestError('no code', {
          code: 'P2010',
          clientVersion: '7.9.1',
        }),
        new TypeError('bug'),
        new Error('unclassified db error'),
      ];
      for (const dbErr of nonRetryableDbErrors) {
        const repo = { searchSimilarChunks: vi.fn().mockRejectedValue(dbErr) };
        const exec = new RagNodeExecutor({
          retrievalRepo: repo,
          embeddingProvider: makeFakeEmbeddingProvider(),
          retryBaseDelayMs: 0,
        });
        await expect(
          exec.execute(
            makeNodeContext(),
            { query: { type: 'literal', value: 'q' } },
            makeResolvedInputs(),
          ),
        ).rejects.toThrow(RagRetrievalError);
        expect(repo.searchSimilarChunks).toHaveBeenCalledTimes(1);
      }

      // Established transient DB error codes retry exactly 3 times.
      const transientDbErrors: unknown[] = [
        new Prisma.PrismaClientKnownRequestError('unreachable', {
          code: 'P1001',
          clientVersion: '7.9.1',
        }),
        new Prisma.PrismaClientKnownRequestError('pool timeout', {
          code: 'P2024',
          clientVersion: '7.9.1',
        }),
        new Prisma.PrismaClientKnownRequestError('deadlock', {
          code: 'P2034',
          clientVersion: '7.9.1',
        }),
        new Prisma.PrismaClientKnownRequestError('conn dropped', {
          code: 'P2010',
          clientVersion: '7.9.1',
          meta: { driverAdapterError: { cause: { originalCode: '08006' } } },
        }),
        Object.assign(new Error('serialization'), { code: '40001' }),
        Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
      ];
      for (const dbErr of transientDbErrors) {
        const repo = { searchSimilarChunks: vi.fn().mockRejectedValue(dbErr) };
        const exec = new RagNodeExecutor({
          retrievalRepo: repo,
          embeddingProvider: makeFakeEmbeddingProvider(),
          retryBaseDelayMs: 0,
        });
        await expect(
          exec.execute(
            makeNodeContext(),
            { query: { type: 'literal', value: 'q' } },
            makeResolvedInputs(),
          ),
        ).rejects.toThrow(RagRetrievalError);
        expect(repo.searchSimilarChunks).toHaveBeenCalledTimes(RAG_TRANSIENT_MAX_ATTEMPTS);
      }

      const controller = new AbortController();
      const abortEmbed = vi.fn().mockRejectedValue(
        new EmbeddingProviderError('EMBEDDING_RATE_LIMITED', '429', {
          retryable: true,
          httpStatus: 429,
        }),
      );
      const abortExec = new RagNodeExecutor({
        retrievalRepo: makeFakeRetrievalRepo(),
        embeddingProvider: makeFakeEmbeddingProvider({ embedQuery: abortEmbed }),
        retryBaseDelayMs: 5_000,
      });
      const promise = abortExec.execute(
        makeNodeContext({ signal: controller.signal }),
        { query: { type: 'literal', value: 'q' } },
        makeResolvedInputs(),
      );
      setTimeout(() => controller.abort(), 15);
      await expect(promise).rejects.toThrow(ExecutionLeaseLostError);
      expect(abortEmbed).toHaveBeenCalledTimes(1);
    });

    it('enforces RAG_RESOLVED_PROMPT_MAX_CHARS at exact boundary for grounded RAG while leaving non-RAG workflows untouched', async () => {
      const makeRunnerHarness = (
        graph: WorkflowGraph,
        inputQuestion: string,
        ragContextText?: string,
      ) => {
        const generateText = vi.fn().mockResolvedValue({
          provider: 'gemini',
          model: 'gemini-test',
          text: 'ok',
          interactionId: 'int-1',
        });
        const beginInvocation = vi.fn().mockResolvedValue({ event: { id: 'ev-b' } });
        const baseExec = {
          id: 'exec-prompt-budget',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'wfv-1',
          status: ExecutionStatus.PENDING,
          input: { question: inputQuestion },
          output: null,
          error: null,
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          triggerType: 'MANUAL',
        };
        const runner = new DeterministicWorkflowRunner({
          prisma: {
            workflowVersion: {
              findFirst: vi.fn().mockResolvedValue({ id: 'wfv-1', definition: graph }),
            },
          } as unknown as PrismaClient,
          workerId: 'budget-worker',
          lifecycleRepo: {
            getExecutionLifecycleState: vi.fn().mockResolvedValue(baseExec),
            startExecution: vi.fn().mockResolvedValue({
              execution: { ...baseExec, status: ExecutionStatus.RUNNING },
              leaseToken: 'lease-1',
              event: { id: 'ev-s' },
            }),
            completeExecution: vi.fn().mockImplementation(async (_r, input) => ({
              execution: { ...baseExec, status: ExecutionStatus.COMPLETED, output: input.output },
              event: { id: 'ev-c' },
            })),
            failExecution: vi.fn().mockResolvedValue({
              execution: { ...baseExec, status: ExecutionStatus.FAILED },
              event: { id: 'ev-f' },
            }),
          } as unknown as ExecutionLifecycleRepository,
          nodeRepo: {
            startNodeAttempt: vi.fn().mockImplementation(async (_r, input) => ({
              nodeExecution: {
                id: `ne-${input.nodeId}`,
                nodeId: input.nodeId,
                status: NodeExecutionStatus.RUNNING,
                attempt: 1,
                output: null,
              },
              event: { id: `ev-st-${input.nodeId}` },
            })),
            completeNodeAttempt: vi.fn().mockImplementation(async (_r, input) => ({
              nodeExecution: {
                id: `ne-${input.nodeId}`,
                nodeId: input.nodeId,
                status: NodeExecutionStatus.COMPLETED,
                attempt: 1,
                output: input.output,
              },
              event: { id: `ev-ok-${input.nodeId}` },
            })),
            failNodeAttempt: vi.fn().mockResolvedValue({
              nodeExecution: { status: NodeExecutionStatus.FAILED },
              event: { id: 'ev-nf' },
            }),
          } as unknown as NodeExecutionRepository,
          llmInvocationRepo: {
            getInvocationForNode: vi.fn().mockResolvedValue(null),
            beginInvocation,
            recordInvocationResponse: vi.fn().mockResolvedValue({ event: { id: 'ev-r' } }),
            completeInvocation: vi.fn().mockResolvedValue({ event: { id: 'ev-d' } }),
          } as unknown as LlmInvocationRepository,
          llmProvider: {
            provider: 'gemini',
            model: 'gemini-test',
            generateText,
          },
          embeddingProvider: makeFakeEmbeddingProvider(),
          retrievalRepo: makeFakeRetrievalRepo(
            ragContextText !== undefined ? [makeChunkRow({ content: ragContextText })] : [],
          ),
        });
        return { runner, generateText, beginInvocation };
      };

      // Amplify prompt via repeated reference segments in template_string:
      // 4 * 9_990 = 39_960 + 40 prefix = 40_000 (exact pass) vs 40_001 (rejected before LLM invocation).
      const makeAmplifiedRagGraph = (prefixLen: number, copies: number): WorkflowGraph => ({
        nodes: [
          {
            id: 'input-1',
            type: 'INPUT',
            position: { x: 0, y: 0 },
            config: { fields: [{ name: 'question', type: 'string', required: true }] },
          },
          {
            id: 'rag-1',
            type: 'RAG',
            position: { x: 180, y: 0 },
            config: {
              query: {
                type: 'reference',
                reference: { source: 'input', field: 'question', path: [] },
              },
              maxContextChars: RAG_MAX_CONTEXT_CHARS_MAX,
            },
          },
          {
            id: 'tx-1',
            type: 'TRANSFORM',
            position: { x: 360, y: 0 },
            config: {
              rules: [
                {
                  operation: 'template_string',
                  targetKey: 'prompt',
                  segments: [
                    { type: 'text', text: 'P'.repeat(prefixLen) },
                    {
                      type: 'reference',
                      reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
                    },
                    ...Array.from({ length: copies }, () => ({
                      type: 'reference' as const,
                      reference: {
                        source: 'input' as const,
                        field: 'question',
                        path: [] as string[],
                      },
                    })),
                  ],
                },
              ],
            },
          },
          {
            id: 'llm-1',
            type: 'LLM',
            position: { x: 540, y: 0 },
            config: {
              provider: 'gemini',
              prompt: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: ['prompt'] },
              },
            },
          },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 720, y: 0 },
            config: {
              payloadMapping: {
                answer: {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
                },
              },
            },
          },
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'rag-1' },
          { id: 'e2', source: 'rag-1', target: 'tx-1' },
          { id: 'e3', source: 'tx-1', target: 'llm-1' },
          { id: 'e4', source: 'llm-1', target: 'output-1' },
        ],
      });

      const q1000 = 'Q'.repeat(1_000);
      const header = '[Source 1 | Runbook Alpha | p.2 | chunk 0]\n';
      const chunkBody = 'C'.repeat(1_000 - header.length); // block length === 1_000
      const exactPrefix = RAG_RESOLVED_PROMPT_MAX_CHARS - 1_000 - 38 * 1_000; // 1_000

      const exactHarness = makeRunnerHarness(
        makeAmplifiedRagGraph(exactPrefix, 38),
        q1000,
        chunkBody,
      );
      const exactRes = await exactHarness.runner.runExecution('exec-prompt-budget');
      expect(exactRes.outcome).toBe('completed');
      expect(exactHarness.beginInvocation).toHaveBeenCalledTimes(1);
      expect(exactHarness.generateText).toHaveBeenCalledTimes(1);

      const overHarness = makeRunnerHarness(
        makeAmplifiedRagGraph(exactPrefix + 1, 38),
        q1000,
        chunkBody,
      );
      await expect(overHarness.runner.runExecution('exec-prompt-budget')).rejects.toThrow(
        InvalidNodeInputError,
      );
      expect(overHarness.beginInvocation).not.toHaveBeenCalled();
      expect(overHarness.generateText).not.toHaveBeenCalled();

      // Non-RAG workflow exceeding 40,000 chars remains allowed (unchanged behavior).
      const nonRagGraph: WorkflowGraph = {
        nodes: [
          {
            id: 'input-1',
            type: 'INPUT',
            position: { x: 0, y: 0 },
            config: { fields: [{ name: 'question', type: 'string', required: true }] },
          },
          {
            id: 'tx-1',
            type: 'TRANSFORM',
            position: { x: 200, y: 0 },
            config: {
              rules: [
                {
                  operation: 'template_string',
                  targetKey: 'prompt',
                  segments: Array.from({ length: 41 }, () => ({
                    type: 'reference' as const,
                    reference: {
                      source: 'input' as const,
                      field: 'question',
                      path: [] as string[],
                    },
                  })),
                },
              ],
            },
          },
          {
            id: 'llm-1',
            type: 'LLM',
            position: { x: 400, y: 0 },
            config: {
              provider: 'gemini',
              prompt: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: ['prompt'] },
              },
            },
          },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 600, y: 0 },
            config: {
              payloadMapping: {
                answer: {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
                },
              },
            },
          },
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'tx-1' },
          { id: 'e2', source: 'tx-1', target: 'llm-1' },
          { id: 'e3', source: 'llm-1', target: 'output-1' },
        ],
      };
      const nonRagHarness = makeRunnerHarness(nonRagGraph, 'N'.repeat(1_000));
      const nonRagRes = await nonRagHarness.runner.runExecution('exec-prompt-budget');
      expect(nonRagRes.outcome).toBe('completed');
      expect(nonRagHarness.generateText).toHaveBeenCalledTimes(1);
    });
  });
});
