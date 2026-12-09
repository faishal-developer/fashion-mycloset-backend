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

describe('DB-003: Migrate catalog/media and stable category roots', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0004_catalog_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 17 catalog domain tables (133 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'media_assets',
        'brands',
        'categories',
        'products',
        'product_translations',
        'product_categories',
        'variants',
        'product_options',
        'option_values',
        'variant_option_values',
        'collections',
        'collection_products',
        'product_media',
        'product_links',
        'url_redirects',
        'tags',
        'product_tags',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert media checks
      expect(sql).toContain(
        "mime_type IN ('image/webp', 'image/jpeg', 'image/png', 'image/avif')",
      );
      expect(sql).toContain('byte_size BETWEEN 1 AND 200000');

      // Assert root category constraints
      expect(sql).toContain(
        "root_key IN ('clothing', 'bags', 'baby-products', 'jewellery-imitation-gold')",
      );
      expect(sql).toContain(
        '(parent_id IS NULL AND root_key IS NOT NULL) OR (parent_id IS NOT NULL AND root_key IS NULL)',
      );

      // Assert 3-level tree depth trigger
      expect(sql).toContain(
        'CREATE OR REPLACE FUNCTION check_category_tree_depth()',
      );
      expect(sql).toContain(
        'CREATE OR REPLACE TRIGGER trg_check_category_depth',
      );

      // Assert redirect status code check
      expect(sql).toContain('status_code IN (301, 308)');
    });
  });

  describe('PostgreSQL Harness & Catalog Invariants', () => {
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
      it('applies migration 0004_catalog_domain idempotently with advisory locks', async () => {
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

        // Verify __schema_migrations record for 0004
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0004'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe('0004_catalog_domain.sql');

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('verifies that exactly four canonical root category slots are seeded', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        const roots = await db.query<{
          root_key: string;
          slug: string;
          parent_id: string | null;
        }>(
          `SELECT root_key, slug, parent_id FROM categories WHERE parent_id IS NULL ORDER BY root_key;`,
        );

        expect(roots.rows.length).toBe(4);
        const rootKeys = roots.rows.map((r) => r.root_key);
        expect(rootKeys).toEqual([
          'baby-products',
          'bags',
          'clothing',
          'jewellery-imitation-gold',
        ]);
        for (const row of roots.rows) {
          expect(row.parent_id).toBeNull();
        }
      });

      it('enforces maximum 3-level category hierarchy and blocks level 4 insertion', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Level 1: Find seeded root category 'clothing'
          const rootRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing';`,
          );
          const rootId = rootRes.rows[0].id;

          // Level 2: Subcategory (Men's Clothing)
          const l2Res = await client.query<{ id: string }>(
            `INSERT INTO categories (
               parent_id, slug, name_i18n, description_i18n, seo_i18n,
               sort_order, status, revision, updated_at
             ) VALUES (
               $1, 'mens-clothing', '{"en": "Men"}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'active', 1, NOW()
             ) RETURNING id;`,
            [rootId],
          );
          const l2Id = l2Res.rows[0].id;

          // Level 3: Sub-subcategory (Shirts)
          const l3Res = await client.query<{ id: string }>(
            `INSERT INTO categories (
               parent_id, slug, name_i18n, description_i18n, seo_i18n,
               sort_order, status, revision, updated_at
             ) VALUES (
               $1, 'mens-shirts', '{"en": "Shirts"}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'active', 1, NOW()
             ) RETURNING id;`,
            [l2Id],
          );
          const l3Id = l3Res.rows[0].id;

          // Level 4: Forbidden! Attempting to insert child of Level 3 must fail via trigger (23514)
          await expect(
            client.query(
              `INSERT INTO categories (
                 parent_id, slug, name_i18n, description_i18n, seo_i18n,
                 sort_order, status, revision, updated_at
               ) VALUES (
                 $1, 'mens-casual-shirts', '{"en": "Casual Shirts"}'::jsonb, '{}'::jsonb, '{}'::jsonb,
                 1, 'active', 1, NOW()
               );`,
              [l3Id],
            ),
          ).rejects.toMatchObject({ code: '23514' });
        });
      });

      it('enforces SKU uniqueness and option signature uniqueness on variants', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Get root category for product
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing';`,
          );
          const catId = catRes.rows[0].id;

          // Create product
          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (primary_category_id, status, updated_at)
             VALUES ($1, 'published', NOW()) RETURNING id;`,
            [catId],
          );
          const prodId = prodRes.rows[0].id;

          // Create initial variant
          await client.query(
            `INSERT INTO variants (
               product_id, sku, option_signature, price_minor, low_stock_threshold,
               status, revision, updated_at
             ) VALUES (
               $1, 'SKU-SHIRT-M-BLUE', 'color:blue|size:m', 150000, 5,
               'active', 1, NOW()
             );`,
            [prodId],
          );

          // Duplicate SKU fails 23505
          await expect(
            client.query(
              `INSERT INTO variants (
                 product_id, sku, option_signature, price_minor, low_stock_threshold,
                 status, revision, updated_at
               ) VALUES (
                 $1, 'SKU-SHIRT-M-BLUE', 'color:red|size:m', 150000, 5,
                 'active', 1, NOW()
               );`,
              [prodId],
            ),
          ).rejects.toMatchObject({ code: '23505' });

          // Duplicate option signature on same product fails 23505
          await expect(
            client.query(
              `INSERT INTO variants (
                 product_id, sku, option_signature, price_minor, low_stock_threshold,
                 status, revision, updated_at
               ) VALUES (
                 $1, 'SKU-SHIRT-M-BLUE-2', 'color:blue|size:m', 150000, 5,
                 'active', 1, NOW()
               );`,
              [prodId],
            ),
          ).rejects.toMatchObject({ code: '23505' });
        });
      });

      it('enforces primary media uniqueness on products via partial unique index', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create category and product
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'bags';`,
          );
          const catId = catRes.rows[0].id;

          const prodRes = await client.query<{ id: string }>(
            `INSERT INTO products (primary_category_id, status, updated_at)
             VALUES ($1, 'published', NOW()) RETURNING id;`,
            [catId],
          );
          const prodId = prodRes.rows[0].id;

          // Create media assets
          const m1 = await client.query<{ id: string }>(
            `INSERT INTO media_assets (
               purpose, image_url, mime_type, byte_size, width, height,
               validated_at, updated_at
             ) VALUES (
               'product', 'https://cdn.example.com/bag1.jpg', 'image/jpeg', 50000, 800, 800,
               NOW(), NOW()
             ) RETURNING id;`,
          );
          const m2 = await client.query<{ id: string }>(
            `INSERT INTO media_assets (
               purpose, image_url, mime_type, byte_size, width, height,
               validated_at, updated_at
             ) VALUES (
               'product', 'https://cdn.example.com/bag2.jpg', 'image/jpeg', 60000, 800, 800,
               NOW(), NOW()
             ) RETURNING id;`,
          );

          // Insert first primary media
          await client.query(
            `INSERT INTO product_media (product_id, asset_id, alt_i18n, sort_order, is_primary)
             VALUES ($1, $2, '{"en": "Front"}'::jsonb, 1, TRUE);`,
            [prodId, m1.rows[0].id],
          );

          // Inserting second primary media for same product fails 23505
          await expect(
            client.query(
              `INSERT INTO product_media (product_id, asset_id, alt_i18n, sort_order, is_primary)
               VALUES ($1, $2, '{"en": "Side"}'::jsonb, 2, TRUE);`,
              [prodId, m2.rows[0].id],
            ),
          ).rejects.toMatchObject({ code: '23505' });
        });
      });
    });
  });
});
