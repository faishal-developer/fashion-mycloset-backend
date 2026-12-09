import { describe, it, expect } from 'vitest';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MigrationRunner } from './migration-runner.js';
import type { DatabaseService } from '../database.service.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('MigrationRunner (FND-004)', () => {
  it('loads and hashes migration files from directory in version order', () => {
    const dummyDbService = {} as unknown as DatabaseService;
    const runner = new MigrationRunner(dummyDbService);
    const migrationsDir = resolve(__dirname, 'migrations');

    const files = runner.loadMigrationFiles(migrationsDir);
    expect(files.length).toBeGreaterThanOrEqual(1);

    const first = files[0];
    expect(first.version).toBe('0001');
    expect(first.name).toBe('0001_initial_bootstrap.sql');
    expect(first.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(first.sql).toContain('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
  });

  it('computes identical checksum for unchanged migration SQL', () => {
    const dummyDbService = {} as unknown as DatabaseService;
    const runner = new MigrationRunner(dummyDbService);
    const migrationsDir = resolve(__dirname, 'migrations');

    const files1 = runner.loadMigrationFiles(migrationsDir);
    const files2 = runner.loadMigrationFiles(migrationsDir);

    expect(files1[0].checksum).toBe(files2[0].checksum);
  });
});
