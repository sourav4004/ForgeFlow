import { Inject, Injectable } from '@nestjs/common';
import type {
  AuthenticatedActorDto,
  CreateWorkspaceRequestDto,
  WorkspaceDto,
  WorkspaceListQueryDto,
  WorkspaceListResponseDto,
} from '@flowforge/contracts';
import { WorkspaceRepository } from '@flowforge/database';
import {
  serializePaginatedResult,
  serializeWorkspace,
} from '../common/serializers/domain-serializers.js';

/**
 * Application service delegating workspace creation and tenant-safe workspace discovery
 * directly to `@flowforge/database`'s `WorkspaceRepository`.
 */
@Injectable()
export class WorkspacesService {
  constructor(@Inject(WorkspaceRepository) private readonly workspaceRepo: WorkspaceRepository) {}

  public async createWorkspace(
    actor: AuthenticatedActorDto,
    body: CreateWorkspaceRequestDto,
  ): Promise<WorkspaceDto> {
    const created = await this.workspaceRepo.createWorkspace(
      { actorUserId: actor.actorUserId },
      { name: body.name, slug: body.slug },
    );

    return serializeWorkspace(created);
  }

  public async listWorkspaces(
    actor: AuthenticatedActorDto,
    query: WorkspaceListQueryDto,
  ): Promise<WorkspaceListResponseDto> {
    const result = await this.workspaceRepo.listWorkspacesForUser(
      { actorUserId: actor.actorUserId },
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      },
    );

    return serializePaginatedResult(result, serializeWorkspace);
  }

  public async getWorkspace(
    actor: AuthenticatedActorDto,
    workspaceId: string,
  ): Promise<WorkspaceDto> {
    const workspace = await this.workspaceRepo.getAccessibleWorkspace(
      { actorUserId: actor.actorUserId },
      workspaceId,
    );

    return serializeWorkspace(workspace);
  }
}
