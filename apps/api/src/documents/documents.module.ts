import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import {
  DocumentMultipartUploadInterceptor,
  DocumentUploadPermissionGuard,
} from './document-upload.guards.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';

@Module({
  imports: [AuthModule],
  controllers: [DocumentsController],
  providers: [DocumentsService, DocumentUploadPermissionGuard, DocumentMultipartUploadInterceptor],
  exports: [DocumentsService],
})
export class DocumentsModule {}
