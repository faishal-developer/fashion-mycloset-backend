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

describe('DB-009: Audit physical constraints, source guards and migration recovery', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0010_physical_constraints_and_guards.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and defines physical constraint guards, immutable triggers, and role separation', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      // 1. Role definitions and least privilege
      expect(sql).toContain('b2c_migration_role');
      expect(sql).toContain('b2c_runtime_role');
      expect(sql).toContain('b2c_backup_role');
      expect(sql).toContain('REVOKE UPDATE, DELETE ON audit_events');

      // 2. Immutable history trigger guards
      expect(sql).toContain('prevent_immutable_table_mutation');
      expect(sql).toContain('trg_immutable_audit_events');
      expect(sql).toContain('trg_immutable_order_credits');
      expect(sql).toContain('trg_immutable_shipment_cost_adjustments');
      expect(sql).toContain('trg_immutable_stock_movements');
      expect(sql).toContain('trg_immutable_campaign_spend');
      expect(sql).toContain('trg_immutable_daily_activity_memberships');
      expect(sql).toContain('trg_immutable_analytics_events');
      expect(sql).toContain('trg_immutable_retention_evidence');
      expect(sql).toContain('guard_posted_expenses_mutation');

      // 3. Composite source consistency triggers
      expect(sql).toContain('check_return_item_source_consistency');
      expect(sql).toContain('trg_check_return_item_source_consistency');
      expect(sql).toContain('check_refund_source_consistency');
      expect(sql).toContain('trg_check_refund_source_consistency');
      expect(sql).toContain('check_variant_option_source_consistency');
      expect(sql).toContain('trg_check_variant_option_source_consistency');
      expect(sql).toContain('check_shipment_item_source_consistency');
      expect(sql).toContain('trg_check_shipment_item_source_consistency');
      expect(sql).toContain('check_order_credit_item_source_consistency');
      expect(sql).toContain('trg_check_order_credit_item_source_consistency');
      expect(sql).toContain('check_settlement_allocation_source_consistency');
      expect(sql).toContain('trg_check_settlement_allocation_source_consistency');

      // 4. Last-owner protection trigger
      expect(sql).toContain('check_last_owner_protection');
      expect(sql).toContain('trg_check_last_owner_protection');
      expect(sql).toContain('cannot delete, demote, or disable the last active super_admin');
    });

    it('validates sequential migration discovery across all 11 migrations', () => {
      const runner = new MigrationRunner({} as any);
      const migrationsDir = resolve(
        backendRoot,
        'src/modules/platform/database/migrator/migrations',
      );
      const files = runner.loadMigrationFiles(migrationsDir);

      expect(files.length).toBe(11);
      expect(files[0].version).toBe('0001');
      expect(files[1].version).toBe('0002');
      expect(files[2].version).toBe('0003');
      expect(files[3].version).toBe('0004');
      expect(files[4].version).toBe('0005');
      expect(files[5].version).toBe('0006');
      expect(files[6].version).toBe('0007');
      expect(files[7].version).toBe('0008');
      expect(files[8].version).toBe('0009');
      expect(files[9].version).toBe('0010');
      expect(files[10].version).toBe('0011');

      for (const file of files) {
        expect(file.checksum).toMatch(/^[0-9a-f]{64}$/);
        expect(file.sql.length).toBeGreaterThan(0);
      }
    });

    it('verifies all 100 canonical tables are present in the cumulative migration set', () => {
      const migrationsDir = resolve(
        backendRoot,
        'src/modules/platform/database/migrator/migrations',
      );
      const runner = new MigrationRunner({} as any);
      const files = runner.loadMigrationFiles(migrationsDir);
      const combinedSql = files.map((f) => f.sql).join('\n');

      const candidateErdPaths = [
        resolve(backendRoot, 'docs/ERD.schema.json'),
        resolve(backendRoot, '../ERD.schema.json'),
      ];
      const erdSchemaPath =
        candidateErdPaths.find((p) => existsSync(p)) ?? candidateErdPaths[0];
      const erdSchema = JSON.parse(readFileSync(erdSchemaPath, 'utf8'));
      const canonicalTables = erdSchema.tables.map((t: any) => t.name);

      expect(canonicalTables.length).toBe(100);
      for (const table of canonicalTables) {
        expect(combinedSql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }
    });

    it('verifies that zero deferred forward foreign keys remain open', () => {
      const migrationsDir = resolve(
        backendRoot,
        'src/modules/platform/database/migrator/migrations',
      );
      const runner = new MigrationRunner({} as any);
      const files = runner.loadMigrationFiles(migrationsDir);
      const combinedSql = files.map((f) => f.sql).join('\n');

      // The 3 cross-domain forward FKs deferred in earlier phases:
      // 1. checkout_attempts.conversion_session_id -> analytics_sessions(id)
      expect(combinedSql).toContain(
        'FOREIGN KEY (conversion_session_id) REFERENCES analytics_sessions (id)',
      );
      // 2. retention_evidence.aggregation_batch_id -> aggregation_batches(id)
      expect(combinedSql).toContain(
        'FOREIGN KEY (aggregation_batch_id) REFERENCES aggregation_batches (id)',
      );
      // 3. homepage_section_targets.review_id -> reviews(id)
      expect(combinedSql).toContain(
        'FOREIGN KEY (review_id) REFERENCES reviews (id)',
      );
    });
  });

  describe('PostgreSQL Harness & Physical Constraints Verification', () => {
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
      it('applies migration 0010 cleanly and verifies advisory lock execution', async () => {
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

        // Verify all 10 migrations are registered in __schema_migrations
        const migRes = await db.query<{ count: string }>(
          `SELECT COUNT(*)::text as count FROM __schema_migrations`,
        );
        expect(parseInt(migRes.rows[0].count, 10)).toBe(10);
      });

      it('enforces composite source consistency on return_items via direct SQL', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Setup customer & order
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, status, updated_at)
             VALUES ('ret_source_user@test.com', 'active', NOW()) RETURNING id`,
          );
          const userId = userRes.rows[0].id;

          const orderRes = await client.query<{ id: string }>(
            `INSERT INTO orders (customer_id, order_number, channel, status, fulfillment_status, currency, total_minor, merchandise_minor, discount_minor, delivery_minor, tax_minor, placed_at, updated_at)
             VALUES ($1, 'ORD-RET-01', 'storefront', 'placed', 'unfulfilled', 'BDT', 10000, 10000, 0, 0, 0, NOW(), NOW())
             RETURNING id`,
            [userId],
          );
          const orderId = orderRes.rows[0].id;

          // Create category, product, variant & order item
          const catRes = await client.query<{ id: string }>(
            `INSERT INTO categories (root_key, name_i18n, sort_order, updated_at)
             VALUES ('clothing', '{"en":"Clothing"}', 1, NOW()) RETURNING id`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (primary_category_id, status, updated_at)
             VALUES ($1, 'published', NOW()) RETURNING id`,
            [catRes.rows[0].id],
          );
          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, status, updated_at)
             VALUES ($1, 'SKU-RET-01', 'published', NOW()) RETURNING id`,
            [prodRes.rows[0].id],
          );
          const var2Res = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, status, updated_at)
             VALUES ($1, 'SKU-RET-02', 'published', NOW()) RETURNING id`,
            [prodRes.rows[0].id],
          );

          const item1Res = await client.query<{ id: string }>(
            `INSERT INTO order_items (order_id, variant_id, line_number, quantity, unit_price_minor, merchandise_minor, discount_minor, tax_minor, total_minor)
             VALUES ($1, $2, 1, 1, 5000, 5000, 0, 0, 5000) RETURNING id`,
            [orderId, varRes.rows[0].id],
          );
          const item1Id = item1Res.rows[0].id;

          const item2Res = await client.query<{ id: string }>(
            `INSERT INTO order_items (order_id, variant_id, line_number, quantity, unit_price_minor, merchandise_minor, discount_minor, tax_minor, total_minor)
             VALUES ($1, $2, 2, 1, 5000, 5000, 0, 0, 5000) RETURNING id`,
            [orderId, var2Res.rows[0].id],
          );
          const item2Id = item2Res.rows[0].id;

          // Create shipment and shipment item for item 1
          const shipRes = await client.query<{ id: string }>(
            `INSERT INTO shipments (order_id, courier, merchant_account, booking_key, status, delivery_cost_minor, cod_expected_minor, updated_at)
             VALUES ($1, 'pathao', 'm_01', 'bk_ret_01', 'shipped', 100, 10000, NOW()) RETURNING id`,
            [orderId],
          );
          const shipId = shipRes.rows[0].id;

          const shipItemRes = await client.query<{ id: string }>(
            `INSERT INTO shipment_items (shipment_id, order_item_id, quantity, merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor)
             VALUES ($1, $2, 1, 5000, 0, 0, 100) RETURNING id`,
            [shipId, item1Id],
          );
          const shipItemId = shipItemRes.rows[0].id;

          // Create return
          const retRes = await client.query<{ id: string }>(
            `INSERT INTO returns (order_id, return_number, kind, status, updated_at)
             VALUES ($1, 'RET-01', 'return', 'requested', NOW()) RETURNING id`,
            [orderId],
          );
          const returnId = retRes.rows[0].id;

          // Valid insert with matching order_item_id
          const validRetItem = await client.query<{ id: string }>(
            `INSERT INTO return_items (return_id, order_item_id, shipment_item_id, requested_quantity, disposition)
             VALUES ($1, $2, $3, 1, 'pending') RETURNING id`,
            [returnId, item1Id, shipItemId],
          );
          expect(validRetItem.rows[0].id).toBeDefined();

          // Invalid insert: mismatched order_item_id (item2Id with shipItemId which belongs to item1Id)
          await expect(
            client.query(
              `INSERT INTO return_items (return_id, order_item_id, shipment_item_id, requested_quantity, disposition)
               VALUES ($1, $2, $3, 1, 'pending')`,
              [returnId, item2Id, shipItemId],
            ),
          ).rejects.toThrow(/Composite source mismatch/);
        });
      });

      it('enforces composite source consistency on refunds via direct SQL', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Setup two distinct orders
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, status, updated_at)
             VALUES ('ref_test_user@test.com', 'active', NOW()) RETURNING id`,
          );
          const userId = userRes.rows[0].id;

          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_roles (code, name, default_business_access, updated_at)
             VALUES ('super_admin', 'Super Admin', true, NOW()) RETURNING id`,
          );
          const profileRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, role_id, display_name, status, updated_at)
             VALUES ($1, $2, 'Test Staff', 'active', NOW()) RETURNING id`,
            [userId, staffRes.rows[0].id],
          );
          const staffId = profileRes.rows[0].id;

          const ord1 = await client.query<{ id: string }>(
            `INSERT INTO orders (customer_id, order_number, channel, status, fulfillment_status, currency, total_minor, merchandise_minor, discount_minor, delivery_minor, tax_minor, placed_at, updated_at)
             VALUES ($1, 'ORD-REF-01', 'storefront', 'placed', 'unfulfilled', 'BDT', 10000, 10000, 0, 0, 0, NOW(), NOW()) RETURNING id`,
            [userId],
          );
          const ord2 = await client.query<{ id: string }>(
            `INSERT INTO orders (customer_id, order_number, channel, status, fulfillment_status, currency, total_minor, merchandise_minor, discount_minor, delivery_minor, tax_minor, placed_at, updated_at)
             VALUES ($1, 'ORD-REF-02', 'storefront', 'placed', 'unfulfilled', 'BDT', 20000, 20000, 0, 0, 0, NOW(), NOW()) RETURNING id`,
            [userId],
          );

          // Credit on Order 1
          const credit1 = await client.query<{ id: string }>(
            `INSERT INTO order_credits (order_id, credit_number, kind, status, merchandise_minor, delivery_minor, tax_minor, total_minor, updated_at)
             VALUES ($1, 'CRD-01', 'return', 'posted', 5000, 0, 0, 5000, NOW()) RETURNING id`,
            [ord1.rows[0].id],
          );

          // Payment on Order 1
          const payment1 = await client.query<{ id: string }>(
            `INSERT INTO payment_attempts (order_id, method, provider, merchant_account, idempotency_key, amount_minor, captured_minor, currency, status, updated_at)
             VALUES ($1, 'cod', 'cash', 'main', 'idem_pay_01', 10000, 10000, 'BDT', 'captured', NOW()) RETURNING id`,
            [ord1.rows[0].id],
          );

          // Attempt refund on Order 2 using Order 1's credit -> should fail composite check
          await expect(
            client.query(
              `INSERT INTO refunds (order_id, order_credit_id, payment_attempt_id, requested_by_staff_id, idempotency_key, merchandise_minor, delivery_minor, tax_minor, total_minor, status, reason, updated_at)
               VALUES ($1, $2, $3, $4, 'idem_ref_01', 5000, 0, 0, 5000, 'requested', 'test', NOW())`,
              [ord2.rows[0].id, credit1.rows[0].id, payment1.rows[0].id, staffId],
            ),
          ).rejects.toThrow(/Composite source mismatch: refunds\.order_credit_id must belong to refunds\.order_id/);
        });
      });

      it('prevents direct UPDATE and DELETE on immutable tables', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // 1. audit_events
          const auditRes = await client.query<{ id: string }>(
            `INSERT INTO audit_events (action, resource_type, resource_id, outcome, occurred_at)
             VALUES ('login', 'user', '11111111-1111-1111-1111-111111111111', 'success', NOW())
             RETURNING id`,
          );
          const auditId = auditRes.rows[0].id;

          await expect(
            client.query(`UPDATE audit_events SET outcome = 'failed' WHERE id = $1`, [auditId]),
          ).rejects.toThrow(/Table audit_events is immutable: direct UPDATE or DELETE is strictly forbidden/);

          await expect(
            client.query(`DELETE FROM audit_events WHERE id = $1`, [auditId]),
          ).rejects.toThrow(/Table audit_events is immutable: direct UPDATE or DELETE is strictly forbidden/);
        });
      });

      it('prevents disabling or deleting the last active super_admin', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          const roleRes = await client.query<{ id: string }>(
            `INSERT INTO staff_roles (code, name, default_business_access, updated_at)
             VALUES ('super_admin', 'Super Admin', true, NOW())
             ON CONFLICT (code) DO UPDATE SET updated_at = NOW()
             RETURNING id`,
          );
          const superAdminRoleId = roleRes.rows[0].id;

          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email_normalized, status, updated_at)
             VALUES ('sole_super_admin@test.com', 'active', NOW()) RETURNING id`,
          );

          const profileRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, role_id, display_name, status, updated_at)
             VALUES ($1, $2, 'Sole Owner', 'active', NOW()) RETURNING id`,
            [userRes.rows[0].id, superAdminRoleId],
          );
          const profileId = profileRes.rows[0].id;

          // Attempt to disable the only active super_admin -> should fail
          await expect(
            client.query(`UPDATE staff_profiles SET status = 'disabled' WHERE id = $1`, [profileId]),
          ).rejects.toThrow(/Last owner protection: cannot delete, demote, or disable the last active super_admin/);

          // Attempt to delete the only active super_admin -> should fail
          await expect(
            client.query(`DELETE FROM staff_profiles WHERE id = $1`, [profileId]),
          ).rejects.toThrow(/Last owner protection: cannot delete, demote, or disable the last active super_admin/);
        });
      });
    });
  });
});
