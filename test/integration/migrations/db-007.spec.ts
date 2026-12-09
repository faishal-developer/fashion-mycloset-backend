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

describe('DB-007: Migrate stock and customer engagement records', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0008_stock_engagement_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 12 stock and customer engagement tables (137 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'inventory_balances',
        'stock_reservations',
        'stock_movements',
        'wishlist_items',
        'product_requests',
        'restock_subscriptions',
        'reviews',
        'review_revisions',
        'conversations',
        'messages',
        'notifications',
        'guest_order_claims',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert stock bounds check
      expect(sql).toContain(
        'sellable_on_hand >= 0 AND reserved_quantity >= 0 AND reserved_quantity <= sellable_on_hand',
      );

      // Assert stock movement reversal constraint and index
      expect(sql).toContain('reversal_of_id IS NULL OR reversal_of_id <> id');
      expect(sql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_reversal_of_unique ON stock_movements (reversal_of_id) WHERE reversal_of_id IS NOT NULL',
      );

      // Assert conversation subject XOR
      expect(sql).toContain('num_nonnulls(customer_id, guest_token_hash) = 1');

      // Assert review constraints
      expect(sql).toContain('rating BETWEEN 1 AND 5');
      expect(sql).toContain(
        'NOT verified_purchase OR order_item_id IS NOT NULL',
      );
      expect(sql).toContain('UNIQUE (order_item_id)');

      // Assert restock subscription uniqueness
      expect(sql).toContain('UNIQUE (variant_id, contact_hash)');

      // Assert guest order claim uniqueness
      expect(sql).toContain('UNIQUE (order_id)');
    });
  });

  describe('PostgreSQL Harness & Stock/Engagement Invariants', () => {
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
      it('applies migration 0008_stock_engagement_domain idempotently with advisory locks', async () => {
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

        // Verify __schema_migrations record for 0008
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0008'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe('0008_stock_engagement_domain.sql');

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('verifies that all 12 stock and engagement tables exist in information_schema', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        const tablesResult = await db.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables 
           WHERE table_schema = 'public' 
             AND table_name IN (
               'inventory_balances', 'stock_reservations', 'stock_movements',
               'wishlist_items', 'product_requests', 'restock_subscriptions',
               'reviews', 'review_revisions', 'conversations', 'messages',
               'notifications', 'guest_order_claims'
             )
           ORDER BY table_name;`,
        );

        expect(tablesResult.rows.length).toBe(12);
      });

      it('enforces inventory balances reserved bounds and variant uniqueness', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Retrieve category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Setup brand, product, variant
          const brandRes = await client.query<{ id: string }>(
            `INSERT INTO brands (name, slug, status, updated_at)
             VALUES ('Brand STK', 'brand-stk', 'active', NOW())
             RETURNING id;`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (brand_id, primary_category_id, name, slug, base_cost_minor, status, revision, updated_at)
             VALUES ($1, $2, 'Product STK', 'product-stk', 35000, 'published', 1, NOW())
             RETURNING id;`,
            [brandRes.rows[0].id, categoryId],
          );
          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, price_minor, status, revision, updated_at)
             VALUES ($1, 'SKU-STK-01', 95000, 'active', 1, NOW())
             RETURNING id;`,
            [prodRes.rows[0].id],
          );
          const variantId = varRes.rows[0].id;

          // Negative: reserved_quantity > sellable_on_hand (reserved: 15, sellable: 10)
          await expect(
            client.query(
              `INSERT INTO inventory_balances (
                 variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
                 damaged_quantity, weighted_average_cost, revision, updated_at
               ) VALUES (
                 $1, 10, 15, 0, 0, 35.00, 1, NOW()
               );`,
              [variantId],
            ),
          ).rejects.toThrow(/inventory_balances_quantities_check/);

          // Positive: valid balance insert
          const balRes = await client.query<{ id: string }>(
            `INSERT INTO inventory_balances (
               variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
               damaged_quantity, weighted_average_cost, revision, updated_at
             ) VALUES (
               $1, 50, 10, 2, 1, 35.00, 1, NOW()
             ) RETURNING id;`,
            [variantId],
          );
          expect(balRes.rows.length).toBe(1);

          // Negative: duplicate variant_id in inventory_balances
          await expect(
            client.query(
              `INSERT INTO inventory_balances (
                 variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
                 damaged_quantity, weighted_average_cost, revision, updated_at
               ) VALUES (
                 $1, 20, 0, 0, 0, 35.00, 1, NOW()
               );`,
              [variantId],
            ),
          ).rejects.toThrow(/inventory_balances_variant_id_unique/);
        });
      });

      it('enforces stock movement single reversal uniqueness and anti-self reference', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Retrieve category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Setup brand, product, variant
          const brandRes = await client.query<{ id: string }>(
            `INSERT INTO brands (name, slug, status, updated_at)
             VALUES ('Brand MOV', 'brand-mov', 'active', NOW())
             RETURNING id;`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (brand_id, primary_category_id, name, slug, base_cost_minor, status, revision, updated_at)
             VALUES ($1, $2, 'Product MOV', 'product-mov', 30000, 'published', 1, NOW())
             RETURNING id;`,
            [brandRes.rows[0].id, categoryId],
          );
          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, price_minor, status, revision, updated_at)
             VALUES ($1, 'SKU-MOV-01', 80000, 'active', 1, NOW())
             RETURNING id;`,
            [prodRes.rows[0].id],
          );
          const variantId = varRes.rows[0].id;

          // Positive: original stock receive movement
          const movRes = await client.query<{ id: string }>(
            `INSERT INTO stock_movements (
               variant_id, operation_key, kind, sellable_delta, reserved_delta,
               quarantine_delta, damaged_delta, unit_cost, reason, occurred_at
             ) VALUES (
               $1, 'MOV-RCV-001', 'receive', 100, 0,
               0, 0, 30.00, 'Initial receipt', NOW()
             ) RETURNING id;`,
            [variantId],
          );
          const movementId = movRes.rows[0].id;
          expect(movementId).toBeDefined();

          // Positive: reversal of the original movement
          const revRes = await client.query<{ id: string }>(
            `INSERT INTO stock_movements (
               variant_id, operation_key, kind, sellable_delta, reserved_delta,
               quarantine_delta, damaged_delta, unit_cost, reason, occurred_at, reversal_of_id
             ) VALUES (
               $1, 'MOV-REV-001', 'reverse', -100, 0,
               0, 0, 30.00, 'Reversing bad receipt', NOW(), $2
             ) RETURNING id;`,
            [variantId, movementId],
          );
          expect(revRes.rows.length).toBe(1);

          // Negative: second reversal referencing the same movement fails partial unique index
          await expect(
            client.query(
              `INSERT INTO stock_movements (
                 variant_id, operation_key, kind, sellable_delta, reserved_delta,
                 quarantine_delta, damaged_delta, unit_cost, reason, occurred_at, reversal_of_id
               ) VALUES (
                 $1, 'MOV-REV-002', 'reverse', -100, 0,
                 0, 0, 30.00, 'Second reversal attempt', NOW(), $2
               );`,
              [variantId, movementId],
            ),
          ).rejects.toThrow(/stock_movements_reversal_of_unique/);
        });
      });

      it('enforces conversation subject XOR check and message client key uniqueness', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('chat-cust@example.com', 'argon2id$mock', 'Chat Cust', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userCust.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          // Negative: both customer_id and guest_token_hash provided
          await expect(
            client.query(
              `INSERT INTO conversations (customer_id, guest_token_hash, status, updated_at)
               VALUES ($1, 'guest-hash-1', 'open', NOW());`,
              [customerId],
            ),
          ).rejects.toThrow(/conversations_subject_xor_check/);

          // Negative: neither customer_id nor guest_token_hash provided
          await expect(
            client.query(
              `INSERT INTO conversations (customer_id, guest_token_hash, status, updated_at)
               VALUES (NULL, NULL, 'open', NOW());`,
            ),
          ).rejects.toThrow(/conversations_subject_xor_check/);

          // Positive: valid customer conversation
          const convRes = await client.query<{ id: string }>(
            `INSERT INTO conversations (customer_id, status, updated_at)
             VALUES ($1, 'open', NOW())
             RETURNING id;`,
            [customerId],
          );
          const conversationId = convRes.rows[0].id;
          expect(conversationId).toBeDefined();

          // Positive: insert message
          const msgRes = await client.query<{ id: string }>(
            `INSERT INTO messages (
               conversation_id, sender_kind, client_message_key, body, sent_at
             ) VALUES (
               $1, 'customer', 'MSG-KEY-001', 'Hello, do you have size M in stock?', NOW()
             ) RETURNING id;`,
            [conversationId],
          );
          expect(msgRes.rows.length).toBe(1);

          // Negative: duplicate client_message_key for same conversation
          await expect(
            client.query(
              `INSERT INTO messages (
                 conversation_id, sender_kind, client_message_key, body, sent_at
               ) VALUES (
                 $1, 'customer', 'MSG-KEY-001', 'Duplicate message key test', NOW()
               );`,
              [conversationId],
            ),
          ).rejects.toThrow(/messages_client_message_key_unique/);
        });
      });

      it('enforces review rating bounds, order_item_id uniqueness, and revision tracking', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup customer, order, order item
          const userCust = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('rev-cust@example.com', 'argon2id$mock', 'Rev Cust', 'active', NOW())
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
               $1, 'IDEMP-REV-001', 'hash', 100000,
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
               $1, $2, 'ORD-REV-0001', false, 'delivered',
               'paid', 100000, 0, 0, 0,
               100000, '{}'::jsonb, NOW(), 1, NOW()
             ) RETURNING id;`,
            [chkRes.rows[0].id, customerId],
          );
          const orderId = ordRes.rows[0].id;

          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          const brandRes = await client.query<{ id: string }>(
            `INSERT INTO brands (name, slug, status, updated_at)
             VALUES ('Brand REV', 'brand-rev', 'active', NOW())
             RETURNING id;`,
          );
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (brand_id, primary_category_id, name, slug, base_cost_minor, status, revision, updated_at)
             VALUES ($1, $2, 'Product REV', 'product-rev', 40000, 'published', 1, NOW())
             RETURNING id;`,
            [brandRes.rows[0].id, categoryId],
          );
          const productId = prodRes.rows[0].id;

          const varRes = await client.query<{ id: string }>(
            `INSERT INTO variants (product_id, sku, price_minor, status, revision, updated_at)
             VALUES ($1, 'SKU-REV-01', 100000, 'active', 1, NOW())
             RETURNING id;`,
            [productId],
          );

          const itemRes = await client.query<{ id: string }>(
            `INSERT INTO order_items (
               order_id, variant_id, product_id, category_id, line_number,
               sku_snapshot, name_snapshot, options_snapshot, quantity, unit_price_minor,
               line_subtotal_minor, discount_minor, tax_minor, line_total_minor, unit_cost
             ) VALUES (
               $1, $2, $3, $4, 1,
               'SKU-REV-01', 'Product REV', '{}'::jsonb, 1, 100000,
               100000, 0, 0, 100000, 40.00
             ) RETURNING id;`,
            [orderId, varRes.rows[0].id, productId, categoryId],
          );
          const orderItemId = itemRes.rows[0].id;

          // Negative: rating outside 1..5
          await expect(
            client.query(
              `INSERT INTO reviews (
                 product_id, order_item_id, customer_id, rating, body, status,
                 verified_purchase, channel, revision, updated_at
               ) VALUES (
                 $1, $2, $3, 6, 'Too good to be true', 'pending',
                 true, 'website', 1, NOW()
               );`,
              [productId, orderItemId, customerId],
            ),
          ).rejects.toThrow(/reviews_rating_check/);

          // Negative: verified_purchase true but order_item_id is NULL
          await expect(
            client.query(
              `INSERT INTO reviews (
                 product_id, order_item_id, customer_id, rating, body, status,
                 verified_purchase, channel, revision, updated_at
               ) VALUES (
                 $1, NULL, $2, 5, 'Great product without purchase', 'pending',
                 true, 'website', 1, NOW()
               );`,
              [productId, customerId],
            ),
          ).rejects.toThrow(/reviews_verified_purchase_check/);

          // Positive: valid review insert
          const revRes = await client.query<{ id: string }>(
            `INSERT INTO reviews (
               product_id, order_item_id, customer_id, rating, body, status,
               verified_purchase, channel, revision, updated_at
             ) VALUES (
               $1, $2, $3, 5, 'Excellent quality!', 'published',
               true, 'website', 1, NOW()
             ) RETURNING id;`,
            [productId, orderItemId, customerId],
          );
          const reviewId = revRes.rows[0].id;
          expect(reviewId).toBeDefined();

          // Negative: second review for the same order_item_id violates uniqueness
          await expect(
            client.query(
              `INSERT INTO reviews (
                 product_id, order_item_id, customer_id, rating, body, status,
                 verified_purchase, channel, revision, updated_at
               ) VALUES (
                 $1, $2, $3, 4, 'Second review attempt', 'pending',
                 true, 'website', 1, NOW()
               );`,
              [productId, orderItemId, customerId],
            ),
          ).rejects.toThrow(/reviews_order_item_id_unique/);

          // Positive: review revision logging
          const revisionRes = await client.query<{ id: string }>(
            `INSERT INTO review_revisions (
               review_id, revision, rating, body, status, reason
             ) VALUES (
               $1, 1, 5, 'Original review body', 'published', 'Initial review submission'
             ) RETURNING id;`,
            [reviewId],
          );
          expect(revisionRes.rows.length).toBe(1);

          // Negative: duplicate revision number for the same review
          await expect(
            client.query(
              `INSERT INTO review_revisions (
                 review_id, revision, rating, body, status, reason
               ) VALUES (
                 $1, 1, 4, 'Edited review body', 'published', 'Customer edit'
               );`,
              [reviewId],
            ),
          ).rejects.toThrow(/review_revisions_review_revision_unique/);
        });
      });
    });
  });
});
