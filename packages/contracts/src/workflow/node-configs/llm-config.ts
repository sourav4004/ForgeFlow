import { z } from 'zod';
import { ReferenceBindingSchema } from '../primitives/value-binding.js';

export const LLM_SUPPORTED_PROVIDERS = ['gemini'] as const;
export const LLM_RESPONSE_MODES = ['text', 'grounded_rag_answer'] as const;
export const LLM_MODEL_MAX_LENGTH = 100;
export const LLM_PROMPT_LITERAL_MAX_LENGTH = 10000;
export const LLM_SYSTEM_INSTRUCTION_MAX_LENGTH = 5000;
export const LLM_MAX_TOKENS_MIN = 1;
export const LLM_MAX_TOKENS_MAX = 8192;
export const LLM_DEFAULT_MAX_TOKENS = 1024;
export const LLM_INTERACTION_ID_MAX_LENGTH = 256;
export const LLM_STATUS_MAX_LENGTH = 64;

/**
 * Supported LLM provider identifiers for Phase 3D-B.
 */
export const LlmProviderSchema = z.enum(LLM_SUPPORTED_PROVIDERS);

export type LlmProvider = z.infer<typeof LlmProviderSchema>;

/**
 * Opt-in output mode for LLM nodes.
 * - `text` (default when omitted): preserves legacy plain-text output behavior.
 * - `grounded_rag_answer`: structured grounded answer with deterministic citation verification
 *   against the persisted upstream `RAG` checkpoint (supported only on grounded RAG workflows).
 */
export const LlmResponseModeSchema = z.enum(LLM_RESPONSE_MODES);

export type LlmResponseMode = z.infer<typeof LlmResponseModeSchema>;

/**
 * Literal prompt binding strictly requiring a non-empty, non-whitespace-only string.
 * Preserves exact authored whitespace, newlines, and content up to 10,000 characters.
 */
export const LlmPromptLiteralBindingSchema = z
  .object({
    type: z.literal('literal'),
    value: z
      .string()
      .min(1, 'Prompt literal must not be empty')
      .max(
        LLM_PROMPT_LITERAL_MAX_LENGTH,
        `Prompt literal must not exceed ${LLM_PROMPT_LITERAL_MAX_LENGTH} characters`,
      )
      .refine((val) => val.trim().length > 0, {
        message: 'Prompt literal must not be whitespace-only',
      }),
  })
  .strict();

export type LlmPromptLiteralBinding = z.infer<typeof LlmPromptLiteralBindingSchema>;

/**
 * Discriminated union of prompt bindings based on `type`.
 * Supports literal text prompts or structured workflow references (inputs or upstream node outputs).
 */
export const LlmPromptBindingSchema = z.discriminatedUnion('type', [
  LlmPromptLiteralBindingSchema,
  ReferenceBindingSchema,
]);

export type LlmPromptBinding = z.infer<typeof LlmPromptBindingSchema>;

/**
 * Strict configuration schema for the LLM workflow node.
 *
 * SECURITY BOUNDARIES:
 * - Only approved provider literals (`gemini`) are accepted.
 * - Actual model ID (`GEMINI_MODEL`) and credentials (`GEMINI_API_KEY`) come exclusively
 *   from worker server-side environment configuration and are rejected here via `.strict()`.
 * - System instruction and user prompt binding remain separate fields.
 */
export const LlmNodeConfigSchema = z
  .object({
    provider: LlmProviderSchema,
    prompt: LlmPromptBindingSchema,
    systemInstruction: z
      .string()
      .min(1, 'System instruction must not be empty')
      .max(
        LLM_SYSTEM_INSTRUCTION_MAX_LENGTH,
        `System instruction must not exceed ${LLM_SYSTEM_INSTRUCTION_MAX_LENGTH} characters`,
      )
      .refine((val) => val.trim().length > 0, {
        message: 'System instruction must not be whitespace-only',
      })
      .optional(),
    maxTokens: z
      .number()
      .int({ message: 'Max tokens must be an integer' })
      .min(LLM_MAX_TOKENS_MIN, `Max tokens must be at least ${LLM_MAX_TOKENS_MIN}`)
      .max(LLM_MAX_TOKENS_MAX, `Max tokens must not exceed ${LLM_MAX_TOKENS_MAX}`)
      .optional(),
    responseMode: LlmResponseModeSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const optionalKeys = ['systemInstruction', 'maxTokens', 'responseMode'] as const;
    for (const key of optionalKeys) {
      if (key in data && data[key] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${key} cannot be explicitly undefined`,
          path: [key],
        });
      }
    }
  });

export type LlmNodeConfig = z.infer<typeof LlmNodeConfigSchema>;

/**
 * Normalized optional token counts returned directly by the provider SDK.
 * Unavailable fields are omitted rather than fabricated.
 */
export const LlmTokenUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
  })
  .strict();

export type LlmTokenUsage = z.infer<typeof LlmTokenUsageSchema>;

/**
 * Normalized durable result persisted for an LLM node invocation.
 * Contains only the generated answer text and returned provider metadata
 * (never model thought traces, API keys, or duplicated prompts).
 */
export const LlmInvocationResultSchema = z
  .object({
    text: z.string().min(1),
    provider: LlmProviderSchema,
    model: z.string().min(1).max(LLM_MODEL_MAX_LENGTH),
    interactionId: z.string().min(1).max(LLM_INTERACTION_ID_MAX_LENGTH).optional(),
    status: z.string().min(1).max(LLM_STATUS_MAX_LENGTH).optional(),
    usage: LlmTokenUsageSchema.optional(),
  })
  .strict();

export type LlmInvocationResult = z.infer<typeof LlmInvocationResultSchema>;
