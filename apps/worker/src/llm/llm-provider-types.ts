import type { LlmInvocationResult, LlmProvider as ContractLlmProvider } from '@flowforge/contracts';

export type LlmProviderFailureClassification = 'confirmed_failure' | 'ambiguous_outcome';

export interface LlmStructuredJsonResponseFormat {
  readonly type: 'json_schema';
  readonly schema: Readonly<Record<string, unknown>>;
}

export interface LlmGenerateTextRequest {
  readonly model: string;
  readonly prompt: string;
  readonly systemInstruction?: string;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly responseFormat?: LlmStructuredJsonResponseFormat;
}

export type LlmProviderResponse = LlmInvocationResult;

/**
 * Minimal injectable provider contract for single-request, stateless text generation.
 */
export interface LlmProvider {
  readonly provider: ContractLlmProvider;
  readonly model: string;
  generateText(request: LlmGenerateTextRequest): Promise<LlmProviderResponse>;
}

export type LlmProviderErrorCode =
  | 'LLM_AUTH_FAILED'
  | 'LLM_MODEL_NOT_FOUND'
  | 'LLM_RATE_LIMITED'
  | 'LLM_BAD_REQUEST'
  | 'LLM_PROVIDER_UNAVAILABLE'
  | 'LLM_EMPTY_RESPONSE'
  | 'LLM_REQUEST_TIMEOUT'
  | 'LLM_REQUEST_ABORTED'
  | 'LLM_AMBIGUOUS_NETWORK_ERROR'
  | 'LLM_PROVIDER_ERROR';

/**
 * Sanitized provider error distinguishing confirmed pre-completion rejections from
 * ambiguous outcomes (timeouts, disconnects, or aborted client requests where upstream
 * processing or billing may still have occurred).
 */
export class LlmProviderError extends Error {
  public readonly classification: LlmProviderFailureClassification;
  public readonly code: LlmProviderErrorCode;
  public readonly httpStatus: number | undefined;

  constructor(
    classification: LlmProviderFailureClassification,
    code: LlmProviderErrorCode,
    message: string,
    options?: ErrorOptions & { readonly httpStatus?: number },
  ) {
    super(message, options);
    this.name = 'LlmProviderError';
    this.classification = classification;
    this.code = code;
    this.httpStatus = options?.httpStatus;
  }
}
