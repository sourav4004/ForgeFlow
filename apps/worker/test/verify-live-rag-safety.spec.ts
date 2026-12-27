import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const scriptPath = resolve(
  fileURLToPath(new URL('..', import.meta.url)),
  'scripts/verify-live-rag-e2e.mjs',
);

function runScript(envOverrides: Record<string, string>) {
  return spawnSync(process.execPath, [scriptPath], {
    env: {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? '',
      FLOWFORGE_LIVE_RAG: '1',
      GEMINI_API_KEY: 'synthetic-fake-key-never-used',
      GEMINI_MODEL: 'gemini-3.8-flash',
      FLOWFORGE_TEST_DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:5432/flowforge_test',
      FLOWFORGE_TEST_REDIS_URL: 'redis://127.0.0.1:6379/1',
      ...envOverrides,
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
}

describe('verify-live-rag-e2e.mjs safety guards (R8)', () => {
  it('rejects missing FLOWFORGE_LIVE_RAG opt-in and missing Gemini configuration', () => {
    const noOptIn = runScript({ FLOWFORGE_LIVE_RAG: '0' });
    expect(noOptIn.status).not.toBe(0);
    expect(noOptIn.stderr).toContain('FLOWFORGE_LIVE_RAG=1');

    const noKey = runScript({ GEMINI_API_KEY: '' });
    expect(noKey.status).not.toBe(0);
    expect(noKey.stderr).toContain('GEMINI_API_KEY');
  });

  it.each([
    'postgresql://postgres:pw@127.0.0.1:5432/flowforge_dev',
    'postgresql://postgres:pw@127.0.0.1:5000/flowforge_test',
    'postgresql://postgres:pw@prod.example.com:5432/flowforge_test',
    'postgresql://postgres:pw@127.0.0.1/flowforge_test',
  ])(
    'fails closed via assertTestDatabaseUrl before connecting for %s',
    (url) => {
      const res = runScript({ FLOWFORGE_TEST_DATABASE_URL: url });
      expect(res.status, `Expected failure for ${url}`).not.toBe(0);
      expect(res.stderr).toContain('Test database safety guard violation');
      expect(res.stdout).toBe('');
    },
    15_000,
  );

  it('fails closed via assertTestRedisUrl before connecting for disallowed Redis DB /0 or ports', () => {
    const res = runScript({ FLOWFORGE_TEST_REDIS_URL: 'redis://127.0.0.1:6379/0' });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/redis/i);
    expect(res.stdout).toBe('');
  }, 15_000);
});
