import { Inject, Injectable } from '@nestjs/common';
import type {
  AuthenticatedActorDto,
  CreateWorkflowRequestDto,
  PublishWorkflowResponseDto,
  UpdateWorkflowRequestDto,
  WorkflowDetailDto,
  WorkflowListQueryDto,
  WorkflowListResponseDto,
  WorkflowVersionDetailDto,
  WorkflowVersionListQueryDto,
  WorkflowVersionListResponseDto,
} from '@flowforge/contracts';
import { WorkflowPublicationRepository, WorkflowRepository } from '@flowforge/database';
import {
  serializePaginatedResult,
  serializePublishWorkflowResult,
  serializeWorkflowDetail,
  serializeWorkflowSummary,
  serializeWorkflowVersionDetail,
  serializeWorkflowVersionSummary,
} from '../common/serializers/domain-serializers.js';

/**
 * Application service delegating workspace-scoped workflow drafts, validation-backed publication,
 * and immutable version retrieval strictly to `@flowforge/database` repositories.
 */
@Injectable()
export class WorkflowsService {
  constructor(
    @Inject(WorkflowRepository) private readonly workflowRepo: WorkflowRepository,
    @Inject(WorkflowPublicationRepository)
    private readonly publicationRepo: WorkflowPublicationRepository,
  ) {}

  public async createWorkflowDraft(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    body: CreateWorkflowRequestDto,
  ): Promise<WorkflowDetailDto> {
    const created = await this.workflowRepo.createWorkflowDraft(
      { actorUserId: actor.actorUserId, workspaceId },
      {
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.draftGraph !== undefined ? { draftGraph: body.draftGraph } : {}),
      },
    );

    return serializeWorkflowDetail(created);
  }

  public async listWorkflows(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    query: WorkflowListQueryDto,
  ): Promise<WorkflowListResponseDto> {
    const result = await this.workflowRepo.listWorkflows(
      { actorUserId: actor.actorUserId, workspaceId },
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      },
    );

    return serializePaginatedResult(result, serializeWorkflowSummary);
  }

  public async getWorkflow(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
  ): Promise<WorkflowDetailDto> {
    const workflow = await this.workflowRepo.getWorkflowById(
      { actorUserId: actor.actorUserId, workspaceId },
      workflowId,
    );

    return serializeWorkflowDetail(workflow);
  }

  public async updateWorkflowDraft(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
    body: UpdateWorkflowRequestDto,
  ): Promise<WorkflowDetailDto> {
    const updated = await this.workflowRepo.updateWorkflowDraft(
      { actorUserId: actor.actorUserId, workspaceId },
      workflowId,
      {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.draftGraph !== undefined ? { draftGraph: body.draftGraph } : {}),
      },
    );

    return serializeWorkflowDetail(updated);
  }

  public async publishWorkflow(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
  ): Promise<PublishWorkflowResponseDto> {
    const result = await this.publicationRepo.publishWorkflow(
      { actorUserId: actor.actorUserId, workspaceId },
      workflowId,
    );

    return serializePublishWorkflowResult(result);
  }

  public async listPublishedVersions(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
    query: WorkflowVersionListQueryDto,
  ): Promise<WorkflowVersionListResponseDto> {
    const result = await this.publicationRepo.listPublishedVersions(
      { actorUserId: actor.actorUserId, workspaceId },
      workflowId,
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      },
    );

    return serializePaginatedResult(result, serializeWorkflowVersionSummary);
  }

  public async getPublishedVersion(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
    versionId: string,
  ): Promise<WorkflowVersionDetailDto> {
    const version = await this.publicationRepo.getPublishedVersion(
      { actorUserId: actor.actorUserId, workspaceId },
      workflowId,
      versionId,
    );

    return serializeWorkflowVersionDetail(version);
  }
}
