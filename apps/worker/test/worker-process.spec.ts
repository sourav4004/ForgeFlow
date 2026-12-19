import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function runWorkerEntrypoint(envOverrides: NodeJS.ProcessEnv): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
}> {
  const entrypoint = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const cleanEnv = { ...process.env };
  delete cleanEnv.DATABASE_URL;
  delete cleanEnv.REDIS_URL;

  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [entrypoint],
      {
        timeout: 10000,
        env: { ...cleanEnv, ...envOverrides },
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolve({
          exitCode: child.exitCode,
          stdout,
          stderr,
        });
      },
    );
  });
}

describe('Worker Process Startup Validation Test', () => {
  it('fails closed with exit code 1 and clear error when required DATABASE_URL or REDIS_URL is missing', async () => {
    const missingDb = await runWorkerEntrypoint({});
    expect(missingDb.exitCode).toBe(1);
    expect(missingDb.stderr).toContain('FlowForge worker startup failed');
    expect(missingDb.stderr).toContain(
      "Missing required worker environment variable 'DATABASE_URL'",
    );

    const missingRedis = await runWorkerEntrypoint({
      DATABASE_URL: 'postgresql://postgres:secret-pass@127.0.0.1:5432/flowforge_test',
    });
    expect(missingRedis.exitCode).toBe(1);
    expect(missingRedis.stderr).toContain('FlowForge worker startup failed');
    expect(missingRedis.stderr).toContain(
      "Missing required worker environment variable 'REDIS_URL'",
    );
    expect(missingRedis.stderr).not.toContain('secret-pass');
  }, 15000);
});
