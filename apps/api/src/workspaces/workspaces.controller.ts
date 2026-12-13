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
  UseGuards,
} from '@nestjs/common';
import {
  type AuthenticatedActorDto,
  type CreateWorkspaceRequestDto,
  CreateWorkspaceRequestSchema,
  type WorkspaceDto,
  type WorkspaceListQueryDto,
  WorkspaceListQuerySchema,
  type WorkspaceListResponseDto,
} from '@flowforge/contracts';
import { CurrentActor } from '../auth/decorators/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import {
  EntityIdParamPipe,
  ZodQueryValidationPipe,
  ZodValidationPipe,
} from '../common/pipes/zod-validation.pipe.js';
import { WorkspacesService } from './workspaces.service.js';

@Controller('workspaces')
@UseGuards(JwtAuthGuard)
export class WorkspacesController {
  constructor(@Inject(WorkspacesService) private readonly workspacesService: WorkspacesService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  public async createWorkspace(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Body(new ZodValidationPipe(CreateWorkspaceRequestSchema)) body: CreateWorkspaceRequestDto,
  ): Promise<WorkspaceDto> {
    return this.workspacesService.createWorkspace(actor, body);
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  public async listWorkspaces(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Query(new ZodQueryValidationPipe(WorkspaceListQuerySchema)) query: WorkspaceListQueryDto,
  ): Promise<WorkspaceListResponseDto> {
    return this.workspacesService.listWorkspaces(actor, query);
  }

  @Get(':workspaceId')
  @HttpCode(HttpStatus.OK)
  public async getWorkspace(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
  ): Promise<WorkspaceDto> {
    return this.workspacesService.getWorkspace(actor, workspaceId);
  }
}
