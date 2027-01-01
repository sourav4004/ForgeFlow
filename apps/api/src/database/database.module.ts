import { Global, Module, type Provider } from '@nestjs/common';
import {
  AgentRepository,
  AuthRepository,
  DocumentRepository,
  ExecutionEventRepository,
  ExecutionRepository,
  NodeExecutionRepository,
  type PrismaClient,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRepository,
} from '@flowforge/database';
import { PrismaService } from './prisma.service.js';

function createRepositoryProvider<TRepository>(
  RepositoryClass: new (prisma: PrismaClient) => TRepository,
): Provider<TRepository> {
  return {
    provide: RepositoryClass,
    useFactory: (prismaService: PrismaService) => new RepositoryClass(prismaService.client),
    inject: [PrismaService],
  };
}

@Global()
@Module({
  providers: [
    PrismaService,
    createRepositoryProvider(AgentRepository),
    createRepositoryProvider(AuthRepository),
    createRepositoryProvider(WorkspaceRepository),
    createRepositoryProvider(WorkflowRepository),
    createRepositoryProvider(WorkflowPublicationRepository),
    createRepositoryProvider(ExecutionRepository),
    createRepositoryProvider(ExecutionEventRepository),
    createRepositoryProvider(NodeExecutionRepository),
    createRepositoryProvider(DocumentRepository),
  ],
  exports: [
    PrismaService,
    AgentRepository,
    AuthRepository,
    WorkspaceRepository,
    WorkflowRepository,
    WorkflowPublicationRepository,
    ExecutionRepository,
    ExecutionEventRepository,
    NodeExecutionRepository,
    DocumentRepository,
  ],
})
export class DatabaseModule {}
