import { createHash } from 'node:crypto';
import { DEFAULT_CHUNK_MAX_CHARS, DEFAULT_CHUNK_OVERLAP_CHARS } from '@flowforge/contracts';
import type { ExtractedDocumentPage } from './document-extractor.js';

export interface DocumentChunkingOptions {
  readonly documentId: string;
  readonly maxChunkChars?: number;
  readonly overlapChars?: number;
}

export interface ChunkedDocumentSegment {
  readonly id: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly pageNumber: number | null;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly heading: string | null;
  readonly contentHash: string;
}

const MARKDOWN_HEADING_PATTERN = /^#{1,6}\s+(.+)$/;

export function computeDeterministicChunkId(
  documentId: string,
  chunkIndex: number,
  contentHash: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['chunk_v1', documentId, chunkIndex, contentHash]), 'utf8')
    .digest('hex');
  return `chunk_${digest.slice(0, 32)}`;
}

/**
 * Deterministic, page-aware, structure-preserving chunker.
 * Preserves paragraph boundaries and Markdown headings, splits oversized blocks along
 * sentence/line/word boundaries, applies bounded trailing overlap, and never emits empty chunks.
 */
export function chunkDocumentPages(
  pages: readonly ExtractedDocumentPage[],
  options: DocumentChunkingOptions,
): readonly ChunkedDocumentSegment[] {
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_CHUNK_MAX_CHARS;
  const overlapChars = options.overlapChars ?? DEFAULT_CHUNK_OVERLAP_CHARS;

  if (!Number.isInteger(maxChunkChars) || maxChunkChars < 50) {
    throw new Error('maxChunkChars must be an integer >= 50.');
  }
  if (!Number.isInteger(overlapChars) || overlapChars < 0 || overlapChars >= maxChunkChars) {
    throw new Error('overlapChars must be an integer >= 0 and strictly less than maxChunkChars.');
  }

  const results: ChunkedDocumentSegment[] = [];
  let activeHeading: string | null = null;
  let globalChunkIndex = 0;

  for (const page of pages) {
    const blocks = splitIntoParagraphBlocks(page.text);
    const pageSegments: Array<{
      readonly text: string;
      readonly startOffset: number;
      readonly endOffset: number;
      readonly heading: string | null;
    }> = [];

    let buffer = '';
    let bufferStart = 0;
    let bufferEnd = 0;
    let bufferHeading: string | null = activeHeading;

    const flushBuffer = () => {
      const trimmed = buffer.trim();
      if (trimmed.length === 0) {
        buffer = '';
        return;
      }
      pageSegments.push({
        text: trimmed,
        startOffset: bufferStart,
        endOffset: bufferEnd,
        heading: bufferHeading,
      });

      if (overlapChars > 0) {
        const overlapSlice = computeTrailingOverlap(trimmed, overlapChars);
        if (overlapSlice.length > 0 && overlapSlice.length < trimmed.length) {
          buffer = overlapSlice;
          bufferStart = Math.max(bufferStart, bufferEnd - overlapSlice.length);
          bufferHeading = activeHeading;
          return;
        }
      }
      buffer = '';
    };

    for (const block of blocks) {
      const headingMatch = block.text.split('\n')[0]?.match(MARKDOWN_HEADING_PATTERN);
      if (headingMatch && headingMatch[1]) {
        // Start a fresh section when a Markdown heading appears and buffer already has content.
        if (buffer.trim().length > 0) {
          flushBuffer();
          buffer = '';
        }
        activeHeading = headingMatch[1].trim().slice(0, 200);
        bufferHeading = activeHeading;
      }

      if (block.text.length > maxChunkChars) {
        if (buffer.trim().length > 0) {
          flushBuffer();
          buffer = '';
        }
        const pieces = splitOversizedBlock(block.text, maxChunkChars, overlapChars);
        let pieceCursor = block.startOffset;
        for (const piece of pieces) {
          const pieceStart = pieceCursor;
          const pieceEnd = Math.min(block.endOffset, pieceStart + piece.length);
          pageSegments.push({
            text: piece,
            startOffset: pieceStart,
            endOffset: pieceEnd,
            heading: activeHeading,
          });
          pieceCursor = Math.max(
            pieceStart + 1,
            pieceEnd -
              (overlapChars > 0 ? Math.min(overlapChars, Math.floor(piece.length / 2)) : 0),
          );
        }
        continue;
      }

      const candidate = buffer.length === 0 ? block.text : `${buffer}\n\n${block.text}`;
      if (candidate.length <= maxChunkChars) {
        if (buffer.length === 0) {
          bufferStart = block.startOffset;
          bufferHeading = activeHeading;
        }
        buffer = candidate;
        bufferEnd = block.endOffset;
      } else {
        flushBuffer();
        const afterOverlap = buffer.length === 0 ? block.text : `${buffer}\n\n${block.text}`;
        if (afterOverlap.length <= maxChunkChars) {
          if (buffer.length === 0) {
            bufferStart = block.startOffset;
            bufferHeading = activeHeading;
          }
          buffer = afterOverlap;
          bufferEnd = block.endOffset;
        } else {
          buffer = block.text;
          bufferStart = block.startOffset;
          bufferEnd = block.endOffset;
          bufferHeading = activeHeading;
        }
      }
    }

    if (buffer.trim().length > 0) {
      const trimmed = buffer.trim();
      const prev = pageSegments[pageSegments.length - 1];
      if (!prev || prev.text !== trimmed) {
        pageSegments.push({
          text: trimmed,
          startOffset: bufferStart,
          endOffset: bufferEnd,
          heading: bufferHeading,
        });
      }
    }

    for (const seg of pageSegments) {
      if (seg.text.length === 0) {
        continue;
      }
      const contentHash = createHash('sha256').update(seg.text, 'utf8').digest('hex');
      const id = computeDeterministicChunkId(options.documentId, globalChunkIndex, contentHash);
      results.push({
        id,
        chunkIndex: globalChunkIndex,
        content: seg.text,
        pageNumber: page.pageNumber,
        startOffset: seg.startOffset,
        endOffset: seg.endOffset,
        heading: seg.heading,
        contentHash,
      });
      globalChunkIndex += 1;
    }
  }

  return results;
}

function splitIntoParagraphBlocks(
  text: string,
): Array<{ readonly text: string; readonly startOffset: number; readonly endOffset: number }> {
  const blocks: Array<{ text: string; startOffset: number; endOffset: number }> = [];
  const separator = /\n{2,}/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = separator.exec(text)) !== null) {
    const rawSlice = text.slice(cursor, match.index);
    const trimmed = rawSlice.trim();
    if (trimmed.length > 0) {
      const leadOffset = rawSlice.indexOf(trimmed);
      blocks.push({
        text: trimmed,
        startOffset: cursor + leadOffset,
        endOffset: cursor + leadOffset + trimmed.length,
      });
    }
    cursor = match.index + match[0].length;
  }

  const tail = text.slice(cursor);
  const trimmedTail = tail.trim();
  if (trimmedTail.length > 0) {
    const leadOffset = tail.indexOf(trimmedTail);
    blocks.push({
      text: trimmedTail,
      startOffset: cursor + leadOffset,
      endOffset: cursor + leadOffset + trimmedTail.length,
    });
  }

  return blocks;
}

function splitOversizedBlock(text: string, maxChunkChars: number, overlapChars: number): string[] {
  const units = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((u) => u.trim())
    .filter((u) => u.length > 0);

  const chunks: string[] = [];
  let current = '';

  for (const unit of units) {
    if (unit.length > maxChunkChars) {
      if (current.trim().length > 0) {
        chunks.push(current.trim());
        current = '';
      }
      let start = 0;
      while (start < unit.length) {
        let end = Math.min(unit.length, start + maxChunkChars);
        if (end < unit.length) {
          const lastSpace = unit.lastIndexOf(' ', end);
          if (lastSpace > start + Math.floor(maxChunkChars * 0.5)) {
            end = lastSpace;
          }
        }
        const slice = unit.slice(start, end).trim();
        if (slice.length > 0) {
          chunks.push(slice);
        }
        if (end >= unit.length) {
          break;
        }
        start = Math.max(start + 1, end - overlapChars);
      }
      continue;
    }

    const next = current.length === 0 ? unit : `${current} ${unit}`;
    if (next.length <= maxChunkChars) {
      current = next;
    } else {
      chunks.push(current.trim());
      const overlap = overlapChars > 0 ? computeTrailingOverlap(current.trim(), overlapChars) : '';
      const candidate = overlap.length > 0 ? `${overlap} ${unit}` : unit;
      current = candidate.length <= maxChunkChars ? candidate : unit;
    }
  }

  if (current.trim().length > 0) {
    chunks.push(current.trim());
  }

  return chunks;
}

function computeTrailingOverlap(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length === 0) {
    return '';
  }
  if (text.length <= overlapChars) {
    return text;
  }
  const start = text.length - overlapChars;
  const wordBoundary = text.indexOf(' ', start);
  const adjustedStart =
    wordBoundary !== -1 && wordBoundary < text.length - 1 ? wordBoundary + 1 : start;
  return text.slice(adjustedStart).trim();
}
