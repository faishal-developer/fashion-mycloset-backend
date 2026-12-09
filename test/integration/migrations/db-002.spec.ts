import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isDatabaseReachable,
  requireTestDatabase,
  withTestRollback,
  closeSharedTestDatabase,
} from '../../database/db-test-harness.js';
import { MigrationRunner } from '../../../src/modules/platform/database/migrator/migration-runner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../../..');

describe('DB-002: Migrate operations source records and explicit forward references', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0003_operations_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 12 operations domain tables (167 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'scheduled_jobs',
        'job_runs',
        'job_attempts',
        'worker_leases',
        'outbox_events',
        'audit_events',
        'error_groups',
        'retention_policies',
        'retention_manifests',
        'retention_evidence',
        'report_exports',
        'backup_runs',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert backup encryption constraint
      expect(sql).toContain('CHECK (encrypted = TRUE)');

      // Assert lease and fencing checks
      expect(sql).toContain('CHECK (slot_number > 0 AND fencing_token >= 0)');

      // Assert execution config snapshot checks
      expect(sql).toContain(
        "execution_config_snapshot ?& ARRAY['schema_version', 'config_revision', 'job_key', 'handler_key', 'cron_expression', 'timezone', 'priority', 'concurrency_group', 'timeout_seconds', 'max_attempts', 'batch_size', 'catchup_policy', 'parameters', 'retry_policy', 'run_window']",
      );

      // Assert no raw request logs table
      expect(sql).not.toContain('request_logs');
      expect(sql).not.toContain('raw_http_logs');
    });
  });

  describe('PostgreSQL Harness & Operations Invariants', () => {
    it('detects PostgreSQL reachability and strictly enforces non-mocking invariant (§ 13)', async () => {
      const reachable = await isDatabaseReachable();

      if (!reachable) {
        await expect(requireTestDatabase()).rejects.toThrow(
          /Real PostgreSQL database connection is unavailable\. Database integration tests are strictly blocked per criteria § 13/,
        );
      } else {
        const db = await requireTestDatabase();
        const health = await db.checkHealth();
        expect(health.status).toBe('ok');
      }
    });

    describe('When live PostgreSQL instance is available', () => {
      beforeEach(async (ctx) => {
        const reachable = await isDatabaseReachable();
        if (!reachable) {
          ctx.skip();
        }
      });
      it('applies migration 0003_operations_domain idempotently with advisory locks', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const runner = new MigrationRunner(db);
        const migrationsDir = resolve(
          backendRoot,
          'src/modules/platform/database/migrator/migrations',
        );

        const result = await runner.runMigrations(migrationsDir);
        expect(result.totalApplied).toBeGreaterThanOrEqual(1);

        // Verify __schema_migrations record for 0003
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0003'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe('0003_operations_domain.sql');

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('enforces worker lease slot uniqueness and non-negative fencing tokens', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Insert initial lease
          await client.query(
            `INSERT INTO worker_leases (group_key, slot_number, owner_key, fencing_token, updated_at)
             VALUES ('heavy_dispatcher', 1, 'worker-pod-1', 100, NOW());`,
          );

          // Duplicate slot in same group fails with 23505 (unique_violation)
          await expect(
            client.query(
              `INSERT INTO worker_leases (group_key, slot_number, owner_key, fencing_token, updated_at)
               VALUES ('heavy_dispatcher', 1, 'worker-pod-2', 101, NOW());`,
            ),
          ).rejects.toMatchObject({ code: '23505' });

          // Non-positive slot fails check constraint 23514
          await expect(
            client.query(
              `INSERT INTO worker_leases (group_key, slot_number, owner_key, fencing_token, updated_at)
               VALUES ('heavy_dispatcher', 0, 'worker-pod-3', 102, NOW());`,
            ),
          ).rejects.toMatchObject({ code: '23514' });

          // Negative fencing token fails check constraint 23514
          await expect(
            client.query(
              `INSERT INTO worker_leases (group_key, slot_number, owner_key, fencing_token, updated_at)
               VALUES ('heavy_dispatcher', 2, 'worker-pod-4', -1, NOW());`,
            ),
          ).rejects.toMatchObject({ code: '23514' });
        });
      });

      it('enforces scheduled job limits and job run config snapshot integrity', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Setup staff profile
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, updated_at)
             VALUES ('admin-ops@example.com', NOW()) RETURNING id;`,
          );
          const userId = userRes.rows[0].id;

          const roleRes = await client.query<{ id: string }>(
            `INSERT INTO staff_roles (code, name, default_business_access, updated_at)
             VALUES ('super_admin', 'Super Admin', TRUE, NOW()) RETURNING id;`,
          );
          const roleId = roleRes.rows[0].id;

          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, role_id, display_name, status, updated_at)
             VALUES ($1, $2, 'Root Admin', 'active', NOW()) RETURNING id;`,
            [userId, roleId],
          );
          const staffId = staffRes.rows[0].id;

          // Valid scheduled job insertion
          const jobRes = await client.query<{ id: string }>(
            `INSERT INTO scheduled_jobs (
               job_key, handler_key, cron_expression, enabled, config_revision,
               priority, concurrency_group, timeout_seconds, max_attempts, batch_size,
               catchup_policy, parameters, updated_by_staff_id, updated_at
             ) VALUES (
               'cod_review_daily', 'cod_review', '0 3 * * *', TRUE, 1,
               10, 'maintenance', 300, 3, 200,
               'latest', '{}'::jsonb, $1, NOW()
             ) RETURNING id;`,
            [staffId],
          );
          const jobId = jobRes.rows[0].id;

          // Invalid batch size (> 5000) fails 23514
          await expect(
            client.query(
              `INSERT INTO scheduled_jobs (
                 job_key, handler_key, cron_expression, enabled, config_revision,
                 priority, concurrency_group, timeout_seconds, max_attempts, batch_size,
                 catchup_policy, parameters, updated_by_staff_id, updated_at
               ) VALUES (
                 'invalid_job', 'test', '0 3 * * *', TRUE, 1,
                 10, 'maintenance', 300, 3, 5001,
                 'latest', '{}'::jsonb, $1, NOW()
               );`,
              [staffId],
            ),
          ).rejects.toMatchObject({ code: '23514' });

          // Valid job run with complete execution config snapshot
          const validSnapshot = {
            schema_version: '1',
            config_revision: '1',
            job_key: 'cod_review_daily',
            handler_key: 'cod_review',
            cron_expression: '0 3 * * *',
            timezone: 'Asia/Dhaka',
            priority: 10,
            concurrency_group: 'maintenance',
            timeout_seconds: 300,
            max_attempts: 3,
            batch_size: 200,
            catchup_policy: 'latest',
            parameters: {},
            retry_policy: {},
            run_window: {},
          };

          const runRes = await client.query<{ id: string }>(
            `INSERT INTO job_runs (
               scheduled_job_id, occurrence_key, config_revision, execution_config_snapshot,
               trigger_type, scheduled_for, status, attempt_count, fencing_token,
               checkpoint, processed_count, skipped_count, correlation_id
             ) VALUES (
               $1, '2026-10-22T03:00:00Z', 1, $2,
               'schedule', NOW(), 'queued', 0, 1,
               '{}'::jsonb, 0, 0, 'corr-test-123'
             ) RETURNING id;`,
            [jobId, JSON.stringify(validSnapshot)],
          );
          expect(runRes.rows.length).toBe(1);

          // Duplicate occurrence key for same job fails with 23505
          await expect(
            client.query(
              `INSERT INTO job_runs (
                 scheduled_job_id, occurrence_key, config_revision, execution_config_snapshot,
                 trigger_type, scheduled_for, status, attempt_count, fencing_token,
                 checkpoint, processed_count, skipped_count, correlation_id
               ) VALUES (
                 $1, '2026-10-22T03:00:00Z', 1, $2,
                 'schedule', NOW(), 'queued', 0, 1,
                 '{}'::jsonb, 0, 0, 'corr-test-456'
               );`,
              [jobId, JSON.stringify(validSnapshot)],
            ),
          ).rejects.toMatchObject({ code: '23505' });

          // Incomplete config snapshot (missing run_window) fails check constraint 23514
          const incompleteSnapshot = { ...validSnapshot };
          delete (incompleteSnapshot as Record<string, unknown>).run_window;

          await expect(
            client.query(
              `INSERT INTO job_runs (
                 scheduled_job_id, occurrence_key, config_revision, execution_config_snapshot,
                 trigger_type, scheduled_for, status, attempt_count, fencing_token,
                 checkpoint, processed_count, skipped_count, correlation_id
               ) VALUES (
                 $1, '2026-10-22T04:00:00Z', 1, $2,
                 'schedule', NOW(), 'queued', 0, 1,
                 '{}'::jsonb, 0, 0, 'corr-test-789'
               );`,
              [jobId, JSON.stringify(incompleteSnapshot)],
            ),
          ).rejects.toMatchObject({ code: '23514' });
        });
      });

      it('enforces backup encryption check and prevents unencrypted backup entries', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Valid encrypted backup succeeds
          const valid = await client.query<{ id: string }>(
            `INSERT INTO backup_runs (
               backup_key, storage_uri, status, snapshot_at, encrypted, expires_at, media_manifest
             ) VALUES (
               'backup-2026-10-22', 's3://secure-backup/20261022.enc', 'verified', NOW(), TRUE, NOW() + INTERVAL '30 days', '{}'::jsonb
             ) RETURNING id;`,
          );
          expect(valid.rows.length).toBe(1);

          // Unencrypted backup (encrypted = FALSE) fails check constraint 23514
          await expect(
            client.query(
              `INSERT INTO backup_runs (
                 backup_key, storage_uri, status, snapshot_at, encrypted, expires_at, media_manifest
               ) VALUES (
                 'backup-unencrypted', 's3://insecure/raw.dump', 'uploaded', NOW(), FALSE, NOW() + INTERVAL '30 days', '{}'::jsonb
               );`,
            ),
          ).rejects.toMatchObject({ code: '23514' });
        });
      });

      it('enforces audit actor SET NULL deletion policy preserving audit history', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create user
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, updated_at)
             VALUES ('audit-actor@example.com', NOW()) RETURNING id;`,
          );
          const userId = u.rows[0].id;

          // Create audit event with actor
          const a = await client.query<{ id: string }>(
            `INSERT INTO audit_events (
               actor_user_id, actor_snapshot, action, resource_type, resource_identity,
               correlation_id, occurred_at
             ) VALUES (
               $1, '{"role": "staff"}'::jsonb, 'order.confirm', 'order', 'ord-uuid-1',
               'corr-123', NOW()
             ) RETURNING id;`,
            [userId],
          );
          const auditId = a.rows[0].id;

          // Deleting user must succeed because of ON DELETE SET NULL
          await client.query('DELETE FROM users WHERE id = $1;', [userId]);

          // Audit record must survive with actor_user_id = NULL
          const auditCheck = await client.query<{
            actor_user_id: string | null;
          }>('SELECT actor_user_id FROM audit_events WHERE id = $1;', [
            auditId,
          ]);
          expect(auditCheck.rows.length).toBe(1);
          expect(auditCheck.rows[0].actor_user_id).toBeNull();
        });
      });
    });
  });
});
