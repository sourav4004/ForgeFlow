import { randomUUID } from 'node:crypto';
import {
  DOCUMENT_EMBEDDING_DIMENSIONS,
  DOCUMENT_SUPPORTED_MIME_TYPES,
  type DocumentMimeTypeDto,
} from '@flowforge/contracts';
import { DocumentStatus, OutboxStatus, Prisma, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  assertValidWorkspaceScopedActorContext,
  requireWorkspaceMembership,
  type WorkspaceScopedActorContext,
} from '../access/workspace-access.js';
import {
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  buildDocumentIngestionRequestedOutboxPayload,
  DOCUMENT_AGGREGATE_TYPE,
  DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
} from '../outbox/outbox-event-types.js';
import { normalizePaginationOptions, type PaginatedResult } from '../repositories/pagination.js';
import {
  DEFAULT_DOCUMENT_LEASE_DURATION_MS,
  DocumentLeaseConflictError,
  MAX_DOCUMENT_LEASE_DURATION_MS,
  MIN_DOCUMENT_LEASE_DURATION_MS,
  type ClaimDocumentIngestionResult,
  type CreateDocumentWithOutboxInput,
  type CreateDocumentWithOutboxResult,
  type DocumentIngestionStateRecord,
  type DocumentListOptions,
  type DocumentSummaryRecord,
  type ExpiredDocumentScanCursor,
  type ExpiredProcessingDocumentEntry,
  type FinalizeDocumentReadyInput,
  type MarkDocumentFailedInput,
  type MarkExpiredDocumentRecoveryExhaustedInput,
  type MarkExpiredDocumentRecoveryExhaustedResult,
} from './document-types.js';

export const CHUNK_INSERT_BATCH_SIZE = 50;
export const DOCUMENT_FINALIZE_TX_MAX_WAIT_MS = 5_000;
export const DOCUMENT_FINALIZE_TX_TIMEOUT_MS = 15_000;

const DOCUMENT_PUBLIC_SELECT = {
  id: true,
  workspaceId: true,
  uploadedById: true,
  displayName: true,
  originalFilename: true,
  mimeType: true,
  fileSizeBytes: true,
  sha256: true,
  status: true,
  pageCount: true,
  extractedCharacterCount: true,
  chunkCount: true,
  embeddingModel: true,
  embeddingDimensions: true,
  parserVersion: true,
  failureCode: true,
  failureMessage: true,
  createdAt: true,
  updatedAt: true,
  completedAt: true,
} as const;

const DOCUMENT_INGESTION_SELECT = {
  ...DOCUMENT_PUBLIC_SELECT,
  storageKey: true,
  leaseOwner: true,
  leaseToken: true,
  leaseExpiresAt: true,
} as const;

const VALID_MIME_SET: ReadonlySet<string> = new Set(DOCUMENT_SUPPORTED_MIME_TYPES);
const VALID_DOC_STATUS_SET: ReadonlySet<string> = new Set(Object.values(DocumentStatus));
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toPublicRecord(row: {
  readonly id: string;
  readonly workspaceId: string;
  readonly uploadedById: string;
  readonly displayName: string;
  readonly originalFilename: string;
  readonly mimeType: string;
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
}): DocumentSummaryRecord {
  return {
    ...row,
    mimeType: row.mimeType as DocumentMimeTypeDto,
  };
}

export function validateVectorLiteral(
  values: readonly number[],
  expectedDimensions = DOCUMENT_EMBEDDING_DIMENSIONS,
): string {
  if (!Array.isArray(values) || values.length !== expectedDimensions) {
    throw new ValidationFailedError(
      `Embedding vector must contain exactly ${expectedDimensions} finite numbers.`,
      [
        {
          path: ['embedding'],
          message: `Expected ${expectedDimensions} dimensions; received ${Array.isArray(values) ? values.length : 'non-array'}.`,
        },
      ],
    );
  }

  let hasNonZero = false;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new ValidationFailedError('Embedding vector contains non-finite value.', [
        { path: ['embedding', i], message: 'Vector entries must be finite numbers.' },
      ]);
    }
    if (v !== 0) {
      hasNonZero = true;
    }
  }

  if (!hasNonZero) {
    throw new ValidationFailedError('Embedding vector must not be all zeros.', [
      { path: ['embedding'], message: 'All-zero embedding vector is invalid for cosine search.' },
    ]);
  }

  return `[${values.join(',')}]`;
}

export function validateDocumentLeaseDurationMs(leaseDurationMs?: number): number {
  const value = leaseDurationMs ?? DEFAULT_DOCUMENT_LEASE_DURATION_MS;
  if (
    !Number.isInteger(value) ||
    value < MIN_DOCUMENT_LEASE_DURATION_MS ||
    value > MAX_DOCUMENT_LEASE_DURATION_MS
  ) {
    throw new ValidationFailedError('Invalid document leaseDurationMs.', [
      {
        path: ['leaseDurationMs'],
        message: `leaseDurationMs must be an integer between ${MIN_DOCUMENT_LEASE_DURATION_MS} and ${MAX_DOCUMENT_LEASE_DURATION_MS}.`,
      },
    ]);
  }
  return value;
}

/**
 * Tenant-safe document persistence and lease-fenced ingestion state repository.
 *
 * SECURITY BOUNDARIES:
 * - Public API methods enforce `document:upload` / `document:read` via `WORKSPACE_PERMISSION_MATRIX`
 *   and never return `storageKey`, disk paths, lease tokens, or vector arrays.
 * - Worker ingestion methods lock `Document` `FOR UPDATE` and verify `leaseOwner`, `leaseToken`,
 *   and PostgreSQL `leaseExpiresAt > NOW()` before mutating status or persisting chunks.
 */
export class DocumentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Atomically creates a `PENDING_INGESTION` Document and its identifier-only
   * `DOCUMENT_INGESTION_REQUESTED` OutboxEvent in one PostgreSQL transaction.
   */
  public async createDocumentWithOutbox(
    actor: WorkspaceScopedActorContext,
    input: CreateDocumentWithOutboxInput,
  ): Promise<CreateDocumentWithOutboxResult> {
    assertValidWorkspaceScopedActorContext(actor);

    if (!VALID_MIME_SET.has(input.mimeType)) {
      throw new ValidationFailedError('Unsupported document MIME type.', [
        { path: ['mimeType'], message: `Unsupported MIME type '${input.mimeType}'.` },
      ]);
    }
    if (!Number.isInteger(input.fileSizeBytes) || input.fileSizeBytes <= 0) {
      throw new ValidationFailedError('Invalid document fileSizeBytes.', [
        { path: ['fileSizeBytes'], message: 'fileSizeBytes must be a positive integer.' },
      ]);
    }
    if (!SHA256_PATTERN.test(input.sha256)) {
      throw new ValidationFailedError('Invalid document sha256 checksum.', [
        { path: ['sha256'], message: 'sha256 must be a 64-character lowercase hex digest.' },
      ]);
    }
    if (typeof input.storageKey !== 'string' || input.storageKey.trim().length === 0) {
      throw new ValidationFailedError('Invalid document storageKey.', [
        { path: ['storageKey'], message: 'storageKey must be a non-empty string.' },
      ]);
    }

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'document:upload',
      );

      const documentId = randomUUID();
      const now = new Date();
      const idempotencyKey = `doc_ingest_v1:${documentId}`;

      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.document.create({
          data: {
            id: documentId,
            workspaceId: actor.workspaceId,
            uploadedById: actor.actorUserId,
            displayName: input.displayName,
            originalFilename: input.originalFilename,
            mimeType: input.mimeType,
            fileSizeBytes: input.fileSizeBytes,
            sha256: input.sha256,
            storageKey: input.storageKey,
            status: DocumentStatus.PENDING_INGESTION,
            chunkCount: 0,
          },
          select: DOCUMENT_PUBLIC_SELECT,
        });

        const outbox = await tx.outboxEvent.create({
          data: {
            aggregateType: DOCUMENT_AGGREGATE_TYPE,
            aggregateId: created.id,
            eventType: DOCUMENT_INGESTION_REQUESTED_EVENT_TYPE,
            payload: buildDocumentIngestionRequestedOutboxPayload({ documentId: created.id }),
            idempotencyKey,
            status: OutboxStatus.PENDING,
            retryCount: 0,
            nextRetryAt: now,
          },
          select: { id: true },
        });

        return {
          document: toPublicRecord(created),
          outboxEventId: outbox.id,
        };
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  public async listDocuments(
    actor: WorkspaceScopedActorContext,
    options?: DocumentListOptions,
  ): Promise<PaginatedResult<DocumentSummaryRecord>> {
    assertValidWorkspaceScopedActorContext(actor);
    const { limit, cursor } = normalizePaginationOptions(options);
    if (options?.status !== undefined && !VALID_DOC_STATUS_SET.has(options.status)) {
      throw new ValidationFailedError('Invalid document status filter.', [
        { path: ['status'], message: 'status must be a valid DocumentStatus.' },
      ]);
    }

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'document:read',
      );

      const where: Prisma.DocumentWhereInput = {
        workspaceId: actor.workspaceId,
        ...(options?.status !== undefined ? { status: options.status } : {}),
      };

      if (cursor !== undefined) {
        const cursorRow = await this.prisma.document.findFirst({
          where: { id: cursor, ...where },
          select: { id: true },
        });
        if (!cursorRow) {
          throw new ValidationFailedError('Invalid pagination cursor.', [
            {
              path: ['cursor'],
              message: 'Pagination cursor does not reference a document in this workspace.',
            },
          ]);
        }
      }

      const rows = await this.prisma.document.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: DOCUMENT_PUBLIC_SELECT,
      });

      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map(toPublicRecord);
      const lastItem = items[items.length - 1];

      return {
        items,
        nextCursor: hasMore && lastItem ? lastItem.id : null,
        hasMore,
      };
    } catch (error) {
      throw mapPrismaRepositoryError(error, { notFoundMessage: 'Document was not found.' });
    }
  }

  public async getDocument(
    actor: WorkspaceScopedActorContext,
    documentId: string,
  ): Promise<DocumentSummaryRecord> {
    assertValidWorkspaceScopedActorContext(actor);
    const validId = assertValidResourceId(documentId, 'documentId');

    try {
      await requireWorkspaceMembership(
        this.prisma,
        actor.actorUserId,
        actor.workspaceId,
        'document:read',
      );

      const doc = await this.prisma.document.findFirst({
        where: { id: validId, workspaceId: actor.workspaceId },
        select: DOCUMENT_PUBLIC_SELECT,
      });
      if (!doc) {
        throw new ResourceNotFoundError('Document was not found.');
      }

      return toPublicRecord(doc);
    } catch (error) {
      throw mapPrismaRepositoryError(error, { notFoundMessage: 'Document was not found.' });
    }
  }

  /**
   * Atomically claims a `PENDING_INGESTION` document (or reclaims an expired `PROCESSING` lease)
   * using DB-clock `NOW()` and row-level `FOR UPDATE` locking.
   */
  public async claimDocumentForIngestion(
    workerId: string,
    documentId: string,
    leaseDurationMs?: number,
  ): Promise<ClaimDocumentIngestionResult> {
    const validDocId = assertValidResourceId(documentId, 'documentId');
    const validLeaseMs = validateDocumentLeaseDurationMs(leaseDurationMs);
    const newLeaseToken = randomUUID();

    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          readonly id: string;
          readonly status: DocumentStatus;
          readonly isLeaseExpired: boolean;
          readonly dbNow: Date | string;
        }>
      >(
        Prisma.sql`
          SELECT
            "id",
            "status",
            ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= NOW()) AS "isLeaseExpired",
            NOW() AS "dbNow"
          FROM "Document"
          WHERE "id" = ${validDocId}
          FOR UPDATE
        `,
      );

      const row = rows[0];
      if (!row) {
        return { outcome: 'not_found' };
      }

      if (row.status === DocumentStatus.READY) {
        return { outcome: 'skipped_ready' };
      }

      if (row.status === DocumentStatus.FAILED) {
        return { outcome: 'skipped_failed' };
      }

      if (row.status === DocumentStatus.PROCESSING && !row.isLeaseExpired) {
        return { outcome: 'skipped_active_lease' };
      }

      const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
      const leaseExpiresAt = new Date(dbNow.getTime() + validLeaseMs);

      const updated = await tx.document.update({
        where: { id: validDocId },
        data: {
          status: DocumentStatus.PROCESSING,
          leaseOwner: workerId,
          leaseToken: newLeaseToken,
          leaseExpiresAt,
          failureCode: null,
          failureMessage: null,
        },
        select: DOCUMENT_INGESTION_SELECT,
      });

      return {
        outcome: 'claimed',
        document: {
          ...updated,
          mimeType: updated.mimeType as DocumentMimeTypeDto,
        },
        leaseToken: newLeaseToken,
      };
    });
  }

  /**
   * Renews an active unexpired document ingestion lease under `FOR UPDATE`.
   */
  public async renewDocumentLease(
    workerId: string,
    documentId: string,
    expectedLeaseToken: string,
    leaseDurationMs?: number,
  ): Promise<Date> {
    const validDocId = assertValidResourceId(documentId, 'documentId');
    const validLeaseMs = validateDocumentLeaseDurationMs(leaseDurationMs);

    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          readonly status: DocumentStatus;
          readonly leaseOwner: string | null;
          readonly leaseToken: string | null;
          readonly isLeaseActive: boolean;
          readonly dbNow: Date | string;
        }>
      >(
        Prisma.sql`
          SELECT
            "status",
            "leaseOwner",
            "leaseToken",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
            NOW() AS "dbNow"
          FROM "Document"
          WHERE "id" = ${validDocId}
          FOR UPDATE
        `,
      );

      const row = rows[0];
      if (!row) {
        throw new DocumentLeaseConflictError('NOT_FOUND', 'Document was not found.');
      }
      if (row.status !== DocumentStatus.PROCESSING) {
        throw new DocumentLeaseConflictError(
          'NOT_PROCESSING',
          `Document is not PROCESSING (status: ${row.status}).`,
        );
      }
      if (
        row.leaseOwner !== workerId ||
        row.leaseToken !== expectedLeaseToken ||
        !row.isLeaseActive
      ) {
        throw new DocumentLeaseConflictError(
          'LEASE_CONFLICT',
          'Worker does not hold an active document ingestion lease.',
        );
      }

      const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
      const nextExpiresAt = new Date(dbNow.getTime() + validLeaseMs);
      await tx.document.update({
        where: { id: validDocId },
        data: { leaseExpiresAt: nextExpiresAt },
        select: { id: true },
      });
      return nextExpiresAt;
    });
  }

  /**
   * Authoritative worker-only status and lease-state read used to reconcile
   * ambiguous finalization outcomes without exposing `storageKey` or mutating state.
   */
  public async getDocumentIngestionState(
    documentId: string,
  ): Promise<DocumentIngestionStateRecord | null> {
    const validDocId = assertValidResourceId(documentId, 'documentId');
    const rows = await this.prisma.$queryRaw<
      Array<{
        readonly id: string;
        readonly workspaceId: string;
        readonly uploadedById: string;
        readonly displayName: string;
        readonly originalFilename: string;
        readonly mimeType: string;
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
        readonly leaseOwner: string | null;
        readonly leaseToken: string | null;
        readonly isLeaseActive: boolean;
      }>
    >(
      Prisma.sql`
        SELECT
          "id",
          "workspaceId",
          "uploadedById",
          "displayName",
          "originalFilename",
          "mimeType",
          "fileSizeBytes",
          "sha256",
          "status",
          "pageCount",
          "extractedCharacterCount",
          "chunkCount",
          "embeddingModel",
          "embeddingDimensions",
          "parserVersion",
          "failureCode",
          "failureMessage",
          "createdAt",
          "updatedAt",
          "completedAt",
          "leaseOwner",
          "leaseToken",
          ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive"
        FROM "Document"
        WHERE "id" = ${validDocId}
      `,
    );

    const row = rows[0];
    if (!row) {
      return null;
    }

    const { leaseOwner, leaseToken, isLeaseActive, ...publicFields } = row;
    return {
      status: row.status,
      leaseOwner,
      leaseToken,
      isLeaseActive,
      summary: toPublicRecord(publicFields),
    };
  }

  /**
   * Atomically replaces all chunks/vectors for a document and marks it `READY`
   * ONLY if the caller holds the current unexpired `PROCESSING` lease.
   * Rejects duplicate chunk indexes/IDs up front, inserts strictly without silent upsert,
   * and verifies inserted row count matches `chunkCount` so partial chunk failures roll back completely.
   */
  public async finalizeDocumentReadyWithChunks(
    workerId: string,
    input: FinalizeDocumentReadyInput,
  ): Promise<DocumentSummaryRecord> {
    const validDocId = assertValidResourceId(input.documentId, 'documentId');
    if (!UUID_PATTERN.test(input.expectedLeaseToken)) {
      throw new DocumentLeaseConflictError('LEASE_CONFLICT', 'Invalid document lease token.');
    }
    if (input.chunks.length === 0) {
      throw new ValidationFailedError('Cannot mark document READY with zero chunks.', [
        { path: ['chunks'], message: 'At least one chunk with embedding is required.' },
      ]);
    }
    if (input.embeddingDimensions !== DOCUMENT_EMBEDDING_DIMENSIONS) {
      throw new ValidationFailedError(
        `Embedding dimensions must equal ${DOCUMENT_EMBEDDING_DIMENSIONS}.`,
        [
          {
            path: ['embeddingDimensions'],
            message: `Expected ${DOCUMENT_EMBEDDING_DIMENSIONS}; received ${input.embeddingDimensions}.`,
          },
        ],
      );
    }

    const seenChunkIndices = new Set<number>();
    const seenChunkIds = new Set<string>();
    const preparedChunks = input.chunks.map((chunk, arrayIndex) => {
      if (!Number.isInteger(chunk.chunkIndex) || chunk.chunkIndex < 0) {
        throw new ValidationFailedError('Chunk index must be a non-negative integer.', [
          {
            path: ['chunks', arrayIndex, 'chunkIndex'],
            message: `Invalid chunkIndex '${String(chunk.chunkIndex)}'.`,
          },
        ]);
      }
      if (seenChunkIndices.has(chunk.chunkIndex)) {
        throw new ValidationFailedError('Duplicate chunkIndex in document finalization input.', [
          {
            path: ['chunks', arrayIndex, 'chunkIndex'],
            message: `Duplicate chunkIndex ${chunk.chunkIndex} is not permitted.`,
          },
        ]);
      }
      seenChunkIndices.add(chunk.chunkIndex);

      if (typeof chunk.id !== 'string' || chunk.id.trim().length === 0) {
        throw new ValidationFailedError('Chunk id must be a non-empty string.', [
          { path: ['chunks', arrayIndex, 'id'], message: 'Chunk id is required.' },
        ]);
      }
      if (seenChunkIds.has(chunk.id)) {
        throw new ValidationFailedError('Duplicate chunk id in document finalization input.', [
          {
            path: ['chunks', arrayIndex, 'id'],
            message: `Duplicate chunk id '${chunk.id}' is not permitted.`,
          },
        ]);
      }
      seenChunkIds.add(chunk.id);

      if (chunk.embeddingDimensions !== input.embeddingDimensions) {
        throw new ValidationFailedError('Chunk embeddingDimensions mismatch.', [
          {
            path: ['chunks', arrayIndex, 'embeddingDimensions'],
            message: `Expected ${input.embeddingDimensions}; received ${chunk.embeddingDimensions}.`,
          },
        ]);
      }

      return {
        ...chunk,
        vectorLiteral: validateVectorLiteral(chunk.embedding, input.embeddingDimensions),
      };
    });

    return this.prisma.$transaction(
      async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{
            readonly id: string;
            readonly workspaceId: string;
            readonly status: DocumentStatus;
            readonly leaseOwner: string | null;
            readonly leaseToken: string | null;
            readonly isLeaseActive: boolean;
            readonly dbNow: Date | string;
          }>
        >(
          Prisma.sql`
            SELECT
              "id",
              "workspaceId",
              "status",
              "leaseOwner",
              "leaseToken",
              ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
              NOW() AS "dbNow"
            FROM "Document"
            WHERE "id" = ${validDocId}
            FOR UPDATE
          `,
        );

        const docRow = lockedRows[0];
        if (!docRow) {
          throw new DocumentLeaseConflictError('NOT_FOUND', 'Document was not found.');
        }
        if (docRow.status !== DocumentStatus.PROCESSING) {
          throw new DocumentLeaseConflictError(
            'NOT_PROCESSING',
            `Cannot finalize document from status '${docRow.status}'.`,
          );
        }
        if (
          docRow.leaseOwner !== workerId ||
          docRow.leaseToken !== input.expectedLeaseToken ||
          !docRow.isLeaseActive
        ) {
          throw new DocumentLeaseConflictError(
            'LEASE_CONFLICT',
            'Worker lost document ingestion lease before finalizing chunks.',
          );
        }

        // Remove any stale chunks from prior incomplete attempts, then strictly INSERT in bounded
        // parameterized batches (50 rows x 13 cols = 650 params). Because the parent Document row
        // is locked FOR UPDATE and prior chunks were just deleted inside this transaction, plain
        // INSERT (without ON CONFLICT DO UPDATE) ensures unexpected duplicates fail loudly.
        await tx.$executeRaw(
          Prisma.sql`
            DELETE FROM "DocumentChunk"
            WHERE "documentId" = ${validDocId}
              AND "workspaceId" = ${docRow.workspaceId}
          `,
        );

        let insertedRowCount = 0;
        for (let offset = 0; offset < preparedChunks.length; offset += CHUNK_INSERT_BATCH_SIZE) {
          const batch = preparedChunks.slice(offset, offset + CHUNK_INSERT_BATCH_SIZE);
          const valueTuples = batch.map(
            (chunk) => Prisma.sql`(
              ${chunk.id},
              ${docRow.workspaceId},
              ${validDocId},
              ${chunk.chunkIndex},
              ${chunk.content},
              ${chunk.pageNumber},
              ${chunk.startOffset},
              ${chunk.endOffset},
              ${chunk.heading},
              ${chunk.contentHash},
              ${chunk.embeddingModel},
              ${chunk.embeddingDimensions},
              ${chunk.vectorLiteral}::vector(768)
            )`,
          );

          const batchInserted = await tx.$executeRaw(
            Prisma.sql`
              INSERT INTO "DocumentChunk" (
                "id",
                "workspaceId",
                "documentId",
                "chunkIndex",
                "content",
                "pageNumber",
                "startOffset",
                "endOffset",
                "heading",
                "contentHash",
                "embeddingModel",
                "embeddingDimensions",
                "embedding"
              ) VALUES ${Prisma.join(valueTuples)}
            `,
          );
          insertedRowCount += Number(batchInserted);
        }

        if (insertedRowCount !== preparedChunks.length) {
          throw new Error(
            `Persisted chunk count mismatch: expected ${preparedChunks.length}, inserted ${insertedRowCount}.`,
          );
        }

        const dbNow = docRow.dbNow instanceof Date ? docRow.dbNow : new Date(docRow.dbNow);
        const finalized = await tx.document.update({
          where: { id: validDocId },
          data: {
            status: DocumentStatus.READY,
            pageCount: input.pageCount,
            extractedCharacterCount: input.extractedCharacterCount,
            chunkCount: insertedRowCount,
            embeddingModel: input.embeddingModel,
            embeddingDimensions: input.embeddingDimensions,
            parserVersion: input.parserVersion,
            failureCode: null,
            failureMessage: null,
            leaseOwner: null,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: dbNow,
          },
          select: DOCUMENT_PUBLIC_SELECT,
        });

        return toPublicRecord(finalized);
      },
      {
        maxWait: DOCUMENT_FINALIZE_TX_MAX_WAIT_MS,
        timeout: DOCUMENT_FINALIZE_TX_TIMEOUT_MS,
      },
    );
  }

  /**
   * Transitions a `PROCESSING` document to `FAILED` under lease fencing, clearing any partial chunks.
   */
  public async markDocumentFailed(
    workerId: string,
    input: MarkDocumentFailedInput,
  ): Promise<DocumentSummaryRecord> {
    const validDocId = assertValidResourceId(input.documentId, 'documentId');
    if (!UUID_PATTERN.test(input.expectedLeaseToken)) {
      throw new DocumentLeaseConflictError('LEASE_CONFLICT', 'Invalid document lease token.');
    }

    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{
          readonly workspaceId: string;
          readonly status: DocumentStatus;
          readonly leaseOwner: string | null;
          readonly leaseToken: string | null;
          readonly isLeaseActive: boolean;
          readonly dbNow: Date | string;
        }>
      >(
        Prisma.sql`
          SELECT
            "workspaceId",
            "status",
            "leaseOwner",
            "leaseToken",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
            NOW() AS "dbNow"
          FROM "Document"
          WHERE "id" = ${validDocId}
          FOR UPDATE
        `,
      );

      const docRow = lockedRows[0];
      if (!docRow) {
        throw new DocumentLeaseConflictError('NOT_FOUND', 'Document was not found.');
      }
      if (docRow.status !== DocumentStatus.PROCESSING) {
        throw new DocumentLeaseConflictError(
          'NOT_PROCESSING',
          `Cannot fail document from status '${docRow.status}'.`,
        );
      }
      if (
        docRow.leaseOwner !== workerId ||
        docRow.leaseToken !== input.expectedLeaseToken ||
        !docRow.isLeaseActive
      ) {
        throw new DocumentLeaseConflictError(
          'LEASE_CONFLICT',
          'Worker lost document ingestion lease before marking FAILED.',
        );
      }

      await tx.$executeRaw(
        Prisma.sql`
          DELETE FROM "DocumentChunk"
          WHERE "documentId" = ${validDocId}
            AND "workspaceId" = ${docRow.workspaceId}
        `,
      );

      const dbNow = docRow.dbNow instanceof Date ? docRow.dbNow : new Date(docRow.dbNow);
      const updated = await tx.document.update({
        where: { id: validDocId },
        data: {
          status: DocumentStatus.FAILED,
          chunkCount: 0,
          failureCode: input.failureCode.slice(0, 80),
          failureMessage: input.failureMessage.slice(0, 500),
          ...(input.pageCount !== undefined ? { pageCount: input.pageCount } : {}),
          ...(input.extractedCharacterCount !== undefined
            ? { extractedCharacterCount: input.extractedCharacterCount }
            : {}),
          ...(input.parserVersion !== undefined ? { parserVersion: input.parserVersion } : {}),
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: dbNow,
        },
        select: DOCUMENT_PUBLIC_SELECT,
      });

      return toPublicRecord(updated);
    });
  }

  /**
   * Atomically transitions an exhausted, expired `PROCESSING` document directly to `FAILED`
   * in a single transaction—never passing through generic `claimDocumentForIngestion`.
   *
   * Locks the row `FOR UPDATE` and verifies strictly:
   * 1. Row still exists and status remains `PROCESSING` (never overwrites `PENDING_INGESTION`, `READY`, or `FAILED`).
   * 2. `leaseExpiresAt` is non-null and `<= NOW()` using PostgreSQL time (never overwrites a renewed lease).
   * 3. `leaseOwner` and `leaseToken` still match the originally observed expired lease (never overwrites a replaced lease, even if also expired).
   */
  public async markExpiredDocumentRecoveryExhausted(
    input: MarkExpiredDocumentRecoveryExhaustedInput,
  ): Promise<MarkExpiredDocumentRecoveryExhaustedResult> {
    const validDocId = assertValidResourceId(input.documentId, 'documentId');
    const failureCode = (input.failureCode ?? 'RECOVERY_EXHAUSTED').slice(0, 80);
    const failureMessage = (
      input.failureMessage ?? 'Document ingestion exhausted maximum bounded recovery cycles.'
    ).slice(0, 500);

    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{
          readonly workspaceId: string;
          readonly status: DocumentStatus;
          readonly leaseOwner: string | null;
          readonly leaseToken: string | null;
          readonly isLeaseExpired: boolean;
          readonly dbNow: Date | string;
        }>
      >(
        Prisma.sql`
          SELECT
            "workspaceId",
            "status",
            "leaseOwner",
            "leaseToken",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" <= NOW()) AS "isLeaseExpired",
            NOW() AS "dbNow"
          FROM "Document"
          WHERE "id" = ${validDocId}
          FOR UPDATE
        `,
      );

      const docRow = lockedRows[0];
      if (!docRow) {
        return { outcome: 'skipped_not_found' };
      }
      if (docRow.status !== DocumentStatus.PROCESSING) {
        return { outcome: 'skipped_not_processing', currentStatus: docRow.status };
      }
      if (!docRow.isLeaseExpired) {
        return { outcome: 'skipped_lease_active', currentStatus: docRow.status };
      }
      if (
        docRow.leaseOwner !== input.expectedLeaseOwner ||
        docRow.leaseToken !== input.expectedLeaseToken
      ) {
        return { outcome: 'skipped_lease_changed', currentStatus: docRow.status };
      }

      await tx.$executeRaw(
        Prisma.sql`
          DELETE FROM "DocumentChunk"
          WHERE "documentId" = ${validDocId}
            AND "workspaceId" = ${docRow.workspaceId}
        `,
      );

      const dbNow = docRow.dbNow instanceof Date ? docRow.dbNow : new Date(docRow.dbNow);
      const updated = await tx.document.update({
        where: { id: validDocId },
        data: {
          status: DocumentStatus.FAILED,
          chunkCount: 0,
          failureCode,
          failureMessage,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: dbNow,
        },
        select: DOCUMENT_PUBLIC_SELECT,
      });

      return { outcome: 'marked_failed', document: toPublicRecord(updated) };
    });
  }

  /**
   * Releases a `PROCESSING` lease back to `PENDING_INGESTION` on retryable infrastructure/provider
   * errors so BullMQ retry can safely re-claim the document.
   */
  public async releaseDocumentLeaseForRetry(
    workerId: string,
    documentId: string,
    expectedLeaseToken: string,
    failureCode: string,
    failureMessage: string,
  ): Promise<void> {
    const validDocId = assertValidResourceId(documentId, 'documentId');
    await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{
          readonly status: DocumentStatus;
          readonly leaseOwner: string | null;
          readonly leaseToken: string | null;
          readonly isLeaseActive: boolean;
        }>
      >(
        Prisma.sql`
          SELECT
            "status",
            "leaseOwner",
            "leaseToken",
            ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive"
          FROM "Document"
          WHERE "id" = ${validDocId}
          FOR UPDATE
        `,
      );

      const docRow = lockedRows[0];
      if (!docRow || docRow.status !== DocumentStatus.PROCESSING) {
        return;
      }
      if (
        docRow.leaseOwner !== workerId ||
        docRow.leaseToken !== expectedLeaseToken ||
        !docRow.isLeaseActive
      ) {
        throw new DocumentLeaseConflictError(
          'LEASE_CONFLICT',
          'Worker lost document ingestion lease before releasing for retry.',
        );
      }

      await tx.document.update({
        where: { id: validDocId },
        data: {
          status: DocumentStatus.PENDING_INGESTION,
          failureCode: failureCode.slice(0, 80),
          failureMessage: failureMessage.slice(0, 500),
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        },
        select: { id: true },
      });
    });
  }

  /**
   * Fair, bounded keyset scan of expired `PROCESSING` documents ordered by
   * `("leaseExpiresAt" ASC, "id" ASC)` so persistently blocked oldest records
   * cannot starve later eligible documents across consecutive recovery sweeps.
   */
  public async findExpiredProcessingDocuments(
    limit = 20,
    afterCursor?: ExpiredDocumentScanCursor | null,
  ): Promise<readonly ExpiredProcessingDocumentEntry[]> {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    if (afterCursor) {
      const validCursorId = assertValidResourceId(afterCursor.id, 'afterCursor.id');
      return this.prisma.$queryRaw<Array<{ readonly id: string; readonly leaseExpiresAt: Date }>>(
        Prisma.sql`
          SELECT "id", "leaseExpiresAt"
          FROM "Document"
          WHERE "status" = ${DocumentStatus.PROCESSING}::"DocumentStatus"
            AND "leaseExpiresAt" IS NOT NULL
            AND "leaseExpiresAt" <= NOW()
            AND (
              "leaseExpiresAt" > ${afterCursor.leaseExpiresAt}
              OR ("leaseExpiresAt" = ${afterCursor.leaseExpiresAt} AND "id" > ${validCursorId})
            )
          ORDER BY "leaseExpiresAt" ASC, "id" ASC
          LIMIT ${bounded}
        `,
      );
    }

    return this.prisma.$queryRaw<Array<{ readonly id: string; readonly leaseExpiresAt: Date }>>(
      Prisma.sql`
        SELECT "id", "leaseExpiresAt"
        FROM "Document"
        WHERE "status" = ${DocumentStatus.PROCESSING}::"DocumentStatus"
          AND "leaseExpiresAt" IS NOT NULL
          AND "leaseExpiresAt" <= NOW()
        ORDER BY "leaseExpiresAt" ASC, "id" ASC
        LIMIT ${bounded}
      `,
    );
  }

  public async findExpiredProcessingDocumentIds(limit = 20): Promise<readonly string[]> {
    const rows = await this.findExpiredProcessingDocuments(limit);
    return rows.map((row) => row.id);
  }
}
