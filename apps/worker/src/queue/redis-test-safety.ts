const ALLOWED_TEST_REDIS_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'redis']);
const FORBIDDEN_POSTGRES_PORTS = new Set([5000, 5432]);

export class UnsafeTestRedisError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnsafeTestRedisError';
  }
}

/**
 * Validates that a Redis URL targets only an isolated local/CI test logical DB (`>= 1`)
 * and never touches development Redis DB `/0` or PostgreSQL ports (`5000`, `5432`).
 */
export function assertTestRedisUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new UnsafeTestRedisError('Invalid FLOWFORGE_TEST_REDIS_URL format.', { cause: err });
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new UnsafeTestRedisError(
      `Unsupported Redis protocol '${parsed.protocol}' in FLOWFORGE_TEST_REDIS_URL.`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_TEST_REDIS_HOSTS.has(host)) {
    throw new UnsafeTestRedisError(
      `Refusing to run integration tests against non-local Redis host '${parsed.hostname}'.`,
    );
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  if (FORBIDDEN_POSTGRES_PORTS.has(port)) {
    throw new UnsafeTestRedisError(
      `Refusing to target reserved PostgreSQL port ${port} as Redis test target.`,
    );
  }

  if (port !== 6379) {
    throw new UnsafeTestRedisError(
      `Refusing unexpected Redis test port ${port}; expected isolated test Redis on port 6379.`,
    );
  }

  const rawDb = parsed.pathname.replace(/^\/+/, '');
  if (!/^\d+$/.test(rawDb)) {
    throw new UnsafeTestRedisError(
      'FLOWFORGE_TEST_REDIS_URL must explicitly specify a logical database index >= 1 (e.g. redis://127.0.0.1:6379/1).',
    );
  }

  const dbIndex = Number.parseInt(rawDb, 10);
  if (!Number.isSafeInteger(dbIndex) || dbIndex < 1 || dbIndex > 15) {
    throw new UnsafeTestRedisError(
      `FLOWFORGE_TEST_REDIS_URL must use logical DB 1..15 to stay isolated from development DB 0 (received /${rawDb}).`,
    );
  }
}

/**
 * Returns the explicit `FLOWFORGE_TEST_REDIS_URL` after strict safety validation.
 * Never falls back to `REDIS_URL`.
 */
export function getTestRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.FLOWFORGE_TEST_REDIS_URL?.trim();
  if (!raw) {
    throw new UnsafeTestRedisError(
      'FLOWFORGE_TEST_REDIS_URL must be explicitly set for Redis integration tests. Refusing fallback to REDIS_URL.',
    );
  }

  assertTestRedisUrl(raw);
  return raw;
}
