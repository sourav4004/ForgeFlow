/* global URL, process, console, fetch, setTimeout, clearTimeout */
/**
 * Opt-in Real Gemini Cross-Process Acceptance E2E (Phase 3D-B).
 *
 * Requires explicit opt-in:
 *   FLOWFORGE_LIVE_LLM=1
 *   GEMINI_API_KEY=<local-worker-only-key>
 *   GEMINI_MODEL=<supported-gemini-model>
 *   FLOWFORGE_TEST_DATABASE_URL=postgresql://.../flowforge_test?schema=public
 *   FLOWFORGE_TEST_REDIS_URL=redis://127.0.0.1:6379/1
 *
 * Fails closed when any required env var is absent. Never logs API keys or full prompts.
 */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const repoRoot = resolve(scriptDir, '../../..');

if (process.env.FLOWFORGE_LIVE_LLM !== '1') {
  console.error('NOT RUN: Set FLOWFORGE_LIVE_LLM=1 to execute the real Gemini live E2E test.');
  process.exit(1);
}

const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
const geminiModel = process.env.GEMINI_MODEL?.trim() ?? '';
if (!geminiApiKey || !geminiModel) {
  console.error('BLOCKED: GEMINI_API_KEY and GEMINI_MODEL must both be set for live LLM E2E.');
  process.exit(1);
}

const { createPrismaClient, getTestDatabaseUrl, verifyLiveTestDatabaseIdentity } =
  await import('../../../packages/database/dist/index.js');
const { createBullMqConnectionOptions } =
  await import('../dist/queue/execution-queue-contracts.js');
const { getTestRedisUrl } = await import('../dist/queue/redis-test-safety.js');
const { Queue } = require(resolve(repoRoot, 'apps/worker/node_modules/bullmq/dist/cjs/index.js'));

const testDbUrl = getTestDatabaseUrl();
const testRedisUrl = getTestRedisUrl();

const suffix = randomUUID().slice(0, 8);
const apiPort = 4094;
const queueName = `flowforge-llm-e2e-${suffix}`;
const apiBaseUrl = `http://127.0.0.1:${apiPort}/api/v1`;

const prisma = createPrismaClient({ connectionString: testDbUrl });
await prisma.$connect();
await verifyLiveTestDatabaseIdentity(prisma);

const queue = new Queue(queueName, {
  connection: createBullMqConnectionOptions(testRedisUrl),
});
await queue.waitUntilReady();

let apiProc = null;
let workerProc = null;
let createdWorkspaceId = null;
let createdUserId = null;
const apiLogs = [];
const workerLogs = [];

function redactSecrets(text) {
  let out = String(text);
  if (geminiApiKey.length > 0) {
    out = out.split(geminiApiKey).join('[REDACTED_KEY]');
  }
  return out.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]');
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
      // Ensure API process does NOT receive GEMINI_API_KEY.
      GEMINI_API_KEY: '',
      GEMINI_MODEL: '',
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
      FLOWFORGE_QUEUE_NAME: queueName,
      WORKER_ID: `llm-e2e-worker-${suffix}`,
      OUTBOX_POLL_INTERVAL_MS: '150',
      EXECUTION_SWEEP_INTERVAL_MS: '1000',
      GEMINI_API_KEY: geminiApiKey,
      GEMINI_MODEL: geminiModel,
      LLM_REQUEST_TIMEOUT_MS: '120000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  workerProc.stdout.on('data', (d) => workerLogs.push(d.toString()));
  workerProc.stderr.on('data', (d) => workerLogs.push(d.toString()));

  await waitForHealth();

  // 1. Register user + create workspace
  const regRes = await fetch(`${apiBaseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
    body: JSON.stringify({
      email: `llm-e2e-${suffix}@flowforge.local`,
      password: `LiveE2e!${randomUUID().slice(0, 8)}A1`,
      name: 'Live LLM E2E User',
    }),
  });
  if (regRes.status !== 201) {
    throw new Error(`Register failed with HTTP ${regRes.status}`);
  }
  const regBody = await regRes.json();
  createdUserId = regBody.user.id;
  const authHeaders = {
    'content-type': 'application/json',
    authorization: `Bearer ${regBody.accessToken}`,
  };

  const wsRes = await fetch(`${apiBaseUrl}/workspaces`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: `LLM E2E ${suffix}`, slug: `llm-e2e-${suffix}` }),
  });
  if (wsRes.status !== 201) {
    throw new Error(`Create workspace failed with HTTP ${wsRes.status}`);
  }
  const wsBody = await wsRes.json();
  createdWorkspaceId = wsBody.id;

  // 2. Create INPUT -> LLM -> OUTPUT workflow with short bounded prompt
  const wfRes = await fetch(`${apiBaseUrl}/workspaces/${createdWorkspaceId}/workflows`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      name: `Gemini Smoke ${suffix}`,
      draftGraph: {
        nodes: [
          {
            id: 'input-1',
            type: 'INPUT',
            position: { x: 0, y: 0 },
            config: { fields: [{ name: 'prompt', type: 'string', required: true }] },
          },
          {
            id: 'llm-1',
            type: 'LLM',
            position: { x: 240, y: 0 },
            config: {
              provider: 'gemini',
              systemInstruction: 'Reply briefly in plain text.',
              prompt: {
                type: 'reference',
                reference: { source: 'input', field: 'prompt', path: [] },
              },
              maxTokens: 1024,
            },
          },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 480, y: 0 },
            config: {
              payloadMapping: {
                answer: {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
                },
                llm: {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'llm-1', path: [] },
                },
              },
            },
          },
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'llm-1' },
          { id: 'e2', source: 'llm-1', target: 'output-1' },
        ],
      },
    }),
  });
  if (wfRes.status !== 201) {
    throw new Error(`Create workflow failed with HTTP ${wfRes.status}`);
  }
  const wfBody = await wfRes.json();

  // 3. Publish workflow
  const pubRes = await fetch(
    `${apiBaseUrl}/workspaces/${createdWorkspaceId}/workflows/${wfBody.id}/publish`,
    { method: 'POST', headers: authHeaders },
  );
  if (pubRes.status !== 201) {
    throw new Error(`Publish failed with HTTP ${pubRes.status}`);
  }
  const pubBody = await pubRes.json();

  // 4. Launch execution via HTTP 202 + outbox
  const execRes = await fetch(
    `${apiBaseUrl}/workspaces/${createdWorkspaceId}/workflows/${wfBody.id}/executions`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'idempotency-key': `live-llm-${suffix}` },
      body: JSON.stringify({
        workflowVersionId: pubBody.workflowVersionId,
        input: { prompt: 'Reply with the single word: READY' },
      }),
    },
  );
  if (execRes.status !== 202) {
    throw new Error(`Launch execution failed with HTTP ${execRes.status}`);
  }
  const execCreated = await execRes.json();
  const executionId = execCreated.execution.id;
  const outboxEventId = execCreated.outboxEventId;

  // 5. Poll authenticated API until terminal state (allow full LLM timeout + completion margin)
  let finalExec = null;
  for (let i = 0; i < 280; i += 1) {
    const getRes = await fetch(
      `${apiBaseUrl}/workspaces/${createdWorkspaceId}/executions/${executionId}`,
      { headers: authHeaders },
    );
    const body = await getRes.json();
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(body.status)) {
      finalExec = body;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  if (!finalExec || finalExec.status !== 'COMPLETED') {
    throw new Error(
      `Execution did not reach COMPLETED (status=${finalExec?.status ?? 'TIMEOUT'}, errorCode=${finalExec?.error?.code ?? 'none'}, errorMessage=${redactSecrets(finalExec?.error?.message ?? '')}).`,
    );
  }

  const invocation = await prisma.llmInvocation.findUnique({
    where: { executionId_nodeId: { executionId, nodeId: 'llm-1' } },
  });
  const checkpoints = await prisma.nodeExecution.findMany({ where: { executionId } });
  const events = await prisma.executionEvent.findMany({
    where: { executionId },
    orderBy: { sequence: 'asc' },
  });
  const outbox = await prisma.outboxEvent.findUnique({ where: { id: outboxEventId } });

  const llmOut = finalExec.output?.llm;
  if (!llmOut || typeof llmOut.text !== 'string' || llmOut.text.trim().length === 0) {
    throw new Error('Completed execution output did not contain non-empty llm.text.');
  }

  console.log(
    JSON.stringify({
      ok: true,
      executionId,
      provider: llmOut.provider,
      model: llmOut.model,
      hasResponseText: llmOut.text.trim().length > 0,
      responseLength: llmOut.text.length,
      containsExpectedReady: llmOut.text.toUpperCase().includes('READY'),
      usage: llmOut.usage ?? null,
      invocationStatus: invocation?.status ?? null,
      checkpointCount: checkpoints.length,
      eventCount: events.length,
      outboxStatus: outbox?.status ?? null,
    }),
  );
} catch (err) {
  console.error('LIVE_LLM_E2E_ERROR:', redactSecrets(err instanceof Error ? err.message : err));
  if (apiLogs.length > 0) {
    console.error('API_LOGS_TAIL:', redactSecrets(apiLogs.join('').slice(-1500)));
  }
  if (workerLogs.length > 0) {
    console.error('WORKER_LOGS_TAIL:', redactSecrets(workerLogs.join('').slice(-1500)));
  }
  process.exitCode = 1;
} finally {
  await stopChild(workerProc);
  await stopChild(apiProc);
  await queue.obliterate({ force: true }).catch(() => undefined);
  await queue.close().catch(() => undefined);
  if (createdWorkspaceId) {
    const execRows = await prisma.execution.findMany({
      where: { workspaceId: createdWorkspaceId },
      select: { id: true },
    });
    if (execRows.length > 0) {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateId: { in: execRows.map((e) => e.id) } },
      });
    }
    await prisma.execution.deleteMany({ where: { workspaceId: createdWorkspaceId } });
    await prisma.workflowVersion.deleteMany({
      where: { workflow: { workspaceId: createdWorkspaceId } },
    });
    await prisma.workflow.deleteMany({ where: { workspaceId: createdWorkspaceId } });
    await prisma.workspace.deleteMany({ where: { id: createdWorkspaceId } });
  }
  if (createdUserId) {
    await prisma.user.deleteMany({ where: { id: createdUserId } });
  }
  await prisma.$disconnect();
}
