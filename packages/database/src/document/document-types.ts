import {
  DEFAULT_RETRIEVAL_TOP_K,
  MAX_RETRIEVAL_TOP_K,
  type DocumentMimeTypeDto,
} from '@flowforge/contracts';
import { type DocumentStatus } from '../client.js';
import { type PaginationOptions } from '../repositories/pagination.js';

export const DEFAULT_DOCUMENT_LEASE_DURATION_MS = 60_000;
export const MIN_DOCUMENT_LEASE_DURATION_MS = 1_000;
export const MAX_DOCUMENT_LEASE_DURATION_MS = 600_000;

export { DEFAULT_RETRIEVAL_TOP_K, MAX_RETRIEVAL_TOP_K };

/**
 * Public workspace-safe Document projection.
 * Excludes physical `storageKey` and internal worker lease fields.
 */
export interface DocumentSummaryRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly uploadedById: string;
  readonly displayName: string;
  readonly originalFilename: string;
  readonly mimeType: DocumentMimeTypeDto;
  readonly fileSizeBytes: number;
  readonly sha256: string;
  readonly status: DocumentStatus;
  readonly pageCount: number | null;
  readonly extractedCharacterCount: number | null;
  readonly chunkCount: number;
  readonly embeddingModel: string | null;
  readonly embeddingDimensions: number | null;
  readonly parserVersion: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
}

/**
 * Internal worker-only Document projection including private `storageKey` and lease fields.
 */
export interface DocumentIngestionRecord extends DocumentSummaryRecord {
  readonly storageKey: string;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: Date | null;
}

export interface CreateDocumentWithOutboxInput {
  readonly displayName: string;
  readonly originalFilename: string;
  readonly mimeType: DocumentMimeTypeDto;
  readonly fileSizeBytes: number;
  readonly sha256: string;
  readonly storageKey: string;
}

export interface CreateDocumentWithOutboxResult {
  readonly document: DocumentSummaryRecord;
  readonly outboxEventId: string;
}

export interface DocumentListOptions extends PaginationOptions {
  readonly status?: DocumentStatus;
}

export interface ExpiredDocumentScanCursor {
  readonly leaseExpiresAt: Date;
  readonly id: string;
}

export interface ExpiredProcessingDocumentEntry {
  readonly id: string;
  readonly leaseExpiresAt: Date;
}

export interface DocumentIngestionStateRecord {
  readonly status: DocumentStatus;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly isLeaseActive: boolean;
  readonly summary: DocumentSummaryRecord;
}

export interface ClaimDocumentIngestionResult {
  readonly outcome:
    'claimed' | 'skipped_ready' | 'skipped_failed' | 'skipped_active_lease' | 'not_found';
  readonly document?: DocumentIngestionRecord;
  readonly leaseToken?: string;
}

export interface UpsertDocumentChunkInput {
  readonly id: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly pageNumber: number | null;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
  readonly heading: string | null;
  readonly contentHash: string;
  readonly embeddingModel: string;
  readonly embeddingDimensions: number;
  readonly embedding: readonly number[];
}

export interface FinalizeDocumentReadyInput {
  readonly documentId: string;
  readonly expectedLeaseToken: string;
  readonly pageCount: number | null;
  readonly extractedCharacterCount: number;
  readonly embeddingModel: string;
  readonly embeddingDimensions: number;
  readonly parserVersion: string;
  readonly chunks: readonly UpsertDocumentChunkInput[];
}

export interface MarkDocumentFailedInput {
  readonly documentId: string;
  readonly expectedLeaseToken: string;
  readonly failureCode: string;
  readonly failureMessage: string;
  readonly pageCount?: number | null;
  readonly extractedCharacterCount?: number | null;
  readonly parserVersion?: string | null;
}

export interface MarkExpiredDocumentRecoveryExhaustedInput {
  readonly documentId: string;
  readonly expectedLeaseOwner: string | null;
  readonly expectedLeaseToken: string | null;
  readonly failureCode?: string;
  readonly failureMessage?: string;
}

export type MarkExpiredDocumentRecoveryExhaustedResult =
  | { readonly outcome: 'marked_failed'; readonly document: DocumentSummaryRecord }
  | {
      readonly outcome:
        | 'skipped_not_found'
        | 'skipped_not_processing'
        | 'skipped_lease_active'
        | 'skipped_lease_changed';
      readonly currentStatus?: DocumentStatus;
    };

export interface SearchSimilarChunksInput {
  readonly workspaceId: string;
  readonly embeddingModel: string;
  readonly embeddingDimensions: number;
  readonly queryEmbedding: readonly number[];
  readonly documentIds?: readonly string[];
  readonly topK?: number;
  readonly minSimilarity?: number;
}

/**
 * Public retrieval result containing chunk content, source metadata, and similarity score.
 * Intentionally excludes raw embedding arrays.
 */
export interface RetrievedDocumentChunk {
  readonly id: string;
  readonly documentId: string;
  readonly documentDisplayName: string;
  readonly originalFilename: string;
  readonly mimeType: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly pageNumber: number | null;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
  readonly heading: string | null;
  readonly contentHash: string;
  readonly embeddingModel: string;
  readonly embeddingDimensions: number;
  readonly distance: number;
  readonly similarity: number;
}

export type DocumentLeaseConflictReason = 'LEASE_CONFLICT' | 'NOT_PROCESSING' | 'NOT_FOUND';

export class DocumentLeaseConflictError extends Error {
  public readonly reason: DocumentLeaseConflictReason;

  constructor(reason: DocumentLeaseConflictReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DocumentLeaseConflictError';
    this.reason = reason;
  }
}
