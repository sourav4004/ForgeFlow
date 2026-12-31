import { z } from 'zod';
import { EntityIdSchema } from '../../api/api-pagination-contracts.js';
import {
  DOCUMENT_DISPLAY_NAME_MAX_LENGTH,
  MAX_RETRIEVAL_TOP_K,
} from '../../document/document-contracts.js';
import { LlmInvocationResultSchema } from './llm-config.js';

export const GROUNDED_ANSWER_STATUSES = ['ANSWERED', 'INSUFFICIENT_EVIDENCE'] as const;
export const GROUNDED_SOURCE_ID_PATTERN = /^source-[1-9][0-9]*$/;
export const GROUNDED_ANSWER_MAX_LENGTH = 16_000;
export const GROUNDED_MAX_CITATIONS = MAX_RETRIEVAL_TOP_K;
export const GROUNDED_MAX_MODEL_RESPONSE_CHARS = 32_000;
export const GROUNDED_EMPTY_RETRIEVAL_MODEL_TAG = 'grounded-empty-retrieval' as const;
export const GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE =
  'Insufficient evidence in the provided workspace documents to answer this question.' as const;

export const GroundedAnswerStatusSchema = z.enum(GROUNDED_ANSWER_STATUSES);
export type GroundedAnswerStatus = z.infer<typeof GroundedAnswerStatusSchema>;

/**
 * Formats the deterministic 1-based source identifier for an included chunk in a persisted
 * `RagRetrievalResult.chunks` array (`source-1`, `source-2`, ...).
 */
export function formatRagSourceId(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new RangeError('RAG source index must be a non-negative integer.');
  }
  return `source-${index + 1}`;
}

/**
 * Minimal citation object emitted by the LLM. Intentionally rejects any document metadata
 * (`documentId`, `chunkId`, `documentDisplayName`, `pageNumber`, `chunkIndex`, `storageKey`)
 * via `.strict()` so authoritative metadata is always resolved locally from the RAG checkpoint.
 */
export const GroundedModelCitationSchema = z
  .object({
    sourceId: z
      .string()
      .regex(GROUNDED_SOURCE_ID_PATTERN, 'Citation sourceId must match source-<positive integer>'),
  })
  .strict();

export type GroundedModelCitation = z.infer<typeof GroundedModelCitationSchema>;

/**
 * Strict structured JSON payload expected from the LLM when `responseMode: 'grounded_rag_answer'`.
 * Validated locally in full because provider JSON Schema enforcement ignores several constraints
 * such as `minLength`, `maxLength`, and `uniqueItems`.
 */
export const GroundedLlmDraftSchema = z
  .object({
    status: GroundedAnswerStatusSchema,
    answer: z
      .string()
      .min(1, 'Grounded answer must not be empty')
      .max(
        GROUNDED_ANSWER_MAX_LENGTH,
        `Grounded answer must not exceed ${GROUNDED_ANSWER_MAX_LENGTH} characters`,
      ),
    citations: z
      .array(GroundedModelCitationSchema)
      .max(GROUNDED_MAX_CITATIONS, `Citations must not exceed ${GROUNDED_MAX_CITATIONS} entries`),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.answer.trim().length === 0 || data.answer.includes('\0')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Grounded answer must not be whitespace-only or contain null bytes',
        path: ['answer'],
      });
    }

    if (data.status === 'ANSWERED' && data.citations.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ANSWERED responses must include at least one citation',
        path: ['citations'],
      });
    }

    if (data.status === 'INSUFFICIENT_EVIDENCE' && data.citations.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'INSUFFICIENT_EVIDENCE responses must not include citations',
        path: ['citations'],
      });
    }
  });

export type GroundedLlmDraft = z.infer<typeof GroundedLlmDraftSchema>;

/**
 * JSON Schema subset sent via `@google/genai` Interactions API `response_format` when
 * `responseMode: 'grounded_rag_answer'`.
 */
export const GROUNDED_ANSWER_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'answer', 'citations'],
  properties: {
    status: {
      type: 'string',
      enum: [...GROUNDED_ANSWER_STATUSES],
    },
    answer: {
      type: 'string',
    },
    citations: {
      type: 'array',
      maxItems: GROUNDED_MAX_CITATIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['sourceId'],
        properties: {
          sourceId: {
            type: 'string',
            pattern: '^source-[1-9][0-9]*$',
          },
        },
      },
    },
  },
});

/**
 * Authoritative citation and source metadata resolved strictly from the persisted RAG checkpoint.
 * Excludes raw embeddings, credentials, `storageKey`, and disk paths.
 */
export const GroundedCitationSchema = z
  .object({
    sourceId: z.string().regex(GROUNDED_SOURCE_ID_PATTERN),
    documentId: EntityIdSchema,
    chunkId: EntityIdSchema,
    documentDisplayName: z.string().min(1).max(DOCUMENT_DISPLAY_NAME_MAX_LENGTH),
    pageNumber: z.number().int().positive().nullable(),
    chunkIndex: z.number().int().nonnegative(),
  })
  .strict();

export type GroundedCitation = z.infer<typeof GroundedCitationSchema>;

/**
 * Validated grounded RAG answer output contract.
 *
 * NOTE: Membership validation proves every cited `sourceId` maps deterministically to an
 * included, workspace-scoped chunk from the persisted RAG checkpoint. It does NOT verify
 * semantic factual entailment of the model's claims against that chunk.
 */
export const GroundedAnswerResultSchema = z
  .object({
    answer: z.string().min(1).max(GROUNDED_ANSWER_MAX_LENGTH),
    status: GroundedAnswerStatusSchema,
    insufficientEvidence: z.boolean(),
    citations: z.array(GroundedCitationSchema).max(GROUNDED_MAX_CITATIONS),
    sources: z.array(GroundedCitationSchema).max(GROUNDED_MAX_CITATIONS),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.answer.trim().length === 0 || data.answer.includes('\0')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Grounded answer must not be whitespace-only or contain null bytes',
        path: ['answer'],
      });
    }

    if (data.status === 'ANSWERED') {
      if (data.insufficientEvidence) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'insufficientEvidence must be false when status is ANSWERED',
          path: ['insufficientEvidence'],
        });
      }
      if (data.citations.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'ANSWERED results must include at least one validated citation',
          path: ['citations'],
        });
      }
    } else {
      if (!data.insufficientEvidence) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'insufficientEvidence must be true when status is INSUFFICIENT_EVIDENCE',
          path: ['insufficientEvidence'],
        });
      }
      if (data.citations.length > 0 || data.sources.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'INSUFFICIENT_EVIDENCE results must not include citations or sources',
          path: ['citations'],
        });
      }
    }

    const citationIds = data.citations.map((item) => item.sourceId);
    const sourceIds = data.sources.map((item) => item.sourceId);
    if (new Set(citationIds).size !== citationIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'citations must not contain duplicate sourceIds',
        path: ['citations'],
      });
    }
    if (
      citationIds.length !== sourceIds.length ||
      citationIds.some((id, idx) => id !== sourceIds[idx])
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'sources must match deduplicated citations in deterministic order',
        path: ['sources'],
      });
    }
  });

export type GroundedAnswerResult = z.infer<typeof GroundedAnswerResultSchema>;

/**
 * Durable LLM node output shape for opt-in `responseMode: 'grounded_rag_answer'`.
 * Extends `LlmInvocationResultSchema` so legacy `OUTPUT` references to `text` continue to
 * receive the clean answer text while grounded references access `grounded.*`.
 */
export const GroundedLlmNodeOutputSchema = LlmInvocationResultSchema.extend({
  grounded: GroundedAnswerResultSchema,
}).strict();

export type GroundedLlmNodeOutput = z.infer<typeof GroundedLlmNodeOutputSchema>;
