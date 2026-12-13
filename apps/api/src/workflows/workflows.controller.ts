import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  type AuthenticatedActorDto,
  type CreateWorkflowRequestDto,
  CreateWorkflowRequestSchema,
  type PublishWorkflowResponseDto,
  type UpdateWorkflowRequestDto,
  UpdateWorkflowRequestSchema,
  type WorkflowDetailDto,
  type WorkflowListQueryDto,
  WorkflowListQuerySchema,
  type WorkflowListResponseDto,
  type WorkflowVersionDetailDto,
  type WorkflowVersionListQueryDto,
  WorkflowVersionListQuerySchema,
  type WorkflowVersionListResponseDto,
} from '@flowforge/contracts';
import type { Response } from 'express';
import { CurrentActor } from '../auth/decorators/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import {
  EntityIdParamPipe,
  ZodQueryValidationPipe,
  ZodValidationPipe,
} from '../common/pipes/zod-validation.pipe.js';
import { WorkflowsService } from './workflows.service.js';

@Controller('workspaces/:workspaceId/workflows')
@UseGuards(JwtAuthGuard)
export class WorkflowsController {
  constructor(@Inject(WorkflowsService) private readonly workflowsService: WorkflowsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  public async createWorkflowDraft(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Body(new ZodValidationPipe(CreateWorkflowRequestSchema)) body: CreateWorkflowRequestDto,
  ): Promise<WorkflowDetailDto> {
    return this.workflowsService.createWorkflowDraft(actor, workspaceId, body);
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  public async listWorkflows(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Query(new ZodQueryValidationPipe(WorkflowListQuerySchema)) query: WorkflowListQueryDto,
  ): Promise<WorkflowListResponseDto> {
    return this.workflowsService.listWorkflows(actor, workspaceId, query);
  }

  @Get(':workflowId')
  @HttpCode(HttpStatus.OK)
  public async getWorkflow(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
  ): Promise<WorkflowDetailDto> {
    return this.workflowsService.getWorkflow(actor, workspaceId, workflowId);
  }

  @Patch(':workflowId')
  @HttpCode(HttpStatus.OK)
  public async updateWorkflowDraft(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
    @Body(new ZodValidationPipe(UpdateWorkflowRequestSchema)) body: UpdateWorkflowRequestDto,
  ): Promise<WorkflowDetailDto> {
    return this.workflowsService.updateWorkflowDraft(actor, workspaceId, workflowId, body);
  }

  @Post(':workflowId/publish')
  public async publishWorkflow(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PublishWorkflowResponseDto> {
    const result = await this.workflowsService.publishWorkflow(actor, workspaceId, workflowId);
    response.status(result.status === 'created' ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  @Get(':workflowId/versions')
  @HttpCode(HttpStatus.OK)
  public async listPublishedVersions(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
    @Query(new ZodQueryValidationPipe(WorkflowVersionListQuerySchema))
    query: WorkflowVersionListQueryDto,
  ): Promise<WorkflowVersionListResponseDto> {
    return this.workflowsService.listPublishedVersions(actor, workspaceId, workflowId, query);
  }

  @Get(':workflowId/versions/:versionId')
  @HttpCode(HttpStatus.OK)
  public async getPublishedVersion(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
    @Param('versionId', new EntityIdParamPipe('versionId')) versionId: string,
  ): Promise<WorkflowVersionDetailDto> {
    return this.workflowsService.getPublishedVersion(actor, workspaceId, workflowId, versionId);
  }
}
