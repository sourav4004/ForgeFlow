import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  type AuthenticatedActorDto,
  type CreateExecutionRequestDto,
  CreateExecutionRequestSchema,
  type CreateExecutionResponseDto,
  type ExecutionDetailDto,
  type ExecutionEventListQueryDto,
  ExecutionEventListQuerySchema,
  type ExecutionEventListResponseDto,
  ExecutionIdempotencyKeySchema,
  type ExecutionListQueryDto,
  ExecutionListQuerySchema,
  type ExecutionListResponseDto,
  type NodeExecutionListQueryDto,
  NodeExecutionListQuerySchema,
  type NodeExecutionListResponseDto,
} from '@flowforge/contracts';
import type { Request } from 'express';
import { CurrentActor } from '../auth/decorators/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import {
  EntityIdParamPipe,
  ZodQueryValidationPipe,
  ZodValidationPipe,
} from '../common/pipes/zod-validation.pipe.js';
import { ExecutionsService } from './executions.service.js';

/**
 * Validates the mandatory HTTP `Idempotency-Key` header prior to opening any database transaction.
 * Rejects missing, duplicate, oversized, or malformed header values with HTTP 400.
 */
export function extractAndValidateIdempotencyKey(rawHeader: string | string[] | undefined): string {
  if (rawHeader === undefined) {
    throw new BadRequestException({
      message: 'Idempotency-Key header is required.',
      issues: [{ path: ['idempotencyKey'], message: 'Missing required Idempotency-Key header.' }],
    });
  }

  if (Array.isArray(rawHeader)) {
    throw new BadRequestException({
      message: 'Idempotency-Key header must not be sent multiple times.',
      issues: [
        {
          path: ['idempotencyKey'],
          message: 'Multiple Idempotency-Key headers are not permitted.',
        },
      ],
    });
  }

  const parsed = ExecutionIdempotencyKeySchema.safeParse(rawHeader);
  if (!parsed.success) {
    throw new BadRequestException({
      message: 'Invalid Idempotency-Key header.',
      issues: parsed.error.issues.map((issue) => ({
        path: ['idempotencyKey'],
        message: issue.message,
      })),
    });
  }

  return parsed.data;
}

@Controller('workspaces/:workspaceId')
@UseGuards(JwtAuthGuard)
export class ExecutionsController {
  constructor(@Inject(ExecutionsService) private readonly executionsService: ExecutionsService) {}

  @Post('workflows/:workflowId/executions')
  @HttpCode(HttpStatus.ACCEPTED)
  public async createExecution(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
    @Req() request: Request,
    @Body(new ZodValidationPipe(CreateExecutionRequestSchema)) body: CreateExecutionRequestDto,
  ): Promise<CreateExecutionResponseDto> {
    const idempotencyKey = extractAndValidateIdempotencyKey(request.headers['idempotency-key']);
    return this.executionsService.createExecutionRequest(
      actor,
      workspaceId,
      workflowId,
      idempotencyKey,
      body,
    );
  }

  @Get('workflows/:workflowId/executions')
  @HttpCode(HttpStatus.OK)
  public async listWorkflowExecutions(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('workflowId', new EntityIdParamPipe('workflowId')) workflowId: string,
    @Query(new ZodQueryValidationPipe(ExecutionListQuerySchema)) query: ExecutionListQueryDto,
  ): Promise<ExecutionListResponseDto> {
    return this.executionsService.listWorkflowExecutions(actor, workspaceId, workflowId, query);
  }

  @Get('executions')
  @HttpCode(HttpStatus.OK)
  public async listWorkspaceExecutions(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Query(new ZodQueryValidationPipe(ExecutionListQuerySchema)) query: ExecutionListQueryDto,
  ): Promise<ExecutionListResponseDto> {
    return this.executionsService.listWorkspaceExecutions(actor, workspaceId, query);
  }

  @Get('executions/:executionId')
  @HttpCode(HttpStatus.OK)
  public async getExecution(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('executionId', new EntityIdParamPipe('executionId')) executionId: string,
  ): Promise<ExecutionDetailDto> {
    return this.executionsService.getExecution(actor, workspaceId, executionId);
  }

  @Get('executions/:executionId/events')
  @HttpCode(HttpStatus.OK)
  public async listExecutionEvents(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('executionId', new EntityIdParamPipe('executionId')) executionId: string,
    @Query(new ZodQueryValidationPipe(ExecutionEventListQuerySchema))
    query: ExecutionEventListQueryDto,
  ): Promise<ExecutionEventListResponseDto> {
    return this.executionsService.listExecutionEvents(actor, workspaceId, executionId, query);
  }

  @Get('executions/:executionId/nodes')
  @HttpCode(HttpStatus.OK)
  public async listExecutionNodes(
    @CurrentActor() actor: AuthenticatedActorDto,
    @Param('workspaceId', new EntityIdParamPipe('workspaceId')) workspaceId: string,
    @Param('executionId', new EntityIdParamPipe('executionId')) executionId: string,
    @Query(new ZodQueryValidationPipe(NodeExecutionListQuerySchema))
    query: NodeExecutionListQueryDto,
  ): Promise<NodeExecutionListResponseDto> {
    return this.executionsService.listExecutionNodes(actor, workspaceId, executionId, query);
  }
}
