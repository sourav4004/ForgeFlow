import { createHash } from 'node:crypto';
import {
  agentTools,
  AgentEvidenceSchema,
  type AgentAction,
  type AgentEvidence,
  RagRetrievalResultSchema,
  type RagRetrievalResult,
} from '@flowforge/contracts';
import {
  DocumentRetrievalRepository,
  requireWorkspaceMembership,
  type PrismaClient,
  type AgentRun,
} from '@flowforge/database';
import {
  createPrismaGroundedSourceVerifier,
  verifyGroundedAnswer,
  verifyGroundedRagCheckpointAgainstDatabase,
} from '../runtime/grounded-answer-verifier.js';
import { assembleRagContextFromChunks } from '../runtime/rag-node-executor.js';
import { AgentStop } from './budget.js';

export type Hit = AgentEvidence;
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const handleFor = (runId: string, chunk: string) =>
  'p-' + digest(JSON.stringify([runId, chunk])).slice(0, 24);
export function fingerprint(action: AgentAction, scope: string[]) {
  let args: unknown = action.args;
  if (action.name === 'workspace_search') {
    const { query, documentIds, topK } = action.args;
    args = [
      query.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase(),
      [...(documentIds ?? scope)].sort(),
      topK,
    ];
  }
  return digest(JSON.stringify([action.name, args]));
}

// Preserve ranking within each group, keeping at least one passage per paper first.
export function prioritize(hits: Hit[]) {
  const documents = new Set<string>();
  const first: Hit[] = [],
    overflow: Hit[] = [];
  for (const h of hits) {
    const id = h.chunk.documentId;
    if (documents.has(id)) overflow.push(h);
    else {
      documents.add(id);
      first.push(h);
    }
  }
  return first.concat(overflow);
}
export function checkpoint(hits: Hit[], model: string): RagRetrievalResult {
  const chunks = hits.map((h) => h.chunk);
  return RagRetrievalResultSchema.parse({
    context: assembleRagContextFromChunks(chunks),
    chunks,
    retrievedCount: chunks.length,
    isEmpty: !chunks.length,
    truncated: false,
    embeddingModel: model,
    embeddingDimensions: 768,
  });
}

export function verifyAnswer(text: string, rag: RagRetrievalResult, required: string[]) {
  const answer = verifyGroundedAnswer(text, rag);
  for (const [marker] of answer.answer.matchAll(/\[source-[^\]]*\]/gi)) {
    if (!answer.citations.some((c) => '[' + c.sourceId + ']' === marker))
      throw new AgentStop('INVALID_INLINE_CITATION');
  }
  const citations = answer.citations.map((c) => ({
    ...c,
    contentHash: rag.chunks.find((chunk) => chunk.chunkId === c.chunkId)!.contentHash,
  }));
  if (
    !answer.insufficientEvidence &&
    required.some((id) => !citations.some((c) => c.documentId === id))
  )
    throw new AgentStop('MISSING_COMPARISON_CITATION');
  return { ...answer, citations };
}

export async function authorize(db: PrismaClient, run: AgentRun) {
  await requireWorkspaceMembership(db, run.actorId, run.workspaceId, 'execution:start');
  const conversation = await db.conversation.findFirst({
    where: { id: run.conversationId, workspaceId: run.workspaceId, ownerId: run.actorId },
    select: { id: true },
  });
  if (!conversation || !run.documentIds.length || run.documentIds.length > 5)
    throw new AgentStop('ACCESS_DENIED');
  const docs = await db.document.findMany({
    where: { workspaceId: run.workspaceId, status: 'READY', id: { in: run.documentIds } },
    select: { id: true, displayName: true },
    orderBy: { id: 'asc' },
  });
  if (docs.length !== run.documentIds.length) throw new AgentStop('DOCUMENT_UNAVAILABLE');
  return docs.map(({ id, displayName }) => ({ id, name: displayName }));
}

type ToolAction = Exclude<AgentAction, { name: 'finish' }>;
export class ResearchTools {
  readonly evidence = new Map<string, Hit>();
  constructor(
    private readonly db: PrismaClient,
    private readonly run: AgentRun,
    private readonly model: string,
    private readonly signal: AbortSignal,
  ) {}

  async verify(hits: Hit[]) {
    this.signal.throwIfAborted();
    for (const { chunk, handle } of hits) {
      if (
        !this.run.documentIds.includes(chunk.documentId) ||
        handle !== handleFor(this.run.id, chunk.chunkId) ||
        digest(chunk.content) !== chunk.contentHash
      )
        throw new AgentStop('EVIDENCE_CHANGED');
    }
    const ragCheckpoint = checkpoint(hits, this.model);
    await verifyGroundedRagCheckpointAgainstDatabase({
      workspaceId: this.run.workspaceId,
      ragCheckpoint,
      verifier: createPrismaGroundedSourceVerifier(this.db),
    });
    return ragCheckpoint;
  }

  validate(action: ToolAction) {
    this.signal.throwIfAborted();
    if (
      action.name === 'workspace_search' &&
      action.args.documentIds?.some((id) => !this.run.documentIds.includes(id))
    )
      throw new AgentStop('INVALID_DOCUMENT_SCOPE');
    if (action.name === 'read_passage' && !this.evidence.has(action.args.handle))
      throw new AgentStop('INVALID_HANDLE');
  }

  private async search(
    args: Extract<ToolAction, { name: 'workspace_search' }>['args'],
    vector: readonly number[],
    iteration: number,
  ) {
    const rows = await new DocumentRetrievalRepository(this.db).searchSimilarChunks({
      queryEmbedding: vector,
      workspaceId: this.run.workspaceId,
      documentIds: args.documentIds ?? this.run.documentIds,
      embeddingModel: this.model,
      embeddingDimensions: 768,
      topK: args.topK,
    });
    return AgentEvidenceSchema.parse(
      rows.map(({ id, embeddingModel: _, embeddingDimensions: __, distance, ...data }) => {
        const score = Math.max(0, Math.min(2, distance));
        return {
          handle: handleFor(this.run.id, id),
          iteration,
          topic: args.topic ?? args.query.slice(0, 100),
          query: args.query,
          chunk: { ...data, chunkId: id, distance: score, similarity: 1 - score },
        };
      }),
    );
  }

  async execute(
    action: ToolAction,
    iteration: number,
    vector?: readonly number[],
    stored?: unknown,
  ) {
    this.validate(action);
    const docs = await authorize(this.db, this.run);
    let output: unknown;
    let hits: Hit[] = [];
    let count = 0;
    switch (action.name) {
      case 'document_list': {
        const { offset, limit } = action.args;
        const documents = docs.slice(offset, offset + limit);
        count = documents.length;
        output = { documents, nextOffset: offset + limit < docs.length ? offset + limit : null };
        break;
      }
      case 'workspace_search': {
        hits =
          stored !== undefined
            ? AgentEvidenceSchema.parse(stored)
            : await this.search(action.args, vector!, iteration);
        if (
          hits.length > action.args.topK ||
          hits.some(
            (h) =>
              h.query !== action.args.query ||
              h.iteration !== iteration ||
              !(action.args.documentIds ?? this.run.documentIds).includes(h.chunk.documentId),
          )
        )
          throw new AgentStop('INVALID_SEARCH_RESULT');
        await this.verify(hits);
        for (const hit of hits) {
          const previous = this.evidence.get(hit.handle);
          if (
            previous &&
            (previous.chunk.contentHash !== hit.chunk.contentHash ||
              previous.chunk.documentId !== hit.chunk.documentId)
          )
            throw new AgentStop('EVIDENCE_CHANGED');
          if (!previous) this.evidence.set(hit.handle, hit);
        }
        count = hits.length;
        output = {
          passages: hits.map(({ chunk, handle }) => ({
            handle,
            documentId: chunk.documentId,
            name: chunk.documentDisplayName,
            excerpt: Array.from(chunk.content).slice(0, 200).join(''),
            pageNumber: chunk.pageNumber,
            similarity: chunk.similarity,
          })),
        };
        break;
      }
      case 'read_passage': {
        const h = this.evidence.get(action.args.handle)!;
        await this.verify([h]);
        const {
          chunkId,
          chunkIndex,
          documentId,
          documentDisplayName,
          content,
          pageNumber,
          startOffset,
          endOffset,
          contentHash,
        } = h.chunk;
        output = {
          handle: h.handle,
          chunkId,
          chunkIndex,
          documentId,
          name: documentDisplayName,
          text: content,
          pageNumber,
          startOffset,
          endOffset,
          contentHash,
        };
        count = 1;
        break;
      }
    }
    const entry = agentTools[action.name];
    const result = entry.output.parse(output);
    if (JSON.stringify(result).length > entry.outputChars) throw new AgentStop('TOOL_OUTPUT_LIMIT');
    return { result, hits, count };
  }
}
