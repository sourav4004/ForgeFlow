import { Inject, Injectable } from '@nestjs/common';
import type {
  AuthenticatedActorDto,
  CreateExecutionRequestDto,
  CreateExecutionResponseDto,
  ExecutionDetailDto,
  ExecutionEventListQueryDto,
  ExecutionEventListResponseDto,
  ExecutionListQueryDto,
  ExecutionListResponseDto,
  NodeExecutionListQueryDto,
  NodeExecutionListResponseDto,
} from '@flowforge/contracts';
import {
  ExecutionEventRepository,
  ExecutionRepository,
  NodeExecutionRepository,
  ValidationFailedError,
  WorkflowRepository,
} from '@flowforge/database';
import {
  serializeCreateExecutionResult,
  serializeExecutionDetail,
  serializeExecutionEvent,
  serializeExecutionSummary,
  serializeNodeExecutionSummary,
  serializePaginatedResult,
} from '../common/serializers/domain-serializers.js';

/**
 * Application service delegating execution creation (with atomic transactional outbox persistence),
 * tenant-safe execution queries, and execution event history strictly to `@flowforge/database`.
 *
 * ASYNC BOUNDARY:
 * Never invokes `@flowforge/worker` directly. Created executions remain in `PENDING` status alongside
 * an `EXECUTION_REQUESTED` outbox record for future asynchronous worker relay dispatch.
 */
@Injectable()
export class ExecutionsService {
  constructor(
    @Inject(ExecutionRepository) private readonly executionRepo: ExecutionRepository,
    @Inject(ExecutionEventRepository)
    private readonly executionEventRepo: ExecutionEventRepository,
    @Inject(NodeExecutionRepository)
    private readonly nodeExecutionRepo: NodeExecutionRepository,
    @Inject(WorkflowRepository) private readonly workflowRepo: WorkflowRepository,
  ) {}

  public async createExecutionRequest(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
    idempotencyKey: string,
    body: CreateExecutionRequestDto,
  ): Promise<CreateExecutionResponseDto> {
    const hasInput =
      Object.prototype.hasOwnProperty.call(body, 'input') && body.input !== undefined;

    const result = await this.executionRepo.createExecutionRequest(
      { actorUserId: actor.actorUserId, workspaceId },
      {
        workflowId,
        workflowVersionId: body.workflowVersionId,
        ...(body.triggerType !== undefined ? { triggerType: body.triggerType } : {}),
        ...(hasInput ? { input: body.input } : {}),
        idempotencyKey,
      },
    );

    return serializeCreateExecutionResult(result);
  }

  public async listWorkspaceExecutions(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    query: ExecutionListQueryDto,
  ): Promise<ExecutionListResponseDto> {
    const result = await this.executionRepo.listExecutions(
      { actorUserId: actor.actorUserId, workspaceId },
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.workflowId !== undefined ? { workflowId: query.workflowId } : {}),
        ...(query.workflowVersionId !== undefined
          ? { workflowVersionId: query.workflowVersionId }
          : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
      },
    );

    return serializePaginatedResult(result, serializeExecutionSummary);
  }

  public async listWorkflowExecutions(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    workflowId: string,
    query: ExecutionListQueryDto,
  ): Promise<ExecutionListResponseDto> {
    if (query.workflowId !== undefined && query.workflowId !== workflowId) {
      throw new ValidationFailedError('Query workflowId must match route workflowId.', [
        {
          path: ['workflowId'],
          message: 'Query parameter workflowId conflicts with route workflowId parameter.',
        },
      ]);
    }

    const scopedActor = { actorUserId: actor.actorUserId, workspaceId };
    await this.workflowRepo.getWorkflowById(scopedActor, workflowId);

    const result = await this.executionRepo.listExecutions(scopedActor, {
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      workflowId,
      ...(query.workflowVersionId !== undefined
        ? { workflowVersionId: query.workflowVersionId }
        : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
    });

    return serializePaginatedResult(result, serializeExecutionSummary);
  }

  public async getExecution(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    executionId: string,
  ): Promise<ExecutionDetailDto> {
    const execution = await this.executionRepo.getExecutionById(
      { actorUserId: actor.actorUserId, workspaceId },
      executionId,
    );

    return serializeExecutionDetail(execution);
  }

  public async listExecutionEvents(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    executionId: string,
    query: ExecutionEventListQueryDto,
  ): Promise<ExecutionEventListResponseDto> {
    const result = await this.executionEventRepo.listExecutionEvents(
      { actorUserId: actor.actorUserId, workspaceId },
      executionId,
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.nodeId !== undefined ? { nodeId: query.nodeId } : {}),
      },
    );

    return serializePaginatedResult(result, serializeExecutionEvent);
  }

  public async listExecutionNodes(
    actor: AuthenticatedActorDto,
    workspaceId: string,
    executionId: string,
    query: NodeExecutionListQueryDto,
  ): Promise<NodeExecutionListResponseDto> {
    const result = await this.nodeExecutionRepo.listNodeExecutionCheckpoints(
      { actorUserId: actor.actorUserId, workspaceId },
      executionId,
      {
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
      },
    );

    return serializePaginatedResult(result, serializeNodeExecutionSummary);
  }
}
