/* global process, console, performance, Buffer */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const database = 'postgresql://postgres@postgres:5432/flowforge_test';
const env = process.env;
function refuse(reason) {
  console.error('Corpus evaluation refused: ' + reason);
  process.exit(1);
}
if (process.argv.length !== 2 || env.FLOWFORGE_LIVE_AGENT) refuse('mode');
if (env.FLOWFORGE_DISPOSABLE_TEST !== '1') refuse('disposable');
if (env.FLOWFORGE_TEST_DATABASE_URL !== database) refuse('database');
let stage = 'setup';

async function evaluate(db, lib, storage, ids) {
  const { documents, questions, markdown } = await import('../dist/evaluation/corpus.js');
  const { rank, meanRank, score, summarize, latency } =
    await import('../dist/evaluation/metrics.js');
  const { DemoAgentProvider, DemoEmbeddingProvider } =
    await import('../dist/agent/demo-provider.js');
  const { AgentRunner } = await import('../dist/agent/runner.js');
  const { DocumentIngestionProcessor } =
    await import('../dist/ingestion/document-ingestion-processor.js');
  const { readAgentLimits, GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE } =
    await import('@flowforge/contracts');
  const model = new DemoAgentProvider();
  const embedding = new DemoEmbeddingProvider();
  const limits = readAgentLimits({});
  const runner = new AgentRunner(db, 'corpus', model, embedding);
  const repo = new lib.AgentRepository(db);
  const search = new lib.DocumentRetrievalRepository(db);
  const processor = new DocumentIngestionProcessor({
    workerId: 'corpus',
    storage,
    documentRepo: new lib.DocumentRepository(db),
    embeddingProvider: embedding,
    embeddingTimeoutMs: 15000,
  });
  async function owner() {
    const user = await db.user.create({ data: { email: randomUUID() + '@example.test' } });
    ids.users.push(user.id);
    const ws = await new lib.WorkspaceRepository(db).createWorkspace(
      { actorUserId: user.id },
      { name: 'Corpus evaluation', slug: 'eval-' + randomUUID() },
    );
    ids.workspaces.push(ws.id);
    return { actorUserId: user.id, workspaceId: ws.id };
  }
  const actor = await owner();
  const foreign = await owner();
  const papers = new Map();
  const passages = new Map();
  for (const [index, doc] of documents.entries()) {
    stage = 'ingest ' + doc.name;
    const scope = doc.foreign ? foreign : actor;
    // Stable document IDs also stabilize chunk IDs for pgvector tie breaking.
    // Direct ingestion needs no document outbox or background worker.
    const id = '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0');
    const artifact = await storage.put(Buffer.from(markdown(doc)));
    await db.document.create({
      data: {
        ...artifact,
        id,
        workspaceId: scope.workspaceId,
        uploadedById: scope.actorUserId,
        displayName: doc.name,
        originalFilename: doc.name + '.md',
        mimeType: 'text/markdown',
      },
    });
    await processor.processDocument(id);
    const stored = await db.document.findUniqueOrThrow({
      where: { id },
      include: { chunks: { select: { id: true, chunkIndex: true, content: true } } },
    });
    assert.equal(stored.status, 'READY');
    assert.equal(stored.chunks.length, doc.sections.length);
    if (doc.foreign) continue;
    papers.set(doc.name, id);
    for (const chunk of stored.chunks) {
      assert(chunk.content.includes(doc.sections[chunk.chunkIndex]));
      passages.set(chunk.id, doc.name + '.' + chunk.chunkIndex);
    }
  }
  async function retrieve(query, expected) {
    const start = performance.now();
    const hits = await search.searchSimilarChunks({
      workspaceId: actor.workspaceId,
      queryEmbedding: await embedding.embedQuery(query),
      embeddingModel: embedding.model,
      embeddingDimensions: embedding.dimensions,
      // Score full-corpus reciprocal rank independently of the agent tool cap.
      topK: passages.size,
    });
    const ms = performance.now() - start;
    const ranked = hits.map((hit) => passages.get(hit.id));
    assert.equal(ranked.length, passages.size);
    assert(ranked.every(Boolean), 'foreign passage');
    return { ranked, ms, metrics: rank(expected, ranked) };
  }
  const conversations = new Map();
  const retrieval = [];
  const fixtures = [];
  for (const q of questions) {
    stage = 'retrieve ' + q.id;
    const expected = Object.keys(q.expected);
    const raw = await retrieve(q.question, expected);
    const rewritten = q.rewrite ? await retrieve(q.rewrite, expected) : undefined;
    retrieval.push({ id: q.id, category: q.category, ...raw, rewritten });

    stage = 'admit ' + q.id;
    const documentIds = q.scope.map((name) => papers.get(name));
    const conversationId = q.followUp ? conversations.get(q.followUp) : undefined;
    assert(!q.followUp || conversationId);
    const run = await repo.admit(
      actor,
      { question: q.question, documentIds, conversationId },
      randomUUID(),
      { limits, mode: model.mode },
    );
    ids.runs.push(run.id);
    conversations.set(q.id, run.conversationId);
    stage = 'run ' + q.id;
    const start = performance.now();
    await runner.run(run.id);
    const ms = performance.now() - start;
    const result = await db.agentRun.findUniqueOrThrow({
      where: { id: run.id },
      include: { steps: { orderBy: { ordinal: 'asc' } }, finalMessage: true },
    });
    stage = 'check ' + q.id + ' ' + result.status + ' ' + result.stopReason;
    assert.equal(result.status, 'COMPLETED');
    const { content, citations } = result.finalMessage;
    const tools = result.steps.filter((step) => step.kind === 'TOOL').map((step) => step.toolName);
    for (const step of result.steps)
      for (const hit of step.evidence ?? []) {
        assert(documentIds.includes(hit.chunk.documentId) && passages.has(hit.chunk.chunkId));
      }
    const cited = [];
    for (const citation of citations) {
      assert(documentIds.includes(citation.documentId) && passages.has(citation.chunkId));
      const passage = await repo.passage(actor, run.id, citation.sourceId);
      const valid =
        passage.chunkId === citation.chunkId &&
        passage.documentId === citation.documentId &&
        passage.contentHash === citation.contentHash &&
        content.includes('[' + citation.sourceId + ']');
      cited.push(valid ? passages.get(citation.chunkId) : null);
    }
    const abstained = content === GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE;
    fixtures.push({
      id: q.id,
      category: q.category,
      ms,
      tools,
      rewrites: result.rewrites,
      reservedTokens: result.tokens,
      stopReason: result.stopReason,
      cited,
      abstained,
      ...score(q, { content, cited, tools, abstained }),
    });
  }
  const paired = retrieval.filter((row) => row.rewritten);
  return {
    documents: papers.size,
    passages: passages.size,
    foreignDocuments: documents.length - papers.size,
    deterministicFixture: {
      provider: model.model,
      ...summarize(fixtures),
      ...latency(fixtures.map((row) => row.ms)),
      reservedTokens: fixtures.reduce((n, row) => n + row.reservedTokens, 0),
      agentRewrites: fixtures.reduce((n, row) => n + row.rewrites, 0),
      providerTokens: null,
      estimatedCostUsd: 0,
      rows: fixtures,
    },
    realRetrieval: {
      embedding: embedding.model,
      questions: retrieval.length,
      ...meanRank(retrieval.map((row) => row.metrics)),
      ...latency(retrieval.map((row) => row.ms)),
      manualReformulation: {
        before: meanRank(paired.map((row) => row.metrics)),
        after: meanRank(paired.map((row) => row.rewritten.metrics)),
      },
      providerTokens: null,
      estimatedCostUsd: 0,
      rows: retrieval,
    },
    liveReasoning: {
      status: 'not_run',
      externalRequests: 0,
      providerTokens: null,
      estimatedCostUsd: null,
    },
  };
}

async function main() {
  const lib = await import('@flowforge/database');
  lib.assertTestDatabaseUrl(database);
  const db = lib.createPrismaClient({ connectionString: database });
  const ids = { users: [], workspaces: [], runs: [] };
  let root;
  try {
    const identity = await lib.verifyLiveTestDatabaseIdentity(db);
    assert(identity.serverPort === 5432 && identity.version.startsWith('PostgreSQL 17.'));
    for (const table of [db.user, db.workspace, db.outboxEvent])
      assert.equal(await table.count(), 0);
    root = await mkdtemp(join(tmpdir(), 'corpus-'));
    return await evaluate(db, lib, new lib.LocalPrivateDocumentStorage(root), ids);
  } finally {
    try {
      if (ids.users.length)
        await db.$transaction(async (tx) => {
          const workspaceId = { in: ids.workspaces };
          await tx.outboxEvent.deleteMany({ where: { aggregateId: { in: ids.runs } } });
          await tx.conversation.deleteMany({ where: { workspaceId } });
          await tx.document.deleteMany({ where: { workspaceId } });
          await tx.workspace.deleteMany({ where: { id: workspaceId } });
          await tx.user.deleteMany({ where: { id: { in: ids.users } } });
        });
    } finally {
      await Promise.all([db.$disconnect(), root && rm(root, { recursive: true, force: true })]);
    }
  }
}
await main()
  .then((summary) => console.log(JSON.stringify(summary)))
  .catch(() => {
    console.error(JSON.stringify({ result: 'failed', stage }));
    process.exitCode = 1;
  });
