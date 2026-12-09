import { describe, it, expect } from 'vitest';
import {
  loadDatabaseConfig,
  tryLoadDatabaseConfig,
} from '../../src/modules/platform/database/database.config.js';

describe('FND-004 / FND-VER-004 / FND-VER-019 Database Configuration Hardening', () => {
  describe('Test Database Isolation (FND-VER-004)', () => {
    it('throws fail-closed error when NODE_ENV=test and TEST_DATABASE_URL is missing, refusing to fall back to DATABASE_URL', () => {
      const testEnv = {
        NODE_ENV: 'test',
        DATABASE_URL:
          'postgresql://prod_user:secret@localhost:5432/clothmart_prod',
      };

      expect(() => loadDatabaseConfig(testEnv)).toThrow(
        /Database configuration error: TEST_DATABASE_URL is required when NODE_ENV=test\. Running tests against DATABASE_URL is strictly forbidden/,
      );
    });

    it('throws fail-closed error when NODE_ENV=test and TEST_DATABASE_URL points to a production-named database', () => {
      const testEnv = {
        NODE_ENV: 'test',
        TEST_DATABASE_URL:
          'postgresql://test_user:secret@localhost:5432/clothmart_prod',
      };

      expect(() => loadDatabaseConfig(testEnv)).toThrow(
        /FND-004 Safety Invariant Violation: Target database is NOT safe for testing/,
      );
    });

    it('successfully loads database config when TEST_DATABASE_URL is a valid safe test database', () => {
      const testEnv = {
        NODE_ENV: 'test',
        TEST_DATABASE_URL:
          'postgresql://test_user:secret@localhost:5432/clothmart_test',
      };

      const config = loadDatabaseConfig(testEnv);
      expect(config.connectionString).toBe(testEnv.TEST_DATABASE_URL);
      expect(config.max).toBe(5);
    });
  });

  describe('TLS / SSL Peer Certificate Verification (FND-VER-019)', () => {
    it('defaults rejectUnauthorized to true when sslmode=require to enforce peer certificate verification', () => {
      const testEnv = {
        NODE_ENV: 'test',
        TEST_DATABASE_URL:
          'postgresql://test_user:secret@localhost:5432/clothmart_test?sslmode=require',
      };

      const config = loadDatabaseConfig(testEnv);
      expect(config.ssl).toBeDefined();
      expect(config.ssl?.rejectUnauthorized).toBe(true);
    });

    it('defaults rejectUnauthorized to true in production mode', () => {
      const prodEnv = {
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://prod_user:secret@db.clothmart.internal:5432/clothmart_prod',
      };

      const config = loadDatabaseConfig(prodEnv);
      expect(config.ssl).toBeDefined();
      expect(config.ssl?.rejectUnauthorized).toBe(true);
    });

    it('allows explicit opt-out with DB_SSL_REJECT_UNAUTHORIZED=false when using self-signed certs in dev', () => {
      const devEnv = {
        NODE_ENV: 'development',
        DATABASE_URL:
          'postgresql://dev_user:secret@localhost:5432/clothmart_dev?sslmode=require',
        DB_SSL_REJECT_UNAUTHORIZED: 'false',
      };

      const config = loadDatabaseConfig(devEnv);
      expect(config.ssl).toBeDefined();
      expect(config.ssl?.rejectUnauthorized).toBe(false);
    });
  });

  describe('tryLoadDatabaseConfig', () => {
    it('returns null gracefully when configuration is invalid without throwing', () => {
      const invalidEnv = {
        NODE_ENV: 'test',
      };

      const result = tryLoadDatabaseConfig(invalidEnv);
      expect(result).toBeNull();
    });
  });
});
