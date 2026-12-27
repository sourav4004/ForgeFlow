/* global URL, process, console, fetch, FormData, Blob, setTimeout, clearTimeout */
/**
 * Opt-in Real Gemini Embedding 2 Cross-Process Acceptance E2E (Phase 3E-A).
 *
 * Requires explicit opt-in:
 *   FLOWFORGE_LIVE_RAG=1
 *   GEMINI_API_KEY=<local-worker-only-key>
 *   GEMINI_MODEL=<supported-gemini-model-for-worker-startup>
 *   GEMINI_EMBEDDING_MODEL=gemini-embedding-2 (optional, defaults to gemini-embedding-2)
 *   FLOWFORGE_TEST_DATABASE_URL=postgresql://.../flowforge_test?schema=public
 *   FLOWFORGE_TEST_REDIS_URL=redis://127.0.0.1:6379/1
 *
 * Fails closed when any required env var is absent. Never logs API keys.
 */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const repoRoot = resolve(scriptDir, '../../..');

if (process.env.FLOWFORGE_LIVE_RAG !== '1') {
  console.error('NOT RUN: Set FLOWFORGE_LIVE_RAG=1 to execute the real Gemini RAG E2E test.');
  process.exit(1);
}

const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
const geminiModel = process.env.GEMINI_MODEL?.trim() ?? '';
const embeddingModel = process.env.GEMINI_EMBEDDING_MODEL?.trim() || 'gemini-embedding-2';
if (!geminiApiKey || !geminiModel) {
  console.error(
    'BLOCKED: GEMINI_API_KEY and GEMINI_MODEL must both be set for live RAG E2E worker startup.',
  );
  process.exit(1);
}

const {
  assertTestDatabaseUrl,
  createPrismaClient,
  DocumentRetrievalRepository,
  getTestDatabaseUrl,
  verifyLiveTestDatabaseIdentity,
} = await import('../../../packages/database/dist/index.js');
const { GeminiEmbeddingProvider } = await import('../dist/llm/gemini-embedding-provider.js');
const { createBullMqConnectionOptions } =
  await import('../dist/queue/execution-queue-contracts.js');
const { assertTestRedisUrl, getTestRedisUrl } = await import('../dist/queue/redis-test-safety.js');
const { Queue } = require(resolve(repoRoot, 'apps/worker/node_modules/bullmq/dist/cjs/index.js'));

const testDbUrl = getTestDatabaseUrl();
assertTestDatabaseUrl(testDbUrl);
const testRedisUrl = getTestRedisUrl();
assertTestRedisUrl(testRedisUrl);

const suffix = randomUUID().slice(0, 8);
const apiPort = 4095;
const execQueueName = `flowforge-rag-exec-e2e-${suffix}`;
const ingestionQueueName = `flowforge-rag-ingest-e2e-${suffix}`;
const apiBaseUrl = `http://127.0.0.1:${apiPort}/api/v1`;
const storageRoot = await mkdtemp(join(tmpdir(), 'flowforge-live-rag-e2e-'));

const prisma = createPrismaClient({ connectionString: testDbUrl });
await prisma.$connect();
await verifyLiveTestDatabaseIdentity(prisma);

const retrievalRepo = new DocumentRetrievalRepository(prisma);
const connection = createBullMqConnectionOptions(testRedisUrl);
const execQueue = new Queue(execQueueName, { connection });
const ingestionQueue = new Queue(ingestionQueueName, { connection });
await execQueue.waitUntilReady();
await ingestionQueue.waitUntilReady();

let apiProc = null;
let workerProc = null;
const createdWorkspaceIds = [];
const createdUserIds = [];
const createdDocumentIds = [];
const createdOutboxIds = [];
const apiLogs = [];
const workerLogs = [];

function redactSecrets(text) {
  let out = String(text);
  if (geminiApiKey.length > 0) {
    out = out.split(geminiApiKey).join('[REDACTED_KEY]');
  }
  return out
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED_KEY]')
    .replace(/([?&]key=)[^&\s"'<>]+/gi, '$1[REDACTED_KEY]')
    .replace(/(x-goog-api-key['"]?\s*[:=]\s*['"]?)[^'"\s,;<>]+/gi, '$1[REDACTED_KEY]');
}

async function waitForHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${apiBaseUrl}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Compiled API server did not become healthy in time.');
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await new Promise((resolveStop) => {
    const t = setTimeout(() => {
      proc.kill('SIGKILL');
      resolveStop();
    }, 5_000);
    proc.once('exit', () => {
      clearTimeout(t);
      resolveStop();
    });
  });
}

try {
  apiProc = spawn(process.execPath, [resolve(repoRoot, 'apps/api/dist/main.js')], {
    cwd: resolve(repoRoot, 'apps/api'),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(apiPort),
      DATABASE_URL: testDbUrl,
      AUTH_JWT_SECRET: randomBytes(48).toString('base64url'),
      AUTH_JWT_ISSUER: 'flowforge-api',
      AUTH_JWT_AUDIENCE: 'flowforge-clients',
      AUTH_ACCESS_TOKEN_TTL_SECONDS: '900',
      AUTH_REFRESH_SESSION_TTL_SECONDS: '604800',
      AUTH_TRUSTED_ORIGINS: `http://127.0.0.1:${apiPort},http://localhost:3000`,
      AUTH_COOKIE_SECURE: 'false',
      AUTH_RATE_LIMIT_TTL_MS: '60000',
      AUTH_RATE_LIMIT_MAX: '50',
      FLOWFORGE_STORAGE_ROOT: storageRoot,
      // Ensure API process does NOT receive Gemini credentials.
      GEMINI_API_KEY: '',
      GEMINI_MODEL: '',
      GEMINI_EMBEDDING_MODEL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProc.stdout.on('data', (d) => apiLogs.push(d.toString()));
  apiProc.stderr.on('data', (d) => apiLogs.push(d.toString()));

  workerProc = spawn(process.execPath, [resolve(repoRoot, 'apps/worker/dist/main.js')], {
    cwd: resolve(repoRoot, 'apps/worker'),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DATABASE_URL: testDbUrl,
      REDIS_URL: testRedisUrl,
      FLOWFORGE_QUEUE_NAME: execQueueName,
      FLOWFORGE_INGESTION_QUEUE_NAME: ingestionQueueName,
      FLOWFORGE_STORAGE_ROOT: storageRoot,
      WORKER_ID: `rag-e2e-worker-${suffix}`,
      OUTBOX_POLL_INTERVAL_MS: '150',
      EXECUTION_SWEEP_INTERVAL_MS: '1000',
      GEMINI_API_KEY: geminiApiKey,
      GEMINI_MODEL: geminiModel,
      GEMINI_EMBEDDING_MODEL: embeddingModel,
      LLM_REQUEST_TIMEOUT_MS: '60000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  workerProc.stdout.on('data', (d) => workerLogs.push(d.toString()));
  workerProc.stderr.on('data', (d) => workerLogs.push(d.toString()));

  await waitForHealth();

  // Register user and create two isolated workspaces
  const regRes = await fetch(`${apiBaseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
    body: JSON.stringify({
      email: `rag-e2e-${suffix}@flowforge.local`,
      password: `LiveRag!${randomUUID().slice(0, 8)}A1`,
      name: 'Live RAG E2E User',
    }),
  });
  if (regRes.status !== 201) throw new Error(`Register failed: HTTP ${regRes.status}`);
  const regBody = await regRes.json();
  createdUserIds.push(regBody.user.id);
  const authHeaders = { authorization: `Bearer ${regBody.accessToken}` };

  const wsARes = await fetch(`${apiBaseUrl}/workspaces`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `RAG E2E A ${suffix}`, slug: `rag-e2e-a-${suffix}` }),
  });
  if (wsARes.status !== 201) throw new Error(`Create WS A failed: HTTP ${wsARes.status}`);
  const wsA = await wsARes.json();
  createdWorkspaceIds.push(wsA.id);

  const wsBRes = await fetch(`${apiBaseUrl}/workspaces`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `RAG E2E B ${suffix}`, slug: `rag-e2e-b-${suffix}` }),
  });
  if (wsBRes.status !== 201) throw new Error(`Create WS B failed: HTTP ${wsBRes.status}`);
  const wsB = await wsBRes.json();
  createdWorkspaceIds.push(wsB.id);

  // Upload a tiny synthetic Markdown doc containing a unique factual phrase
  const token = `Zircon-${suffix}`;
  const docContent = [
    '# Deployment Standard',
    '',
    `The emergency rollback verification code for FlowForge cluster is ${token}.`,
    '',
    '# Cafeteria Notes',
    '',
    'Sparkling water is stocked on floor three near the east stairwell.',
  ].join('\n');

  const form = new FormData();
  form.set('displayName', 'Deployment Standard');
  form.set('file', new Blob([docContent], { type: 'text/markdown' }), 'deployment-standard.md');

  const uploadRes = await fetch(`${apiBaseUrl}/workspaces/${wsA.id}/documents`, {
    method: 'POST',
    headers: authHeaders,
    body: form,
  });
  if (uploadRes.status !== 202) {
    throw new Error(`Document upload failed: HTTP ${uploadRes.status}`);
  }
  const uploadBody = await uploadRes.json();
  createdDocumentIds.push(uploadBody.document.id);
  createdOutboxIds.push(uploadBody.outboxEventId);

  // Poll until READY or FAILED
  let currentDoc = uploadBody.document;
  for (let i = 0; i < 120; i += 1) {
    if (currentDoc.status === 'READY' || currentDoc.status === 'FAILED') {
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
    const pollRes = await fetch(
      `${apiBaseUrl}/workspaces/${wsA.id}/documents/${uploadBody.document.id}`,
      { headers: authHeaders },
    );
    if (!pollRes.ok) {
      throw new Error(`Document poll failed: HTTP ${pollRes.status}`);
    }
    currentDoc = await pollRes.json();
  }

  if (currentDoc.status !== 'READY') {
    throw new Error(
      `Document did not reach READY (status=${currentDoc.status}, failureCode=${currentDoc.failureCode}, failureMessage=${redactSecrets(currentDoc.failureMessage ?? '')})`,
    );
  }

  // Run real Gemini query embedding & search via DocumentRetrievalRepository
  const embeddingProvider = new GeminiEmbeddingProvider({
    apiKey: geminiApiKey,
    model: embeddingModel,
  });
  const queryEmbedding = await embeddingProvider.embedQuery(
    'What is the emergency rollback verification code for FlowForge cluster?',
  );

  const hitsA = await retrievalRepo.searchSimilarChunks({
    workspaceId: wsA.id,
    queryEmbedding,
    embeddingModel,
    embeddingDimensions: 768,
    topK: 3,
  });
  if (hitsA.length === 0 || !hitsA[0].content.includes(token)) {
    throw new Error('Expected uploaded chunk with unique token to rank #1 in workspace A.');
  }

  const hitsB = await retrievalRepo.searchSimilarChunks({
    workspaceId: wsB.id,
    queryEmbedding,
    embeddingModel,
    embeddingDimensions: 768,
    topK: 3,
  });
  if (hitsB.length !== 0) {
    throw new Error(`Cross-tenant leakage detected in workspace B (${hitsB.length} hits).`);
  }

  console.log(
    JSON.stringify({
      result: 'PASS',
      embeddingModel,
      embeddingDimensions: currentDoc.embeddingDimensions,
      chunkCount: currentDoc.chunkCount,
      topHitSimilarity: Number(hitsA[0].similarity.toFixed(4)),
      topHitContainsUniqueToken: true,
      workspaceBHitCount: hitsB.length,
    }),
  );
} catch (err) {
  console.error('LIVE_RAG_E2E_ERROR:', redactSecrets(err instanceof Error ? err.message : err));
  if (apiLogs.length > 0) {
    console.error('API_LOGS:', redactSecrets(apiLogs.join('\n').slice(-1500)));
  }
  if (workerLogs.length > 0) {
    console.error('WORKER_LOGS:', redactSecrets(workerLogs.join('\n').slice(-1500)));
  }
  process.exitCode = 1;
} finally {
  await stopChild(apiProc);
  await stopChild(workerProc);
  await execQueue.obliterate({ force: true }).catch(() => undefined);
  await ingestionQueue.obliterate({ force: true }).catch(() => undefined);
  await execQueue.close().catch(() => undefined);
  await ingestionQueue.close().catch(() => undefined);

  if (createdOutboxIds.length > 0) {
    await prisma.outboxEvent
      .deleteMany({ where: { id: { in: createdOutboxIds } } })
      .catch(() => undefined);
  }
  if (createdDocumentIds.length > 0) {
    await prisma.document
      .deleteMany({ where: { id: { in: createdDocumentIds } } })
      .catch(() => undefined);
  }
  if (createdWorkspaceIds.length > 0) {
    await prisma.workspaceMember
      .deleteMany({ where: { workspaceId: { in: createdWorkspaceIds } } })
      .catch(() => undefined);
    await prisma.workspace
      .deleteMany({ where: { id: { in: createdWorkspaceIds } } })
      .catch(() => undefined);
  }
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => undefined);
  }
  await prisma.$disconnect().catch(() => undefined);
  await rm(storageRoot, { recursive: true, force: true }).catch(() => undefined);
}
