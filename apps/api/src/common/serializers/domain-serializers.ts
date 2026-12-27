import type {
  ContractJsonValue,
  CreateExecutionResponseDto,
  DocumentSummaryDto,
  ExecutionDetailDto,
  ExecutionEventDto,
  ExecutionSummaryDto,
  NodeExecutionSummaryDto,
  PaginatedResponseDto,
  PublishWorkflowAdvisoryDto,
  PublishWorkflowResponseDto,
  WorkflowDetailDto,
  WorkflowSummaryDto,
  WorkflowVersionDetailDto,
  WorkflowVersionSummaryDto,
  WorkspaceDto,
} from '@flowforge/contracts';
import type {
  AccessibleWorkspaceSummary,
  CreateExecutionRequestResult,
  DocumentSummaryRecord,
  ExecutionDetail,
  ExecutionEventRecord,
  ExecutionSummary,
  NodeExecutionSummary,
  PaginatedResult,
  PublishedWorkflowVersionDetail,
  PublishedWorkflowVersionSummary,
  PublishWorkflowResult,
  WorkflowDraftDetail,
  WorkflowSummary,
} from '@flowforge/database';

/**
 * Converts Prisma JSON values into strictly read-only contract JSON types without mutating values.
 */
export function toContractJsonValue(value: unknown): ContractJsonValue {
  return value as ContractJsonValue;
}

export function serializePaginatedResult<TInput, TOutput>(
  result: PaginatedResult<TInput>,
  mapper: (item: TInput) => TOutput,
): PaginatedResponseDto<TOutput> {
  return {
    items: result.items.map(mapper),
    nextCursor: result.nextCursor,
    hasMore: result.hasMore,
  };
}

export function serializeWorkspace(workspace: AccessibleWorkspaceSummary): WorkspaceDto {
  return {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    role: workspace.role,
    createdAt: workspace.createdAt.toISOString(),
    updatedAt: workspace.updatedAt.toISOString(),
  };
}

export function serializeWorkflowSummary(workflow: WorkflowSummary): WorkflowSummaryDto {
  return {
    id: workflow.id,
    workspaceId: workflow.workspaceId,
    name: workflow.name,
    description: workflow.description,
    createdById: workflow.createdById,
    createdAt: workflow.createdAt.toISOString(),
    updatedAt: workflow.updatedAt.toISOString(),
  };
}

export function serializeWorkflowDetail(workflow: WorkflowDraftDetail): WorkflowDetailDto {
  return {
    ...serializeWorkflowSummary(workflow),
    draftGraph: workflow.draftGraph === null ? null : toContractJsonValue(workflow.draftGraph),
  };
}

export function serializeWorkflowVersionSummary(
  version: PublishedWorkflowVersionSummary,
): WorkflowVersionSummaryDto {
  return {
    id: version.id,
    workflowId: version.workflowId,
    versionNumber: version.versionNumber,
    createdAt: version.createdAt.toISOString(),
  };
}

export function serializeWorkflowVersionDetail(
  version: PublishedWorkflowVersionDetail,
): WorkflowVersionDetailDto {
  return {
    ...serializeWorkflowVersionSummary(version),
    definition: toContractJsonValue(version.definition),
  };
}

export function serializePublishWorkflowResult(
  result: PublishWorkflowResult,
): PublishWorkflowResponseDto {
  const advisories: PublishWorkflowAdvisoryDto[] = result.advisories.map((advisory) => ({
    code: advisory.code,
    path: advisory.path,
    message: advisory.message,
  }));

  return {
    status: result.status,
    workflowId: result.workflowId,
    workflowVersionId: result.workflowVersionId,
    versionNumber: result.versionNumber,
    definition: toContractJsonValue(result.definition),
    advisories,
    topologicalNodeIds: result.topologicalNodeIds,
    createdAt: result.createdAt.toISOString(),
  };
}

export function serializeExecutionSummary(execution: ExecutionSummary): ExecutionSummaryDto {
  return {
    id: execution.id,
    workspaceId: execution.workspaceId,
    workflowId: execution.workflowId,
    workflowVersionId: execution.workflowVersionId,
    status: execution.status,
    triggerType: execution.triggerType,
    startedAt: execution.startedAt ? execution.startedAt.toISOString() : null,
    completedAt: execution.completedAt ? execution.completedAt.toISOString() : null,
    createdAt: execution.createdAt.toISOString(),
  };
}

export function serializeExecutionDetail(execution: ExecutionDetail): ExecutionDetailDto {
  return {
    ...serializeExecutionSummary(execution),
    input: execution.input === null ? null : toContractJsonValue(execution.input),
    output: execution.output === null ? null : toContractJsonValue(execution.output),
    error: execution.error === null ? null : toContractJsonValue(execution.error),
  };
}

export function serializeCreateExecutionResult(
  result: CreateExecutionRequestResult,
): CreateExecutionResponseDto {
  return {
    idempotencyStatus: result.status,
    execution: serializeExecutionDetail(result.execution),
    outboxEventId: result.outboxEventId,
  };
}

export function serializeExecutionEvent(event: ExecutionEventRecord): ExecutionEventDto {
  return {
    id: event.id,
    executionId: event.executionId,
    type: event.type,
    payload: toContractJsonValue(event.payload),
    sequence: event.sequence,
    createdAt: event.createdAt.toISOString(),
  };
}

export function serializeNodeExecutionSummary(
  nodeExecution: NodeExecutionSummary,
): NodeExecutionSummaryDto {
  return {
    id: nodeExecution.id,
    executionId: nodeExecution.executionId,
    nodeId: nodeExecution.nodeId,
    nodeType: nodeExecution.nodeType,
    status: nodeExecution.status,
    attempt: nodeExecution.attempt,
    startedAt: nodeExecution.startedAt ? nodeExecution.startedAt.toISOString() : null,
    completedAt: nodeExecution.completedAt ? nodeExecution.completedAt.toISOString() : null,
    createdAt: nodeExecution.createdAt.toISOString(),
    updatedAt: nodeExecution.updatedAt.toISOString(),
  };
}

/**
 * Serializes workspace document metadata strictly without storageKey, paths, vectors, or secrets.
 */
export function serializeDocumentSummary(document: DocumentSummaryRecord): DocumentSummaryDto {
  return {
    id: document.id,
    workspaceId: document.workspaceId,
    uploadedById: document.uploadedById,
    displayName: document.displayName,
    originalFilename: document.originalFilename,
    mimeType: document.mimeType,
    fileSizeBytes: document.fileSizeBytes,
    sha256: document.sha256,
    status: document.status,
    pageCount: document.pageCount,
    extractedCharacterCount: document.extractedCharacterCount,
    chunkCount: document.chunkCount,
    embeddingModel: document.embeddingModel,
    embeddingDimensions: document.embeddingDimensions,
    parserVersion: document.parserVersion,
    failureCode: document.failureCode,
    failureMessage: document.failureMessage,
    createdAt: document.createdAt.toISOString(),
    updatedAt: document.updatedAt.toISOString(),
    completedAt: document.completedAt ? document.completedAt.toISOString() : null,
  };
}
