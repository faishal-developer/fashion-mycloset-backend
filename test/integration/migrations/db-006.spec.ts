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

describe('DB-006: Migrate shipping, returns, credits, refunds and settlement sources', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0007_fulfillment_settlement_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 13 fulfillment and financial settlement tables (144 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'payment_attempts',
        'shipments',
        'shipment_items',
        'shipment_events',
        'shipment_cost_adjustments',
        'returns',
        'return_items',
        'settlements',
        'settlement_allocations',
        'order_credits',
        'order_credit_items',
        'refunds',
        'refund_items',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert financial conservation equations
      expect(sql).toContain(
        'net_minor = gross_minor - fees_minor + adjustments_minor',
      );
      expect(sql).toContain(
        'total_minor = merchandise_minor + tax_minor + delivery_minor AND total_minor > 0',
      );
      expect(sql).toContain(
        'total_minor = merchandise_minor + delivery_minor + tax_minor AND total_minor > 0',
      );

      // Assert return item bounds
      expect(sql).toContain(
        'received_quantity + waived_quantity <= requested_quantity',
      );
      expect(sql).toContain(
        'sellable_quantity + damaged_quantity <= received_quantity',
      );

      // Assert credit reversal exclusivity & non-self check
      expect(sql).toContain(
        'reversal_of_id IS NOT NULL AND reversal_of_id <> id',
      );
      expect(sql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS order_credits_reversal_of_unique ON order_credits (reversal_of_id) WHERE reversal_of_id IS NOT NULL',
      );

      // Assert mandatory order_credit_id on refunds
      expect(sql).toContain('order_credit_id UUID NOT NULL');
      expect(sql).toContain(
        'FOREIGN KEY (order_credit_id) REFERENCES order_credits (id)',
      );
    });
  });

  describe('PostgreSQL Harness & Fulfillment/Settlement Invariants', () => {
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
      it('applies migration 0007_fulfillment_settlement_domain idempotently with advisory locks', async () => {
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

        // Verify __schema_migrations record for 0007
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0007'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe(
          '0007_fulfillment_settlement_domain.sql',
        );

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('verifies that all 13 fulfillment/settlement tables exist in information_schema', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        const tablesResult = await db.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables 
           WHERE table_schema = 'public' 
             AND table_name IN (
               'payment_attempts', 'shipments', 'shipment_items', 'shipment_events',
               'shipment_cost_adjustments', 'returns', 'return_items', 'settlements',
               'settlement_allocations', 'order_credits', 'order_credit_items',
               'refunds', 'refund_items'
             )
           ORDER BY table_name;`,
        );

        expect(tablesResult.rows.length).toBe(13);
      });

      it('enforces payment attempt amounts bounds and idempotency key uniqueness', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer, checkout, order
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('pay-cust@example.com', 'argon2id$mock', 'Pay Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userCust.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-PAY-001', 'hash', 100000,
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
               $1, $2, 'ORD-PAY-0001', false, 'pending',
               'unpaid', 100000, 0, 0, 0,
               100000, '{}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [chkRes.rows[0].id, customerId],
          );
          const orderId = ordRes.rows[0].id;

          // Negative: captured_minor > amount_minor
          await expect(
            client.query(
              `INSERT INTO payment_attempts (
                 order_id, method, provider, merchant_account, idempotency_key,
                 amount_minor, captured_minor, currency, status, updated_at
               ) VALUES (
                 $1, 'cod', 'steadfast', 'ACC-01', 'PAY-IDEMP-001',
                 100000, 150000, 'BDT', 'captured', NOW()
               );`,
              [orderId],
            ),
          ).rejects.toThrow(/payment_attempts_amounts_check/);

          // Positive: valid payment attempt
          const payRes = await client.query<{ id: string }>(
            `INSERT INTO payment_attempts (
               order_id, method, provider, merchant_account, idempotency_key,
               amount_minor, captured_minor, currency, status, updated_at
             ) VALUES (
               $1, 'cod', 'steadfast', 'ACC-01', 'PAY-IDEMP-001',
               100000, 100000, 'BDT', 'captured', NOW()
             ) RETURNING id;`,
            [orderId],
          );
          expect(payRes.rows.length).toBe(1);

          // Negative: duplicate idempotency key
          await expect(
            client.query(
              `INSERT INTO payment_attempts (
                 order_id, method, provider, merchant_account, idempotency_key,
                 amount_minor, captured_minor, currency, status, updated_at
               ) VALUES (
                 $1, 'cod', 'steadfast', 'ACC-01', 'PAY-IDEMP-001',
                 100000, 100000, 'BDT', 'captured', NOW()
               );`,
              [orderId],
            ),
          ).rejects.toThrow(/payment_attempts_idempotency_key_unique/);
        });
      });

      it('enforces shipment tracking uniqueness and shipment items bounds', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer, order, items
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('ship-cust@example.com', 'argon2id$mock', 'Ship Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userCust.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-SHP-001', 'hash', 100000,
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
               $1, $2, 'ORD-SHP-0001', false, 'processing',
               'unpaid', 100000, 0, 0, 0,
               100000, '{}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [chkRes.rows[0].id, customerId],
          );
          const orderId = ordRes.rows[0].id;

          // Retrieve category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Setup brand, product, variant
          const brandRes = await client.query<{ id: string }>(
            `INSERT INTO brands (name, slug, status, updated_at)
             VALUES ('Brand SHP', 'brand-shp', 'active', NOW())
             RETURNING id;`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (brand_id, primary_category_id, name, slug, base_cost_minor, status, revision, updated_at)
             VALUES ($1, $2, 'Product SHP', 'product-shp', 40000, 'published', 1, NOW())
             RETURNING id;`,
            [brandRes.rows[0].id, categoryId],
          );
          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, price_minor, status, revision, updated_at)
             VALUES ($1, 'SKU-SHP-01', 100000, 'active', 1, NOW())
             RETURNING id;`,
            [prodRes.rows[0].id],
          );

          // Order item
          const itemRes = await client.query<{ id: string }>(
            `INSERT INTO order_items (
               order_id, variant_id, product_id, category_id, line_number,
               sku_snapshot, name_snapshot, options_snapshot, quantity, unit_price_minor,
               line_subtotal_minor, discount_minor, tax_minor, line_total_minor, unit_cost
             ) VALUES (
               $1, $2, $3, $4, 1,
               'SKU-SHP-01', 'Product SHP', '{}'::jsonb, 3, 100000,
               300000, 0, 0, 300000, 40.00
             ) RETURNING id;`,
            [orderId, varRes.rows[0].id, prodRes.rows[0].id, categoryId],
          );
          const orderItemId = itemRes.rows[0].id;

          // Insert shipment
          const shpRes = await client.query<{ id: string }>(
            `INSERT INTO shipments (
               order_id, courier, merchant_account, booking_key, tracking_number,
               status, delivery_cost_minor, cod_expected_minor, updated_at
             ) VALUES (
               $1, 'pathao', 'MKT-01', 'BOOK-001', 'TRK-9999',
               'booked', 12000, 100000, NOW()
             ) RETURNING id;`,
            [orderId],
          );
          const shipmentId = shpRes.rows[0].id;
          expect(shipmentId).toBeDefined();

          // Negative: duplicate courier tracking number
          await expect(
            client.query(
              `INSERT INTO shipments (
                 order_id, courier, merchant_account, booking_key, tracking_number,
                 status, delivery_cost_minor, cod_expected_minor, updated_at
               ) VALUES (
                 $1, 'pathao', 'MKT-01', 'BOOK-002', 'TRK-9999',
                 'booked', 12000, 100000, NOW()
               );`,
              [orderId],
            ),
          ).rejects.toThrow(/shipments_courier_tracking_unique/);

          // Insert shipment item
          const shpItemRes = await client.query<{ id: string }>(
            `INSERT INTO shipment_items (
               shipment_id, order_item_id, quantity, unit_cost,
               merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor
             ) VALUES (
               $1, $2, 3, 40.00,
               300000, 0, 0, 12000
             ) RETURNING id;`,
            [shipmentId, orderItemId],
          );
          expect(shpItemRes.rows.length).toBe(1);

          // Negative: duplicate shipment_item for same shipment and order_item
          await expect(
            client.query(
              `INSERT INTO shipment_items (
                 shipment_id, order_item_id, quantity, unit_cost,
                 merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor
               ) VALUES (
                 $1, $2, 1, 40.00,
                 100000, 0, 0, 0
               );`,
              [shipmentId, orderItemId],
            ),
          ).rejects.toThrow(/shipment_items_shipment_order_item_unique/);
        });
      });

      it('enforces return item waiver bounds and non-self replacement order check', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer, order, items, shipment
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('ret-cust@example.com', 'argon2id$mock', 'Ret Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userCust.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-RET-001', 'hash', 100000,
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
               $1, $2, 'ORD-RET-0001', false, 'delivered',
               'paid', 100000, 0, 0, 0,
               100000, '{}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [chkRes.rows[0].id, customerId],
          );
          const orderId = ordRes.rows[0].id;

          // Retrieve category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Setup brand, product, variant
          const brandRes = await client.query<{ id: string }>(
            `INSERT INTO brands (name, slug, status, updated_at)
             VALUES ('Brand RET', 'brand-ret', 'active', NOW())
             RETURNING id;`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (brand_id, primary_category_id, name, slug, base_cost_minor, status, revision, updated_at)
             VALUES ($1, $2, 'Product RET', 'product-ret', 40000, 'published', 1, NOW())
             RETURNING id;`,
            [brandRes.rows[0].id, categoryId],
          );
          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, price_minor, status, revision, updated_at)
             VALUES ($1, 'SKU-RET-01', 100000, 'active', 1, NOW())
             RETURNING id;`,
            [prodRes.rows[0].id],
          );

          // Order item
          const itemRes = await client.query<{ id: string }>(
            `INSERT INTO order_items (
               order_id, variant_id, product_id, category_id, line_number,
               sku_snapshot, name_snapshot, options_snapshot, quantity, unit_price_minor,
               line_subtotal_minor, discount_minor, tax_minor, line_total_minor, unit_cost
             ) VALUES (
               $1, $2, $3, $4, 1,
               'SKU-RET-01', 'Product RET', '{}'::jsonb, 5, 100000,
               500000, 0, 0, 500000, 40.00
             ) RETURNING id;`,
            [orderId, varRes.rows[0].id, prodRes.rows[0].id, categoryId],
          );
          const orderItemId = itemRes.rows[0].id;

          // Shipment & item
          const shpRes = await client.query<{ id: string }>(
            `INSERT INTO shipments (
               order_id, courier, merchant_account, booking_key, tracking_number,
               status, delivery_cost_minor, cod_expected_minor, updated_at
             ) VALUES (
               $1, 'steadfast', 'MKT-01', 'BOOK-RET-01', 'TRK-RET-01',
               'delivered', 10000, 100000, NOW()
             ) RETURNING id;`,
            [orderId],
          );
          const shpItemRes = await client.query<{ id: string }>(
            `INSERT INTO shipment_items (
               shipment_id, order_item_id, quantity, unit_cost,
               merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor
             ) VALUES (
               $1, $2, 5, 40.00,
               500000, 0, 0, 10000
             ) RETURNING id;`,
            [shpRes.rows[0].id, orderItemId],
          );
          const shipmentItemId = shpItemRes.rows[0].id;

          // Negative: replacement_order_id cannot equal order_id
          await expect(
            client.query(
              `INSERT INTO returns (
                 order_id, replacement_order_id, kind, status, reason, updated_at
               ) VALUES (
                 $1, $1, 'exchange', 'requested', 'Wrong size', NOW()
               );`,
              [orderId],
            ),
          ).rejects.toThrow(/returns_replacement_not_self_check/);

          // Positive: insert valid return
          const retRes = await client.query<{ id: string }>(
            `INSERT INTO returns (
               order_id, kind, status, reason, updated_at
             ) VALUES (
               $1, 'return', 'requested', 'Damaged', NOW()
             ) RETURNING id;`,
            [orderId],
          );
          const returnId = retRes.rows[0].id;
          expect(returnId).toBeDefined();

          // Negative: return_items received + waived > requested (requested: 2, received: 2, waived: 1 -> total: 3 > 2)
          await expect(
            client.query(
              `INSERT INTO return_items (
                 return_id, order_item_id, shipment_item_id, requested_quantity,
                 received_quantity, waived_quantity, sellable_quantity, damaged_quantity, disposition
               ) VALUES (
                 $1, $2, $3, 2,
                 2, 1, 1, 1, 'mixed'
               );`,
              [returnId, orderItemId, shipmentItemId],
            ),
          ).rejects.toThrow(/return_items_waived_quantity_check/);

          // Positive: valid return item
          const retItemRes = await client.query<{ id: string }>(
            `INSERT INTO return_items (
               return_id, order_item_id, shipment_item_id, requested_quantity,
               received_quantity, waived_quantity, sellable_quantity, damaged_quantity, disposition
             ) VALUES (
               $1, $2, $3, 2,
               1, 1, 1, 0, 'sellable'
             ) RETURNING id;`,
            [returnId, orderItemId, shipmentItemId],
          );
          expect(retItemRes.rows.length).toBe(1);
        });
      });

      it('enforces settlement net equation and allocation consistency', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Negative: settlement net minor equation violation (net != gross - fees + adjustments)
          // gross: 500000, fees: 20000, adjustments: 5000 -> correct net: 485000
          await expect(
            client.query(
              `INSERT INTO settlements (
                 provider, merchant_account, external_reference, currency,
                 gross_minor, fees_minor, adjustments_minor, net_minor,
                 settled_at, status
               ) VALUES (
                 'ecourier', 'ACC-EC-01', 'SETTLE-2026-001', 'BDT',
                 500000, 20000, 5000, 999999,
                 NOW(), 'imported'
               );`,
            ),
          ).rejects.toThrow(/settlements_net_equation_check/);

          // Positive: valid settlement
          const setRes = await client.query<{ id: string }>(
            `INSERT INTO settlements (
               provider, merchant_account, external_reference, currency,
               gross_minor, fees_minor, adjustments_minor, net_minor,
               settled_at, status
             ) VALUES (
               'ecourier', 'ACC-EC-01', 'SETTLE-2026-001', 'BDT',
               500000, 20000, 5000, 485000,
               NOW(), 'imported'
             ) RETURNING id;`,
          );
          expect(setRes.rows.length).toBe(1);
        });
      });

      it('enforces order credit reversal uniqueness and refund order_credit binding', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer, staff, checkout, order
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('crd-cust@example.com', 'argon2id$mock', 'Crd Cust', 'active', NOW())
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
             VALUES ('staff-crd@example.com', 'argon2id$mock', 'Crd Staff', 'active', NOW())
             RETURNING id;`,
          );
          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, employee_number, department, status, updated_at)
             VALUES ($1, 'EMP-CRD-01', 'Finance', 'active', NOW())
             RETURNING id;`,
            [userStaff.rows[0].id],
          );
          const staffId = staffRes.rows[0].id;

          const chkRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               customer_id, idempotency_key, request_hash, quoted_total_minor,
               quote_snapshot, status, expires_at, updated_at
             ) VALUES (
               $1, 'IDEMP-CRD-001', 'hash', 100000,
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
               $1, $2, 'ORD-CRD-0001', false, 'delivered',
               'paid', 100000, 0, 0, 0,
               100000, '{}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [chkRes.rows[0].id, customerId],
          );
          const orderId = ordRes.rows[0].id;

          // Insert payment attempt (captured)
          const payRes = await client.query<{ id: string }>(
            `INSERT INTO payment_attempts (
               order_id, method, provider, merchant_account, idempotency_key,
               amount_minor, captured_minor, currency, status, updated_at
             ) VALUES (
               $1, 'cod', 'steadfast', 'ACC-01', 'PAY-CRD-001',
               100000, 100000, 'BDT', 'captured', NOW()
             ) RETURNING id;`,
            [orderId],
          );
          const paymentAttemptId = payRes.rows[0].id;

          // Insert order credit (original non-cash adjustment)
          const crdRes = await client.query<{ id: string }>(
            `INSERT INTO order_credits (
               order_id, posted_by_staff_id, idempotency_key, direction,
               merchandise_minor, tax_minor, delivery_minor, total_minor,
               reason, posted_at
             ) VALUES (
               $1, $2, 'CRD-IDEMP-001', 'credit',
               50000, 0, 0, 50000,
               'Damaged item credit', NOW()
             ) RETURNING id;`,
            [orderId, staffId],
          );
          const creditId = crdRes.rows[0].id;
          expect(creditId).toBeDefined();

          // Insert reversal of the original credit
          const revRes = await client.query<{ id: string }>(
            `INSERT INTO order_credits (
               order_id, posted_by_staff_id, idempotency_key, direction, reversal_of_id,
               merchandise_minor, tax_minor, delivery_minor, total_minor,
               reason, posted_at
             ) VALUES (
               $1, $2, 'CRD-IDEMP-002', 'reversal', $3,
               50000, 0, 0, 50000,
               'Reversing accidental credit', NOW()
             ) RETURNING id;`,
            [orderId, staffId, creditId],
          );
          expect(revRes.rows.length).toBe(1);

          // Negative: second reversal referencing the same credit violates partial unique index
          await expect(
            client.query(
              `INSERT INTO order_credits (
                 order_id, posted_by_staff_id, idempotency_key, direction, reversal_of_id,
                 merchandise_minor, tax_minor, delivery_minor, total_minor,
                 reason, posted_at
               ) VALUES (
                 $1, $2, 'CRD-IDEMP-003', 'reversal', $3,
                 50000, 0, 0, 50000,
                 'Second reversal attempt', NOW()
               );`,
              [orderId, staffId, creditId],
            ),
          ).rejects.toThrow(/order_credits_reversal_of_unique/);

          // Positive: insert cash refund linked to the order credit and payment attempt
          const refRes = await client.query<{ id: string }>(
            `INSERT INTO refunds (
               order_id, payment_attempt_id, requested_by_staff_id, idempotency_key,
               merchandise_minor, delivery_minor, tax_minor, total_minor,
               status, reason, updated_at, order_credit_id
             ) VALUES (
               $1, $2, $3, 'REF-IDEMP-001',
               50000, 0, 0, 50000,
               'approved', 'Disbursed cash refund', NOW(), $4
             ) RETURNING id;`,
            [orderId, paymentAttemptId, staffId, creditId],
          );
          expect(refRes.rows.length).toBe(1);
        });
      });
    });
  });
});
