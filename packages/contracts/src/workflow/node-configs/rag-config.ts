import { z } from 'zod';
import { EntityIdSchema } from '../../api/api-pagination-contracts.js';
import {
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_RETRIEVAL_TOP_K,
  DOCUMENT_DISPLAY_NAME_MAX_LENGTH,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  DOCUMENT_FILENAME_MAX_LENGTH,
  DocumentMimeTypeSchema,
  MAX_RETRIEVAL_TOP_K,
  MIN_RETRIEVAL_TOP_K,
  RETRIEVAL_MIN_SIMILARITY_MAX,
  RETRIEVAL_MIN_SIMILARITY_MIN,
} from '../../document/document-contracts.js';
import { ReferenceBindingSchema } from '../primitives/value-binding.js';

export const RAG_QUERY_LITERAL_MAX_LENGTH = DEFAULT_CHUNK_MAX_CHARS;
export const RAG_MAX_DOCUMENT_IDS = MAX_RETRIEVAL_TOP_K;
export const RAG_MAX_CONTEXT_CHARS_MIN = 200;
export const RAG_MAX_CONTEXT_CHARS_MAX = 32_000;
export const RAG_DEFAULT_MAX_CONTEXT_CHARS = 8_000;
/**
 * Maximum resolved prompt length (UTF-16 characters) passed to the downstream LLM in grounded
 * RAG workflows: accommodates max query (2,000) + max retrieved context (32,000) + max static
 * template text/delimiters (5,000) + 1,000 characters of overhead while blocking template
 * segment amplification before creating an LLM invocation or calling the provider.
 */
export const RAG_RESOLVED_PROMPT_MAX_CHARS = 40_000;
export const RAG_MAX_SOURCE_HEADING_LENGTH = 500;
export const RAG_MAX_CONTENT_HASH_LENGTH = 128;
export const RAG_EMBEDDING_MODEL_MAX_LENGTH = 100;
export const RAG_DEFAULT_EMPTY_CONTEXT = '' as const;
/**
 * Maximum permitted absolute drift between `similarity` and `1 - distance`.
 * Accommodates IEEE 754 double-precision cosine math and 6-decimal rounding while
 * rejecting materially inconsistent score pairs.
 */
export const RAG_COSINE_SCORE_TOLERANCE = 1e-6;

export const RAG_DEFAULT_TOP_K = DEFAULT_RETRIEVAL_TOP_K;

/**
 * Literal query binding strictly requiring a non-empty, non-whitespace-only string
 * without null bytes. Preserves exact authored query text up to `RAG_QUERY_LITERAL_MAX_LENGTH`.
 */
export const RagQueryLiteralBindingSchema = z
  .object({
    type: z.literal('literal'),
    value: z
      .string()
      .min(1, 'RAG query literal must not be empty')
      .max(
        RAG_QUERY_LITERAL_MAX_LENGTH,
        `RAG query literal must not exceed ${RAG_QUERY_LITERAL_MAX_LENGTH} characters`,
      )
      .refine((val) => val.trim().length > 0 && !val.includes('\0'), {
        message: 'RAG query literal must not be whitespace-only or contain null bytes',
      }),
  })
  .strict();

export type RagQueryLiteralBinding = z.infer<typeof RagQueryLiteralBindingSchema>;

/**
 * Discriminated union of RAG query bindings on `type`.
 * Reuses the standard `ReferenceBindingSchema` so queries may bind to workflow inputs
 * or upstream node outputs.
 */
export const RagQueryBindingSchema = z.discriminatedUnion('type', [
  RagQueryLiteralBindingSchema,
  ReferenceBindingSchema,
]);

export type RagQueryBinding = z.infer<typeof RagQueryBindingSchema>;

/**
 * Strict configuration schema for the RAG retrieval workflow node.
 *
 * SECURITY BOUNDARIES:
 * - Never accepts `workspaceId`, credentials, API keys, raw embeddings, storage paths,
 *   storage keys, embedding models, or dimensions from authored workflow definitions (`.strict()`).
 * - Runtime execution must scope retrieval strictly to the authenticated execution's
 *   workspace, `Document.status = 'READY'`, and worker-configured embedding model/dimensions.
 * - Optional fields omit silent defaults during parsing (matching `LlmNodeConfigSchema`);
 *   runtimes apply `DEFAULT_RETRIEVAL_TOP_K` and `RAG_DEFAULT_MAX_CONTEXT_CHARS` when omitted.
 * - Phase 3E-B.2 must enforce the configured `maxContextChars` (or `RAG_DEFAULT_MAX_CONTEXT_CHARS`)
 *   during context assembly, including any separators, headers, and delimiters.
 */
export const RagNodeConfigSchema = z
  .object({
    query: RagQueryBindingSchema,
    documentIds: z
      .array(EntityIdSchema)
      .min(1, 'documentIds filter must contain at least one document ID when provided')
      .max(
        RAG_MAX_DOCUMENT_IDS,
        `documentIds filter must not exceed ${RAG_MAX_DOCUMENT_IDS} entries`,
      )
      .optional(),
    topK: z
      .number()
      .int({ message: 'topK must be an integer' })
      .min(MIN_RETRIEVAL_TOP_K, `topK must be at least ${MIN_RETRIEVAL_TOP_K}`)
      .max(MAX_RETRIEVAL_TOP_K, `topK must not exceed ${MAX_RETRIEVAL_TOP_K}`)
      .optional(),
    minSimilarity: z
      .number()
      .finite({ message: 'minSimilarity must be a finite number' })
      .min(
        RETRIEVAL_MIN_SIMILARITY_MIN,
        `minSimilarity must be at least ${RETRIEVAL_MIN_SIMILARITY_MIN}`,
      )
      .max(
        RETRIEVAL_MIN_SIMILARITY_MAX,
        `minSimilarity must not exceed ${RETRIEVAL_MIN_SIMILARITY_MAX}`,
      )
      .optional(),
    maxContextChars: z
      .number()
      .int({ message: 'maxContextChars must be an integer' })
      .min(
        RAG_MAX_CONTEXT_CHARS_MIN,
        `maxContextChars must be at least ${RAG_MAX_CONTEXT_CHARS_MIN}`,
      )
      .max(
        RAG_MAX_CONTEXT_CHARS_MAX,
        `maxContextChars must not exceed ${RAG_MAX_CONTEXT_CHARS_MAX}`,
      )
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const optionalKeys = ['documentIds', 'topK', 'minSimilarity', 'maxContextChars'] as const;
    for (const key of optionalKeys) {
      if (key in data && data[key] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${key} cannot be explicitly undefined`,
          path: [key],
        });
      }
    }

    if (data.documentIds !== undefined) {
      const seen = new Set<string>();
      for (let i = 0; i < data.documentIds.length; i++) {
        const docId = data.documentIds[i];
        if (!docId) {
          continue;
        }
        if (seen.has(docId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate document ID '${docId}' in documentIds filter`,
            path: ['documentIds', i],
          });
        } else {
          seen.add(docId);
        }
      }
    }
  });

export type RagNodeConfig = z.infer<typeof RagNodeConfigSchema>;

/**
 * Bounded metadata and excerpt for a single retrieved document chunk persisted as part
 * of a RAG node's durable output.
 *
 * Intentionally excludes raw embedding arrays, API keys, credentials, `storageKey`, and disk paths.
 */
export const RagRetrievedChunkSchema = z
  .object({
    chunkId: EntityIdSchema,
    documentId: EntityIdSchema,
    documentDisplayName: z.string().min(1).max(DOCUMENT_DISPLAY_NAME_MAX_LENGTH),
    originalFilename: z.string().min(1).max(DOCUMENT_FILENAME_MAX_LENGTH),
    mimeType: DocumentMimeTypeSchema,
    chunkIndex: z.number().int().nonnegative(),
    content: z.string().min(1).max(DEFAULT_CHUNK_MAX_CHARS),
    pageNumber: z.number().int().positive().nullable(),
    startOffset: z.number().int().nonnegative().nullable(),
    endOffset: z.number().int().nonnegative().nullable(),
    heading: z.string().max(RAG_MAX_SOURCE_HEADING_LENGTH).nullable(),
    contentHash: z
      .string()
      .min(1, 'contentHash must not be empty')
      .max(RAG_MAX_CONTENT_HASH_LENGTH)
      .refine((val) => val.trim().length > 0 && !val.includes('\0'), {
        message: 'contentHash must not be whitespace-only or contain null bytes',
      }),
    distance: z.number().finite().min(0).max(2),
    similarity: z
      .number()
      .finite()
      .min(RETRIEVAL_MIN_SIMILARITY_MIN)
      .max(RETRIEVAL_MIN_SIMILARITY_MAX),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.startOffset !== null && data.endOffset !== null && data.endOffset < data.startOffset) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `endOffset (${data.endOffset}) must not be less than startOffset (${data.startOffset})`,
        path: ['endOffset'],
      });
    }

    const expectedSimilarity = 1 - data.distance;
    if (Math.abs(data.similarity - expectedSimilarity) > RAG_COSINE_SCORE_TOLERANCE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `similarity (${data.similarity}) must equal 1 - distance (${expectedSimilarity}) within tolerance ${RAG_COSINE_SCORE_TOLERANCE}`,
        path: ['similarity'],
      });
    }
  });

export type RagRetrievedChunk = z.infer<typeof RagRetrievedChunkSchema>;

/**
 * Bounded, typed durable output contract for the RAG workflow node.
 *
 * EMPTY-RESULT & BUDGET SEMANTICS:
 * - Zero matching chunks is a valid non-error retrieval outcome:
 *   `retrievedCount: 0`, `isEmpty: true`, `chunks: []`, `context: ""` (`truncated` may be `true`
 *   when no single chunk fits the configured `maxContextChars` budget).
 * - Non-empty outcomes require `retrievedCount === chunks.length > 0`, `isEmpty: false`, and
 *   non-whitespace `context`.
 * - Combined `chunks[*].content` length is capped at `RAG_MAX_CONTEXT_CHARS_MAX` to prevent
 *   oversized durable payloads. Phase 3E-B.2 must additionally enforce the node's configured
 *   `maxContextChars` during context assembly, including separators, headers, and formatting.
 *
 * PROMPT-INJECTION & TRUST SEPARATION:
 * - `context` and `chunks[*].content` carry untrusted retrieved document text.
 * - Four-node `INPUT -> RAG -> LLM -> OUTPUT` graphs demonstrate static validity only;
 *   grounded question answering requires passing both the original question and retrieved
 *   context to the downstream LLM (e.g., via `TRANSFORM` `template_string`).
 * - Keep retrieved text out of trusted `systemInstruction`. Prompt delimiters alone cannot
 *   guarantee protection against document-based prompt injection; treat them as one
 *   defense-in-depth layer alongside least-privilege tool gating and human approvals.
 */
export const RagRetrievalResultSchema = z
  .object({
    context: z.string().max(RAG_MAX_CONTEXT_CHARS_MAX),
    chunks: z.array(RagRetrievedChunkSchema).max(MAX_RETRIEVAL_TOP_K),
    retrievedCount: z.number().int().min(0).max(MAX_RETRIEVAL_TOP_K),
    isEmpty: z.boolean(),
    truncated: z.boolean(),
    embeddingModel: z
      .string()
      .min(1, 'embeddingModel must not be empty')
      .max(RAG_EMBEDDING_MODEL_MAX_LENGTH)
      .refine((val) => val.trim().length > 0 && !val.includes('\0'), {
        message: 'embeddingModel must not be whitespace-only or contain null bytes',
      }),
    embeddingDimensions: z.literal(DOCUMENT_EMBEDDING_DIMENSIONS),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.retrievedCount !== data.chunks.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `retrievedCount (${data.retrievedCount}) must equal chunks.length (${data.chunks.length})`,
        path: ['retrievedCount'],
      });
    }

    if (data.chunks.length === 0) {
      if (!data.isEmpty) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'isEmpty must be true when no chunks are retrieved',
          path: ['isEmpty'],
        });
      }
      if (data.context !== RAG_DEFAULT_EMPTY_CONTEXT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'context must be empty when no chunks are retrieved',
          path: ['context'],
        });
      }
    } else {
      if (data.isEmpty) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'isEmpty must be false when one or more chunks are retrieved',
          path: ['isEmpty'],
        });
      }
      if (data.context.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'context must contain non-whitespace text when one or more chunks are retrieved',
          path: ['context'],
        });
      }

      let totalChunkContentChars = 0;
      for (const chunk of data.chunks) {
        totalChunkContentChars += chunk.content.length;
      }
      if (totalChunkContentChars > RAG_MAX_CONTEXT_CHARS_MAX) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Combined chunk content length (${totalChunkContentChars}) must not exceed ${RAG_MAX_CONTEXT_CHARS_MAX} characters`,
          path: ['chunks'],
        });
      }
    }
  });

export type RagRetrievalResult = z.infer<typeof RagRetrievalResultSchema>;
