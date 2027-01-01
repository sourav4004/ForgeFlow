import { createHash } from 'node:crypto';
import {
  AgentCitationSchema,
  AgentLimitsSchema,
  AgentModeSchema,
  AgentRunStatusSchema,
  CreateAgentRunRequestSchema,
  CreateConversationRequestSchema,
  CursorPaginationQuerySchema,
  DEFAULT_API_PAGE_LIMIT,
  ExecutionIdempotencyKeySchema,
  GROUNDED_MAX_CITATIONS,
  GROUNDED_SOURCE_ID_PATTERN,
  RAG_MAX_CONTEXT_CHARS_MAX,
  type AgentCitationDto,
  type AgentLimits,
  type AgentMessageDto,
  type AgentMode,
  type AgentPassageDto,
  type AgentRunDto,
  type AgentStepDto,
  type AgentStepListDto,
  type ConversationDetailDto,
  type ConversationDto,
  type CreateAgentRunRequestDto,
  type CreateConversationRequestDto,
  type CursorPaginationQueryDto,
  type PaginatedResponseDto,
} from '@flowforge/contracts';
import {
  assertValidResourceId,
  requireWorkspaceMembership,
  type WorkspaceScopedActorContext as Actor,
} from '../access/workspace-access.js';
import { type AgentRun, type Conversation, type Prisma, type PrismaClient } from '../client.js';
import {
  ConflictError,
  ResourceNotFoundError,
  ValidationFailedError,
  mapPrismaRepositoryError,
} from '../errors/repository-errors.js';

type Tx = Prisma.TransactionClient;
type Config = { mode: AgentMode; limits: AgentLimits };
const runScope = (actor: Actor) => ({ workspaceId: actor.workspaceId, actorId: actor.actorUserId });
const ownerScope = (actor: Actor) => ({
  workspaceId: actor.workspaceId,
  ownerId: actor.actorUserId,
});

function threadDto(row: Conversation): ConversationDto {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
function runDto(row: AgentRun): AgentRunDto {
  return {
    id: row.id,
    conversationId: row.conversationId,
    documentIds: row.documentIds,
    status: AgentRunStatusSchema.parse(row.status),
    mode: AgentModeSchema.parse(row.mode),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    stopReason:
      row.stopReason && /^[A-Z][A-Z0-9_]{0,63}$/.test(row.stopReason) ? row.stopReason : null,
  };
}
function citations(value: unknown, selection: readonly string[]): AgentCitationDto[] {
  if (!Array.isArray(value) || value.length > GROUNDED_MAX_CITATIONS)
    throw new ResourceNotFoundError();
  const rows = value.map((item) => AgentCitationSchema.safeParse(item));
  const seen = new Set<string>();
  return rows.map((row) => {
    if (!row.success || !selection.includes(row.data.documentId) || seen.has(row.data.sourceId))
      throw new ResourceNotFoundError();
    seen.add(row.data.sourceId);
    return row.data;
  });
}

function pagination(input: CursorPaginationQueryDto) {
  const parsed = CursorPaginationQuerySchema.safeParse(input);
  if (!parsed.success) throw new ValidationFailedError();
  const { limit = DEFAULT_API_PAGE_LIMIT, cursor } = parsed.data;
  return {
    limit,
    cursor,
    window: { take: limit + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) },
  };
}
function page<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return { items, hasMore, nextCursor: hasMore ? items[limit - 1]!.id : null };
}
async function ownedRun(tx: Tx, actor: Actor, id: string) {
  const run = await tx.agentRun.findFirst({ where: { id, ...runScope(actor) } });
  if (!run) throw new ResourceNotFoundError();
  return run;
}

/** The actor always comes from authentication. Composite foreign keys bind the conversation,
 * input and final messages to that same owner even under concurrent admission. */
export class AgentRepository {
  constructor(private readonly db: PrismaClient) {}
  private async authorized<T>(actor: Actor, fn: (tx: Tx) => Promise<T>, write = false): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await requireWorkspaceMembership(
        tx,
        actor.actorUserId,
        actor.workspaceId,
        write ? 'execution:start' : 'document:read',
      );
      return fn(tx);
    });
  }
  async createConversation(actor: Actor, request: CreateConversationRequestDto) {
    const parsed = CreateConversationRequestSchema.safeParse(request);
    if (!parsed.success) throw new ValidationFailedError();
    return this.authorized(
      actor,
      async (tx) =>
        threadDto(
          await tx.conversation.create({
            data: { ...ownerScope(actor), title: parsed.data.title },
          }),
        ),
      true,
    );
  }
  async listConversations(
    actor: Actor,
    input: CursorPaginationQueryDto,
  ): Promise<PaginatedResponseDto<ConversationDto>> {
    const { limit, cursor, window } = pagination(input);
    return this.authorized(actor, async (tx) => {
      const where = ownerScope(actor);
      if (
        cursor &&
        !(await tx.conversation.findFirst({
          where: { id: cursor, ...where },
          select: { id: true },
        }))
      )
        throw new ResourceNotFoundError();
      const rows = await tx.conversation.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        ...window,
      });
      return page(rows.map(threadDto), limit);
    });
  }
  async conversation(
    actor: Actor,
    id: string,
    input: CursorPaginationQueryDto,
  ): Promise<ConversationDetailDto> {
    assertValidResourceId(id, 'conversationId');
    const { limit, cursor, window } = pagination(input);
    return this.authorized(actor, async (tx) => {
      const thread = await tx.conversation.findFirst({
        where: { id, ...ownerScope(actor) },
        include: { runs: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
      });
      if (!thread) throw new ResourceNotFoundError();
      if (
        cursor &&
        !(await tx.message.findFirst({
          where: { id: cursor, conversationId: id },
          select: { id: true },
        }))
      )
        throw new ResourceNotFoundError();
      const messages = await tx.message.findMany({
        where: { conversationId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...window,
        include: {
          inputRun: { select: { id: true } },
          finalRun: { select: { id: true, documentIds: true, status: true } },
        },
      });
      const { items, hasMore, nextCursor } = page(messages, limit);
      return {
        conversation: threadDto(thread),
        latestRun: thread.runs[0] ? runDto(thread.runs[0]) : null,
        hasMore,
        nextCursor,
        messages: items.reverse().map((row): AgentMessageDto => {
          const base = { id: row.id, content: row.content, createdAt: row.createdAt.toISOString() };
          if (row.role === 'USER')
            return { ...base, role: 'USER', runId: row.inputRun?.id ?? null, citations: [] };
          if (row.role !== 'ASSISTANT' || row.finalRun?.status !== 'COMPLETED')
            throw new ResourceNotFoundError();
          return {
            ...base,
            role: 'ASSISTANT',
            runId: row.finalRun.id,
            citations: citations(row.citations ?? [], row.finalRun.documentIds),
          };
        }),
      };
    });
  }
  async admit(
    actor: Actor,
    request: CreateAgentRunRequestDto,
    idempotencyKey: string,
    config: Config,
  ): Promise<AgentRunDto> {
    const parsed = CreateAgentRunRequestSchema.safeParse(request);
    if (!parsed.success || !ExecutionIdempotencyKeySchema.safeParse(idempotencyKey).success)
      throw new ValidationFailedError();
    const { question, documentIds, conversationId } = parsed.data;
    const { workspaceId, actorId } = runScope(actor);
    const normalized = [...documentIds].sort();
    const replay = async (tx: Tx) => {
      const existing = await tx.agentRun.findUnique({
        where: { workspaceId_actorId_idempotencyKey: { workspaceId, actorId, idempotencyKey } },
        include: { inputMessage: { select: { content: true } } },
      });
      if (!existing) return null;
      if (
        existing.inputMessage.content !== question ||
        (existing.createdConversation ? undefined : existing.conversationId) !== conversationId ||
        JSON.stringify([...existing.documentIds].sort()) !== JSON.stringify(normalized)
      )
        throw new ConflictError('Idempotency key already used for another request.');
      return runDto(existing);
    };
    try {
      return await this.authorized(
        actor,
        async (tx) => {
          const prior = await replay(tx);
          if (prior) return prior;
          const ready = await tx.document.count({
            where: { workspaceId, status: 'READY', id: { in: documentIds } },
          });
          if (ready !== documentIds.length)
            throw new ResourceNotFoundError('One or more selected documents are unavailable.');
          const title = Array.from(question.replace(/\s+/g, ' ')).slice(0, 60).join('');
          const thread = conversationId
            ? await tx.conversation.update({
                where: { id: conversationId, ...ownerScope(actor) },
                data: { updatedAt: new Date() },
              })
            : await tx.conversation.create({ data: { ...ownerScope(actor), title } });
          const message = await tx.message.create({
            data: { role: 'USER', conversationId: thread.id, content: question },
          });
          const limits = AgentLimitsSchema.parse(config.limits);
          const run = await tx.agentRun.create({
            data: {
              workspaceId,
              actorId,
              idempotencyKey,
              conversationId: thread.id,
              inputMessageId: message.id,
              documentIds,
              createdConversation: !conversationId,
              limits,
              mode: AgentModeSchema.parse(config.mode),
              deadline: new Date(Date.now() + limits.seconds * 1000),
            },
          });
          await tx.outboxEvent.create({
            data: {
              aggregateType: 'AgentRun',
              aggregateId: run.id,
              eventType: 'AGENT_RUN_REQUESTED',
              payload: { runId: run.id },
              idempotencyKey: 'agent-run:' + run.id,
            },
          });
          return runDto(run);
        },
        true,
      );
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      const mapped = mapPrismaRepositoryError(error);
      if (!(mapped instanceof ConflictError)) throw mapped;
      // A concurrent admission won either the idempotency constraint or the active-run index.
      // Re-read in a new transaction after rollback to avoid storing another question or job.
      return this.authorized(
        actor,
        async (tx) => {
          const prior = await replay(tx);
          if (!prior) throw new ConflictError('This conversation already has an active run.');
          return prior;
        },
        true,
      );
    }
  }
  async run(actor: Actor, id: string) {
    assertValidResourceId(id, 'runId');
    return this.authorized(actor, async (tx) => runDto(await ownedRun(tx, actor, id)));
  }
  async steps(
    actor: Actor,
    runId: string,
    input: CursorPaginationQueryDto,
  ): Promise<AgentStepListDto> {
    assertValidResourceId(runId, 'runId');
    const { limit, cursor, window } = pagination(input);
    return this.authorized(actor, async (tx) => {
      await ownedRun(tx, actor, runId);
      if (
        cursor &&
        !(await tx.agentStep.findFirst({ where: { id: cursor, runId }, select: { id: true } }))
      )
        throw new ResourceNotFoundError();
      const rows = await tx.agentStep.findMany({
        where: { runId },
        orderBy: { ordinal: 'asc' },
        ...window,
        select: {
          id: true,
          ordinal: true,
          kind: true,
          status: true,
          toolName: true,
          resultCount: true,
          durationMs: true,
          createdAt: true,
        },
      });
      return page(
        rows.map((row): AgentStepDto => {
          const { kind, status, toolName } = row;
          if (kind !== 'PLAN' && kind !== 'TOOL' && kind !== 'FINAL')
            throw new ResourceNotFoundError();
          if (
            status !== 'RUNNING' &&
            status !== 'COMPLETED' &&
            status !== 'CANCELLED' &&
            status !== 'FAILED'
          )
            throw new ResourceNotFoundError();
          if (
            toolName !== null &&
            !['document_list', 'workspace_search', 'read_passage'].includes(toolName)
          )
            throw new ResourceNotFoundError();
          // Derive public text from an allowlist. Never copy tool arguments or model output.
          const summary =
            kind === 'PLAN'
              ? 'Plan the next research action'
              : kind === 'FINAL'
                ? 'Prepare a grounded answer'
                : toolName === 'document_list'
                  ? 'List selected documents'
                  : toolName === 'workspace_search'
                    ? 'Search selected documents'
                    : 'Read a retrieved passage';
          return { ...row, kind, status, summary, createdAt: row.createdAt.toISOString() };
        }),
        limit,
      );
    });
  }
  async cancel(actor: Actor, id: string): Promise<AgentRunDto> {
    assertValidResourceId(id, 'runId');
    return this.authorized(actor, async (tx) => {
      const now = new Date();
      const changed = await tx.agentRun.updateMany({
        where: { id, ...runScope(actor), status: { in: ['PENDING', 'RUNNING'] } },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          completedAt: now,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          stopReason: 'CANCELLED',
        },
      });
      if (changed.count) {
        await tx.agentStep.updateMany({
          where: { runId: id, status: 'RUNNING', providerState: 'REQUEST_STARTED' },
          data: { providerState: 'OUTCOME_UNKNOWN' },
        });
        await tx.agentStep.updateMany({
          where: { runId: id, status: 'RUNNING' },
          data: { status: 'CANCELLED' },
        });
      }
      return runDto(await ownedRun(tx, actor, id));
    });
  }
  async passage(actor: Actor, id: string, sourceId: string): Promise<AgentPassageDto> {
    assertValidResourceId(id, 'runId');
    assertValidResourceId(sourceId, 'sourceId');
    return this.authorized(actor, async (tx) => {
      if (!GROUNDED_SOURCE_ID_PATTERN.test(sourceId)) throw new ResourceNotFoundError();
      const run = await tx.agentRun.findFirst({
        where: { id, ...runScope(actor), status: 'COMPLETED' },
        select: { documentIds: true, finalMessage: { select: { role: true, citations: true } } },
      });
      if (run?.finalMessage?.role !== 'ASSISTANT') throw new ResourceNotFoundError();
      const cite = citations(run.finalMessage.citations, run.documentIds).find(
        (c) => c.sourceId === sourceId,
      );
      if (!cite) throw new ResourceNotFoundError();
      const { documentId, chunkId, contentHash, documentDisplayName, chunkIndex, pageNumber } =
        cite;
      const chunk = await tx.documentChunk.findFirst({
        where: {
          workspaceId: actor.workspaceId,
          id: chunkId,
          documentId,
          contentHash,
          chunkIndex,
          pageNumber,
          document: {
            workspaceId: actor.workspaceId,
            status: 'READY',
            displayName: documentDisplayName,
          },
        },
        select: { content: true, startOffset: true, endOffset: true },
      });
      if (
        !chunk ||
        chunk.content.length > RAG_MAX_CONTEXT_CHARS_MAX ||
        createHash('sha256').update(chunk.content).digest('hex') !== contentHash
      )
        throw new ResourceNotFoundError();
      return { ...cite, ...chunk };
    });
  }
}
