import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  DOCUMENT_DISPLAY_NAME_MAX_LENGTH,
  DOCUMENT_FILENAME_MAX_LENGTH,
  type DocumentMimeTypeDto,
} from '@flowforge/contracts';
import { extname } from 'node:path';
import { ValidationFailedError } from '../errors/repository-errors.js';

const PDF_SIGNATURE = Buffer.from('%PDF-', 'ascii');
const PE_EXECUTABLE_SIGNATURE = Buffer.from('MZ', 'ascii');
const ELF_EXECUTABLE_SIGNATURE = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const ZIP_ARCHIVE_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface ValidatedDocumentUploadMetadata {
  readonly originalFilename: string;
  readonly displayName: string;
  readonly mimeType: DocumentMimeTypeDto;
  readonly fileSizeBytes: number;
}

/**
 * Strips directory paths, control characters, and unsafe filename artifacts for safe display metadata.
 * Never used as a filesystem storage path.
 */
export function sanitizeDisplayFilename(rawFilename: string | undefined): string {
  const raw = (rawFilename ?? '').replace(/\\/g, '/');
  const base = raw.split('/').pop() ?? '';
  let cleaned = '';
  for (let i = 0; i < base.length; i += 1) {
    const code = base.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      continue;
    }
    cleaned += base[i];
  }
  const normalized = cleaned
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const safe = normalized.replace(/^\.+/, '').slice(0, DOCUMENT_FILENAME_MAX_LENGTH);
  return safe.length > 0 ? safe : 'document';
}

export function deriveDisplayName(
  requestedDisplayName: string | undefined,
  sanitizedFilename: string,
): string {
  const trimmed = requestedDisplayName?.trim() ?? '';
  if (trimmed.length > 0) {
    if (trimmed.includes('\0') || trimmed.length > DOCUMENT_DISPLAY_NAME_MAX_LENGTH) {
      throw new ValidationFailedError('Invalid displayName.', [
        {
          path: ['displayName'],
          message: `displayName must be 1..${DOCUMENT_DISPLAY_NAME_MAX_LENGTH} characters without null bytes.`,
        },
      ]);
    }
    return trimmed;
  }
  const ext = extname(sanitizedFilename);
  const withoutExt =
    ext.length > 0 ? sanitizedFilename.slice(0, -ext.length).trim() : sanitizedFilename;
  return (withoutExt || sanitizedFilename).slice(0, DOCUMENT_DISPLAY_NAME_MAX_LENGTH);
}

/**
 * Strictly validates uploaded document extension, MIME type, byte size, magic bytes,
 * and UTF-8 decodability before persisting to private storage.
 */
export function validateDocumentUploadBytes(input: {
  readonly originalFilename: string | undefined;
  readonly declaredMimeType: string | undefined;
  readonly displayName?: string | undefined;
  readonly bytes: Uint8Array;
  readonly maxBytes?: number;
}): ValidatedDocumentUploadMetadata {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const sanitizedFilename = sanitizeDisplayFilename(input.originalFilename);
  const ext = extname(sanitizedFilename).toLowerCase();
  const mime = (input.declaredMimeType ?? '').split(';')[0]!.trim().toLowerCase();

  if (input.bytes.byteLength <= 0) {
    throw new ValidationFailedError('Uploaded document file is empty.', [
      { path: ['file'], message: 'Uploaded file must contain non-empty content.' },
    ]);
  }
  if (input.bytes.byteLength > maxBytes) {
    throw new ValidationFailedError(
      `Uploaded document exceeds maximum size of ${maxBytes} bytes.`,
      [{ path: ['file'], message: `File size must not exceed ${maxBytes} bytes.` }],
    );
  }

  const header = Buffer.from(input.bytes.subarray(0, Math.min(8, input.bytes.byteLength)));
  if (
    hasPrefix(header, PE_EXECUTABLE_SIGNATURE) ||
    hasPrefix(header, ELF_EXECUTABLE_SIGNATURE) ||
    hasPrefix(header, ZIP_ARCHIVE_SIGNATURE)
  ) {
    throw new ValidationFailedError('Executable or archive files are not permitted.', [
      { path: ['file'], message: 'Only PDF, UTF-8 TXT, and Markdown documents are supported.' },
    ]);
  }

  let canonicalMime: DocumentMimeTypeDto;

  if (ext === '.pdf') {
    if (mime !== 'application/pdf') {
      throw new ValidationFailedError('PDF upload must declare MIME type application/pdf.', [
        { path: ['mimeType'], message: `Unexpected MIME type '${mime}' for .pdf upload.` },
      ]);
    }
    if (!hasPrefix(header, PDF_SIGNATURE)) {
      throw new ValidationFailedError(
        'Uploaded .pdf file does not contain a valid PDF signature.',
        [{ path: ['file'], message: 'File content must start with %PDF- signature.' }],
      );
    }
    canonicalMime = 'application/pdf';
  } else if (ext === '.txt' || ext === '.md') {
    const allowedTextMimes =
      ext === '.txt' ? new Set(['text/plain']) : new Set(['text/markdown', 'text/plain']);
    if (!allowedTextMimes.has(mime)) {
      throw new ValidationFailedError(
        `Unsupported MIME type '${mime}' for ${ext} document upload.`,
        [
          {
            path: ['mimeType'],
            message: `${ext} uploads require MIME type ${[...allowedTextMimes].join(' or ')}.`,
          },
        ],
      );
    }
    if (hasPrefix(header, PDF_SIGNATURE)) {
      throw new ValidationFailedError('PDF content does not match declared text extension.', [
        { path: ['file'], message: 'Use .pdf extension for PDF documents.' },
      ]);
    }

    let decoded: string;
    try {
      decoded = utf8Decoder.decode(input.bytes);
    } catch {
      throw new ValidationFailedError('Text document must be valid UTF-8.', [
        { path: ['file'], message: 'Failed to decode uploaded file as strict UTF-8 text.' },
      ]);
    }

    if (decoded.includes('\0')) {
      throw new ValidationFailedError('Text document must not contain binary null bytes.', [
        { path: ['file'], message: 'Binary content is not allowed in text/markdown uploads.' },
      ]);
    }
    if (decoded.trim().length === 0) {
      throw new ValidationFailedError('Text document contains no readable content.', [
        { path: ['file'], message: 'Uploaded document must contain non-whitespace text.' },
      ]);
    }

    canonicalMime = ext === '.md' ? 'text/markdown' : 'text/plain';
  } else {
    throw new ValidationFailedError(
      'Unsupported document file extension. Allowed extensions: .pdf, .txt, .md.',
      [{ path: ['file'], message: 'Only .pdf, .txt, and .md documents are supported.' }],
    );
  }

  return {
    originalFilename: sanitizedFilename,
    displayName: deriveDisplayName(input.displayName, sanitizedFilename),
    mimeType: canonicalMime,
    fileSizeBytes: input.bytes.byteLength,
  };
}

function hasPrefix(buffer: Buffer, prefix: Buffer): boolean {
  if (buffer.byteLength < prefix.byteLength) {
    return false;
  }
  return buffer.subarray(0, prefix.byteLength).equals(prefix);
}
