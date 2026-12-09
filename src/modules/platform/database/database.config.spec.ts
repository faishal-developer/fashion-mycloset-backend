import { describe, it, expect } from 'vitest';
import {
  loadDatabaseConfig,
  validateTestDatabaseUrl,
} from './database.config.js';
import { DATABASE_CONSTANTS } from './database.constants.js';

describe('Database Configuration & Safety Guard (FND-004)', () => {
  it('loads valid configuration with ADR-003 pool constraints', () => {
    const config = loadDatabaseConfig({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/clothmart_dev',
    });

    expect(config.max).toBe(DATABASE_CONSTANTS.MAX_CONNECTIONS);
    expect(config.max).toBe(5);
    expect(config.statementTimeoutMs).toBe(3000);
    expect(config.lockTimeoutMs).toBe(1000);
    expect(config.connectionString).toBe(
      'postgresql://postgres:secret@localhost:5432/clothmart_dev',
    );
  });

  it('prefers TEST_DATABASE_URL over DATABASE_URL in test environment', () => {
    const config = loadDatabaseConfig({
      NODE_ENV: 'test',
      DATABASE_URL:
        'postgresql://postgres:secret@localhost:5432/clothmart_should_not_use',
      TEST_DATABASE_URL:
        'postgresql://postgres:secret@127.0.0.1:5432/clothmart_test',
    });

    expect(config.connectionString).toBe(
      'postgresql://postgres:secret@127.0.0.1:5432/clothmart_test',
    );
  });

  it('rejects missing database URL', () => {
    expect(() =>
      loadDatabaseConfig({
        NODE_ENV: 'development',
        DATABASE_URL: '',
      }),
    ).toThrow('Database configuration error');
  });

  it('rejects unsupported database protocol', () => {
    expect(() =>
      loadDatabaseConfig({
        NODE_ENV: 'development',
        DATABASE_URL: 'mysql://root:secret@localhost:3306/db',
      }),
    ).toThrow('protocol must be postgresql: or postgres:');
  });

  describe('Test Environment Safety Guard (Refuse Production DSN)', () => {
    it('rejects URLs containing production hostname indicators', () => {
      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://admin:secret@db.prod.clothmart.internal:5432/mydb',
        ),
      ).toThrow(/Security violation: Refusing production DSN/);

      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://admin:secret@production-cluster.rds.amazonaws.com:5432/clothmart',
        ),
      ).toThrow(/Security violation: Refusing production DSN/);
    });

    it('rejects remote database without test name indicator', () => {
      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://user:pass@db.mycompany.cloud:5432/clothmart_main',
        ),
      ).toThrow(/Security violation: Test database URL must point to loopback/);
    });

    it('accepts loopback URLs', () => {
      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://postgres:secret@localhost:5432/any_db',
        ),
      ).not.toThrow();

      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://postgres:secret@127.0.0.1:5432/any_db',
        ),
      ).not.toThrow();

      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://postgres:secret@[::1]:5432/any_db',
        ),
      ).not.toThrow();
    });

    it('accepts remote URLs if explicit test database name is provided', () => {
      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://ci_runner:token@pg-shared.internal:5432/clothmart_test',
        ),
      ).not.toThrow();

      expect(() =>
        validateTestDatabaseUrl(
          'postgresql://ci_runner:token@pg-shared.internal:5432/test_run_123',
        ),
      ).not.toThrow();
    });
  });
});
