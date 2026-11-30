import type { PrismaClient } from './client.js';

export interface TestDatabaseSafetyOptions {
  allowedHostnames?: string[];
  allowedPorts?: number[];
  allowedDatabaseNames?: string[];
}

export const DEFAULT_ALLOWED_HOSTNAMES = ['localhost', '127.0.0.1', 'postgres'];
export const DEFAULT_ALLOWED_PORTS = [5432];
export const DEFAULT_ALLOWED_DATABASE_NAMES = ['flowforge_test'];

export interface ParsedDatabaseTarget {
  parsedUrl: URL;
  hostname: string;
  port: number;
  databaseName: string;
}

/**
 * Validates that a connection URL strictly targets an authorized disposable test database.
 *
 * Enforces:
 * 1. Non-empty string.
 * 2. Valid PostgreSQL URL protocol ('postgresql:' or 'postgres:').
 * 3. Approved hostnames ('localhost', '127.0.0.1', or CI 'postgres').
 * 4. Explicit port matching authorized port (default 5432).
 * 5. Exact database name 'flowforge_test' (substring matching strictly forbidden).
 * 6. Rejection of unexpected encoded characters or path traversal.
 */
export function assertTestDatabaseUrl(
  rawUrl: string | undefined | null,
  options: TestDatabaseSafetyOptions = {},
): ParsedDatabaseTarget {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new Error(
      'Test database safety guard violation: Test database URL is required and cannot be empty.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new Error(
      `Test database safety guard violation: Malformed test database URL: ${(err as Error).message}`,
      { cause: err },
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(
      `Test database safety guard violation: Disallowed database protocol '${parsed.protocol}'. Expected 'postgresql:' or 'postgres:'.`,
    );
  }

  const allowedHosts = (options.allowedHostnames ?? DEFAULT_ALLOWED_HOSTNAMES).map((h) =>
    h.toLowerCase(),
  );
  const hostname = parsed.hostname.toLowerCase();
  if (!allowedHosts.includes(hostname)) {
    throw new Error(
      `Test database safety guard violation: Host '${parsed.hostname}' is not in approved test host list [${allowedHosts.join(', ')}].`,
    );
  }

  if (!parsed.port) {
    throw new Error(
      'Test database safety guard violation: Explicit port is required in test database URL to prevent ambiguous default routing.',
    );
  }

  const port = parseInt(parsed.port, 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new Error(`Test database safety guard violation: Invalid port '${parsed.port}'.`);
  }

  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  if (!allowedPorts.includes(port)) {
    throw new Error(
      `Test database safety guard violation: Port ${port} is not in approved test port list [${allowedPorts.join(', ')}].`,
    );
  }

  const rawPathname = parsed.pathname;
  if (!rawPathname || rawPathname === '/') {
    throw new Error(
      'Test database safety guard violation: Database name is missing from connection URL pathname.',
    );
  }

  if (rawPathname.includes('%00') || rawPathname.includes('\0')) {
    throw new Error(
      'Test database safety guard violation: Database path contains illegal null byte character.',
    );
  }

  const segments = rawPathname.split('/').filter(Boolean);
  if (segments.length !== 1 || !segments[0]) {
    throw new Error(
      `Test database safety guard violation: Invalid database path '${rawPathname}'. Expected exactly one database segment.`,
    );
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(segments[0]);
  } catch (err) {
    throw new Error(
      `Test database safety guard violation: Failed to decode database name in path '${rawPathname}': ${(err as Error).message}`,
      { cause: err },
    );
  }

  const allowedDbNames = options.allowedDatabaseNames ?? DEFAULT_ALLOWED_DATABASE_NAMES;
  if (!allowedDbNames.includes(databaseName)) {
    throw new Error(
      `Test database safety guard violation: Database '${databaseName}' is not in approved test database list [${allowedDbNames.join(', ')}]. Substring matches are strictly rejected.`,
    );
  }

  return { parsedUrl: parsed, hostname, port, databaseName };
}

/**
 * Retrieves the test database connection string strictly from FLOWFORGE_TEST_DATABASE_URL.
 *
 * Falling back to DATABASE_URL is strictly forbidden to protect development and production environments.
 */
export function getTestDatabaseUrl(): string {
  const testUrl = process.env.FLOWFORGE_TEST_DATABASE_URL;
  if (!testUrl || testUrl.trim() === '') {
    throw new Error(
      'Test database safety guard violation: FLOWFORGE_TEST_DATABASE_URL environment variable is required for live integration tests. Falling back to DATABASE_URL is strictly forbidden.',
    );
  }
  return testUrl;
}

export interface DatabaseServerIdentity {
  currentDatabase: string;
  currentUser: string;
  version: string;
  serverPort: number | null;
}

/**
 * Connects to the database and verifies runtime PostgreSQL identity attributes before any test write occurs.
 */
export async function verifyLiveTestDatabaseIdentity(
  client: PrismaClient,
): Promise<DatabaseServerIdentity> {
  const result = await client.$queryRaw<
    {
      current_database: string;
      current_user: string;
      version: string;
      server_port: number | null;
    }[]
  >`SELECT current_database(), current_user, version(), inet_server_port() as server_port;`;

  const row = result[0];
  if (!row) {
    throw new Error(
      'Test database safety guard violation: Failed to query database server identity.',
    );
  }

  if (row.current_database !== 'flowforge_test') {
    throw new Error(
      `Test database safety guard violation: Connected database '${row.current_database}' does not match expected disposable test database 'flowforge_test'. Aborting test execution immediately.`,
    );
  }

  return {
    currentDatabase: row.current_database,
    currentUser: row.current_user,
    version: row.version,
    serverPort: row.server_port,
  };
}
