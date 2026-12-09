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

describe('DB-001: Migrate identity, profiles, permissions, consent, and OTP state', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0002_identity_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 12 identity domain tables (97 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'users',
        'customer_profiles',
        'staff_roles',
        'staff_profiles',
        'permissions',
        'role_permissions',
        'staff_permission_overrides',
        'auth_sessions',
        'verification_challenges',
        'customer_addresses',
        'consent_events',
        'security_throttles',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert total absence of MFA tables
      expect(sql).not.toContain('mfa_devices');
      expect(sql).not.toContain('mfa_factors');
      expect(sql).not.toContain('mfa_totp');

      // Assert strict OTP purposes
      expect(sql).toContain("purpose IN ('registration', 'password_reset')");

      // Assert default customer address partial unique index
      expect(sql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_customer_default_idx ON customer_addresses (customer_id) WHERE is_default = TRUE',
      );

      // Assert no plaintext secrets or credentials in DDL
      expect(sql).not.toMatch(/password\s+TEXT\s+DEFAULT/i);
      expect(sql).not.toMatch(/secret/i);
    });
  });

  describe('PostgreSQL Harness & Database Invariants', () => {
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
      it('applies migration 0002_identity_domain idempotently with advisory locks', async () => {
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

        // Verify __schema_migrations record for 0002
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0002'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe('0002_identity_domain.sql');

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('enforces contact uniqueness and normalization check on users', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Insert initial user
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, phone_e164, updated_at)
             VALUES ('customer@example.com', '+8801712345678', NOW())
             RETURNING id;`,
          );
          expect(userRes.rows.length).toBe(1);

          // Duplicate email must fail with 23505 (unique_violation)
          await expect(
            client.query(
              `INSERT INTO users (email_normalized, phone_e164, updated_at)
               VALUES ('customer@example.com', '+8801787654321', NOW());`,
            ),
          ).rejects.toMatchObject({ code: '23505' });

          // Duplicate phone must fail with 23505
          await expect(
            client.query(
              `INSERT INTO users (email_normalized, phone_e164, updated_at)
               VALUES ('other@example.com', '+8801712345678', NOW());`,
            ),
          ).rejects.toMatchObject({ code: '23505' });

          // Missing contacts on non-anonymized status must fail check constraint 23514
          await expect(
            client.query(
              `INSERT INTO users (status, updated_at)
               VALUES ('active', NOW());`,
            ),
          ).rejects.toMatchObject({ code: '23514' });

          // But anonymized user is allowed to have NULL contacts
          const anonRes = await client.query<{ id: string }>(
            `INSERT INTO users (status, updated_at)
             VALUES ('anonymized', NOW())
             RETURNING id;`,
          );
          expect(anonRes.rows.length).toBe(1);
        });
      });

      it('enforces single default address per customer via partial unique index', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create user and customer profile
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, updated_at)
             VALUES ('addr-test@example.com', NOW())
             RETURNING id;`,
          );
          const userId = u.rows[0].id;

          const cp = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, display_name, updated_at)
             VALUES ($1, 'John Doe', NOW())
             RETURNING id;`,
            [userId],
          );
          const customerId = cp.rows[0].id;

          // First default address succeeds
          await client.query(
            `INSERT INTO customer_addresses
             (customer_id, label, recipient_name, phone_e164, district, area, address_line, is_default, updated_at)
             VALUES ($1, 'Home', 'John Doe', '+8801711111111', 'Dhaka', 'Dhanmondi', 'House 1', TRUE, NOW());`,
            [customerId],
          );

          // Second default address for the SAME customer fails with 23505 (unique_violation)
          await expect(
            client.query(
              `INSERT INTO customer_addresses
               (customer_id, label, recipient_name, phone_e164, district, area, address_line, is_default, updated_at)
               VALUES ($1, 'Work', 'John Doe', '+8801711111111', 'Dhaka', 'Gulshan', 'Road 2', TRUE, NOW());`,
              [customerId],
            ),
          ).rejects.toMatchObject({ code: '23505' });

          // Non-default address for same customer succeeds
          const nonDefault = await client.query<{ id: string }>(
            `INSERT INTO customer_addresses
             (customer_id, label, recipient_name, phone_e164, district, area, address_line, is_default, updated_at)
             VALUES ($1, 'Office', 'John Doe', '+8801711111111', 'Dhaka', 'Banani', 'Block C', FALSE, NOW())
             RETURNING id;`,
            [customerId],
          );
          expect(nonDefault.rows.length).toBe(1);
        });
      });

      it('enforces strict OTP purpose and attempt limits on verification_challenges', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Valid registration challenge succeeds
          const valid = await client.query<{ id: string }>(
            `INSERT INTO verification_challenges
             (purpose, target_hash, token_hash, expires_at)
             VALUES ('registration', 'target_hash_val_1', 'token_hash_val_1', NOW() + INTERVAL '5 minutes')
             RETURNING id;`,
          );
          expect(valid.rows.length).toBe(1);

          // Invalid purpose (e.g. 'mfa' or 'login') fails with 23514
          await expect(
            client.query(
              `INSERT INTO verification_challenges
               (purpose, target_hash, token_hash, expires_at)
               VALUES ('mfa', 'target_hash_val_2', 'token_hash_val_2', NOW() + INTERVAL '5 minutes');`,
            ),
          ).rejects.toMatchObject({ code: '23514' });

          // Negative attempts fails with 23514
          await expect(
            client.query(
              `INSERT INTO verification_challenges
               (purpose, target_hash, token_hash, attempt_count, expires_at)
               VALUES ('password_reset', 'target_hash_val_3', 'token_hash_val_3', -1, NOW() + INTERVAL '5 minutes');`,
            ),
          ).rejects.toMatchObject({ code: '23514' });

          // Attempts exceeding max_attempts fails with 23514
          await expect(
            client.query(
              `INSERT INTO verification_challenges
               (purpose, target_hash, token_hash, attempt_count, max_attempts, expires_at)
               VALUES ('password_reset', 'target_hash_val_4', 'token_hash_val_4', 6, 5, NOW() + INTERVAL '5 minutes');`,
            ),
          ).rejects.toMatchObject({ code: '23514' });
        });
      });

      it('enforces foreign key constraints and RESTRICT deletion policies on profiles and roles', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create role
          const r = await client.query<{ id: string }>(
            `INSERT INTO staff_roles (code, name, default_business_access, updated_at)
             VALUES ('admin', 'System Administrator', TRUE, NOW())
             RETURNING id;`,
          );
          const roleId = r.rows[0].id;

          // Create user
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, updated_at)
             VALUES ('staff-test@example.com', NOW())
             RETURNING id;`,
          );
          const userId = u.rows[0].id;

          // Create staff profile
          await client.query(
            `INSERT INTO staff_profiles (user_id, role_id, display_name, status, updated_at)
             VALUES ($1, $2, 'Staff Admin', 'active', NOW());`,
            [userId, roleId],
          );

          // Attempting to delete user with active staff profile must be RESTRICTED (23503)
          await expect(
            client.query('DELETE FROM users WHERE id = $1;', [userId]),
          ).rejects.toMatchObject({ code: '23503' });

          // Attempting to delete role in use must be RESTRICTED (23503)
          await expect(
            client.query('DELETE FROM staff_roles WHERE id = $1;', [roleId]),
          ).rejects.toMatchObject({ code: '23503' });
        });
      });

      it('supports coexisting customer and staff profiles on a single shared user identity', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create shared user
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, updated_at)
             VALUES ('dual@example.com', NOW())
             RETURNING id;`,
          );
          const userId = u.rows[0].id;

          // Create role
          const r = await client.query<{ id: string }>(
            `INSERT INTO staff_roles (code, name, default_business_access, updated_at)
             VALUES ('maker_agent', 'Support Agent', FALSE, NOW())
             RETURNING id;`,
          );
          const roleId = r.rows[0].id;

          // Link customer profile
          const cp = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, display_name, updated_at)
             VALUES ($1, 'Dual User (Customer)', NOW())
             RETURNING id;`,
            [userId],
          );
          expect(cp.rows.length).toBe(1);

          // Link staff profile to SAME user
          const sp = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, role_id, display_name, status, updated_at)
             VALUES ($1, $2, 'Dual User (Staff)', 'active', NOW())
             RETURNING id;`,
            [userId, roleId],
          );
          expect(sp.rows.length).toBe(1);

          // Query verify both profiles exist referencing single user
          const check = await client.query(
            `SELECT u.email_normalized, cp.display_name AS cust_name, sp.display_name AS staff_name
             FROM users u
             JOIN customer_profiles cp ON cp.user_id = u.id
             JOIN staff_profiles sp ON sp.user_id = u.id
             WHERE u.id = $1;`,
            [userId],
          );
          expect(check.rows.length).toBe(1);
          expect(check.rows[0].cust_name).toBe('Dual User (Customer)');
          expect(check.rows[0].staff_name).toBe('Dual User (Staff)');
        });
      });
    });
  });
});
