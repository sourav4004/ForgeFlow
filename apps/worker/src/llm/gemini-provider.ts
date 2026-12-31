import { GoogleGenAI } from '@google/genai';
import {
  LLM_INTERACTION_ID_MAX_LENGTH,
  LLM_MODEL_MAX_LENGTH,
  LLM_STATUS_MAX_LENGTH,
  type LlmTokenUsage,
} from '@flowforge/contracts';
import {
  LlmProviderError,
  type LlmGenerateTextRequest,
  type LlmProvider,
  type LlmProviderResponse,
} from './llm-provider-types.js';

const MAX_SANITIZED_ERROR_MESSAGE_LENGTH = 360;

export interface GeminiInteractionLike {
  readonly id?: unknown;
  readonly model?: unknown;
  readonly status?: unknown;
  readonly output_text?: unknown;
  readonly usage?: {
    readonly total_input_tokens?: unknown;
    readonly total_output_tokens?: unknown;
    readonly total_tokens?: unknown;
  };
}

export interface GeminiInteractionsClientLike {
  readonly interactions: {
    create(
      params: {
        readonly model: string;
        readonly input: string;
        readonly system_instruction?: string;
        readonly store: false;
        readonly stream: false;
        readonly automatic_continuation: false;
        readonly generation_config: {
          readonly max_output_tokens: number;
        };
        readonly response_format?: {
          readonly type: 'text';
          readonly mime_type: 'application/json';
          readonly schema: Record<string, unknown>;
        };
      },
      options: {
        readonly signal: AbortSignal;
        readonly retries: { readonly strategy: 'none' };
        readonly maxRetries: 0;
      },
    ): Promise<GeminiInteractionLike>;
  };
}

export interface GeminiProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly clientFactory?: (apiKey: string) => GeminiInteractionsClientLike;
}

/**
 * Official `@google/genai` Interactions API adapter for stateless, single-request text generation.
 *
 * COST-SAFETY & PRIVACY:
 * - Forces `store: false`, `stream: false`, `automatic_continuation: false`,
 *   `retries: { strategy: 'none' }`, and `maxRetries: 0` so no hidden hops or silent
 *   SDK retries occur.
 * - Combines caller `AbortSignal` and bounded `timeoutMs` into one signal and cleans up
 *   timers/listeners in `finally`.
 * - Never exposes `apiKey`, raw prompts, HTTP headers, or thought traces in outputs or errors.
 */
export class GeminiLlmProvider implements LlmProvider {
  public readonly provider = 'gemini' as const;
  public readonly model: string;
  private readonly apiKey: string;
  private readonly client: GeminiInteractionsClientLike;

  constructor(options: GeminiProviderOptions) {
    const apiKey = options.apiKey.trim();
    const model = options.model.trim();
    if (!apiKey) {
      throw new Error('Gemini provider requires a non-empty apiKey.');
    }
    if (!model || model.length > LLM_MODEL_MAX_LENGTH) {
      throw new Error(`Gemini provider requires a model name (1..${LLM_MODEL_MAX_LENGTH} chars).`);
    }

    this.apiKey = apiKey;
    this.model = model;
    this.client = options.clientFactory
      ? options.clientFactory(apiKey)
      : (new GoogleGenAI({ apiKey }) as unknown as GeminiInteractionsClientLike);
  }

  public async generateText(request: LlmGenerateTextRequest): Promise<LlmProviderResponse> {
    if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1_000) {
      throw new LlmProviderError(
        'confirmed_failure',
        'LLM_BAD_REQUEST',
        'LLM request timeoutMs must be an integer >= 1000.',
      );
    }

    if (request.signal?.aborted) {
      throw new LlmProviderError(
        'ambiguous_outcome',
        'LLM_REQUEST_ABORTED',
        'LLM request was cancelled before transmission completed.',
      );
    }

    const abortController = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      abortController.abort(request.signal?.reason ?? new Error('Caller aborted LLM request.'));
    };

    if (request.signal) {
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      abortController.abort(new Error(`Gemini request timed out after ${request.timeoutMs}ms.`));
    }, request.timeoutMs);
    timeoutHandle.unref();

    try {
      const interaction = await this.client.interactions.create(
        {
          model: request.model || this.model,
          input: request.prompt,
          ...(request.systemInstruction !== undefined
            ? { system_instruction: request.systemInstruction }
            : {}),
          store: false,
          stream: false,
          automatic_continuation: false,
          generation_config: {
            max_output_tokens: request.maxOutputTokens,
          },
          ...(request.responseFormat?.type === 'json_schema'
            ? {
                response_format: {
                  type: 'text' as const,
                  mime_type: 'application/json' as const,
                  schema: request.responseFormat.schema as Record<string, unknown>,
                },
              }
            : {}),
        },
        {
          signal: abortController.signal,
          retries: { strategy: 'none' },
          maxRetries: 0,
        },
      );

      return normalizeGeminiInteraction(interaction, request.model || this.model);
    } catch (error) {
      throw classifyGeminiError(error, {
        apiKey: this.apiKey,
        prompt: request.prompt,
        timedOut,
        externallyAborted: Boolean(request.signal?.aborted),
        timeoutMs: request.timeoutMs,
      });
    } finally {
      clearTimeout(timeoutHandle);
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

function normalizeGeminiInteraction(
  interaction: GeminiInteractionLike,
  fallbackModel: string,
): LlmProviderResponse {
  if (!interaction || typeof interaction !== 'object') {
    throw new LlmProviderError(
      'confirmed_failure',
      'LLM_EMPTY_RESPONSE',
      'Gemini returned an invalid or empty interaction response.',
    );
  }

  const rawStatus =
    typeof interaction.status === 'string' && interaction.status.trim().length > 0
      ? interaction.status.trim().slice(0, LLM_STATUS_MAX_LENGTH)
      : undefined;

  if (rawStatus !== undefined && rawStatus !== 'completed' && rawStatus !== 'incomplete') {
    throw new LlmProviderError(
      'confirmed_failure',
      'LLM_PROVIDER_ERROR',
      `Gemini interaction ended with non-completion status '${rawStatus}'.`,
    );
  }

  const rawText = typeof interaction.output_text === 'string' ? interaction.output_text : '';
  if (rawText.trim().length === 0) {
    throw new LlmProviderError(
      'confirmed_failure',
      'LLM_EMPTY_RESPONSE',
      'Gemini returned an empty text output.',
    );
  }

  const model =
    typeof interaction.model === 'string' && interaction.model.trim().length > 0
      ? interaction.model.trim().slice(0, LLM_MODEL_MAX_LENGTH)
      : fallbackModel;

  const interactionId =
    typeof interaction.id === 'string' && interaction.id.trim().length > 0
      ? interaction.id.trim().slice(0, LLM_INTERACTION_ID_MAX_LENGTH)
      : undefined;

  const usage = extractTokenUsage(interaction.usage);

  return {
    text: rawText,
    provider: 'gemini',
    model,
    ...(interactionId !== undefined ? { interactionId } : {}),
    ...(rawStatus !== undefined ? { status: rawStatus } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function extractTokenUsage(rawUsage: GeminiInteractionLike['usage']): LlmTokenUsage | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return undefined;
  }

  const inputTokens = toNonNegativeInt(rawUsage.total_input_tokens);
  const outputTokens = toNonNegativeInt(rawUsage.total_output_tokens);
  const totalTokens = toNonNegativeInt(rawUsage.total_tokens);

  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function toNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function classifyGeminiError(
  error: unknown,
  context: {
    readonly apiKey: string;
    readonly prompt: string;
    readonly timedOut: boolean;
    readonly externallyAborted: boolean;
    readonly timeoutMs: number;
  },
): LlmProviderError {
  if (error instanceof LlmProviderError) {
    return error;
  }

  if (context.timedOut) {
    return new LlmProviderError(
      'ambiguous_outcome',
      'LLM_REQUEST_TIMEOUT',
      `Gemini request timed out after ${context.timeoutMs}ms; provider outcome could not be confirmed.`,
      { cause: error },
    );
  }

  if (context.externallyAborted || isAbortError(error)) {
    return new LlmProviderError(
      'ambiguous_outcome',
      'LLM_REQUEST_ABORTED',
      'Gemini request was aborted locally; provider may still have processed or billed it.',
      { cause: error },
    );
  }

  const httpStatus = extractHttpStatus(error);
  if (httpStatus !== undefined) {
    if (httpStatus === 408 || httpStatus === 504) {
      return new LlmProviderError(
        'ambiguous_outcome',
        'LLM_REQUEST_TIMEOUT',
        `Gemini returned HTTP ${httpStatus}; provider completion could not be determined.`,
        { httpStatus, cause: error },
      );
    }

    if (httpStatus === 401 || httpStatus === 403) {
      return new LlmProviderError(
        'confirmed_failure',
        'LLM_AUTH_FAILED',
        `Gemini rejected authentication or authorization (HTTP ${httpStatus}).`,
        { httpStatus, cause: error },
      );
    }

    if (httpStatus === 404) {
      return new LlmProviderError(
        'confirmed_failure',
        'LLM_MODEL_NOT_FOUND',
        'Configured Gemini model was not found or is unsupported by the Interactions API (HTTP 404).',
        { httpStatus, cause: error },
      );
    }

    if (httpStatus === 429) {
      return new LlmProviderError(
        'confirmed_failure',
        'LLM_RATE_LIMITED',
        'Gemini rate limit or quota exceeded (HTTP 429). Automatic retries are disabled.',
        { httpStatus, cause: error },
      );
    }

    if (httpStatus === 400) {
      return new LlmProviderError(
        'confirmed_failure',
        'LLM_BAD_REQUEST',
        `Gemini rejected the request payload (HTTP 400). ${sanitizeProviderMessage(error, context.apiKey, context.prompt)}`,
        { httpStatus, cause: error },
      );
    }

    if (httpStatus >= 500 && httpStatus < 600) {
      return new LlmProviderError(
        'confirmed_failure',
        'LLM_PROVIDER_UNAVAILABLE',
        `Gemini service returned server error HTTP ${httpStatus}.`,
        { httpStatus, cause: error },
      );
    }

    return new LlmProviderError(
      'confirmed_failure',
      'LLM_PROVIDER_ERROR',
      `Gemini returned HTTP ${httpStatus}. ${sanitizeProviderMessage(error, context.apiKey, context.prompt)}`,
      { httpStatus, cause: error },
    );
  }

  return new LlmProviderError(
    'ambiguous_outcome',
    'LLM_AMBIGUOUS_NETWORK_ERROR',
    'Gemini request failed before a definitive provider response was received; outcome is unknown.',
    { cause: error },
  );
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
  const record = error as { status?: unknown; statusCode?: unknown };
  if (
    typeof record.status === 'number' &&
    Number.isInteger(record.status) &&
    record.status >= 100 &&
    record.status < 600
  ) {
    return record.status;
  }
  if (
    typeof record.statusCode === 'number' &&
    Number.isInteger(record.statusCode) &&
    record.statusCode >= 100 &&
    record.statusCode < 600
  ) {
    return record.statusCode;
  }
  return undefined;
}

function sanitizeProviderMessage(error: unknown, apiKey: string, prompt: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unexpected provider error.';
  let sanitized = raw.replace(/\s+/g, ' ').trim();
  if (apiKey.length > 0) {
    sanitized = sanitized.split(apiKey).join('[REDACTED_KEY]');
  }
  const promptSnippet = prompt.trim();
  if (promptSnippet.length >= 16) {
    sanitized = sanitized.split(promptSnippet).join('[REDACTED_PROMPT]');
  }
  sanitized = sanitized.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]');
  return sanitized.slice(0, MAX_SANITIZED_ERROR_MESSAGE_LENGTH);
}
