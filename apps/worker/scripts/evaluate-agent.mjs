/* global process, console, URL, performance */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const database = 'postgresql://postgres@postgres:5432/flowforge_test';
const fixtures = new URL('../fixtures/research/', import.meta.url);
const live = process.argv[2] === '--live';
const env = process.env;
let stage = 'setup';
let probe;
let execution;
let cleaned = false;
function reject(reason) {
  console.error('Agent evaluation refused: ' + reason);
  process.exit(1);
}
if (env.CI || env.GITHUB_ACTIONS) reject('CI');
if (
  process.argv.length !== 3 ||
  (!live && (process.argv[2] !== '--demo' || env.FLOWFORGE_LIVE_AGENT))
)
  reject('mode');
if (live && env.FLOWFORGE_LIVE_AGENT !== '1') reject('opt-in');
if (env.FLOWFORGE_DISPOSABLE_TEST !== '1') reject('disposable');
if (env.FLOWFORGE_TEST_DATABASE_URL !== database) reject('database');
// The one-shot check embeds documents before planning. Reject unreviewed model IDs
// before ingestion. Project eligibility and remaining quota still require preflight.
const reviewedModels = new Set(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);
if (live && (!env.GEMINI_API_KEY?.trim() || !reviewedModels.has(env.GEMINI_MODEL)))
  reject('configuration');

async function evaluate(db, storage, lib, ids) {
  const { AgentRunner } = await import('../dist/agent/runner.js');
  const { DocumentIngestionProcessor } =
    await import('../dist/ingestion/document-ingestion-processor.js');
  const { DemoEmbeddingProvider, DemoAgentProvider } = await import('../dist/agent/provider.js');
  const { createProbe, reviewComparison } = await import('./agent-accounting.mjs');
  const { readAgentLimits, GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE } =
    await import('@flowforge/contracts');
  const limits = readAgentLimits({});
  if (live) probe = createProbe({ model: env.GEMINI_MODEL, apiKey: env.GEMINI_API_KEY, limits });
  const model = probe?.model ?? new DemoAgentProvider();
  const embeddings = probe?.embeddings ?? new DemoEmbeddingProvider();
  // No relay or background consumer. Only synthetic IDs are processed.
  let chunks = 0;
  const bounded = {
    model: embeddings.model,
    dimensions: embeddings.dimensions,
    embedQuery: embeddings.embedQuery.bind(embeddings),
    embedDocumentChunks(items, opts) {
      assert.equal(items.length, 1);
      assert(++chunks <= (live ? 2 : 3));
      return embeddings.embedDocumentChunks(items, opts);
    },
  };
  const docRepo = new lib.DocumentRepository(db);
  const processor = new DocumentIngestionProcessor({
    workerId: 'agent-check',
    storage,
    documentRepo: docRepo,
    embeddingProvider: bounded,
    embeddingTimeoutMs: 15000,
  });
  const runner = new AgentRunner(db, 'agent-check', model, bounded, probe?.beforeDispatch);
  const repo = new lib.AgentRepository(db);
  const owner = async () => {
    const user = await db.user.create({ data: { email: randomUUID() + '@example.test' } });
    ids.users.push(user.id);
    const ws = await new lib.WorkspaceRepository(db).createWorkspace(
      { actorUserId: user.id },
      { name: 'Agent evaluation', slug: 'eval-' + randomUUID() },
    );
    ids.workspaces.push(ws.id);
    return { workspaceId: ws.id, actorUserId: user.id };
  };
  const actor = await owner();
  const papers = {};
  for (const key of live ? ['a', 'b'] : ['a', 'b', 'decoy']) {
    stage = 'ingest ' + key;
    const file = await readFile(new URL(key + '.md', fixtures));
    assert(file.length < 2000);
    const artifact = await storage.put(file);
    const created = await docRepo.createDocumentWithOutbox(
      key === 'decoy' ? await owner() : actor,
      {
        ...artifact,
        originalFilename: key + '.md',
        displayName: { a: 'Sable', b: 'Juniper', decoy: 'Foreign' }[key],
        mimeType: 'text/markdown',
      },
    );
    const id = created.document.id;
    ids.aggregates.push(id);
    papers[key] = id;
    await processor.processDocument(id);
    const doc = await db.document.findUniqueOrThrow({ where: { id } });
    assert.equal(doc.status, 'READY');
    assert.equal(doc.chunkCount, 1);
  }
  const cases = live
    ? [
        {
          question:
            'Compare the two papers’ methods and their disagreement about synonym expansion. Distinguish the evaluation metrics and cite both studies.',
          scope: ['a', 'b'],
          expected: ['a', 'b'],
          keywords: [],
        },
      ]
    : JSON.parse(await readFile(new URL('questions.json', fixtures), 'utf8'));
  let conversationId;
  const rows = [];
  for (const [index, item] of cases.entries()) {
    stage = 'admit ' + (index + 1);
    const documentIds = item.scope.map((key) => papers[key]);
    const request = {
      question: item.question,
      documentIds,
      ...(item.followUp ? { conversationId } : {}),
    };
    const run = await repo.admit(actor, request, randomUUID(), { limits, mode: model.mode });
    ids.aggregates.push(run.id);
    conversationId = run.conversationId;
    stage = 'execute ' + (index + 1);
    const start = performance.now();
    await runner.run(run.id);
    const ms = Math.round(performance.now() - start);
    const result = await db.agentRun.findUniqueOrThrow({
      where: { id: run.id },
      include: { steps: { orderBy: { ordinal: 'asc' } }, finalMessage: true },
    });
    if (live) {
      execution = {
        status: result.status,
        ms,
        modelTokensOrReservations: result.tokens,
        sequence: result.steps.map((step) => step.toolName ?? step.kind),
      };
      assert.equal(probe.report().blocked, 0);
    }
    if (result.status !== 'COMPLETED') {
      stage += ' ' + result.status;
      assert.fail();
    }
    const { content, citations } = result.finalMessage;
    stage = 'validate ' + (index + 1);
    const ranked = [
      ...new Set(
        result.steps.flatMap((step) => (step.evidence ?? []).map((h) => h.chunk.documentId)),
      ),
    ].slice(0, 5);
    assert(ranked.every((id) => documentIds.includes(id)));
    const expected = item.expected.map((key) => papers[key]);
    const valid = [];
    for (const citation of citations) {
      const passage = await repo.passage(actor, run.id, citation.sourceId);
      assert(
        documentIds.includes(passage.documentId) &&
          passage.documentId === citation.documentId &&
          passage.chunkId === citation.chunkId &&
          passage.contentHash === citation.contentHash,
      );
      valid.push(passage.documentId);
    }
    const rank = ranked.findIndex((id) => expected.includes(id));
    const hitCount = expected.filter((id) => ranked.includes(id)).length;
    const supported = expected.filter((id) => valid.includes(id)).length;
    const abstained = content === GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE;
    const correct = abstained === (expected.length === 0);
    const answerMarkers = live ? reviewComparison(content) : null;
    const completed =
      (!answerMarkers || Object.values(answerMarkers).every(Boolean)) &&
      correct &&
      supported === expected.length &&
      item.keywords.every((word) => content.toLowerCase().includes(word.toLowerCase()));
    rows.push({
      case: index + 1,
      ms,
      actions: result.actions,
      searches: result.searches,
      embeddings: result.embeddings,
      turns: result.turns,
      generations: result.generations,
      ...(live
        ? {
            execution,
            answerMarkers,
            citationValidity: citations.length ? valid.length / citations.length : null,
          }
        : {}),
      recall: expected.length ? hitCount / expected.length : null,
      rr: expected.length ? (rank < 0 ? 0 : 1 / (rank + 1)) : null,
      citations: valid.length,
      expected: expected.length,
      supported,
      correct,
      completed,
    });
  }
  const sum = (k) => rows.reduce((total, row) => total + (row[k] ?? 0), 0);
  const count = rows.filter((row) => row.expected > 0).length;
  return {
    mode: model.mode,
    questions: rows.length,
    answerable: count,
    recallAt5: sum('recall') / count,
    mrr: sum('rr') / count,
    verifiedCitations: sum('citations'),
    coverage: sum('supported') / sum('expected'),
    abstentionCorrect: sum('correct'),
    completed: sum('completed'),
    actions: sum('actions'),
    searches: sum('searches'),
    embeddingCalls: sum('embeddings') + chunks - (probe?.report().queryCacheHits ?? 0),
    meanLatencyMs: sum('ms') / rows.length,
    modelTokensOrReservations: live ? execution.modelTokensOrReservations : null,
    rows,
  };
}
async function main() {
  const lib = await import('@flowforge/database');
  lib.assertTestDatabaseUrl(database);
  const db = lib.createPrismaClient({ connectionString: database });
  const ids = { users: [], workspaces: [], aggregates: [] };
  let root;
  try {
    const identity = await lib.verifyLiveTestDatabaseIdentity(db);
    assert(identity.serverPort === 5432 && identity.version.startsWith('PostgreSQL 17.'));
    for (const table of [db.user, db.workspace, db.outboxEvent])
      assert.equal(await table.count(), 0);
    root = await mkdtemp(join(tmpdir(), 'agent-check-'));
    return await evaluate(db, new lib.LocalPrivateDocumentStorage(root), lib, ids);
  } finally {
    probe?.close();
    try {
      if (ids.users.length)
        await db.$transaction(async (tx) => {
          const workspaceId = { in: ids.workspaces };
          await tx.outboxEvent.deleteMany({ where: { aggregateId: { in: ids.aggregates } } });
          await tx.conversation.deleteMany({ where: { workspaceId } });
          await tx.document.deleteMany({ where: { workspaceId } });
          await tx.workspace.deleteMany({ where: { id: workspaceId } });
          await tx.user.deleteMany({ where: { id: { in: ids.users } } });
        });
    } finally {
      await Promise.all([
        db.$disconnect(),
        root && rm(root, { recursive: true, force: true, maxRetries: 3 }),
      ]);
    }
    cleaned = true;
  }
}
await main()
  .then((summary) => {
    console.log(JSON.stringify({ ...summary, cleaned, accounting: probe?.report() }));
    if (summary.completed !== summary.questions) process.exitCode = 1;
  })
  .catch(() => {
    console.error(
      JSON.stringify({ result: 'failed', stage, cleaned, execution, accounting: probe?.report() }),
    );
    process.exitCode = 1;
  });
