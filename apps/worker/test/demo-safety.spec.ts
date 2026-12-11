import { describe, expect, it } from 'vitest';
import {
  assertDemoDatabaseUrl,
  getDemoDatabaseUrl,
  verifyDemoDatabaseIdentity,
} from '../src/demo/demo-safety.js';
import { parseCleanupArgs } from '../src/demo/cleanup-demo.js';
import type { PrismaClient } from '@flowforge/database';

describe('Phase 3A Demo Database Safety Guards', () => {
  it('requires explicit FLOWFORGE_DEMO_DATABASE_URL without falling back to DATABASE_URL', () => {
    expect(() =>
      getDemoDatabaseUrl({
        DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/flowforge_dev',
        FLOWFORGE_TEST_DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/flowforge_test',
      }),
    ).toThrow(/FLOWFORGE_DEMO_DATABASE_URL is required/i);

    const url = getDemoDatabaseUrl({
      FLOWFORGE_DEMO_DATABASE_URL: '  postgresql://postgres:secret@localhost:5432/flowforge_dev  ',
    });
    expect(url).toBe('postgresql://postgres:secret@localhost:5432/flowforge_dev');
  });

  it('accepts localhost/127.0.0.1 on port 5432 targeting flowforge_dev and refuses all unsafe targets', () => {
    const valid = assertDemoDatabaseUrl(
      'postgresql://postgres:localdev@127.0.0.1:5432/flowforge_dev?schema=public',
    );
    expect(valid.databaseName).toBe('flowforge_dev');
    expect(valid.hostname).toBe('127.0.0.1');
    expect(valid.port).toBe(5432);

    // Refuses flowforge_test
    expect(() =>
      assertDemoDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge_test'),
    ).toThrow(/not in approved local demo database list/i);

    // Refuses port 5000 (personal PostgreSQL service) and never leaks credentials
    let caughtPortError = '';
    try {
      assertDemoDatabaseUrl(
        'postgresql://postgres:SUPER_SECRET_PASSWORD@localhost:5000/flowforge_dev',
      );
    } catch (error) {
      caughtPortError = error instanceof Error ? error.message : String(error);
    }
    expect(caughtPortError).toMatch(/not in approved local demo port list/i);
    expect(caughtPortError).not.toContain('SUPER_SECRET_PASSWORD');

    // Refuses remote hostnames (even Docker bridge hostname 'postgres')
    expect(() =>
      assertDemoDatabaseUrl('postgresql://postgres:secret@db.prod.example.com:5432/flowforge_dev'),
    ).toThrow(/not in approved local demo host list/i);
    expect(() =>
      assertDemoDatabaseUrl('postgresql://postgres:secret@postgres:5432/flowforge_dev'),
    ).toThrow(/not in approved local demo host list/i);

    // Refuses production-looking database names
    expect(() =>
      assertDemoDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge_prod'),
    ).toThrow(/not in approved local demo database list/i);

    // Refuses missing port or missing DB path
    expect(() =>
      assertDemoDatabaseUrl('postgresql://postgres:secret@localhost/flowforge_dev'),
    ).toThrow(/Explicit port is required/i);
  });

  it('verifies SQL current_database() and inet_server_port() strictly match flowforge_dev on 5432', async () => {
    const wrongDbMock = {
      $queryRaw: async () => [
        {
          current_database: 'flowforge_test',
          current_user: 'postgres',
          version: 'PostgreSQL 17.11',
          server_port: 5432,
        },
      ],
    } as unknown as PrismaClient;

    await expect(verifyDemoDatabaseIdentity(wrongDbMock)).rejects.toThrow(
      /Expected exact local demo database 'flowforge_dev'/i,
    );

    const wrongPortMock = {
      $queryRaw: async () => [
        {
          current_database: 'flowforge_dev',
          current_user: 'postgres',
          version: 'PostgreSQL 17.11',
          server_port: 5000,
        },
      ],
    } as unknown as PrismaClient;

    await expect(verifyDemoDatabaseIdentity(wrongPortMock)).rejects.toThrow(
      /not in approved demo port list/i,
    );

    const okMock = {
      $queryRaw: async () => [
        {
          current_database: 'flowforge_dev',
          current_user: 'postgres',
          version: 'PostgreSQL 17.11',
          server_port: 5432,
        },
      ],
    } as unknown as PrismaClient;

    const identity = await verifyDemoDatabaseIdentity(okMock);
    expect(identity.currentDatabase).toBe('flowforge_dev');
    expect(identity.serverPort).toBe(5432);
  });

  it('requires explicit scoped workspace-id for demo cleanup CLI', () => {
    expect(() => parseCleanupArgs([])).toThrow(/Refusing un-scoped cleanup/i);
    expect(() =>
      parseCleanupArgs(['--', '--workspace-id', 'ws-123', '--user-id', 'usr-1']),
    ).not.toThrow();
    expect(parseCleanupArgs(['--', '--workspace-id', 'ws-123', '--user-id', 'usr-1'])).toEqual({
      workspaceId: 'ws-123',
      userId: 'usr-1',
    });
  });
});
