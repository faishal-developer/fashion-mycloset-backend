import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('FND-VER-006: Production Database Fail-Closed Invariant', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('strictly throws at bootstrap when DATABASE_URL is missing in production', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.DATABASE_URL;

    expect(() => new DatabaseService()).toThrow(
      /CRITICAL: Production startup failed\. Real PostgreSQL database connection \(DATABASE_URL\) is mandatory/,
    );
  });

  it('allows unconfigured database instantiation in test mode for mock/isolated unit testing', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.DATABASE_URL;
    delete process.env.TEST_DATABASE_URL;

    const db = new DatabaseService();
    expect(db.isConfigured()).toBe(false);
  });
});

