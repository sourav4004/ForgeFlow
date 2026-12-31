/* global URL, process, console, fetch, Blob, FormData, AbortSignal */
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const database = 'postgresql://postgres@postgres:5432/flowforge_test';
const fact = 'ORBIT-' + randomBytes(10).toString('hex');
const question = 'What is the exact release code for Project Solstice?';
const unknown = 'What was the total budget of Project Solstice in euros?';
const displayName = 'Solstice release note';
const calls = { embeddings: 0, generations: 0 };
let stage = 'setup';

function refuse(reason) {
  console.error('Grounded check refused: ' + reason);
  process.exit(1);
}

function configuration() {
  const env = process.env;
  if (env.CI || env.GITHUB_ACTIONS) refuse('CI');
  const fake = process.argv[2] === '--fake';
  if (
    fake
      ? process.argv.length !== 3 || env.FLOWFORGE_LIVE_GROUNDED_RAG
      : process.argv.length !== 2 || env.FLOWFORGE_LIVE_GROUNDED_RAG !== '1'
  )
    refuse('opt-in');
  if (env.FLOWFORGE_DISPOSABLE_TEST !== '1') refuse('disposable');
  if (env.FLOWFORGE_TEST_DATABASE_URL !== database) refuse('database');
  const apiKey = fake ? 'synthetic' : env.GEMINI_API_KEY?.trim();
  const model = fake ? 'gemini-fake' : env.GEMINI_MODEL?.trim();
  if (!apiKey || !/^gemini-[a-z0-9.-]{1,80}$/.test(model ?? '')) refuse('configuration');
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  return { fake, apiKey, model };
}

// Count attempts before SDK dispatch, including failed or uncertain requests.
export function budgetedClient(client, counts) {
  const deadline = Date.now() + 120_000;
  // This check is serial. Only a confirmed response unlocks another request.
  let ready = true;
  async function dispatch(kind, limit, send) {
    assert(ready && Date.now() < deadline && counts[kind] < limit);
    ready = false;
    counts[kind]++;
    const response = await send();
    ready = true;
    return response;
  }
  return {
    models: {
      async embedContent(params) {
        assert(typeof params.contents === 'string' && params.contents.length <= 4096);
        return dispatch('embeddings', 4, () => client.models.embedContent(params));
      },
    },
    interactions: {
      async create(params, options) {
        assert(params.input.length + (params.system_instruction?.length ?? 0) <= 4096);
        assert.equal(params.response_format.mime_type, 'application/json');
        assert.equal(params.generation_config.max_output_tokens, 512);
        return dispatch('generations', 2, () => client.interactions.create(params, options));
      },
    },
  };
}

function fakeClient() {
  return {
    models: {
      async embedContent({ config }) {
        assert.equal(config.httpOptions.retryOptions.attempts, 1);
        const values = new Array(config.outputDimensionality).fill(0);
        values[0] = 1;
        return { embeddings: [{ values }] };
      },
    },
    interactions: {
      async create(params, options) {
        assert.equal(options.maxRetries, 0);
        assert(params.response_format.schema && params.input.includes(fact));
        const draft = params.input.includes(unknown)
          ? { status: 'INSUFFICIENT_EVIDENCE', answer: 'No budget is given.', citations: [] }
          : { status: 'ANSWERED', answer: fact, citations: [{ sourceId: 'source-1' }] };
        return { status: 'completed', output_text: JSON.stringify(draft) };
      },
    },
  };
}

function graph() {
  const input = { type: 'reference', reference: { source: 'input', field: 'question', path: [] } };
  const output = (nodeId, key) => ({
    type: 'reference',
    reference: { source: 'node_output', nodeId, path: [key] },
  });
  const nodes = [
    ['input', 'INPUT', { fields: [{ name: 'question', type: 'string', required: true }] }],
    ['search', 'RAG', { query: input, topK: 1 }],
    [
      'context',
      'TRANSFORM',
      {
        rules: [
          {
            operation: 'template_string',
            targetKey: 'prompt',
            segments: [
              { type: 'text', text: '<retrieved_context>\n' },
              output('search', 'context'),
              { type: 'text', text: '\n</retrieved_context>\nQuestion: ' },
              input,
            ],
          },
        ],
      },
    ],
    [
      'answer',
      'LLM',
      {
        provider: 'gemini',
        responseMode: 'grounded_rag_answer',
        maxTokens: 512,
        prompt: output('context', 'prompt'),
        systemInstruction: 'Copy any requested code verbatim.',
      },
    ],
    ['result', 'OUTPUT', { payloadMapping: { grounded: output('answer', 'grounded') } }],
  ].map(([id, type, config], i) => ({ id, type, config, position: { x: i * 180, y: 0 } }));
  return {
    nodes,
    edges: nodes
      .slice(1)
      .map(({ id }, i) => ({ id: 'edge-' + i, source: nodes[i].id, target: id })),
  };
}

async function startApi(root) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: database,
    FLOWFORGE_STORAGE_ROOT: root,
    AUTH_JWT_SECRET: randomBytes(48).toString('base64url'),
    AUTH_JWT_ISSUER: 'flowforge-api',
    AUTH_JWT_AUDIENCE: 'flowforge-clients',
    AUTH_TRUSTED_ORIGINS: 'http://localhost:3000',
    AUTH_COOKIE_SECURE: 'false',
  });
  const requireApi = createRequire(new URL('../../api/package.json', import.meta.url));
  const { NestFactory } = requireApi('@nestjs/core');
  const { AppModule } = await import('../../api/dist/app.module.js');
  const { configureApiApp } = await import('../../api/dist/app.bootstrap.js');
  const { loadAndValidateApiConfig } = await import('../../api/dist/config/api-config.js');
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  try {
    configureApiApp(app, loadAndValidateApiConfig(process.env));
    await app.listen(0, '127.0.0.1');
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

async function check(prisma, db, app, root, suffix, { fake, apiKey, model }) {
  const { GeminiEmbeddingProvider } = await import('../dist/llm/gemini-embedding-provider.js');
  const { GeminiLlmProvider } = await import('../dist/llm/gemini-provider.js');
  const { DocumentIngestionProcessor } =
    await import('../dist/ingestion/document-ingestion-processor.js');
  const { DeterministicWorkflowRunner } = await import('../dist/runtime/index.js');
  const { GroundedLlmDraftSchema, GroundedAnswerResultSchema } =
    await import('@flowforge/contracts');
  const client = budgetedClient(
    fake ? fakeClient() : new (await import('@google/genai')).GoogleGenAI({ apiKey }),
    calls,
  );
  const clientFactory = () => client;
  const workerId = 'check-' + suffix;
  const embeddingProvider = new GeminiEmbeddingProvider({ apiKey, clientFactory });
  const runner = new DeterministicWorkflowRunner({
    prisma,
    workerId,
    embeddingProvider,
    llmProvider: new GeminiLlmProvider({ apiKey, model, clientFactory }),
    llmRequestTimeoutMs: 20_000,
    embeddingRequestTimeoutMs: 20_000,
  });

  const headers = { origin: 'http://localhost:3000' };
  const url = await app.getUrl();
  async function post(path, body, extra = {}) {
    const form = body instanceof FormData;
    const response = await fetch(url + '/api/v1/' + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { ...headers, ...extra, ...(form ? {} : { 'content-type': 'application/json' }) },
      body: form ? body : JSON.stringify(body),
    });
    assert(response.ok);
    return response.json();
  }

  stage = 'registration';
  const user = await post('auth/register', {
    email: email(suffix),
    password: randomUUID() + 'Aa1!',
    name: 'Grounded check',
  });
  headers.authorization = 'Bearer ' + user.accessToken;
  const workspace = (tag) =>
    post('workspaces', { name: 'Solstice ' + tag, slug: tag + '-' + suffix });
  const owned = await workspace('owned');
  const empty = await workspace('empty');
  stage = 'upload';
  const form = new FormData();
  form.set('displayName', displayName);
  form.set(
    'file',
    new Blob(['The release code for Project Solstice is ' + fact + '.'], { type: 'text/markdown' }),
    'release.md',
  );
  const { document } = await post('workspaces/' + owned.id + '/documents', form);
  stage = 'ingestion';
  const processor = new DocumentIngestionProcessor({
    workerId,
    documentRepo: new db.DocumentRepository(prisma),
    storage: new db.LocalPrivateDocumentStorage(root),
    embeddingProvider,
    embeddingTimeoutMs: 20_000,
  });
  await processor.processDocument(document.id);
  const [chunk] = await prisma.documentChunk.findMany({
    where: { workspaceId: owned.id, documentId: document.id, document: { status: 'READY' } },
  });
  assert(chunk.content.includes(fact));
  assert.equal(calls.embeddings, 1);

  // Drive only our own IDs. No shared queue consumer or outbox poller.
  for (const [ws, query, scenario] of [
    [owned, question, 'answer'],
    [owned, unknown, 'abstain'],
    [empty, question, 'isolation'],
  ]) {
    stage = scenario + ' publication';
    const path = 'workspaces/' + ws.id + '/workflows';
    const wf = await post(path, { name: 'Check ' + scenario, draftGraph: graph() });
    const { workflowVersionId } = await post(path + '/' + wf.id + '/publish', {});
    const { execution } = await post(
      path + '/' + wf.id + '/executions',
      { workflowVersionId, input: { question: query } },
      { 'idempotency-key': randomUUID() },
    );
    stage = scenario + ' execution';
    await runner.runExecution(execution.id);
    const row = await prisma.execution.findUniqueOrThrow({
      where: { id: execution.id, workspaceId: ws.id },
      include: { llmInvocations: true, nodeExecutions: true },
    });
    assert.equal(row.status, 'COMPLETED');
    stage = scenario + ' validation';
    const result = GroundedAnswerResultSchema.parse(row.output.grounded);
    const rag = row.nodeExecutions.find((node) => node.nodeId === 'search').output;
    assert.equal(result.status, scenario === 'answer' ? 'ANSWERED' : 'INSUFFICIENT_EVIDENCE');
    if (scenario === 'isolation') {
      assert.deepEqual(rag.chunks, []);
      assert(!JSON.stringify(row).includes(fact));
      assert.equal(row.llmInvocations.length, 0);
      continue;
    }
    assert.equal(rag.chunks.length, 1);
    assert(rag.context.includes(fact));
    assert.equal(row.llmInvocations.length, 1);
    const [invocation] = row.llmInvocations;
    assert.equal(invocation.status, 'COMPLETED');
    const draft = GroundedLlmDraftSchema.parse(JSON.parse(invocation.response.text));
    assert.equal(draft.status, result.status);
    if (scenario === 'answer') {
      assert(draft.answer.includes(fact) && result.answer.includes(fact));
      assert.deepEqual(result.citations, [
        {
          sourceId: 'source-1',
          documentId: document.id,
          chunkId: chunk.id,
          documentDisplayName: displayName,
          pageNumber: chunk.pageNumber,
          chunkIndex: chunk.chunkIndex,
        },
      ]);
      assert.deepEqual(result.sources, result.citations);
    } else {
      assert(!result.answer.includes(fact));
      assert.deepEqual(result.citations, []);
    }
  }
  assert.deepEqual(calls, { embeddings: 4, generations: 2 });
}

const email = (suffix) => 'check-' + suffix + '@example.test';

async function cleanup(prisma, suffix) {
  await prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { email: email(suffix) } });
    if (!user) return;
    const spaces = await tx.workspace.findMany({
      where: {
        slug: { in: ['owned-' + suffix, 'empty-' + suffix] },
        members: { some: { userId: user.id } },
      },
    });
    for (const { id } of spaces) {
      const where = { workspaceId: id };
      const executions = await tx.execution.findMany({ where, select: { id: true } });
      const docs = await tx.document.findMany({ where, select: { id: true } });
      await tx.outboxEvent.deleteMany({
        where: { aggregateId: { in: [...executions, ...docs].map((item) => item.id) } },
      });
      await tx.execution.deleteMany({ where });
      await tx.workflowVersion.deleteMany({ where: { workflow: where } });
      await tx.workflow.deleteMany({ where });
      await tx.document.deleteMany({ where });
      await tx.workspace.delete({ where: { id } });
    }
    await tx.user.delete({ where: { id: user.id } });
  });
}

async function assertEmpty(prisma) {
  for (const table of [prisma.user, prisma.workspace, prisma.outboxEvent])
    assert.equal(await table.count(), 0);
}

async function main() {
  const config = configuration();
  const db = await import('@flowforge/database');
  db.assertTestDatabaseUrl(database);
  const prisma = db.createPrismaClient({ connectionString: database });
  const suffix = randomUUID();
  let root, app;
  try {
    stage = 'database identity';
    const identity = await db.verifyLiveTestDatabaseIdentity(prisma);
    assert(identity.version.startsWith('PostgreSQL 17.') && identity.serverPort === 5432);
    await assertEmpty(prisma);
    stage = 'API startup';
    root = await mkdtemp(join(tmpdir(), 'grounded-check-'));
    app = await startApi(root);
    await check(prisma, db, app, root, suffix, config);
    stage = 'cleanup';
  } finally {
    try {
      if (app) {
        try {
          await app.close();
        } finally {
          await cleanup(prisma, suffix);
          await assertEmpty(prisma);
        }
      }
    } finally {
      await Promise.all([prisma.$disconnect(), root && rm(root, { recursive: true, force: true })]);
    }
  }
  console.log(
    JSON.stringify({
      mode: config.fake ? 'fake' : 'live',
      result: 'passed',
      ...calls,
      cleanup: 'verified',
    }),
  );
}

if (import.meta.main)
  await main().catch(() => {
    console.error(JSON.stringify({ result: 'failed', stage, ...calls }));
    process.exitCode = 1;
  });
