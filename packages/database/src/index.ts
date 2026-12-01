export * from './client.js';
export * from './safety.js';

export {
  RepositoryError,
  AccessDeniedError,
  ResourceNotFoundError,
  ValidationFailedError,
  ConflictError,
  mapPrismaRepositoryError,
  type RepositoryErrorCode,
  type RepositoryValidationIssue,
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
  type AccessibleWorkspaceSummary,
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
  type ExecutionRequestedOutboxPayload,
  type BuildExecutionRequestedOutboxPayloadInput,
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
  parseAndValidateExecutionJsonInput,
  computeExecutionRequestFingerprint,
  type ExecutionInputCanonicalDescriptor,
  type ParsedExecutionJsonInput,
  type ExecutionRequestFingerprintInput,
} from './execution/execution-validation.js';

export { ExecutionRepository } from './execution/execution.repository.js';
