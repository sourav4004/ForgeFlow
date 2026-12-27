import { DEFAULT_MAX_PDF_PAGES, type DocumentMimeTypeDto } from '@flowforge/contracts';
import { extractText, getDocumentProxy } from 'unpdf';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface ExtractedDocumentPage {
  readonly pageNumber: number | null;
  readonly text: string;
}

export interface ExtractedDocumentResult {
  readonly pageCount: number | null;
  readonly pages: readonly ExtractedDocumentPage[];
  readonly extractedCharacterCount: number;
}

export class DocumentExtractionError extends Error {
  public readonly code:
    | 'UNSUPPORTED_MIME_TYPE'
    | 'INVALID_UTF8'
    | 'INVALID_PDF'
    | 'PDF_PAGE_LIMIT_EXCEEDED'
    | 'OCR_NOT_SUPPORTED'
    | 'EMPTY_EXTRACTED_TEXT'
    | 'EXTRACTION_ABORTED';

  constructor(code: DocumentExtractionError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DocumentExtractionError';
    this.code = code;
  }
}

export function normalizeExtractedText(raw: string): string {
  const withoutNulls = raw.replace(/\0/g, '');
  const unifiedNewlines = withoutNulls.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Trim trailing spaces per line and collapse 4+ consecutive blank lines while preserving tables/paragraphs.
  const lines = unifiedNewlines.split('\n').map((line) => line.replace(/[ \t]+$/g, ''));
  return lines
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

async function releasePdfProxy(pdf: Awaited<ReturnType<typeof getDocumentProxy>>): Promise<void> {
  const maybeTask = (pdf as { loadingTask?: { destroy?: () => Promise<void> | void } }).loadingTask;
  if (maybeTask && typeof maybeTask.destroy === 'function') {
    await Promise.resolve(maybeTask.destroy()).catch(() => undefined);
    return;
  }
  const maybeDestroy = (pdf as { destroy?: () => Promise<void> | void }).destroy;
  if (typeof maybeDestroy === 'function') {
    await Promise.resolve(maybeDestroy.call(pdf)).catch(() => undefined);
  }
}

/**
 * Extracts normalized page-aware text from PDF, UTF-8 TXT, or Markdown buffers locally.
 * Inspects PDF page count via `getDocumentProxy` BEFORE extracting text and releases proxy
 * resources on both success and failure. Performs zero external requests and zero OCR.
 */
export async function extractDocumentPages(
  bytes: Uint8Array,
  mimeType: DocumentMimeTypeDto,
  options?: { readonly maxPdfPages?: number; readonly signal?: AbortSignal },
): Promise<ExtractedDocumentResult> {
  const maxPdfPages = options?.maxPdfPages ?? DEFAULT_MAX_PDF_PAGES;

  if (options?.signal?.aborted) {
    throw new DocumentExtractionError(
      'EXTRACTION_ABORTED',
      'Document extraction was cancelled before starting.',
    );
  }

  if (mimeType === 'application/pdf') {
    let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
    try {
      pdf = await getDocumentProxy(new Uint8Array(bytes));
    } catch (error) {
      throw new DocumentExtractionError(
        'INVALID_PDF',
        'Failed to parse PDF document content. Ensure the file is a valid, unencrypted PDF.',
        { cause: error },
      );
    }

    try {
      const totalPages = pdf.numPages;
      if (!Number.isInteger(totalPages) || totalPages <= 0) {
        throw new DocumentExtractionError('INVALID_PDF', 'PDF document contains no valid pages.');
      }
      if (totalPages > maxPdfPages) {
        throw new DocumentExtractionError(
          'PDF_PAGE_LIMIT_EXCEEDED',
          `PDF page count (${totalPages}) exceeds the configured maximum of ${maxPdfPages} pages.`,
        );
      }

      if (options?.signal?.aborted) {
        throw new DocumentExtractionError(
          'EXTRACTION_ABORTED',
          'PDF extraction was cancelled before reading page text.',
        );
      }

      let parsed: { readonly totalPages: number; readonly text: string[] };
      try {
        parsed = await extractText(pdf, { mergePages: false });
      } catch (error) {
        throw new DocumentExtractionError(
          'INVALID_PDF',
          'Failed to parse PDF document content. Ensure the file is a valid, unencrypted PDF.',
          { cause: error },
        );
      }

      const pages: ExtractedDocumentPage[] = [];
      let totalChars = 0;

      for (let i = 0; i < parsed.text.length; i += 1) {
        if (options?.signal?.aborted) {
          throw new DocumentExtractionError(
            'EXTRACTION_ABORTED',
            'PDF extraction was cancelled during page normalization.',
          );
        }
        const normalized = normalizeExtractedText(parsed.text[i] ?? '');
        if (normalized.length > 0) {
          pages.push({ pageNumber: i + 1, text: normalized });
          totalChars += normalized.length;
        }
      }

      if (pages.length === 0 || totalChars === 0) {
        throw new DocumentExtractionError(
          'OCR_NOT_SUPPORTED',
          'PDF contains no extractable text layer. Scanned image PDFs require OCR, which is not supported yet.',
        );
      }

      return {
        pageCount: totalPages,
        pages,
        extractedCharacterCount: totalChars,
      };
    } finally {
      await releasePdfProxy(pdf);
    }
  }

  if (mimeType === 'text/plain' || mimeType === 'text/markdown') {
    let decoded: string;
    try {
      decoded = utf8Decoder.decode(bytes);
    } catch (error) {
      throw new DocumentExtractionError(
        'INVALID_UTF8',
        'Text document could not be decoded as valid UTF-8.',
        { cause: error },
      );
    }

    const normalized = normalizeExtractedText(decoded);
    if (normalized.length === 0) {
      throw new DocumentExtractionError(
        'EMPTY_EXTRACTED_TEXT',
        'Document contains no readable text content.',
      );
    }

    return {
      pageCount: null,
      pages: [{ pageNumber: null, text: normalized }],
      extractedCharacterCount: normalized.length,
    };
  }

  throw new DocumentExtractionError(
    'UNSUPPORTED_MIME_TYPE',
    `Unsupported document MIME type '${String(mimeType)}'.`,
  );
}
