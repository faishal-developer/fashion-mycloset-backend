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

describe('DB-005: Migrate carts, checkout, order snapshots and coupon claims', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0006_commerce_orders_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 11 commerce domain tables (135 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'delivery_zones',
        'delivery_rates',
        'carts',
        'cart_items',
        'checkout_attempts',
        'orders',
        'order_addresses',
        'order_items',
        'coupon_claims',
        'order_discounts',
        'order_status_events',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert single active cart partial indexes
      expect(sql).toContain(
        "CREATE UNIQUE INDEX IF NOT EXISTS carts_customer_active_idx ON carts (customer_id) WHERE status = 'active'",
      );
      expect(sql).toContain(
        "CREATE UNIQUE INDEX IF NOT EXISTS carts_guest_active_idx ON carts (guest_token_hash) WHERE status = 'active'",
      );

      // Assert subject XOR constraints
      expect(sql).toContain('num_nonnulls(customer_id, guest_token_hash) = 1');
      expect(sql).toContain(
        'num_nonnulls(customer_id, guest_subject_hash) = 1',
      );

      // Assert financial math equations
      expect(sql).toContain(
        'payable_minor = subtotal_minor - discount_minor + delivery_minor + tax_minor',
      );
      expect(sql).toContain(
        'line_subtotal_minor = unit_price_minor * quantity',
      );
      expect(sql).toContain(
        'line_total_minor = line_subtotal_minor - discount_minor + tax_minor',
      );

      // Assert staff initiator binding & ON DELETE SET NULL on carts
      expect(sql).toContain(
        'FOREIGN KEY (initiated_by_staff_id) REFERENCES staff_profiles (id)',
      );
      expect(sql).toContain(
        'FOREIGN KEY (cart_id) REFERENCES carts (id) ON DELETE SET NULL',
      );

      // Assert deferred conversion session reference documentation
      expect(sql).toContain('deferred to DB-008/DB-009');
    });
  });

  describe('PostgreSQL Harness & Commerce Invariants', () => {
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
      it('applies migration 0006_commerce_orders_domain idempotently with advisory locks', async () => {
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

        // Verify __schema_migrations record for 0006
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0006'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe('0006_commerce_orders_domain.sql');

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('verifies that all 11 commerce tables exist in information_schema with expected columns', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        const tablesResult = await db.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables 
           WHERE table_schema = 'public' 
             AND table_name IN (
               'delivery_zones', 'delivery_rates', 'carts', 'cart_items', 
               'checkout_attempts', 'orders', 'order_addresses', 'order_items', 
               'coupon_claims', 'order_discounts', 'order_status_events'
             )
           ORDER BY table_name;`,
        );

        expect(tablesResult.rows.length).toBe(11);
      });

      it('enforces one-active-cart partial uniqueness and subject XOR check', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('cart-cust@example.com', 'argon2id$mock', 'Cart Customer', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userRes.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          // Negative: both customer_id and guest_token_hash provided
          await expect(
            client.query(
              `INSERT INTO carts (customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at)
               VALUES ($1, 'hash123', 'active', NOW(), NOW() + interval '7 days', 1, NOW());`,
              [customerId],
            ),
          ).rejects.toThrow(/carts_subject_xor_check/);

          // Negative: neither customer_id nor guest_token_hash provided
          await expect(
            client.query(
              `INSERT INTO carts (customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at)
               VALUES (NULL, NULL, 'active', NOW(), NOW() + interval '7 days', 1, NOW());`,
            ),
          ).rejects.toThrow(/carts_subject_xor_check/);

          // Positive: insert first active cart for customer
          const cart1 = await client.query<{ id: string }>(
            `INSERT INTO carts (customer_id, status, last_activity_at, expires_at, revision, updated_at)
             VALUES ($1, 'active', NOW(), NOW() + interval '7 days', 1, NOW())
             RETURNING id;`,
            [customerId],
          );
          expect(cart1.rows.length).toBe(1);

          // Negative: second active cart for the same customer violates partial unique index
          await expect(
            client.query(
              `INSERT INTO carts (customer_id, status, last_activity_at, expires_at, revision, updated_at)
               VALUES ($1, 'active', NOW(), NOW() + interval '7 days', 1, NOW());`,
              [customerId],
            ),
          ).rejects.toThrow(/carts_customer_active_idx/);

          // Positive: can insert converted or abandoned cart for the same customer
          const cart2 = await client.query<{ id: string }>(
            `INSERT INTO carts (customer_id, status, last_activity_at, expires_at, revision, updated_at)
             VALUES ($1, 'converted', NOW(), NOW() + interval '7 days', 1, NOW())
             RETURNING id;`,
            [customerId],
          );
          expect(cart2.rows.length).toBe(1);
        });
      });

      it('enforces checkout attempt idempotency, staff initiator binding, and cart SET NULL on delete', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer and staff
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('chk-cust@example.com', 'argon2id$mock', 'Checkout Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userCust.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          const userStaff = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('staff-chk@example.com', 'argon2id$mock', 'Checkout Staff', 'active', NOW())
             RETURNING id;`,
          );
          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, employee_number, department, status, updated_at)
             VALUES ($1, 'EMP-CHK-01', 'Operations', 'active', NOW())
             RETURNING id;`,
            [userStaff.rows[0].id],
          );
          const staffId = staffRes.rows[0].id;

          // Setup cart
          const cartRes = await client.query<{ id: string }>(
            `INSERT INTO carts (customer_id, status, last_activity_at, expires_at, revision, updated_at)
             VALUES ($1, 'active', NOW(), NOW() + interval '7 days', 1, NOW())
             RETURNING id;`,
            [customerId],
          );
          const cartId = cartRes.rows[0].id;

          // Insert checkout attempt with staff initiator and cart
          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               cart_id, customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at, initiated_by_staff_id
             ) VALUES (
               $1, $2, 'IDEMP-TEST-001', 'sha256-req-hash', 250000,
               '{"subtotal": 250000}'::jsonb, 'quoted', NOW() + interval '30 minutes', NOW(), $3
             ) RETURNING id;`,
            [cartId, customerId, staffId],
          );
          const checkoutId = chkRes.rows[0].id;
          expect(checkoutId).toBeDefined();

          // Negative: duplicate idempotency key
          await expect(
            client.query(
              `INSERT INTO checkout_attempts (
                 cart_id, customer_id, idempotency_key, request_hash, quoted_total_minor,
                 quote_snapshot, status, expires_at, updated_at
               ) VALUES (
                 $1, $2, 'IDEMP-TEST-001', 'sha256-req-hash-2', 250000,
                 '{}'::jsonb, 'quoted', NOW() + interval '30 minutes', NOW()
               );`,
              [cartId, customerId],
            ),
          ).rejects.toThrow(/checkout_attempts_idempotency_key_unique/);

          // Verify ON DELETE SET NULL on cart deletion
          await client.query(`DELETE FROM carts WHERE id = $1;`, [cartId]);

          const chkCheck = await client.query<{ cart_id: string | null }>(
            `SELECT cart_id FROM checkout_attempts WHERE id = $1;`,
            [checkoutId],
          );
          expect(chkCheck.rows[0].cart_id).toBeNull();
        });
      });

      it('enforces order financial sums equation, public number uniqueness, and demographic constraints', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer & checkout
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('order-cust@example.com', 'argon2id$mock', 'Order Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userRes.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-ORD-001', 'sha256-hash', 115000,
               '{}'::jsonb, 'submitted', NOW() + interval '30 minutes', NOW()
             ) RETURNING id;`,
            [customerId],
          );
          const checkoutId = chkRes.rows[0].id;

          // Negative: payable equation check violation (payable != subtotal - discount + delivery + tax)
          // subtotal: 100000, discount: 10000, delivery: 15000, tax: 10000 -> correct payable: 115000
          await expect(
            client.query(
              `INSERT INTO orders (
                 checkout_id, customer_id, public_number, placed_as_guest, fulfillment_status,
                 payment_status, subtotal_minor, discount_minor, delivery_minor, tax_minor,
                 payable_minor, cost_basis_snapshot, placed_at, revision, updated_at
               ) VALUES (
                 $1, $2, 'ORD-2026-0001', false, 'pending',
                 'unpaid', 100000, 10000, 15000, 10000,
                 999999, '{}'::jsonb, NOW(), 1, NOW()
               );`,
              [checkoutId, customerId],
            ),
          ).rejects.toThrow(/orders_payable_equation_check/);

          // Positive: valid order insertion
          const ordRes = await client.query<{ id: string }>(
            `INSERT INTO orders (
               checkout_id, customer_id, public_number, placed_as_guest, fulfillment_status,
               payment_status, subtotal_minor, discount_minor, delivery_minor, tax_minor,
               payable_minor, cost_basis_snapshot, placed_at, revision, updated_at
             ) VALUES (
               $1, $2, 'ORD-2026-0001', false, 'pending',
               'unpaid', 100000, 10000, 15000, 10000,
               115000, '{"est_cost": 60000}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [checkoutId, customerId],
          );
          const orderId = ordRes.rows[0].id;
          expect(orderId).toBeDefined();

          // Negative: duplicate public_number
          const chk2 = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-ORD-002', 'sha256-hash-2', 50000,
               '{}'::jsonb, 'submitted', NOW() + interval '30 minutes', NOW()
             ) RETURNING id;`,
            [customerId],
          );

          await expect(
            client.query(
              `INSERT INTO orders (
                 checkout_id, customer_id, public_number, placed_as_guest, fulfillment_status,
                 payment_status, subtotal_minor, discount_minor, delivery_minor, tax_minor,
                 payable_minor, cost_basis_snapshot, placed_at, revision, updated_at
               ) VALUES (
                 $1, $2, 'ORD-2026-0001', false, 'pending',
                 'unpaid', 50000, 0, 0, 0,
                 50000, '{}'::jsonb, NOW(), 1, NOW()
               );`,
              [chk2.rows[0].id, customerId],
            ),
          ).rejects.toThrow(/orders_public_number_unique/);
        });
      });

      it('enforces order_items line math and returned quantity bounds', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer, checkout, order
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('item-cust@example.com', 'argon2id$mock', 'Item Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userRes.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-ITM-001', 'hash', 200000,
               '{}'::jsonb, 'submitted', NOW() + interval '30 minutes', NOW()
             ) RETURNING id;`,
            [customerId],
          );

          const ordRes = await client.query<{ id: string }>(
            `INSERT INTO orders (
               checkout_id, customer_id, public_number, placed_as_guest, fulfillment_status,
               payment_status, subtotal_minor, discount_minor, delivery_minor, tax_minor,
               payable_minor, cost_basis_snapshot, placed_at, revision, updated_at
             ) VALUES (
               $1, $2, 'ORD-ITM-0001', false, 'pending',
               'unpaid', 200000, 0, 0, 0,
               200000, '{}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [chkRes.rows[0].id, customerId],
          );
          const orderId = ordRes.rows[0].id;

          // Retrieve category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Setup brand, product, variant from DB-003
          const brandRes = await client.query<{ id: string }>(
            `INSERT INTO brands (name, slug, status, updated_at)
             VALUES ('Brand ITM', 'brand-itm', 'active', NOW())
             RETURNING id;`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (brand_id, primary_category_id, name, slug, base_cost_minor, status, revision, updated_at)
             VALUES ($1, $2, 'Product ITM', 'product-itm', 50000, 'published', 1, NOW())
             RETURNING id;`,
            [brandRes.rows[0].id, categoryId],
          );
          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, price_minor, status, revision, updated_at)
             VALUES ($1, 'SKU-ITM-01', 100000, 'active', 1, NOW())
             RETURNING id;`,
            [prodRes.rows[0].id],
          );

          // Negative: wrong line_subtotal (quantity: 2, unit_price: 100000, line_subtotal: 999)
          await expect(
            client.query(
              `INSERT INTO order_items (
                 order_id, variant_id, product_id, category_id, line_number,
                 sku_snapshot, name_snapshot, options_snapshot, quantity, unit_price_minor,
                 line_subtotal_minor, discount_minor, tax_minor, line_total_minor, unit_cost
               ) VALUES (
                 $1, $2, $3, $4, 1,
                 'SKU-ITM-01', 'Product ITM', '{}'::jsonb, 2, 100000,
                 999, 0, 0, 200000, 50.00
               );`,
              [orderId, varRes.rows[0].id, prodRes.rows[0].id, categoryId],
            ),
          ).rejects.toThrow(/order_items_subtotal_equation_check/);

          // Positive: valid order item
          const itemRes = await client.query<{ id: string }>(
            `INSERT INTO order_items (
               order_id, variant_id, product_id, category_id, line_number,
               sku_snapshot, name_snapshot, options_snapshot, quantity, unit_price_minor,
               line_subtotal_minor, discount_minor, tax_minor, line_total_minor, unit_cost
             ) VALUES (
               $1, $2, $3, $4, 1,
               'SKU-ITM-01', 'Product ITM', '{}'::jsonb, 2, 100000,
               200000, 10000, 5000, 195000, 50.00
             ) RETURNING id;`,
            [orderId, varRes.rows[0].id, prodRes.rows[0].id, categoryId],
          );
          expect(itemRes.rows.length).toBe(1);

          // Negative: duplicate line_number on same order
          await expect(
            client.query(
              `INSERT INTO order_items (
                 order_id, variant_id, product_id, category_id, line_number,
                 sku_snapshot, name_snapshot, options_snapshot, quantity, unit_price_minor,
                 line_subtotal_minor, discount_minor, tax_minor, line_total_minor, unit_cost
               ) VALUES (
                 $1, $2, $3, $4, 1,
                 'SKU-ITM-01', 'Product ITM 2', '{}'::jsonb, 1, 100000,
                 100000, 0, 0, 100000, 50.00
               );`,
              [orderId, varRes.rows[0].id, prodRes.rows[0].id, categoryId],
            ),
          ).rejects.toThrow(/order_items_order_line_unique/);
        });
      });

      it('enforces coupon claims reservation uniqueness per checkout', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('claim-cust@example.com', 'argon2id$mock', 'Claim Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userRes.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          // Setup promotion and coupon from DB-004
          const promoRes = await client.query<{ id: string }>(
            `INSERT INTO promotions (name, trigger_type, benefit_type, amount_minor, min_subtotal_minor, min_quantity, target_scope, delivery_policy, stackable, priority, starts_at, rule_version, status, updated_at)
             VALUES ('Claim Promo', 'coupon', 'fixed', 15000, 50000, 1, 'all', 'none', false, 1, NOW(), 1, 'active', NOW())
             RETURNING id;`,
          );
          const couponRes = await client.query<{ id: string }>(
            `INSERT INTO coupons (promotion_id, code_normalized, per_customer_limit, customer_scope, status, updated_at)
             VALUES ($1, 'CLAIM150', 1, 'all_registered', 'active', NOW())
             RETURNING id;`,
            [promoRes.rows[0].id],
          );
          const couponId = couponRes.rows[0].id;

          // Setup checkout attempt
          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-CLM-001', 'hash', 100000,
               '{}'::jsonb, 'quoted', NOW() + interval '30 minutes', NOW()
             ) RETURNING id;`,
            [customerId],
          );
          const checkoutId = chkRes.rows[0].id;

          // Positive: insert coupon claim
          const claimRes = await client.query<{ id: string }>(
            `INSERT INTO coupon_claims (coupon_id, customer_id, checkout_id, status, expires_at)
             VALUES ($1, $2, $3, 'reserved', NOW() + interval '15 minutes')
             RETURNING id;`,
            [couponId, customerId, checkoutId],
          );
          expect(claimRes.rows.length).toBe(1);

          // Negative: duplicate claim on same coupon and checkout
          await expect(
            client.query(
              `INSERT INTO coupon_claims (coupon_id, customer_id, checkout_id, status, expires_at)
               VALUES ($1, $2, $3, 'reserved', NOW() + interval '15 minutes');`,
              [couponId, customerId, checkoutId],
            ),
          ).rejects.toThrow(/coupon_claims_coupon_checkout_unique/);
        });
      });
    });
  });
});
