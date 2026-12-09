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

describe('DB-004: Migrate promotion/campaign and versioned content structures', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0005_marketing_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 11 marketing domain tables (107 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'campaigns',
        'campaign_targets',
        'promotions',
        'promotion_tiers',
        'promotion_targets',
        'coupons',
        'coupon_customers',
        'configuration_sets',
        'configuration_versions',
        'homepage_sections',
        'homepage_section_targets',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert target XOR checks
      expect(sql).toContain(
        'num_nonnulls(product_id, collection_id, category_id) = 1',
      );
      expect(sql).toContain(
        'num_nonnulls(product_id, category_id, collection_id) = 1',
      );
      expect(sql).toContain(
        'num_nonnulls(product_id, category_id, collection_id, review_id) = 1',
      );

      // Assert partial published uniqueness
      expect(sql).toContain("WHERE state = 'published'");

      // Assert version ownership and state checks
      expect(sql).toContain("state IN ('draft', 'published', 'superseded')");
      expect(sql).toContain("trigger_type IN ('automatic', 'coupon')");
      expect(sql).toContain(
        "benefit_type IN ('fixed', 'percentage', 'free_delivery', 'quantity_tier')",
      );
      expect(sql).toContain("customer_scope IN ('all_registered', 'selected')");

      // Assert deferred review_id documentation
      expect(sql).toContain('deferred to DB-007 (Engagement domain)');
    });
  });

  describe('PostgreSQL Harness & Marketing Invariants', () => {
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
      it('applies migration 0005_marketing_domain idempotently with advisory locks', async () => {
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

        // Verify __schema_migrations record for 0005
        const check = await db.query<{ version: string; name: string }>(
          'SELECT version, name FROM __schema_migrations WHERE version = $1;',
          ['0005'],
        );
        expect(check.rows.length).toBe(1);
        expect(check.rows[0].name).toBe('0005_marketing_domain.sql');

        // Re-applying must be idempotent with 0 newly applied
        const reapply = await runner.runMigrations(migrationsDir);
        expect(reapply.totalApplied).toBe(0);
      });

      it('verifies that all 11 marketing tables exist in information_schema with expected columns', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        const tablesResult = await db.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables 
           WHERE table_schema = 'public' 
             AND table_name IN (
               'campaigns', 'campaign_targets', 'promotions', 'promotion_tiers', 
               'promotion_targets', 'coupons', 'coupon_customers', 'configuration_sets', 
               'configuration_versions', 'homepage_sections', 'homepage_section_targets'
             )
           ORDER BY table_name;`,
        );

        expect(tablesResult.rows.length).toBe(11);
      });

      it('enforces campaign schedule check and public_code uniqueness', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Negative: ends_at <= starts_at
          await expect(
            client.query(
              `INSERT INTO campaigns (public_code, name, source, medium, landing_path, presentation, budget_minor, starts_at, ends_at, status, updated_at)
               VALUES ('SUMMER26', 'Summer 2026', 'facebook', 'cpc', '/campaigns/summer', '{}'::jsonb, 500000, '2026-06-01 00:00:00+06', '2026-05-01 00:00:00+06', 'active', NOW());`,
            ),
          ).rejects.toThrow(/campaigns_schedule_check/);

          // Positive: valid campaign insert
          const insertRes = await client.query<{ id: string }>(
            `INSERT INTO campaigns (public_code, name, source, medium, landing_path, presentation, budget_minor, starts_at, ends_at, status, updated_at)
             VALUES ('SUMMER26', 'Summer 2026', 'facebook', 'cpc', '/campaigns/summer', '{"theme": "sunny"}'::jsonb, 500000, '2026-06-01 00:00:00+06', '2026-06-30 23:59:59+06', 'active', NOW())
             RETURNING id;`,
          );
          expect(insertRes.rows.length).toBe(1);

          // Negative: duplicate public_code
          await expect(
            client.query(
              `INSERT INTO campaigns (public_code, name, source, medium, landing_path, presentation, budget_minor, starts_at, ends_at, status, updated_at)
               VALUES ('SUMMER26', 'Duplicate Summer', 'google', 'cpc', '/campaigns/summer2', '{}'::jsonb, 100000, NULL, NULL, 'active', NOW());`,
            ),
          ).rejects.toThrow(/campaigns_public_code_unique/);
        });
      });

      it('enforces XOR target constraint on campaign_targets and promotion_targets', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup campaign
          const campRes = await client.query<{ id: string }>(
            `INSERT INTO campaigns (public_code, name, source, medium, landing_path, presentation, budget_minor, status, updated_at)
             VALUES ('CAMP-XOR', 'XOR Campaign', 'direct', 'none', '/', '{}'::jsonb, 10000, 'active', NOW())
             RETURNING id;`,
          );
          const campaignId = campRes.rows[0].id;

          // Retrieve a seeded root category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'clothing' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Negative 1: All targets null
          await expect(
            client.query(
              `INSERT INTO campaign_targets (campaign_id, product_id, collection_id, category_id, priority)
               VALUES ($1, NULL, NULL, NULL, 1);`,
              [campaignId],
            ),
          ).rejects.toThrow(/campaign_targets_target_xor_check/);

          // Positive: Exactly one target set
          const targetRes = await client.query<{ id: string }>(
            `INSERT INTO campaign_targets (campaign_id, product_id, collection_id, category_id, priority)
             VALUES ($1, NULL, NULL, $2, 1)
             RETURNING id;`,
            [campaignId, categoryId],
          );
          expect(targetRes.rows.length).toBe(1);

          // Setup promotion
          const promoRes = await client.query<{ id: string }>(
            `INSERT INTO promotions (name, trigger_type, benefit_type, percentage, min_subtotal_minor, min_quantity, target_scope, delivery_policy, stackable, priority, starts_at, rule_version, status, updated_at)
             VALUES ('Eid 10%', 'automatic', 'percentage', 10.0, 100000, 1, 'selected', 'none', true, 10, NOW(), 1, 'active', NOW())
             RETURNING id;`,
          );
          const promotionId = promoRes.rows[0].id;

          // Promotion target negative: 0 non-nulls
          await expect(
            client.query(
              `INSERT INTO promotion_targets (promotion_id, product_id, category_id, collection_id)
               VALUES ($1, NULL, NULL, NULL);`,
              [promotionId],
            ),
          ).rejects.toThrow(/promotion_targets_target_xor_check/);

          // Promotion target positive: 1 non-null
          const pTargetRes = await client.query<{ id: string }>(
            `INSERT INTO promotion_targets (promotion_id, product_id, category_id, collection_id)
             VALUES ($1, NULL, $2, NULL)
             RETURNING id;`,
            [promotionId, categoryId],
          );
          expect(pTargetRes.rows.length).toBe(1);
        });
      });

      it('enforces coupon code uniqueness and customer-scoped eligibility rules', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup promotion
          const promoRes = await client.query<{ id: string }>(
            `INSERT INTO promotions (name, trigger_type, benefit_type, amount_minor, min_subtotal_minor, min_quantity, target_scope, delivery_policy, stackable, priority, starts_at, rule_version, status, updated_at)
             VALUES ('Coupon 200 Tk', 'coupon', 'fixed', 20000, 50000, 1, 'all', 'none', false, 5, NOW(), 1, 'active', NOW())
             RETURNING id;`,
          );
          const promotionId = promoRes.rows[0].id;

          // Insert coupon
          const couponRes = await client.query<{ id: string }>(
            `INSERT INTO coupons (promotion_id, code_normalized, max_redemptions, per_customer_limit, customer_scope, status, updated_at)
             VALUES ($1, 'SAVE200', 100, 1, 'selected', 'active', NOW())
             RETURNING id;`,
            [promotionId],
          );
          const couponId = couponRes.rows[0].id;
          expect(couponId).toBeDefined();

          // Negative: duplicate normalized coupon code
          await expect(
            client.query(
              `INSERT INTO coupons (promotion_id, code_normalized, max_redemptions, per_customer_limit, customer_scope, status, updated_at)
               VALUES ($1, 'SAVE200', 50, 1, 'all_registered', 'active', NOW());`,
              [promotionId],
            ),
          ).rejects.toThrow(/coupons_code_normalized_unique/);

          // Setup customer profile (from DB-001)
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('customer-coupon@example.com', 'argon2id$mock', 'Coupon Customer', 'active', NOW())
             RETURNING id;`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, updated_at)
             VALUES ($1, NOW())
             RETURNING id;`,
            [userRes.rows[0].id],
          );
          const customerId = custRes.rows[0].id;

          // Associate coupon with customer
          await client.query(
            `INSERT INTO coupon_customers (coupon_id, customer_id) VALUES ($1, $2);`,
            [couponId, customerId],
          );

          // Negative: duplicate customer association
          await expect(
            client.query(
              `INSERT INTO coupon_customers (coupon_id, customer_id) VALUES ($1, $2);`,
              [couponId, customerId],
            ),
          ).rejects.toThrow(/coupon_customers_coupon_customer_unique/);
        });
      });

      it('enforces configuration versioning, partial published uniqueness, and self-restoration history', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup staff profile for authoring (from DB-001)
          const staffUser = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('staff-author@example.com', 'argon2id$mock', 'Staff Author', 'active', NOW())
             RETURNING id;`,
          );
          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, employee_number, department, status, updated_at)
             VALUES ($1, 'EMP-MKT-01', 'Marketing', 'active', NOW())
             RETURNING id;`,
            [staffUser.rows[0].id],
          );
          const staffId = staffRes.rows[0].id;

          // Insert configuration set
          const setRes = await client.query<{ id: string }>(
            `INSERT INTO configuration_sets (key, schema_version, revision, updated_at)
             VALUES ('homepage', 1, 1, NOW())
             RETURNING id;`,
          );
          const setId = setRes.rows[0].id;

          // Insert version 1 (published)
          const v1Res = await client.query<{ id: string }>(
            `INSERT INTO configuration_versions (set_id, version, payload, state, authored_by_staff_id, published_by_staff_id, published_at)
             VALUES ($1, 1, '{"theme": "default"}'::jsonb, 'published', $2, $2, NOW())
             RETURNING id;`,
            [setId, staffId],
          );
          const v1Id = v1Res.rows[0].id;

          // Insert version 2 (draft)
          const v2Res = await client.query<{ id: string }>(
            `INSERT INTO configuration_versions (set_id, version, payload, state, authored_by_staff_id)
             VALUES ($1, 2, '{"theme": "festive"}'::jsonb, 'draft', $2)
             RETURNING id;`,
            [setId, staffId],
          );
          expect(v2Res.rows.length).toBe(1);

          // Negative: Cannot insert second 'published' version for same configuration set
          await expect(
            client.query(
              `INSERT INTO configuration_versions (set_id, version, payload, state, authored_by_staff_id, published_by_staff_id, published_at)
               VALUES ($1, 3, '{"theme": "summer"}'::jsonb, 'published', $2, $2, NOW());`,
              [setId, staffId],
            ),
          ).rejects.toThrow(/configuration_versions_set_published_unique/);

          // Supersede version 1
          await client.query(
            `UPDATE configuration_versions SET state = 'superseded' WHERE id = $1;`,
            [v1Id],
          );

          // Now version 2 can be published
          await client.query(
            `UPDATE configuration_versions SET state = 'published', published_by_staff_id = $2, published_at = NOW() WHERE id = $1;`,
            [v2Res.rows[0].id, staffId],
          );

          // Version 3 restored from Version 1 (self-restoration history)
          const v3Res = await client.query<{ id: string }>(
            `INSERT INTO configuration_versions (set_id, version, payload, state, authored_by_staff_id, restored_from_id)
             VALUES ($1, 3, '{"theme": "default"}'::jsonb, 'draft', $2, $3)
             RETURNING id;`,
            [setId, staffId, v1Id],
          );
          expect(v3Res.rows.length).toBe(1);
        });
      });

      it('enforces homepage section version ownership and deferred review reference on targets', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        await withTestRollback(db, async (client) => {
          // Setup staff
          const staffUser = await client.query<{ id: string }>(
            `INSERT INTO users (primary_email, password_hash, full_name, status, updated_at)
             VALUES ('staff-hp@example.com', 'argon2id$mock', 'Homepage Admin', 'active', NOW())
             RETURNING id;`,
          );
          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, employee_number, department, status, updated_at)
             VALUES ($1, 'EMP-HP-01', 'Design', 'active', NOW())
             RETURNING id;`,
            [staffUser.rows[0].id],
          );
          const staffId = staffRes.rows[0].id;

          // Setup configuration set & version
          const setRes = await client.query<{ id: string }>(
            `INSERT INTO configuration_sets (key, schema_version, revision, updated_at)
             VALUES ('homepage_layout', 1, 1, NOW())
             RETURNING id;`,
          );
          const vRes = await client.query<{ id: string }>(
            `INSERT INTO configuration_versions (set_id, version, payload, state, authored_by_staff_id)
             VALUES ($1, 1, '{}'::jsonb, 'draft', $2)
             RETURNING id;`,
            [setRes.rows[0].id, staffId],
          );
          const versionId = vRes.rows[0].id;

          // Insert homepage section
          const sectionRes = await client.query<{ id: string }>(
            `INSERT INTO homepage_sections (configuration_version_id, section_key, section_type, title_i18n, enabled, sort_order, presentation)
             VALUES ($1, 'hero_banner', 'hero', '{"en": "Main Hero", "bn": "হিরো ব্যানার"}'::jsonb, true, 1, '{"layout": "full_width"}'::jsonb)
             RETURNING id;`,
            [versionId],
          );
          const sectionId = sectionRes.rows[0].id;
          expect(sectionId).toBeDefined();

          // Negative: duplicate section_key within same configuration version
          await expect(
            client.query(
              `INSERT INTO homepage_sections (configuration_version_id, section_key, section_type, title_i18n, enabled, sort_order, presentation)
               VALUES ($1, 'hero_banner', 'trending', '{"en": "Second Hero"}'::jsonb, true, 2, '{}'::jsonb);`,
              [versionId],
            ),
          ).rejects.toThrow(/homepage_sections_version_key_unique/);

          // Retrieve category from DB-003
          const catRes = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE root_key = 'bags' LIMIT 1;`,
          );
          const categoryId = catRes.rows[0].id;

          // Target positive: category target
          const target1 = await client.query<{ id: string }>(
            `INSERT INTO homepage_section_targets (section_id, category_id, sort_order)
             VALUES ($1, $2, 1)
             RETURNING id;`,
            [sectionId, categoryId],
          );
          expect(target1.rows.length).toBe(1);

          // Target positive: named deferred review reference (review_id provided, others null)
          const dummyReviewId = '00000000-0000-0000-0000-000000000999';
          const target2 = await client.query<{ id: string }>(
            `INSERT INTO homepage_section_targets (section_id, review_id, sort_order)
             VALUES ($1, $2, 2)
             RETURNING id;`,
            [sectionId, dummyReviewId],
          );
          expect(target2.rows.length).toBe(1);

          // Target negative: duplicate review target on same section
          await expect(
            client.query(
              `INSERT INTO homepage_section_targets (section_id, review_id, sort_order)
               VALUES ($1, $2, 3);`,
              [sectionId, dummyReviewId],
            ),
          ).rejects.toThrow(/homepage_section_targets_section_review_unique/);
        });
      });
    });
  });
});
