import type pg from 'pg';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { loadDatabaseConfig } from '../../src/modules/platform/database/database.config.js';

let sharedTestService: DatabaseService | null = null;

export async function isDatabaseReachable(): Promise<boolean> {
  try {
    const config = loadDatabaseConfig({
      NODE_ENV: 'test',
      ...process.env,
    });
    const testService = new DatabaseService(config);
    const health = await testService.checkHealth();
    await testService.onApplicationShutdown();
    return health.status === 'ok';
  } catch {
    return false;
  }
}

/**
 * Returns a live DatabaseService connected to the test database.
 * Throws a clear blocking error if database is unavailable.
 * Strictly adheres to FND-004 § 13:
 * "Docker unavailable -> installed/isolated PG or approved external test DB; absence blocks database tests, never fabricated passes."
 */
export async function requireTestDatabase(): Promise<DatabaseService> {
  if (!sharedTestService) {
    try {
      const config = loadDatabaseConfig({
        NODE_ENV: 'test',
        ...process.env,
      });
      sharedTestService = new DatabaseService(config);
    } catch {
      throw new Error(
        'FND-004 Acceptance Requirement: Real PostgreSQL database connection is unavailable. ' +
          'Database integration tests are strictly blocked per criteria § 13 (mocked locks/SQLite passes are forbidden). ' +
          'To run real PostgreSQL tests, start PostgreSQL (PG 16 family) and set TEST_DATABASE_URL.',
      );
    }
  }

  const health = await sharedTestService.checkHealth();
  if (health.status !== 'ok') {
    throw new Error(
      'FND-004 Acceptance Requirement: Real PostgreSQL database connection is unavailable. ' +
        'Database integration tests are strictly blocked per criteria § 13 (mocked locks/SQLite passes are forbidden). ' +
        'To run real PostgreSQL tests, start PostgreSQL (PG 16 family) and set TEST_DATABASE_URL.',
    );
  }

  return sharedTestService;
}

/**
 * Runs a test block inside a dedicated transaction that is always rolled back.
 * Guarantees zero residual state between individual test executions.
 */
export async function withTestRollback(
  db: DatabaseService,
  testFn: (client: pg.PoolClient) => Promise<void>,
): Promise<void> {
  const client = await db.getClient();
  try {
    await client.query('BEGIN;');
    await testFn(client);
  } finally {
    try {
      await client.query('ROLLBACK;');
    } catch {
      // Ignore rollback failure if severed
    }
    client.release();
  }
}

/**
 * Acquires multiple distinct physical clients from the pool to test multi-connection
 * locking and concurrency barriers (ADR-003, FND-004 § 11).
 */
export async function acquireIndependentConnections(
  db: DatabaseService,
  count = 2,
): Promise<pg.PoolClient[]> {
  const clients: pg.PoolClient[] = [];
  try {
    for (let i = 0; i < count; i++) {
      clients.push(await db.getClient());
    }
    return clients;
  } catch (err) {
    // Release any already acquired clients if acquisition fails
    for (const client of clients) {
      client.release();
    }
    throw err;
  }
}

export async function closeSharedTestDatabase(): Promise<void> {
  if (sharedTestService) {
    await sharedTestService.onApplicationShutdown();
    sharedTestService = null;
  }
}
