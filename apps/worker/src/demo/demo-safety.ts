import {
  assertTestDatabaseUrl,
  type DatabaseServerIdentity,
  type ParsedDatabaseTarget,
  type PrismaClient,
} from '@flowforge/database';

export const DEMO_ALLOWED_HOSTNAMES = ['localhost', '127.0.0.1'] as const;
export const DEMO_ALLOWED_PORTS = [5432] as const;
export const DEMO_ALLOWED_DATABASE_NAMES = ['flowforge_dev'] as const;

/**
 * Retrieves the local demo database URL strictly from `FLOWFORGE_DEMO_DATABASE_URL`.
 *
 * SECURITY BOUNDARY:
 * - Never falls back to `DATABASE_URL` or `FLOWFORGE_TEST_DATABASE_URL`.
 * - Prevents accidental writes against `flowforge_test`, port 5000, or remote/production databases.
 */
export function getDemoDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const demoUrl = env.FLOWFORGE_DEMO_DATABASE_URL;
  if (!demoUrl || typeof demoUrl !== 'string' || demoUrl.trim() === '') {
    throw new Error(
      'Demo database safety guard violation: FLOWFORGE_DEMO_DATABASE_URL is required. Falling back to DATABASE_URL is strictly forbidden.',
    );
  }
  return demoUrl.trim();
}

/**
 * Validates that the supplied demo connection string strictly targets local `flowforge_dev`
 * on port 5432 over localhost/127.0.0.1.
 */
export function assertDemoDatabaseUrl(rawUrl: string | undefined | null): ParsedDatabaseTarget {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new Error(
      'Demo database safety guard violation: FLOWFORGE_DEMO_DATABASE_URL cannot be empty.',
    );
  }

  let parsedTarget: ParsedDatabaseTarget;
  try {
    parsedTarget = assertTestDatabaseUrl(rawUrl.trim(), {
      allowedHostnames: [...DEMO_ALLOWED_HOSTNAMES],
      allowedPorts: [...DEMO_ALLOWED_PORTS],
      allowedDatabaseNames: [...DEMO_ALLOWED_DATABASE_NAMES],
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const normalizedMessage = rawMessage
      .replace('Test database safety guard violation:', 'Demo database safety guard violation:')
      .replace('approved test host list', 'approved local demo host list')
      .replace('approved test port list', 'approved local demo port list')
      .replace('approved test database list', 'approved local demo database list')
      .replace('test database', 'demo database');
    throw new Error(normalizedMessage, { cause: error });
  }

  return parsedTarget;
}

/**
 * Verifies the live PostgreSQL server identity before running any demo writes.
 */
export async function verifyDemoDatabaseIdentity(
  client: PrismaClient,
): Promise<DatabaseServerIdentity> {
  const rows = await client.$queryRaw<
    {
      current_database: string;
      current_user: string;
      version: string;
      server_port: number | null;
    }[]
  >`SELECT current_database(), current_user, version(), inet_server_port() AS server_port;`;

  const row = rows[0];
  if (!row) {
    throw new Error(
      'Demo database safety guard violation: Failed to verify PostgreSQL server identity.',
    );
  }

  if (row.current_database !== 'flowforge_dev') {
    throw new Error(
      `Demo database safety guard violation: Connected database '${row.current_database}' is not allowed. Expected exact local demo database 'flowforge_dev'.`,
    );
  }

  if (row.server_port !== null && !DEMO_ALLOWED_PORTS.includes(row.server_port as 5432)) {
    throw new Error(
      `Demo database safety guard violation: Connected PostgreSQL port ${row.server_port} is not in approved demo port list [5432].`,
    );
  }

  return {
    currentDatabase: row.current_database,
    currentUser: row.current_user,
    version: row.version,
    serverPort: row.server_port,
  };
}
