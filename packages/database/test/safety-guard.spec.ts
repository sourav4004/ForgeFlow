import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  assertTestDatabaseUrl,
  getTestDatabaseUrl,
  DEFAULT_ALLOWED_HOSTNAMES,
  DEFAULT_ALLOWED_PORTS,
  DEFAULT_ALLOWED_DATABASE_NAMES,
} from '../src/safety.js';

describe('@flowforge/database - Integration Test Safety Guard (Offline Unit Tests)', () => {
  const originalEnv = process.env.FLOWFORGE_TEST_DATABASE_URL;
  const originalDevUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    delete process.env.FLOWFORGE_TEST_DATABASE_URL;
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.FLOWFORGE_TEST_DATABASE_URL = originalEnv;
    } else {
      delete process.env.FLOWFORGE_TEST_DATABASE_URL;
    }

    if (originalDevUrl !== undefined) {
      process.env.DATABASE_URL = originalDevUrl;
    } else {
      delete process.env.DATABASE_URL;
    }
  });

  describe('Default Guard Configurations', () => {
    it('should define strict default allowed hosts, ports, and database names', () => {
      expect(DEFAULT_ALLOWED_HOSTNAMES).toEqual(['localhost', '127.0.0.1', 'postgres']);
      expect(DEFAULT_ALLOWED_PORTS).toEqual([5432]);
      expect(DEFAULT_ALLOWED_DATABASE_NAMES).toEqual(['flowforge_test']);
    });
  });

  describe('Rejection Cases', () => {
    it('should reject empty or whitespace URLs', () => {
      expect(() => assertTestDatabaseUrl('')).toThrow(
        'Test database URL is required and cannot be empty',
      );
      expect(() => assertTestDatabaseUrl('   ')).toThrow(
        'Test database URL is required and cannot be empty',
      );
      expect(() => assertTestDatabaseUrl(undefined as unknown as string)).toThrow(
        'Test database URL is required and cannot be empty',
      );
      expect(() => assertTestDatabaseUrl(null as unknown as string)).toThrow(
        'Test database URL is required and cannot be empty',
      );
    });

    it('should reject malformed URLs', () => {
      expect(() => assertTestDatabaseUrl('not_a_valid_url')).toThrow('Malformed test database URL');
      expect(() => assertTestDatabaseUrl('://localhost:5432/flowforge_test')).toThrow(
        'Malformed test database URL',
      );
    });

    it('should reject disallowed URL schemes', () => {
      expect(() =>
        assertTestDatabaseUrl('mysql://root:secret@localhost:5432/flowforge_test'),
      ).toThrow("Disallowed database protocol 'mysql:'");
      expect(() => assertTestDatabaseUrl('http://localhost:5432/flowforge_test')).toThrow(
        "Disallowed database protocol 'http:'",
      );
      expect(() => assertTestDatabaseUrl('mongodb://localhost:5432/flowforge_test')).toThrow(
        "Disallowed database protocol 'mongodb:'",
      );
    });

    it('should reject production hostnames', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@db.prod.internal:5432/flowforge_test'),
      ).toThrow("Host 'db.prod.internal' is not in approved test host list");
      expect(() =>
        assertTestDatabaseUrl(
          'postgresql://postgres:secret@production-db.flowforge.ai:5432/flowforge_test',
        ),
      ).toThrow("Host 'production-db.flowforge.ai' is not in approved test host list");
    });

    it('should reject unexpected foreign hostnames or IP addresses', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@192.168.1.100:5432/flowforge_test'),
      ).toThrow("Host '192.168.1.100' is not in approved test host list");
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@remotehost:5432/flowforge_test'),
      ).toThrow("Host 'remotehost' is not in approved test host list");
    });

    it('should reject production database name', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge'),
      ).toThrow("Database 'flowforge' is not in approved test database list");
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/production'),
      ).toThrow("Database 'production' is not in approved test database list");
    });

    it('should reject development database name', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge_dev'),
      ).toThrow("Database 'flowforge_dev' is not in approved test database list");
    });

    it('should reject arbitrary database names that merely contain the substring "test"', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/my_test_db'),
      ).toThrow("Database 'my_test_db' is not in approved test database list");
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/customer_testing'),
      ).toThrow("Database 'customer_testing' is not in approved test database list");
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/test'),
      ).toThrow("Database 'test' is not in approved test database list");
    });

    it('should reject backup or archive database names', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge_test_backup'),
      ).toThrow("Database 'flowforge_test_backup' is not in approved test database list");
      expect(() =>
        assertTestDatabaseUrl(
          'postgresql://postgres:secret@localhost:5432/flowforge_test_archive_2026',
        ),
      ).toThrow("Database 'flowforge_test_archive_2026' is not in approved test database list");
    });

    it('should reject URLs without an explicit port', () => {
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost/flowforge_test'),
      ).toThrow('Explicit port is required in test database URL');
    });

    it('should reject mismatched or unauthorized ports', () => {
      // Port 5000 is developer's personal PostgreSQL
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5000/flowforge_test'),
      ).toThrow('Port 5000 is not in approved test port list [5432]');
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5433/flowforge_test'),
      ).toThrow('Port 5433 is not in approved test port list [5432]');
    });

    it('should reject database path containing unexpected encoded characters or path traversal', () => {
      expect(() =>
        assertTestDatabaseUrl(
          'postgresql://postgres:secret@localhost:5432/flowforge_test%00malicious',
        ),
      ).toThrow('Database path contains illegal null byte character');
      expect(() =>
        assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/flowforge_test/subpath'),
      ).toThrow("Invalid database path '/flowforge_test/subpath'");
    });

    it('should reject missing database path in URL', () => {
      expect(() => assertTestDatabaseUrl('postgresql://postgres:secret@localhost:5432/')).toThrow(
        'Database name is missing from connection URL pathname',
      );
    });
  });

  describe('Accepted Configurations', () => {
    it('should accept valid localhost FlowForge test database on default port 5432', () => {
      const result = assertTestDatabaseUrl(
        'postgresql://postgres:disposable_secret@localhost:5432/flowforge_test',
      );
      expect(result.hostname).toBe('localhost');
      expect(result.port).toBe(5432);
      expect(result.databaseName).toBe('flowforge_test');
    });

    it('should accept valid 127.0.0.1 FlowForge test database on port 5432', () => {
      const result = assertTestDatabaseUrl(
        'postgresql://postgres:disposable_secret@127.0.0.1:5432/flowforge_test',
      );
      expect(result.hostname).toBe('127.0.0.1');
      expect(result.port).toBe(5432);
      expect(result.databaseName).toBe('flowforge_test');
    });

    it('should accept valid GitHub Actions CI service container on host "postgres" and port 5432', () => {
      const result = assertTestDatabaseUrl(
        'postgresql://postgres:flowforge_dev_secret@postgres:5432/flowforge_test',
      );
      expect(result.hostname).toBe('postgres');
      expect(result.port).toBe(5432);
      expect(result.databaseName).toBe('flowforge_test');
    });

    it('should accept valid URLs with query parameters like schema and sslmode', () => {
      const result = assertTestDatabaseUrl(
        'postgresql://postgres:disposable_secret@127.0.0.1:5432/flowforge_test?schema=public&sslmode=disable',
      );
      expect(result.hostname).toBe('127.0.0.1');
      expect(result.port).toBe(5432);
      expect(result.databaseName).toBe('flowforge_test');
      expect(result.parsedUrl.searchParams.get('schema')).toBe('public');
    });

    it('should accept custom allowed port when explicitly authorized in options', () => {
      const result = assertTestDatabaseUrl(
        'postgresql://postgres:disposable_secret@127.0.0.1:5433/flowforge_test',
        { allowedPorts: [5432, 5433] },
      );
      expect(result.port).toBe(5433);
      expect(result.databaseName).toBe('flowforge_test');
    });
  });

  describe('getTestDatabaseUrl Strict Environment Policy', () => {
    it('should return FLOWFORGE_TEST_DATABASE_URL when set', () => {
      process.env.FLOWFORGE_TEST_DATABASE_URL =
        'postgresql://postgres:secret@localhost:5432/flowforge_test';
      expect(getTestDatabaseUrl()).toBe(
        'postgresql://postgres:secret@localhost:5432/flowforge_test',
      );
    });

    it('should strictly throw and NEVER fall back to DATABASE_URL when FLOWFORGE_TEST_DATABASE_URL is unset', () => {
      process.env.DATABASE_URL = 'postgresql://postgres:secret@localhost:5432/flowforge_dev';
      expect(() => getTestDatabaseUrl()).toThrow(
        'FLOWFORGE_TEST_DATABASE_URL environment variable is required for live integration tests. Falling back to DATABASE_URL is strictly forbidden.',
      );
    });

    it('should throw when FLOWFORGE_TEST_DATABASE_URL is empty whitespace', () => {
      process.env.FLOWFORGE_TEST_DATABASE_URL = '   ';
      expect(() => getTestDatabaseUrl()).toThrow(
        'FLOWFORGE_TEST_DATABASE_URL environment variable is required for live integration tests. Falling back to DATABASE_URL is strictly forbidden.',
      );
    });
  });
});
