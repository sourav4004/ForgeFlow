import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { AgentRepository } from '@flowforge/database';
import {
  CreateAgentRunRequestSchema,
  CreateConversationRequestSchema,
  CursorPaginationQuerySchema,
  type AuthenticatedActorDto,
  type AgentRunDto,
  type AgentPassageDto,
  type AgentStepListDto,
  type ConversationDto,
  type ConversationListDto,
  type ConversationDetailDto,
  type CreateAgentRunRequestDto,
  type CreateConversationRequestDto,
  type CursorPaginationQueryDto,
} from '@flowforge/contracts';
import { CurrentActor } from '../auth/decorators/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import {
  EntityIdParamPipe,
  ZodQueryValidationPipe,
  ZodValidationPipe,
} from '../common/pipes/zod-validation.pipe.js';
import { ApiConfigService } from '../config/api-config.js';
import { extractAndValidateIdempotencyKey } from '../executions/executions.controller.js';

const id = (key: string) => Param(key, new EntityIdParamPipe(key));
const page = () => Query(new ZodQueryValidationPipe(CursorPaginationQuerySchema));
const scope = (actor: AuthenticatedActorDto, workspaceId: string) => ({
  actorUserId: actor.actorUserId,
  workspaceId,
});

@Controller('workspaces/:workspaceId')
@UseGuards(JwtAuthGuard, ThrottlerGuard)
@Throttle({ default: { limit: 180, ttl: 60_000 } })
export class AgentController {
  constructor(
    @Inject(AgentRepository) private readonly repository: AgentRepository,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
  ) {}

  @Post('conversations')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  createConversation(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @Body(new ZodValidationPipe(CreateConversationRequestSchema))
    body: CreateConversationRequestDto,
  ): Promise<ConversationDto> {
    return this.repository.createConversation(scope(actor, workspaceId), body);
  }

  @Get('conversations')
  async listConversations(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @page() query: CursorPaginationQueryDto,
  ): Promise<ConversationListDto> {
    const conversations = await this.repository.listConversations(scope(actor, workspaceId), query);
    return { ...conversations, mode: this.config.values.agent.mode };
  }

  @Get('conversations/:conversationId')
  conversation(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @id('conversationId') conversationId: string,
    @page() query: CursorPaginationQueryDto,
  ): Promise<ConversationDetailDto> {
    return this.repository.conversation(scope(actor, workspaceId), conversationId, query);
  }

  @Post('agent-runs')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  admit(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @Headers('idempotency-key') key: string | string[] | undefined,
    @Body(new ZodValidationPipe(CreateAgentRunRequestSchema)) body: CreateAgentRunRequestDto,
  ): Promise<AgentRunDto> {
    return this.repository.admit(
      scope(actor, workspaceId),
      body,
      extractAndValidateIdempotencyKey(key),
      this.config.values.agent,
    );
  }

  @Get('agent-runs/:runId')
  run(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @id('runId') runId: string,
  ): Promise<AgentRunDto> {
    return this.repository.run(scope(actor, workspaceId), runId);
  }

  @Get('agent-runs/:runId/steps')
  steps(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @id('runId') runId: string,
    @page() query: CursorPaginationQueryDto,
  ): Promise<AgentStepListDto> {
    return this.repository.steps(scope(actor, workspaceId), runId, query);
  }

  @Post('agent-runs/:runId/cancel')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  cancel(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @id('runId') runId: string,
  ): Promise<AgentRunDto> {
    return this.repository.cancel(scope(actor, workspaceId), runId);
  }

  @Get('agent-runs/:runId/sources/:sourceId')
  passage(
    @CurrentActor() actor: AuthenticatedActorDto,
    @id('workspaceId') workspaceId: string,
    @id('runId') runId: string,
    @id('sourceId') sourceId: string,
  ): Promise<AgentPassageDto> {
    return this.repository.passage(scope(actor, workspaceId), runId, sourceId);
  }
}
