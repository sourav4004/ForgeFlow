import { type Prisma } from '../client.js';

export const EXECUTION_AGGREGATE_TYPE = 'Execution' as const;
export const EXECUTION_REQUESTED_EVENT_TYPE = 'EXECUTION_REQUESTED' as const;
export const EXECUTION_REQUESTED_PAYLOAD_VERSION = 1 as const;

/**
 * Versioned JSON payload stored in OutboxEvent for EXECUTION_REQUESTED.
 * Intentionally excludes raw execution input so sensitive payloads remain only on Execution.input.
 */
export interface ExecutionRequestedOutboxPayload {
  readonly schemaVersion: typeof EXECUTION_REQUESTED_PAYLOAD_VERSION;
  readonly executionId: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly triggerType: string;
  readonly requestedByUserId: string;
  readonly requestFingerprint: string;
}

export interface BuildExecutionRequestedOutboxPayloadInput {
  readonly executionId: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly triggerType: string;
  readonly requestedByUserId: string;
  readonly requestFingerprint: string;
}

export function buildExecutionRequestedOutboxPayload(
  input: BuildExecutionRequestedOutboxPayloadInput,
): Prisma.InputJsonObject {
  const payload: ExecutionRequestedOutboxPayload = {
    schemaVersion: EXECUTION_REQUESTED_PAYLOAD_VERSION,
    executionId: input.executionId,
    workspaceId: input.workspaceId,
    workflowId: input.workflowId,
    workflowVersionId: input.workflowVersionId,
    triggerType: input.triggerType,
    requestedByUserId: input.requestedByUserId,
    requestFingerprint: input.requestFingerprint,
  };

  return payload as unknown as Prisma.InputJsonObject;
}

export const DOCUMENT_AGGREGATE_TYPE = 'Document' as const;
export const DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE = 'DOCUMENT_INGESTION_REQUESTED' as const;
export const DOCUMENT_INGESTION_PAYLOAD_VERSION = 1 as const;

/**
 * Minimal identifier-only OutboxEvent payload for document ingestion.
 * Intentionally excludes file bytes, text content, storage paths, API keys, and vectors.
 */
export interface DocumentIngestionRequestedOutboxPayload {
  readonly schemaVersion: typeof DOCUMENT_INGESTION_PAYLOAD_VERSION;
  readonly documentId: string;
}

export function buildDocumentIngestionRequestedOutboxPayload(input: {
  readonly documentId: string;
}): Prisma.InputJsonObject {
  const payload: DocumentIngestionRequestedOutboxPayload = {
    schemaVersion: DOCUMENT_INGESTION_PAYLOAD_VERSION,
    documentId: input.documentId,
  };

  return payload as unknown as Prisma.InputJsonObject;
}
