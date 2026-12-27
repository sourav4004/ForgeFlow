import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type AuthenticatedActorDto,
  type DocumentDetailDto,
  type DocumentListQueryDto,
  DocumentListQuerySchema,
  type DocumentListResponseDto,
  type DocumentUploadResponseDto,
} from '@flowforge/contracts';
import { CurrentActor } from '../auth/decorators/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { EntityIdParamPipe, ZodQueryValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import {
  DocumentMultipartUploadInterceptor,
  DocumentUploadPermissionGuard,
} from './document-upload.guards.js';
import { DocumentsService, type UploadedDocumentFile } from './documents.service.js';

@Controller('workspaces/:workspaceId/documents')
@UseGuards(JwtAuthGuard)
export class DocumentsController {
  constructor(@Inject(DocumentsService) private readonly documentsService: DocumentsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(DocumentUploadPermissionGuard)
  @UseInterceptors(DocumentMultipartUploadInterceptor)
  public async uploadDocument(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @UploadedFile() file: UploadedDocumentFile | undefined,
    @Body() body: { readonly displayName?: string } | undefined,
  ): Promise<DocumentUploadResponseDto> {
    const uploaded: UploadedDocumentFile | undefined = file
      ? {
          originalname: file.originalname,
          mimetype: file.mimetype,
          size: file.size,
          buffer: file.buffer,
        }
      : undefined;

    return this.documentsService.uploadDocument(actor, workspaceId, uploaded, body?.displayName);
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  public async listDocuments(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Query(new ZodQueryValidationPipe(DocumentListQuerySchema)) query: DocumentListQueryDto,
  ): Promise<DocumentListResponseDto> {
    return this.documentsService.listDocuments(actor, workspaceId, query);
  }

  @Get(':documentId')
  @HttpCode(HttpStatus.OK)
  public async getDocument(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('documentId', new EntityIdParamPipe('documentId')) documentId: string,
  ): Promise<DocumentDetailDto> {
    return this.documentsService.getDocument(actor, workspaceId, documentId);
  }
}
