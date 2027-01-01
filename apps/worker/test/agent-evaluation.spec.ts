import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const file = new URL('../scripts/evaluate-agent.mjs', import.meta.url);
it.each([
  [[], {}, 'mode'],
  [['--live'], {}, 'opt-in'],
  [['--live'], { FLOWFORGE_LIVE_AGENT: '1', CI: 'true' }, 'CI'],
  [['--demo'], { FLOWFORGE_LIVE_AGENT: '1' }, 'mode'],
  [['--demo'], {}, 'disposable'],
  [
    ['--demo'],
    {
      FLOWFORGE_DISPOSABLE_TEST: '1',
      FLOWFORGE_TEST_DATABASE_URL: 'postgresql://postgres@other:5432/flowforge_test',
    },
    'database',
  ],
] as const)('fails closed for %s %s', (args, env, reason) => {
  const proc = spawnSync(process.execPath, [fileURLToPath(file), ...args], {
    encoding: 'utf8',
    env: {
      SYSTEMROOT: process.env.SYSTEMROOT,
      PATH: process.env.PATH,
      GEMINI_API_KEY: 'fake-only',
      ...env,
    },
    timeout: 5000,
  });
  expect(proc.status).toBe(1);
  expect(proc.stdout).toBe('');
  expect(proc.stderr.trim()).toBe('Agent evaluation refused: ' + reason);
});
