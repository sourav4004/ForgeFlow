import { DOCUMENT_EMBEDDING_DIMENSIONS } from '@flowforge/contracts';
import { DocumentStatus, Prisma, type PrismaClient } from '../client.js';
import { assertValidResourceId } from '../access/workspace-access.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import { validateVectorLiteral } from './document.repository.js';
import {
  DEFAULT_RETRIEVAL_TOP_K,
  MAX_RETRIEVAL_TOP_K,
  type RetrievedDocumentChunk,
  type SearchSimilarChunksInput,
} from './document-types.js';

interface RawSimilarityRow {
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
  readonly distance: number | string;
}

/**
 * Worker-side tenant-isolated pgvector cosine similarity retrieval repository.
 *
 * SECURITY & CORRECTNESS INVARIANTS:
 * - Strictly filters by `workspaceId`, `Document.status = 'READY'`, exact `embeddingModel`,
 *   and exact `embeddingDimensions = 768` so incompatible vectors are never mixed.
 * - Uses exact parameterized cosine distance (`<=>`) rather than approximate HNSW scanning
 *   to eliminate cross-tenant filter under-recall on smaller datasets.
 * - Never interpolates user strings, workspace IDs, document IDs, or vector literals into SQL.
 * - Never returns raw embedding arrays.
 */
export class DocumentRetrievalRepository {
  constructor(private readonly prisma: PrismaClient) {}

  public async searchSimilarChunks(
    input: SearchSimilarChunksInput,
  ): Promise<readonly RetrievedDocumentChunk[]> {
    const workspaceId = assertValidResourceId(input.workspaceId, 'workspaceId');
    const embeddingModel = input.embeddingModel?.trim() ?? '';
    if (embeddingModel.length === 0) {
      throw new ValidationFailedError('embeddingModel is required for similarity search.', [
        { path: ['embeddingModel'], message: 'embeddingModel must be a non-empty string.' },
      ]);
    }
    if (input.embeddingDimensions !== DOCUMENT_EMBEDDING_DIMENSIONS) {
      throw new ValidationFailedError(
        `Incompatible embedding dimensions. Expected ${DOCUMENT_EMBEDDING_DIMENSIONS}.`,
        [
          {
            path: ['embeddingDimensions'],
            message: `Expected ${DOCUMENT_EMBEDDING_DIMENSIONS}; received ${input.embeddingDimensions}.`,
          },
        ],
      );
    }

    const vectorLiteral = validateVectorLiteral(input.queryEmbedding, input.embeddingDimensions);

    const topK = input.topK ?? DEFAULT_RETRIEVAL_TOP_K;
    if (!Number.isInteger(topK) || topK < 1 || topK > MAX_RETRIEVAL_TOP_K) {
      throw new ValidationFailedError(
        `topK must be an integer between 1 and ${MAX_RETRIEVAL_TOP_K}.`,
        [
          {
            path: ['topK'],
            message: `topK must be an integer between 1 and ${MAX_RETRIEVAL_TOP_K}.`,
          },
        ],
      );
    }

    if (
      input.minSimilarity !== undefined &&
      (typeof input.minSimilarity !== 'number' ||
        !Number.isFinite(input.minSimilarity) ||
        input.minSimilarity < -1 ||
        input.minSimilarity > 1)
    ) {
      throw new ValidationFailedError('minSimilarity must be a finite number between -1 and 1.', [
        { path: ['minSimilarity'], message: 'minSimilarity must be within [-1, 1].' },
      ]);
    }

    const hasDocFilter = input.documentIds !== undefined;
    const docIds = hasDocFilter
      ? input.documentIds!.map((id) => assertValidResourceId(id, 'documentId'))
      : [];

    if (hasDocFilter && docIds.length === 0) {
      return [];
    }

    const docFilterSql = hasDocFilter
      ? Prisma.sql`AND c."documentId" IN (${Prisma.join(docIds)})`
      : Prisma.empty;

    const minSimSql =
      input.minSimilarity !== undefined
        ? Prisma.sql`AND (1 - (c."embedding" <=> ${vectorLiteral}::vector(768))) >= ${input.minSimilarity}`
        : Prisma.empty;

    const rows = await this.prisma.$queryRaw<RawSimilarityRow[]>(
      Prisma.sql`
        SELECT
          c."id",
          c."documentId",
          d."displayName" AS "documentDisplayName",
          d."originalFilename",
          d."mimeType",
          c."chunkIndex",
          c."content",
          c."pageNumber",
          c."startOffset",
          c."endOffset",
          c."heading",
          c."contentHash",
          c."embeddingModel",
          c."embeddingDimensions",
          (c."embedding" <=> ${vectorLiteral}::vector(768)) AS "distance"
        FROM "DocumentChunk" c
        INNER JOIN "Document" d
          ON d."id" = c."documentId"
          AND d."workspaceId" = c."workspaceId"
        WHERE c."workspaceId" = ${workspaceId}
          AND d."workspaceId" = ${workspaceId}
          AND d."status" = ${DocumentStatus.READY}::"DocumentStatus"
          AND c."embeddingModel" = ${embeddingModel}
          AND d."embeddingModel" = ${embeddingModel}
          AND c."embeddingDimensions" = ${input.embeddingDimensions}
          AND d."embeddingDimensions" = ${input.embeddingDimensions}
          ${docFilterSql}
          ${minSimSql}
        ORDER BY c."embedding" <=> ${vectorLiteral}::vector(768) ASC, c."chunkIndex" ASC, c."id" ASC
        LIMIT ${topK}
      `,
    );

    return rows.map((row) => {
      const distance = Number(row.distance);
      return {
        id: row.id,
        documentId: row.documentId,
        documentDisplayName: row.documentDisplayName,
        originalFilename: row.originalFilename,
        mimeType: row.mimeType,
        chunkIndex: row.chunkIndex,
        content: row.content,
        pageNumber: row.pageNumber,
        startOffset: row.startOffset,
        endOffset: row.endOffset,
        heading: row.heading,
        contentHash: row.contentHash,
        embeddingModel: row.embeddingModel,
        embeddingDimensions: row.embeddingDimensions,
        distance,
        similarity: 1 - distance,
      };
    });
  }
}
