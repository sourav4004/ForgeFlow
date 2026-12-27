import {
  BadRequestException,
  Inject,
  Injectable,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  DocumentDisplayNameSchema,
  type AuthenticatedActorDto,
  type DocumentDetailDto,
  type DocumentListQueryDto,
  type DocumentListResponseDto,
  type DocumentUploadResponseDto,
} from '@flowforge/contracts';
import {
  DocumentRepository,
  DocumentStorageError,
  LocalPrivateDocumentStorage,
  requireWorkspaceMembership,
  validateDocumentUploadBytes,
  type DocumentStorage,
} from '@flowforge/database';
import {
  serializeDocumentSummary,
  serializePaginatedResult,
} from '../common/serializers/domain-serializers.js';
import { ApiConfigService } from '../config/api-config.js';
import { PrismaService } from '../database/prisma.service.js';

export interface UploadedDocumentFile {
  readonly originalname: string;
  readonly mimetype: string;
  readonly size: number;
  readonly buffer: Buffer;
}

@Injectable()
export class DocumentsService {
  private storageInstance: DocumentStorage | null = null;

  constructor(
    @Inject(DocumentRepository) private readonly documentRepo: DocumentRepository,
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    @Inject(ApiConfigService) private readonly configService: ApiConfigService,
  ) {}

  /**
   * Injects a custom storage adapter (used by isolated unit tests or future S3 adapters).
   */
  public setStorageOverride(storage: DocumentStorage): void {
    this.storageInstance = storage;
  }

  public isStorageConfigured(): boolean {
    return this.storageInstance !== null || Boolean(this.configService.values.storageRoot);
  }

  public async uploadDocument(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    file: UploadedDocumentFile | undefined,
    requestedDisplayName?: string,
  ): Promise<DocumentUploadResponseDto> {
    // Authorize workspace write permission BEFORE touching private disk storage.
    await requireWorkspaceMembership(
      this.prismaService.client,
      actor.actorUserId,
      workspaceId,
      'document:upload',
    );

    if (!file || !Buffer.isBuffer(file.buffer)) {
      throw new BadRequestException({
        message: 'A document file upload (field name "file") is required.',
        issues: [{ path: ['file'], message: 'Missing multipart file upload.' }],
      });
    }

    const maxBytes = this.configService.values.documentMaxBytes;
    if (file.buffer.byteLength > maxBytes) {
      throw new PayloadTooLargeException(
        `Uploaded document exceeds maximum allowed size of ${maxBytes} bytes.`,
      );
    }

    if (requestedDisplayName !== undefined) {
      if (typeof requestedDisplayName !== 'string') {
        throw new BadRequestException({
          message: 'Invalid displayName field.',
          issues: [{ path: ['displayName'], message: 'displayName must be a string.' }],
        });
      }
      const parsedName = DocumentDisplayNameSchema.safeParse(requestedDisplayName);
      if (!parsedName.success) {
        throw new BadRequestException({
          message: 'Invalid displayName field.',
          issues: parsedName.error.issues.map((issue) => ({
            path: ['displayName'],
            message: issue.message,
          })),
        });
      }
    }

    const validated = validateDocumentUploadBytes({
      originalFilename: file.originalname,
      declaredMimeType: file.mimetype,
      displayName: requestedDisplayName,
      bytes: file.buffer,
      maxBytes,
    });

    const storage = this.resolveStorage();
    let artifact;
    try {
      artifact = await storage.put(file.buffer, {
        maxBytes,
      });
    } catch (error) {
      if (error instanceof DocumentStorageError) {
        if (error.code === 'FILE_TOO_LARGE') {
          throw new PayloadTooLargeException(error.message);
        }
        if (error.code === 'EMPTY_FILE') {
          throw new BadRequestException(error.message);
        }
      }
      throw error;
    }

    try {
      const created = await this.documentRepo.createDocumentWithOutbox(
        { actorUserId: actor.actorUserId, workspaceId },
        {
          displayName: validated.displayName,
          originalFilename: validated.originalFilename,
          mimeType: validated.mimeType,
          fileSizeBytes: artifact.fileSizeBytes,
          sha256: artifact.sha256,
          storageKey: artifact.storageKey,
        },
      );

      return {
        document: serializeDocumentSummary(created.document),
        outboxEventId: created.outboxEventId,
      };
    } catch (dbError) {
      // Compensating cleanup if DB persistence fails after disk write.
      try {
        await storage.delete(artifact.storageKey);
      } catch (cleanupError) {
        process.stderr.write(
          `${JSON.stringify({
            level: 'warn',
            timestamp: new Date().toISOString(),
            message: 'Orphan document storage cleanup failed after DB error',
            storageKey: artifact.storageKey,
            error: cleanupError instanceof Error ? cleanupError.message : 'Unknown error',
          })}\n`,
        );
      }
      throw dbError;
    }
  }

  public async listDocuments(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    query: DocumentListQueryDto,
  ): Promise<DocumentListResponseDto> {
    const result = await this.documentRepo.listDocuments(
      { actorUserId: actor.actorUserId, workspaceId },
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
      },
    );
    return serializePaginatedResult(result, serializeDocumentSummary);
  }

  public async getDocument(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    documentId: string,
  ): Promise<DocumentDetailDto> {
    const doc = await this.documentRepo.getDocument(
      { actorUserId: actor.actorUserId, workspaceId },
      documentId,
    );
    return serializeDocumentSummary(doc);
  }

  private resolveStorage(): DocumentStorage {
    if (this.storageInstance !== null) {
      return this.storageInstance;
    }
    const root = this.configService.values.storageRoot;
    if (!root) {
      throw new ServiceUnavailableException(
        'Document storage is not configured on this API server (missing FLOWFORGE_STORAGE_ROOT).',
      );
    }
    this.storageInstance = new LocalPrivateDocumentStorage(root);
    return this.storageInstance;
  }
}
