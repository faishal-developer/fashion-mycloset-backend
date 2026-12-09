import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { DatabaseService } from '../dist/modules/platform/database/database.service.js';
import { loadDatabaseConfig } from '../dist/modules/platform/database/database.config.js';
import { MigrationRunner } from '../dist/modules/platform/database/migrator/migration-runner.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function run() {
  console.log('--- Running PostgreSQL Database Migrations ---');
  const config = loadDatabaseConfig(process.env);
  const dbService = new DatabaseService(config);

  const migrationsDir = path.resolve(__dirname, '../src/modules/platform/database/migrator/migrations');
  console.log('Migrations directory:', migrationsDir);

  const runner = new MigrationRunner(dbService);
  const result = await runner.runMigrations(migrationsDir);

  console.log('\nMigration run completed successfully!');
  console.log('Newly applied versions:', result.applied);
  console.log('Total applied migrations:', result.totalApplied);

  await dbService.onApplicationShutdown();
}

run().catch((err) => {
  console.error('\nMigration failed with error:', err);
  process.exit(1);
});

