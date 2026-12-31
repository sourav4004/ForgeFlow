import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

const script = new URL('../scripts/verify-live-grounded-rag-e2e.mjs', import.meta.url);
const sentinel = 'synthetic-never-send';
it.each([
  ['opt-in', { FLOWFORGE_LIVE_GROUNDED_RAG: '' }],
  ['CI', { CI: 'true' }],
  ['CI', { GITHUB_ACTIONS: 'true' }],
  ['disposable', { FLOWFORGE_DISPOSABLE_TEST: '' }],
  [
    'database',
    { FLOWFORGE_TEST_DATABASE_URL: 'postgresql://postgres@localhost:5000/flowforge_test' },
  ],
  [
    'database',
    {
      FLOWFORGE_TEST_DATABASE_URL: 'postgresql://postgres@postgres:5432/flowforge_test?host=other',
    },
  ],
  ['configuration', { GEMINI_API_KEY: '' }],
  ['configuration', { GEMINI_MODEL: '' }],
] as const)('refuses unsafe %s before starting the app', (reason, overrides) => {
  const result = spawnSync(process.execPath, [fileURLToPath(script)], {
    env: {
      SYSTEMROOT: process.env.SYSTEMROOT,
      PATH: process.env.PATH,
      FLOWFORGE_TEST_DATABASE_URL: 'postgresql://postgres@postgres:5432/flowforge_test',
      FLOWFORGE_LIVE_GROUNDED_RAG: '1',
      FLOWFORGE_DISPOSABLE_TEST: '1',
      GEMINI_API_KEY: sentinel,
      GEMINI_MODEL: 'gemini-fake',
      ...overrides,
    },
    timeout: 5000,
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe(`Grounded check refused: ${reason}`);
  expect(result.stderr).not.toContain(sentinel);
});

it('blocks excess calls, input and output', async () => {
  const { budgetedClient } = await import(script.href);
  const embedContent = vi.fn().mockResolvedValue({});
  const create = vi.fn().mockResolvedValue({});
  const client = budgetedClient(
    { models: { embedContent }, interactions: { create } },
    { embeddings: 0, generations: 0 },
  );
  await expect(client.models.embedContent({ contents: 'x'.repeat(4097) })).rejects.toThrow();
  expect(embedContent).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) await client.models.embedContent({ contents: 'x' });
  await expect(client.models.embedContent({ contents: 'x' })).rejects.toThrow();
  expect(embedContent).toHaveBeenCalledTimes(4);
  const request = {
    input: 'question',
    generation_config: { max_output_tokens: 512 },
    response_format: { mime_type: 'application/json' },
  };
  await expect(
    client.interactions.create({ ...request, generation_config: { max_output_tokens: 513 } }),
  ).rejects.toThrow();
  await expect(
    client.interactions.create({ ...request, input: 'x'.repeat(4097) }),
  ).rejects.toThrow();
  expect(create).not.toHaveBeenCalled();
  await client.interactions.create(request);
  await client.interactions.create(request);
  await expect(client.interactions.create(request)).rejects.toThrow();
  expect(create).toHaveBeenCalledTimes(2);
});

it('stops all dispatch after an uncertain SDK outcome', async () => {
  const { budgetedClient } = await import(script.href);
  const embedContent = vi.fn().mockRejectedValue(new Error('uncertain'));
  const counts = { embeddings: 0, generations: 0 };
  const client = budgetedClient({ models: { embedContent } }, counts);
  for (let i = 0; i < 2; i++)
    await expect(client.models.embedContent({ contents: 'x' })).rejects.toThrow();
  expect(embedContent).toHaveBeenCalledTimes(1);
  expect(counts.embeddings).toBe(1);
});
