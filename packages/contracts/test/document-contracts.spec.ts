import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_CHUNK_OVERLAP_CHARS,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DEFAULT_MAX_DOCUMENT_BYTES,
  DEFAULT_MAX_PDF_PAGES,
  DOCUMENT_DISPLAY_NAME_MAX_LENGTH,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  DOCUMENT_STATUS_VALUES,
  DOCUMENT_SUPPORTED_EXTENSIONS,
  DOCUMENT_SUPPORTED_MIME_TYPES,
  DocumentDisplayNameSchema,
  DocumentListQuerySchema,
  DocumentMimeTypeSchema,
  DocumentStatusSchema,
} from '../src/index.js';

describe('@flowforge/contracts - Document Ingestion Contracts', () => {
  it('defines canonical Phase 3E-A constants', () => {
    expect(DOCUMENT_STATUS_VALUES).toEqual(['PENDING_INGESTION', 'PROCESSING', 'READY', 'FAILED']);
    expect(DOCUMENT_SUPPORTED_MIME_TYPES).toEqual([
      'application/pdf',
      'text/plain',
      'text/markdown',
    ]);
    expect(DOCUMENT_SUPPORTED_EXTENSIONS).toEqual(['.pdf', '.txt', '.md']);
    expect(DEFAULT_MAX_DOCUMENT_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_MAX_PDF_PAGES).toBe(200);
    expect(DEFAULT_CHUNK_MAX_CHARS).toBe(2_000);
    expect(DEFAULT_CHUNK_OVERLAP_CHARS).toBe(200);
    expect(DOCUMENT_EMBEDDING_DIMENSIONS).toBe(768);
    expect(DEFAULT_GEMINI_EMBEDDING_MODEL).toBe('gemini-embedding-2');
  });

  it('accepts valid DocumentStatus and DocumentMimeType values and rejects unsupported values', () => {
    for (const status of DOCUMENT_STATUS_VALUES) {
      expect(DocumentStatusSchema.parse(status)).toBe(status);
    }
    expect(DocumentStatusSchema.safeParse('ARCHIVED').success).toBe(false);

    for (const mime of DOCUMENT_SUPPORTED_MIME_TYPES) {
      expect(DocumentMimeTypeSchema.parse(mime)).toBe(mime);
    }
    expect(DocumentMimeTypeSchema.safeParse('application/zip').success).toBe(false);
    expect(DocumentMimeTypeSchema.safeParse('text/html').success).toBe(false);
  });

  it('validates DocumentListQuerySchema strictly and rejects unknown query parameters', () => {
    const parsed = DocumentListQuerySchema.parse({
      limit: '25',
      status: 'READY',
    });
    expect(parsed.limit).toBe(25);
    expect(parsed.status).toBe('READY');

    expect(DocumentListQuerySchema.safeParse({ status: 'UNKNOWN' }).success).toBe(false);
    expect(DocumentListQuerySchema.safeParse({ workspaceId: 'ws-spoofed' }).success).toBe(false);
    expect(DocumentListQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('validates DocumentDisplayNameSchema bounds and rejects null bytes or whitespace-only values', () => {
    expect(DocumentDisplayNameSchema.parse('Architecture Handbook')).toBe('Architecture Handbook');
    expect(DocumentDisplayNameSchema.safeParse('').success).toBe(false);
    expect(DocumentDisplayNameSchema.safeParse('   ').success).toBe(false);
    expect(DocumentDisplayNameSchema.safeParse('bad\0name').success).toBe(false);
    expect(
      DocumentDisplayNameSchema.safeParse('x'.repeat(DOCUMENT_DISPLAY_NAME_MAX_LENGTH + 1)).success,
    ).toBe(false);
  });
});
