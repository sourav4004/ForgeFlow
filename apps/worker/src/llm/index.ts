export {
  LlmProviderError,
  type LlmGenerateTextRequest,
  type LlmProvider,
  type LlmProviderErrorCode,
  type LlmProviderFailureClassification,
  type LlmProviderResponse,
} from './llm-provider-types.js';

export {
  GeminiLlmProvider,
  type GeminiInteractionLike,
  type GeminiInteractionsClientLike,
  type GeminiProviderOptions,
} from './gemini-provider.js';

export {
  DEFAULT_EMBEDDING_CONCURRENCY,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  EmbeddingProviderError,
  GeminiEmbeddingProvider,
  formatQueryEmbeddingInput,
  formatDocumentEmbeddingInput,
  redactApiKey,
  redactSensitiveText,
  type EmbedDocumentChunkItem,
  type EmbeddingProviderRequestOptions,
  type EmbeddingProvider,
  type EmbeddingProviderErrorCode,
  type GeminiEmbedContentClientLike,
  type GeminiEmbeddingProviderOptions,
} from './gemini-embedding-provider.js';
