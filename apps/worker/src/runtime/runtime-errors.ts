import { type ExecutionFailureInput } from '@flowforge/database';

export type WorkflowRuntimeErrorCode =
  | 'UNSUPPORTED_WORKFLOW_SHAPE'
  | 'INVALID_PUBLISHED_DEFINITION'
  | 'UNSUPPORTED_NODE_OPERATION'
  | 'INVALID_NODE_INPUT'
  | 'MISSING_DATA_REFERENCE'
  | 'TRANSFORM_EXECUTION_FAILED'
  | 'LLM_PROVIDER_NOT_CONFIGURED'
  | 'LLM_PROVIDER_FAILED'
  | 'LLM_OUTCOME_UNKNOWN'
  | 'GROUNDED_ANSWER_INVALID'
  | 'RAG_PROVIDER_NOT_CONFIGURED'
  | 'RAG_PROVIDER_FAILED'
  | 'RAG_RETRIEVAL_FAILED'
  | 'EXECUTION_LEASE_LOST'
  | 'NODE_STATE_CONFLICT'
  | 'EXECUTION_LIFECYCLE_CONFLICT'
  | 'RUNTIME_PERSISTENCE_FAILED'
  | 'RESOURCE_NOT_FOUND';

/**
 * Base typed runtime error for Phase 3A deterministic workflow execution.
 */
export class WorkflowRuntimeError extends Error {
  public readonly code: WorkflowRuntimeErrorCode;

  constructor(code: WorkflowRuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class UnsupportedWorkflowShapeError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('UNSUPPORTED_WORKFLOW_SHAPE', message, options);
  }
}

export class InvalidPublishedWorkflowError extends WorkflowRuntimeError {
  public readonly details: readonly string[] | undefined;

  constructor(message: string, details?: readonly string[], options?: ErrorOptions) {
    super('INVALID_PUBLISHED_DEFINITION', message, options);
    this.details = details;
  }
}

export class UnsupportedNodeOperationError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('UNSUPPORTED_NODE_OPERATION', message, options);
  }
}

export class InvalidNodeInputError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('INVALID_NODE_INPUT', message, options);
  }
}

export class MissingDataReferenceError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('MISSING_DATA_REFERENCE', message, options);
  }
}

export class TransformExecutionError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('TRANSFORM_EXECUTION_FAILED', message, options);
  }
}

export class LlmProviderNotConfiguredError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('LLM_PROVIDER_NOT_CONFIGURED', message, options);
  }
}

export class LlmProviderRequestError extends WorkflowRuntimeError {
  public readonly providerCode: string | undefined;
  public readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options?: ErrorOptions & { readonly providerCode?: string; readonly httpStatus?: number },
  ) {
    super('LLM_PROVIDER_FAILED', message, options);
    this.providerCode = options?.providerCode;
    this.httpStatus = options?.httpStatus;
  }
}

export class LlmOutcomeUnknownError extends WorkflowRuntimeError {
  public readonly providerCode: string | undefined;

  constructor(message: string, options?: ErrorOptions & { readonly providerCode?: string }) {
    super('LLM_OUTCOME_UNKNOWN', message, options);
    this.providerCode = options?.providerCode;
  }
}

export type GroundedAnswerValidationReasonCode =
  | 'MALFORMED_JSON'
  | 'OVERSIZED_RESPONSE'
  | 'SCHEMA_INVALID'
  | 'INVALID_SOURCE_ID'
  | 'CROSS_WORKSPACE_REFERENCE'
  | 'SOURCE_VERIFIER_UNAVAILABLE'
  | 'SOURCE_INTEGRITY_MISMATCH'
  | 'CONTEXT_INTEGRITY_MISMATCH'
  | 'TRANSFORM_INTEGRITY_MISMATCH'
  | 'OUTPUT_INTEGRITY_MISMATCH'
  | 'MISSING_CITATIONS'
  | 'CONTRADICTORY_STATUS'
  | 'UNSUPPORTED_METADATA'
  | 'INVALID_RAG_CHECKPOINT';

/**
 * Sanitized terminal error emitted when a grounded RAG model response fails local JSON,
 * schema, size, metadata, workspace ownership, or citation membership validation.
 * Never carries raw model text, document content, or prompt text.
 */
export class GroundedAnswerValidationError extends WorkflowRuntimeError {
  public readonly reasonCode: GroundedAnswerValidationReasonCode;

  constructor(
    reasonCode: GroundedAnswerValidationReasonCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super('GROUNDED_ANSWER_INVALID', message, options);
    this.reasonCode = reasonCode;
  }
}

export class RagProviderNotConfiguredError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('RAG_PROVIDER_NOT_CONFIGURED', message, options);
  }
}

export class RagProviderRequestError extends WorkflowRuntimeError {
  public readonly providerCode: string | undefined;
  public readonly httpStatus: number | undefined;
  public readonly retryable: boolean;

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly providerCode?: string;
      readonly httpStatus?: number;
      readonly retryable?: boolean;
    },
  ) {
    super('RAG_PROVIDER_FAILED', message, options);
    this.providerCode = options?.providerCode;
    this.httpStatus = options?.httpStatus;
    this.retryable = options?.retryable ?? false;
  }
}

export class RagRetrievalError extends WorkflowRuntimeError {
  public readonly retryable: boolean;

  constructor(message: string, options?: ErrorOptions & { readonly retryable?: boolean }) {
    super('RAG_RETRIEVAL_FAILED', message, options);
    this.retryable = options?.retryable ?? false;
  }
}

export class ExecutionLeaseLostError extends WorkflowRuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('EXECUTION_LEASE_LOST', message, options);
  }
}

export class RuntimePersistenceError extends WorkflowRuntimeError {
  public readonly secondaryFailure: unknown;

  constructor(
    code: Extract<
      WorkflowRuntimeErrorCode,
      'NODE_STATE_CONFLICT' | 'EXECUTION_LIFECYCLE_CONFLICT' | 'RUNTIME_PERSISTENCE_FAILED'
    >,
    message: string,
    options?: ErrorOptions & { readonly secondaryFailure?: unknown },
  ) {
    super(code, message, options);
    this.secondaryFailure = options?.secondaryFailure;
  }
}

export function toSanitizedExecutionFailureInput(error: unknown): ExecutionFailureInput {
  if (error instanceof LlmProviderRequestError) {
    return {
      code: error.code,
      message: error.message,
      retryable: false,
      ...(error.providerCode !== undefined || error.httpStatus !== undefined
        ? {
            details: {
              ...(error.providerCode !== undefined ? { providerCode: error.providerCode } : {}),
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            },
          }
        : {}),
    };
  }

  if (error instanceof LlmOutcomeUnknownError) {
    return {
      code: error.code,
      message: error.message,
      retryable: false,
      details: {
        ambiguousOutcome: true,
        ...(error.providerCode !== undefined ? { providerCode: error.providerCode } : {}),
      },
    };
  }

  if (error instanceof GroundedAnswerValidationError) {
    return {
      code: error.code,
      message: error.message,
      retryable: false,
      details: {
        reasonCode: error.reasonCode,
      },
    };
  }

  if (error instanceof RagProviderRequestError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.providerCode !== undefined || error.httpStatus !== undefined
        ? {
            details: {
              ...(error.providerCode !== undefined ? { providerCode: error.providerCode } : {}),
              ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            },
          }
        : {}),
    };
  }

  if (error instanceof RagRetrievalError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }

  if (error instanceof WorkflowRuntimeError) {
    return {
      code: error.code,
      message: error.message,
      retryable: false,
      ...(error instanceof InvalidPublishedWorkflowError &&
      error.details &&
      error.details.length > 0
        ? { details: { issues: error.details.slice(0, 10) } }
        : {}),
    };
  }

  if (error instanceof Error) {
    return {
      code: 'WORKFLOW_RUNTIME_ERROR',
      message: error.message || 'Workflow execution failed unexpectedly.',
      retryable: false,
    };
  }

  return {
    code: 'WORKFLOW_RUNTIME_ERROR',
    message: 'Workflow execution failed unexpectedly.',
    retryable: false,
  };
}
