import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { DatabaseService } from '../database.service.js';

export interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly totalApplied: number;
}

const ADVISORY_LOCK_ID = 987654321;

export class MigrationRunner {
  private readonly logger = new Logger(MigrationRunner.name);

  constructor(private readonly databaseService: DatabaseService) {}

  /**
   * Scans and parses SQL migration files from a directory.
   */
  loadMigrationFiles(migrationsDir: string): MigrationFile[] {
    const files = readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    return files.map((fileName) => {
      const fullPath = join(migrationsDir, fileName);
      const sql = readFileSync(fullPath, 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const version = fileName.split('_')[0] ?? fileName;

      return {
        version,
        name: fileName,
        sql,
        checksum,
      };
    });
  }

  /**
   * Runs pending migrations sequentially within an advisory lock.
   */
  async runMigrations(migrationsDir: string): Promise<MigrationResult> {
    const client = await this.databaseService.getClient();

    try {
      // 1. Acquire advisory lock
      await client.query('SELECT pg_advisory_lock($1);', [ADVISORY_LOCK_ID]);
      this.logger.log('Acquired migration advisory lock.');

      // 2. Ensure __schema_migrations exists
      await client.query(`
        CREATE TABLE IF NOT EXISTS __schema_migrations (
          id SERIAL PRIMARY KEY,
          version VARCHAR(255) NOT NULL UNIQUE,
          name VARCHAR(255) NOT NULL,
          checksum VARCHAR(64) NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);

      // 3. Query already applied migrations
      const existingRes = await client.query<{
        version: string;
        name: string;
        checksum: string;
      }>(
        'SELECT version, name, checksum FROM __schema_migrations ORDER BY id ASC;',
      );

      const existingMap = new Map<string, { name: string; checksum: string }>();
      for (const row of existingRes.rows) {
        existingMap.set(row.version, {
          name: row.name,
          checksum: row.checksum,
        });
      }

      // 4. Load files
      const migrationFiles = this.loadMigrationFiles(migrationsDir);
      const appliedVersions: string[] = [];

      // 5. Verify integrity of existing migrations
      for (const file of migrationFiles) {
        const existing = existingMap.get(file.version);
        if (existing) {
          if (existing.checksum !== file.checksum) {
            throw new Error(
              `Migration integrity error: checksum mismatch for version ${file.version} (${file.name}). ` +
                `Recorded: ${existing.checksum}, Local: ${file.checksum}. Do not alter applied migrations.`,
            );
          }
        }
      }

      // 6. Apply pending migrations
      for (const file of migrationFiles) {
        if (!existingMap.has(file.version)) {
          this.logger.log(
            `Applying migration: ${file.name} (v${file.version})...`,
          );

          await client.query('BEGIN;');
          try {
            await client.query(file.sql);
            await client.query(
              'INSERT INTO __schema_migrations (version, name, checksum) VALUES ($1, $2, $3);',
              [file.version, file.name, file.checksum],
            );
            await client.query('COMMIT;');
            appliedVersions.push(file.version);
          } catch (err) {
            await client.query('ROLLBACK;');
            this.logger.error(`Migration ${file.name} failed:`, err);
            throw err;
          }
        }
      }

      this.logger.log(
        `Migrations complete. ${appliedVersions.length} new migration(s) applied.`,
      );
      return {
        applied: appliedVersions,
        totalApplied: existingMap.size + appliedVersions.length,
      };
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1);', [
          ADVISORY_LOCK_ID,
        ]);
        this.logger.log('Released migration advisory lock.');
      } catch {
        // Ignore unlock error on disconnect
      }
      client.release();
    }
  }
}
