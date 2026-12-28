import { z } from 'zod';
import {
  CursorPaginationQuerySchema,
  type PaginatedResponseDto,
} from '../api/api-pagination-contracts.js';

export const DOCUMENT_STATUS_VALUES = [
  'PENDING_INGESTION',
  'PROCESSING',
  'READY',
  'FAILED',
] as const;
export type DocumentStatusDto = (typeof DOCUMENT_STATUS_VALUES)[number];

export const DOCUMENT_SUPPORTED_MIME_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
] as const;
export type DocumentMimeTypeDto = (typeof DOCUMENT_SUPPORTED_MIME_TYPES)[number];

export const DOCUMENT_SUPPORTED_EXTENSIONS = ['.pdf', '.txt', '.md'] as const;

export const DEFAULT_MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 200;
export const DEFAULT_CHUNK_MAX_CHARS = 2_000;
export const DEFAULT_CHUNK_OVERLAP_CHARS = 200;
export const DOCUMENT_EMBEDDING_DIMENSIONS = 768;
export const DEFAULT_GEMINI_EMBEDDING_MODEL = 'gemini-embedding-2';
export const DOCUMENT_PARSER_VERSION = 'v1-unpdf-text-2000x200';
export const DOCUMENT_DISPLAY_NAME_MAX_LENGTH = 200;
export const DOCUMENT_FILENAME_MAX_LENGTH = 255;

export const MIN_RETRIEVAL_TOP_K = 1;
export const DEFAULT_RETRIEVAL_TOP_K = 5;
export const MAX_RETRIEVAL_TOP_K = 50;
export const RETRIEVAL_MIN_SIMILARITY_MIN = -1;
export const RETRIEVAL_MIN_SIMILARITY_MAX = 1;

export const DocumentStatusSchema = z.enum(DOCUMENT_STATUS_VALUES);
export const DocumentMimeTypeSchema = z.enum(DOCUMENT_SUPPORTED_MIME_TYPES);

export const DocumentListQuerySchema = CursorPaginationQuerySchema.extend({
  status: DocumentStatusSchema.optional(),
}).strict();

export type DocumentListQueryDto = z.infer<typeof DocumentListQuerySchema>;

export const DocumentDisplayNameSchema = z
  .string()
  .min(1, 'Display name must not be empty.')
  .max(
    DOCUMENT_DISPLAY_NAME_MAX_LENGTH,
    `Display name must not exceed ${DOCUMENT_DISPLAY_NAME_MAX_LENGTH} characters.`,
  )
  .refine((val) => val.trim().length > 0 && !val.includes('\0'), {
    message: 'Display name must be a non-empty string without null bytes.',
  });

/**
 * Public workspace-scoped document metadata DTO.
 * Intentionally excludes physical `storageKey`, disk paths, API keys, and vector embeddings.
 */
export interface DocumentSummaryDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly uploadedById: string;
  readonly displayName: string;
  readonly originalFilename: string;
  readonly mimeType: DocumentMimeTypeDto;
  readonly fileSizeBytes: number;
  readonly sha256: string;
  readonly status: DocumentStatusDto;
  readonly pageCount: number | null;
  readonly extractedCharacterCount: number | null;
  readonly chunkCount: number;
  readonly embeddingModel: string | null;
  readonly embeddingDimensions: number | null;
  readonly parserVersion: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export type DocumentDetailDto = DocumentSummaryDto;

export type DocumentListResponseDto = PaginatedResponseDto<DocumentSummaryDto>;

export interface DocumentUploadResponseDto {
  readonly document: DocumentSummaryDto;
  readonly outboxEventId: string;
}
