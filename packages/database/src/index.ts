export * from './client.js';
export * from './safety.js';

export {
  RepositoryError,
  AccessDeniedError,
  ResourceNotFoundError,
  ValidationFailedError,
  ConflictError,
  WorkflowRuntimeUnsupportedError,
  mapPrismaRepositoryError,
  type RepositoryErrorCode,
  type RepositoryValidationIssue,
  type RuntimeCompatibilityDiagnosticIssue,
  type PrismaErrorMappingContext,
} from './errors/repository-errors.js';

export {
  MAX_ENTITY_ID_LENGTH,
  WORKSPACE_PERMISSION_MATRIX,
  isValidWorkspaceRole,
  isValidWorkspacePermission,
  hasWorkspacePermission,
  getAllowedRolesForPermission,
  assertWorkspacePermission,
  requireWorkspaceMembership,
  type ActiveWorkspacePermission,
  type DeferredWorkspacePermission,
  type WorkspacePermission,
  type TrustedActorContext,
  type WorkspaceScopedActorContext,
  type WorkspaceMembershipView,
  type PrismaClientOrTransaction,
} from './access/workspace-access.js';

export {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  normalizePaginationOptions,
  type PaginationOptions,
  type NormalizedPagination,
  type PaginatedResult,
} from './repositories/pagination.js';

export {
  WorkspaceRepository,
  validateWorkspaceName,
  validateWorkspaceSlug,
  type AccessibleWorkspaceSummary,
  type CreateWorkspaceInput,
} from './repositories/workspace.repository.js';

export {
  MAX_WORKFLOW_NAME_LENGTH,
  MAX_WORKFLOW_DESCRIPTION_LENGTH,
  validateWorkflowName,
  validateWorkflowDescription,
  validateWorkflowDraftGraph,
} from './repositories/workflow-draft-validation.js';

export {
  WorkflowRepository,
  type WorkflowSummary,
  type WorkflowDraftDetail,
  type CreateWorkflowDraftInput,
  type UpdateWorkflowMetadataInput,
  type UpdateWorkflowDraftGraphInput,
  type UpdateWorkflowDraftInput,
} from './repositories/workflow.repository.js';

export {
  WorkflowDraftMissingError,
  WorkflowPublishValidationError,
} from './publishing/publication-errors.js';

export {
  canonicalizeJsonValue,
  canonicalizeWorkflowGraphSnapshot,
  serializeCanonicalJson,
  areCanonicalDefinitionsEqual,
} from './publishing/workflow-snapshot.js';

export {
  WorkflowPublicationRepository,
  type PublishWorkflowOutcomeStatus,
  type PublishWorkflowResult,
  type PublishedWorkflowVersionSummary,
  type PublishedWorkflowVersionDetail,
} from './publishing/workflow-publication.js';

export {
  EXECUTION_AGGREGATE_TYPE,
  EXECUTION_REQUESTED_EVENT_TYPE,
  EXECUTION_REQUESTED_PAYLOAD_VERSION,
  buildExecutionRequestedOutboxPayload,
  DOCUMENT_AGGREGATE_TYPE,
  DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
  DOCUMENT_INGESTION_PAYLOAD_VERSION,
  buildDocumentIngestionRequestedOutboxPayload,
  type ExecutionRequestedOutboxPayload,
  type BuildExecutionRequestedOutboxPayloadInput,
  type DocumentIngestionRequestedOutboxPayload,
} from './outbox/outbox-event-types.js';

export {
  insertExecutionRequestedOutboxEvent,
  classifyOutboxUniqueConflict,
  isOutboxIdempotencyConflict,
  type InsertExecutionRequestedOutboxEventInput,
  type CreatedOutboxEventSummary,
  type OutboxUniqueConflictClassification,
} from './outbox/transactional-outbox.js';

export {
  MIN_CLAIM_BATCH_SIZE,
  DEFAULT_CLAIM_BATCH_SIZE,
  MAX_CLAIM_BATCH_SIZE,
  MAX_CLAIM_EVENT_TYPES,
  OUTBOX_EVENT_TYPE_PATTERN,
  MIN_LEASE_DURATION_MS,
  DEFAULT_LEASE_DURATION_MS,
  MAX_LEASE_DURATION_MS,
  MAX_LEASE_OWNER_LENGTH,
  LEASE_OWNER_PATTERN,
  UUID_TOKEN_PATTERN,
  MAX_OUTBOX_ERROR_LENGTH,
  DEFAULT_OUTBOX_ERROR_SUMMARY,
  OutboxLeaseConflictError,
  validateClaimBatchSize,
  validateClaimEventTypes,
  validateLeaseDurationMs,
  validateLeaseOwner,
  validateLeaseToken,
  sanitizeOutboxErrorMessage,
  type OutboxLeaseConflictReason,
  type OutboxRetryPolicyOptions,
  type ClaimDueOutboxEventsInput,
  type OutboxDeliveryRecord,
  type ClaimedOutboxEvent,
  type ClaimDueOutboxEventsResult,
  type MarkOutboxDeliverySucceededInput,
  type MarkOutboxDeliveryFailedInput,
  type MarkOutboxDeliveryFailedResult,
} from './outbox/outbox-lease-types.js';

export {
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  MIN_OUTBOX_MAX_ATTEMPTS,
  MAX_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_OUTBOX_BASE_DELAY_MS,
  MIN_OUTBOX_BASE_DELAY_MS,
  DEFAULT_OUTBOX_MAX_DELAY_MS,
  MAX_OUTBOX_CONFIGURED_DELAY_MS,
  MAX_OUTBOX_BACKOFF_EXPONENT,
  MAX_OUTBOX_JITTER_RATIO,
  validateMaxAttempts,
  normalizeOutboxRetryPolicy,
  computeRetryDelayMs,
  computeOutboxRetryDecision,
  type NormalizedOutboxRetryPolicy,
  type OutboxRetryDecision,
} from './outbox/outbox-retry-policy.js';

export { OutboxDeliveryRepository } from './outbox/outbox-delivery.js';

export {
  SUPPORTED_EXECUTION_TRIGGER_TYPES,
  type SupportedExecutionTriggerType,
  type CreateExecutionRequestInput,
  type ExecutionSummary,
  type ExecutionDetail,
  type CreateExecutionRequestOutcomeStatus,
  type CreateExecutionRequestResult,
  type ExecutionListOptions,
} from './execution/execution-types.js';

export {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  IDEMPOTENCY_KEY_PATTERN,
  MAX_EXECUTION_INPUT_DEPTH,
  MAX_EXECUTION_INPUT_BYTES,
  validateExecutionTriggerType,
  validateIdempotencyKey,
  deriveNamespacedOutboxIdempotencyKey,
  parseBoundedOptionalJsonValue,
  parseAndValidateExecutionJsonInput,
  computeExecutionRequestFingerprint,
  type BoundedJsonValidationOptions,
  type ExecutionInputCanonicalDescriptor,
  type ParsedExecutionJsonInput,
  type ExecutionRequestFingerprintInput,
} from './execution/execution-validation.js';

export { ExecutionRepository } from './execution/execution.repository.js';

export {
  MAX_WORKER_ID_LENGTH,
  WORKER_ID_PATTERN,
  MAX_EXECUTION_OUTPUT_DEPTH,
  MAX_EXECUTION_OUTPUT_BYTES,
  MAX_EXECUTION_ERROR_CODE_LENGTH,
  EXECUTION_ERROR_CODE_PATTERN,
  DEFAULT_EXECUTION_ERROR_CODE,
  DEFAULT_EXECUTION_ERROR_MESSAGE,
  MAX_EXECUTION_ERROR_DETAILS_DEPTH,
  MAX_EXECUTION_ERROR_DETAILS_BYTES,
  EXECUTION_LIFECYCLE_EVENT_TYPES,
  EXECUTION_LEASE_RECLAIMED_EVENT_TYPE,
  MIN_EXECUTION_LEASE_DURATION_MS,
  DEFAULT_EXECUTION_LEASE_DURATION_MS,
  MAX_EXECUTION_LEASE_DURATION_MS,
  validateExecutionRuntimeContext,
  validateExecutionLeaseDurationMs,
  validateExpectedExecutionLeaseToken,
  parseAndValidateExecutionOutput,
  parseAndSanitizeExecutionError,
  type ExecutionLifecycleEventType,
  type TrustedExecutionRuntimeContext,
  type StartExecutionInput,
  type CompleteExecutionInput,
  type ExecutionFailureInput,
  type FailExecutionInput,
  type ReclaimExecutionLeaseInput,
  type RejectPendingExecutionPreflightInput,
  type RenewExecutionLeaseInput,
  type ExecutionLeaseInfo,
  type ExecutionEventRecord,
  type ExecutionTransitionResult,
  type SanitizedExecutionFailureSummary,
  type ParsedExecutionFailure,
} from './execution/execution-lifecycle-types.js';

export {
  ExecutionTransitionConflictError,
  TERMINAL_EXECUTION_STATUSES,
  DEFERRED_EXECUTION_STATUSES,
  PERMITTED_EXECUTION_TRANSITIONS,
  isTerminalExecutionStatus,
  canTransitionExecutionStatus,
  assertValidExecutionTransition,
  getExecutionLifecycleEventType,
  type ExecutionTransitionConflictReason,
} from './execution/execution-transition-policy.js';

export {
  EXECUTION_EVENT_PAYLOAD_VERSION,
  LLM_INVOCATION_EVENT_TYPES,
  buildExecutionLifecycleEventPayload,
  buildExecutionLeaseReclaimedEventPayload,
  buildNodeAttemptEventPayload,
  buildApprovalEventPayload,
  buildLlmInvocationEventPayload,
  appendExecutionEventTx,
  ExecutionEventRepository,
  type LlmInvocationEventType,
  type AnyExecutionEventType,
  type ExecutionEventListOptions,
  type BuildExecutionLifecycleEventPayloadInput,
  type BuildExecutionLeaseReclaimedEventPayloadInput,
  type BuildNodeAttemptEventPayloadInput,
  type BuildApprovalEventPayloadInput,
  type BuildLlmInvocationEventPayloadInput,
  type AppendExecutionEventInput,
} from './execution/execution-events.js';

export {
  MAX_LLM_PROVIDER_LENGTH,
  MAX_LLM_MODEL_LENGTH,
  MAX_LLM_PROVIDER_RESPONSE_ID_LENGTH,
  SHA256_HEX_PATTERN,
  LlmInvocationConflictError,
  type LlmInvocationRecord,
  type BeginLlmInvocationInput,
  type RecordLlmInvocationResponseInput,
  type CompleteLlmInvocationInput,
  type MarkLlmInvocationOutcomeInput,
  type LlmInvocationTransitionResult,
  type LlmInvocationConflictReason,
} from './llm/llm-invocation-types.js';

export { LlmInvocationRepository } from './llm/llm-invocation.repository.js';

export {
  DEFAULT_DOCUMENT_LEASE_DURATION_MS,
  MIN_DOCUMENT_LEASE_DURATION_MS,
  MAX_DOCUMENT_LEASE_DURATION_MS,
  MAX_RETRIEVAL_TOP_K,
  DEFAULT_RETRIEVAL_TOP_K,
  DocumentLeaseConflictError,
  type DocumentSummaryRecord,
  type DocumentIngestionRecord,
  type DocumentIngestionStateRecord,
  type ExpiredDocumentScanCursor,
  type ExpiredProcessingDocumentEntry,
  type CreateDocumentWithOutboxInput,
  type CreateDocumentWithOutboxResult,
  type DocumentListOptions,
  type ClaimDocumentIngestionResult,
  type UpsertDocumentChunkInput,
  type FinalizeDocumentReadyInput,
  type MarkDocumentFailedInput,
  type MarkExpiredDocumentRecoveryExhaustedInput,
  type MarkExpiredDocumentRecoveryExhaustedResult,
  type SearchSimilarChunksInput,
  type RetrievedDocumentChunk,
  type DocumentLeaseConflictReason,
} from './document/document-types.js';

export {
  CHUNK_INSERT_BATCH_SIZE,
  DOCUMENT_FINALIZE_TX_MAX_WAIT_MS,
  DOCUMENT_FINALIZE_TX_TIMEOUT_MS,
  DocumentRepository,
  validateVectorLiteral,
  validateDocumentLeaseDurationMs,
} from './document/document.repository.js';

export { DocumentRetrievalRepository } from './document/document-retrieval.repository.js';

export {
  DocumentStorageError,
  detectSourceRepositoryRoot,
  isPathInsideDirectory,
  validateStorageRootPath,
  LocalPrivateDocumentStorage,
  type StorageRootValidationOptions,
  type StoredDocumentArtifact,
  type DocumentStorage,
} from './storage/document-storage.js';

export {
  sanitizeDisplayFilename,
  deriveDisplayName,
  validateDocumentUploadBytes,
  type ValidatedDocumentUploadMetadata,
} from './storage/document-file-validation.js';

export { ExecutionLifecycleRepository } from './execution/execution-lifecycle.js';

export {
  NODE_EXECUTION_EVENT_TYPES,
  DEFAULT_MAX_NODE_ATTEMPTS,
  MIN_MAX_NODE_ATTEMPTS,
  MAX_CONFIGURED_NODE_ATTEMPTS,
  MAX_NODE_INPUT_DEPTH,
  MAX_NODE_INPUT_BYTES,
  MAX_NODE_OUTPUT_DEPTH,
  MAX_NODE_OUTPUT_BYTES,
  type NodeExecutionEventType,
  type StartNodeAttemptInput,
  type CompleteNodeAttemptInput,
  type FailNodeAttemptInput,
  type BeginNextNodeAttemptInput,
  type NodeExecutionSummary,
  type NodeExecutionDetail,
  type NodeExecutionTransitionResult,
  type NodeExecutionListOptions,
} from './execution/node-execution-types.js';

export {
  NodeExecutionConflictError,
  TERMINAL_NODE_EXECUTION_STATUSES,
  DEFERRED_NODE_EXECUTION_STATUSES,
  PERMITTED_NODE_EXECUTION_TRANSITIONS,
  isTerminalNodeExecutionStatus,
  canTransitionNodeExecutionStatus,
  assertParentExecutionRunning,
  assertValidNodeAttemptTransition,
  getNodeExecutionEventType,
  type NodeExecutionConflictReason,
  type NodeExecutionConflictDetails,
} from './execution/node-transition-policy.js';

export {
  validatePublishedNodeId,
  validateExpectedAttemptNumber,
  validateMaxNodeAttempts,
  validateNodeExecutionStatusFilter,
  parseAndValidateNodeInput,
  parseAndValidateNodeOutput,
} from './execution/node-execution-validation.js';

export { NodeExecutionRepository } from './execution/node-execution.repository.js';

export {
  APPROVAL_EVENT_TYPES,
  MAX_APPROVAL_PROMPT_LENGTH,
  MAX_APPROVAL_REASON_LENGTH,
  MAX_APPROVAL_ACTION_METADATA_DEPTH,
  MAX_APPROVAL_ACTION_METADATA_BYTES,
  type ApprovalEventType,
  type CreateApprovalRequestInput,
  type DecideApprovalRequestInput,
  type ApprovalRequestSummary,
  type ApprovalRequestDetail,
  type CreateApprovalRequestOutcomeStatus,
  type CreateApprovalRequestResult,
  type ApprovalDecisionResult,
  type ApprovalRequestListOptions,
} from './approval/approval-types.js';

export {
  ApprovalConflictError,
  TERMINAL_APPROVAL_STATUSES,
  DEFERRED_APPROVAL_STATUSES,
  PERMITTED_APPROVAL_TRANSITIONS,
  isTerminalApprovalStatus,
  canTransitionApprovalStatus,
  assertValidApprovalTransition,
  assertApprovalNotExpired,
  getApprovalDecisionEventType,
  type ApprovalConflictReason,
  type ApprovalConflictDetails,
} from './approval/approval-transition-policy.js';

export {
  sanitizeApprovalText,
  validateApprovalPrompt,
  derivePublishedApprovalPrompt,
  validateApprovalExpiresInMinutes,
  validateApprovalStatusFilter,
  parseAndValidateApprovalMetadata,
  parseAndValidateApprovalDecisionPayload,
  type ParsedApprovalDecisionPayload,
} from './approval/approval-validation.js';

export { ApprovalRepository } from './approval/approval.repository.js';

export { AuthRepository } from './auth/auth.repository.js';

export type {
  AuthUserRecord,
  AuthUserCredentialsRecord,
  AuthSessionRecord,
  CreateUserWithSessionInput,
  CreateAuthSessionInput,
  RotateRefreshSessionInput,
  RotateRefreshSessionResult,
} from './auth/auth-types.js';
export { AgentRepository } from './repositories/agent.repository.js';
