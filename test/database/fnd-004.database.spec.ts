import { describe, it, expect, afterAll } from 'vitest';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isDatabaseReachable,
  requireTestDatabase,
  withTestRollback,
  acquireIndependentConnections,
  closeSharedTestDatabase,
} from './db-test-harness.js';
import { MigrationRunner } from '../../src/modules/platform/database/migrator/migration-runner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('FND-004: Real PostgreSQL Test and Migration Harness', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  it('detects PostgreSQL reachability and strictly enforces non-mocking invariant (§ 13)', async () => {
    const reachable = await isDatabaseReachable();

    if (!reachable) {
      // In the absence of a live PG instance, requireTestDatabase must fail with explicit diagnostic
      // and NEVER fabricate passes or fall back to SQLite or mocked locks.
      await expect(requireTestDatabase()).rejects.toThrow(
        /Real PostgreSQL database connection is unavailable\. Database integration tests are strictly blocked per criteria § 13/,
      );
    } else {
      const db = await requireTestDatabase();
      const health = await db.checkHealth();
      expect(health.status).toBe('ok');
    }
  });

  describe('When real PostgreSQL instance is available', () => {
    it('executes migration runner with advisory lock and registers schema migrations', async (ctx) => {
        const reachable = await isDatabaseReachable();
        if (!reachable) {
          ctx.skip();
          return; // Handled by blocking diagnostic above
        }

        const db = await requireTestDatabase();
        const runner = new MigrationRunner(db);
        const migrationsDir = resolve(
          __dirname,
          '../../src/modules/platform/database/migrator/migrations',
        );

        const result = await runner.runMigrations(migrationsDir);
        expect(result.totalApplied).toBeGreaterThanOrEqual(1);

        // Verify __schema_migrations record
        const res = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0001'],
        );
        expect(res.rows.length).toBe(1);
        expect(res.rows[0].name).toBe('0001_initial_bootstrap.sql');
      });

    it('guarantees clean transactional rollback between test executions', async (ctx) => {
          const reachable = await isDatabaseReachable();
          if (!reachable) {
            ctx.skip();
            return;
          }

          const db = await requireTestDatabase();
          const testLabel = `rollback-test-${Date.now()}`;

          // Insert within rolled-back transaction
          await withTestRollback(db, async (client) => {
            await client.query(
              'INSERT INTO __harness_smoke_check (label) VALUES ($1);',
              [testLabel],
            );
            const inTx = await client.query(
              'SELECT count(*) FROM __harness_smoke_check WHERE label = $1;',
              [testLabel],
            );
            expect(Number(inTx.rows[0].count)).toBe(1);
          });

          // Verify zero residual state outside the transaction
          const outsideTx = await db.query(
            'SELECT count(*) FROM __harness_smoke_check WHERE label = $1;',
            [testLabel],
          );
          expect(Number(outsideTx.rows[0].count)).toBe(0);
        });

    it('demonstrates multi-connection concurrency and row locking with >=2 independent clients (§ 11)', async (ctx) => {
            const reachable = await isDatabaseReachable();
            if (!reachable) {
              ctx.skip();
              return;
            }

            const db = await requireTestDatabase();
            const [clientA, clientB] = await acquireIndependentConnections(db, 2);

            const raceLabel = `race-${Date.now()}`;
            let rowId: string;

            try {
              // Setup initial row
              const setup = await db.query<{ id: string }>(
                'INSERT INTO __harness_smoke_check (label) VALUES ($1) RETURNING id;',
                [raceLabel],
              );
              rowId = setup.rows[0].id;

              // Client A acquires row lock with FOR UPDATE
              await clientA.query('BEGIN;');
              await clientA.query(
                'SELECT * FROM __harness_smoke_check WHERE id = $1 FOR UPDATE;',
                [rowId],
              );

              // Client B sets a tight lock_timeout (200ms) and attempts to acquire the same row
              await clientB.query('BEGIN;');
              await clientB.query('SET LOCAL lock_timeout = 200;');

              // Client B must fail with lock_not_available (55P03) because Client A holds the row lock
              let clientBLockedOut = false;
              try {
                await clientB.query(
                  'SELECT * FROM __harness_smoke_check WHERE id = $1 FOR UPDATE;',
                  [rowId],
                );
              } catch (err: unknown) {
                const pgError = err as { code?: string };
                if (pgError.code === '55P03') {
                  clientBLockedOut = true;
                }
              }

              expect(clientBLockedOut).toBe(true);

              // Client A commits, releasing the lock
              await clientA.query('COMMIT;');

              // Client B can now safely acquire the lock in a new transaction
              await clientB.query('ROLLBACK;');
              await clientB.query('BEGIN;');
              const acquired = await clientB.query(
                'SELECT id FROM __harness_smoke_check WHERE id = $1 FOR UPDATE;',
                [rowId],
              );
              expect(acquired.rows.length).toBe(1);
              await clientB.query('COMMIT;');
            } finally {
              clientA.release();
              clientB.release();
              if (rowId!) {
                await db.query(
                  'DELETE FROM __harness_smoke_check WHERE id = $1;',
                  [rowId],
                );
              }
            }
          });
        });
      });
