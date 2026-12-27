import {
  BadRequestException,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestInterceptor,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { DocumentDisplayNameSchema, EntityIdSchema } from '@flowforge/contracts';
import { requireWorkspaceMembership } from '@flowforge/database';
import type { Request, Response } from 'express';
import { createRequire } from 'node:module';
import type { Observable } from 'rxjs';
import type { AuthenticatedRequest } from '../auth/guards/jwt-auth.guard.js';
import { ApiConfigService } from '../config/api-config.js';
import { PrismaService } from '../database/prisma.service.js';
import { DocumentsService } from './documents.service.js';

interface MulterInstance {
  single(fieldName: string): (req: Request, res: Response, next: (err?: unknown) => void) => void;
}

interface MulterFactory {
  (options: {
    readonly storage: unknown;
    readonly limits: {
      readonly fileSize: number;
      readonly files: number;
      readonly fields: number;
      readonly fieldSize: number;
      readonly parts: number;
    };
  }): MulterInstance;
  memoryStorage(): unknown;
}

const MAX_DISPLAY_NAME_FIELD_BYTES = 1_024;
const ALLOWED_UPLOAD_BODY_FIELDS = new Set(['displayName']);

let cachedMulterFactory: MulterFactory | null = null;

function resolveMulterFactory(): MulterFactory {
  if (cachedMulterFactory !== null) {
    return cachedMulterFactory;
  }
  const appRequire = createRequire(import.meta.url);
  const platformExpressPkg = appRequire.resolve('@nestjs/platform-express/package.json');
  const platformExpressRequire = createRequire(platformExpressPkg);
  const loaded = platformExpressRequire('multer') as MulterFactory;
  cachedMulterFactory = loaded;
  return loaded;
}

function mapMultipartError(error: unknown, maxBytes: number): Error {
  if (typeof error === 'object' && error !== null) {
    const rec = error as {
      readonly name?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
    };
    if (rec.code === 'LIMIT_FILE_SIZE') {
      return new PayloadTooLargeException(
        `Uploaded document exceeds maximum allowed size of ${maxBytes} bytes.`,
      );
    }
    if (rec.name === 'MulterError') {
      switch (rec.code) {
        case 'LIMIT_FILE_COUNT':
          return new BadRequestException('Only a single file upload is allowed.');
        case 'LIMIT_FIELD_COUNT':
        case 'LIMIT_PART_COUNT':
          return new BadRequestException('Unexpected extra multipart fields or parts.');
        case 'LIMIT_FIELD_VALUE':
          return new BadRequestException('Multipart field value exceeds allowed size.');
        case 'LIMIT_FIELD_KEY':
          return new BadRequestException('Multipart field name exceeds allowed size.');
        case 'LIMIT_UNEXPECTED_FILE':
          return new BadRequestException('Unexpected file field. Use field name "file".');
        default:
          return new BadRequestException('Invalid multipart upload payload.');
      }
    }
    if (typeof rec.message === 'string') {
      const msg = rec.message.toLowerCase();
      if (
        msg.includes('boundary') ||
        msg.includes('unexpected end of form') ||
        msg.includes('malformed')
      ) {
        return new BadRequestException('Malformed multipart document upload payload.');
      }
    }
  }
  return new BadRequestException('Invalid multipart document upload request.');
}

function validateUploadMetadataBody(rawBody: unknown): void {
  if (rawBody === undefined || rawBody === null) {
    return;
  }
  if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new BadRequestException('Malformed upload metadata.');
  }

  const record = rawBody as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_UPLOAD_BODY_FIELDS.has(key)) {
      throw new BadRequestException(`Unexpected upload form field '${key}'.`);
    }
  }

  if (record['displayName'] !== undefined) {
    if (typeof record['displayName'] !== 'string') {
      throw new BadRequestException({
        message: 'Invalid displayName field.',
        issues: [{ path: ['displayName'], message: 'displayName must be a single string value.' }],
      });
    }
    const parsed = DocumentDisplayNameSchema.safeParse(record['displayName']);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid displayName field.',
        issues: parsed.error.issues.map((issue) => ({
          path: ['displayName'],
          message: issue.message,
        })),
      });
    }
  }
}

/**
 * Authorizes workspace upload permission and verifies storage configuration
 * BEFORE the multipart interceptor buffers any file bytes into memory.
 */
@Injectable()
export class DocumentUploadPermissionGuard implements CanActivate {
  constructor(
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    @Inject(DocumentsService) private readonly documentsService: DocumentsService,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const actor = req.actor;
    if (!actor || typeof actor.actorUserId !== 'string') {
      throw new UnauthorizedException('Authentication required.');
    }

    const rawWorkspaceId = req.params?.['workspaceId'];
    const parsedWorkspaceId = EntityIdSchema.safeParse(rawWorkspaceId);
    if (!parsedWorkspaceId.success) {
      throw new BadRequestException({
        message: 'Invalid workspaceId parameter.',
        issues: parsedWorkspaceId.error.issues.map((issue) => ({
          path: ['workspaceId'],
          message: issue.message,
        })),
      });
    }

    await requireWorkspaceMembership(
      this.prismaService.client,
      actor.actorUserId,
      parsedWorkspaceId.data,
      'document:upload',
    );

    if (!this.documentsService.isStorageConfigured()) {
      throw new ServiceUnavailableException(
        'Document storage is not configured on this API server (missing FLOWFORGE_STORAGE_ROOT).',
      );
    }

    return true;
  }
}

/**
 * Runtime-configured multipart interceptor enforcing `DOCUMENT_MAX_BYTES` strictly at the
 * streaming Multer boundary (never relying on client-supplied `Content-Length` or hardcoded 50 MiB caps).
 */
@Injectable()
export class DocumentMultipartUploadInterceptor implements NestInterceptor {
  private readonly multerFactory: MulterFactory;

  constructor(@Inject(ApiConfigService) private readonly configService: ApiConfigService) {
    this.multerFactory = resolveMulterFactory();
  }

  public async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const maxBytes = this.configService.values.documentMaxBytes;

    const parser = this.multerFactory({
      storage: this.multerFactory.memoryStorage(),
      limits: {
        fileSize: maxBytes,
        files: 1,
        fields: 1,
        fieldSize: MAX_DISPLAY_NAME_FIELD_BYTES,
        parts: 2,
      },
    }).single('file');

    await new Promise<void>((resolvePromise, rejectPromise) => {
      parser(req, res, (err?: unknown) => {
        if (err) {
          rejectPromise(mapMultipartError(err, maxBytes));
          return;
        }
        resolvePromise();
      });
    });

    validateUploadMetadataBody(req.body);
    return next.handle();
  }
}
