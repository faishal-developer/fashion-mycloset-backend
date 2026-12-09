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

describe('DB-008: Migrate analytics/finance and close remaining forward FKs', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const migrationFilePath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0009_analytics_finance_domain.sql',
  );

  describe('Static Schema & Canonical DDL Integrity', () => {
    it('migration script exists and covers all 12 analytics and finance tables (130 columns)', () => {
      expect(existsSync(migrationFilePath)).toBe(true);
      const sql = readFileSync(migrationFilePath, 'utf8');

      const expectedTables = [
        'analytics_visitors',
        'analytics_sessions',
        'campaign_touches',
        'analytics_events',
        'order_attributions',
        'daily_activity_memberships',
        'metric_definitions',
        'aggregation_batches',
        'metric_summaries',
        'product_rankings',
        'expenses',
        'campaign_spend',
      ];

      for (const table of expectedTables) {
        expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      // Assert closure of the 3 forward foreign keys
      expect(sql).toContain('ALTER TABLE checkout_attempts');
      expect(sql).toContain(
        'FOREIGN KEY (conversion_session_id) REFERENCES analytics_sessions (id)',
      );
      expect(sql).toContain('ALTER TABLE retention_evidence');
      expect(sql).toContain(
        'FOREIGN KEY (aggregation_batch_id) REFERENCES aggregation_batches (id)',
      );
      expect(sql).toContain('ALTER TABLE homepage_section_targets');
      expect(sql).toContain('FOREIGN KEY (review_id) REFERENCES reviews (id)');

      // Assert analytics session 24h checks
      expect(sql).toContain(
        "last_activity_at <= started_at + INTERVAL '24 hours'",
      );
      expect(sql).toContain("expires_at <= started_at + INTERVAL '24 hours'");

      // Assert analytics event key regex and timestamp checks
      expect(sql).toContain(
        "split_part(event_key, ':', 1) = ((extract(epoch FROM occurred_at) * 1000)::bigint)::text",
      );
      expect(sql).toContain(
        "occurred_at = date_trunc('milliseconds', occurred_at)",
      );
      expect(sql).toContain("occurred_at >= received_at - INTERVAL '72 hours'");

      // Assert order attributions checks
      expect(sql).toContain("model <> 'assisted' OR campaign_id IS NOT NULL");
      expect(sql).toContain(
        "model IN ('first_touch', 'last_touch', 'assisted')",
      );

      // Assert expenses and campaign spend
      expect(sql).toContain('amount_minor > 0');
      expect(sql).toContain('amount_minor >= 0');
      expect(sql).toContain(
        'CONSTRAINT campaign_spend_expense_id_unique UNIQUE (expense_id)',
      );
    });
  });

  describe('PostgreSQL Harness & Analytics/Finance Invariants', () => {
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
      it('applies migration 0009 cleanly and completes canonical 100 tables', async () => {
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

        // Verify all 100 tables now exist in public schema
        const tablesRes = await db.query<{ count: string }>(
          `SELECT COUNT(*)::text as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> '__schema_migrations'`,
        );
        const count = parseInt(tablesRes.rows[0].count, 10);
        expect(count).toBe(100);
      });

      it('verifies analytics sessions time bounds and 24-hour lifetime checks', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // 1. Insert visitor
          const visitorRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_visitors (subject_hash, first_seen_at, last_seen_at, expires_at)
             VALUES ('sub_hash_001', NOW(), NOW(), NOW() + INTERVAL '30 days')
             RETURNING id`,
          );
          const visitorId = visitorRes.rows[0].id;

          const now = new Date();
          const startedAt = now.toISOString();
          const validActivity = new Date(
            now.getTime() + 15 * 60 * 1000,
          ).toISOString();
          const validExpires = new Date(
            now.getTime() + 30 * 60 * 1000,
          ).toISOString();

          // 2. Insert valid session
          const sessionRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_sessions (visitor_id, session_hash, started_at, last_activity_at, consent_policy_version, landing_path, device_class, expires_at)
             VALUES ($1, 'ses_hash_001', $2, $3, 'v1', '/', 'desktop', $4)
             RETURNING id`,
            [visitorId, startedAt, validActivity, validExpires],
          );
          expect(sessionRes.rows[0].id).toBeDefined();

          // 3. Reject session exceeding 24 hours activity
          const invalidActivity = new Date(
            now.getTime() + 25 * 3600 * 1000,
          ).toISOString();
          await expect(
            client.query(
              `INSERT INTO analytics_sessions (visitor_id, session_hash, started_at, last_activity_at, consent_policy_version, landing_path, device_class, expires_at)
               VALUES ($1, 'ses_hash_invalid_act', $2, $3, 'v1', '/', 'desktop', $4)`,
              [visitorId, startedAt, invalidActivity, validExpires],
            ),
          ).rejects.toThrow(/analytics_sessions_activity_window_check/);

          // 4. Reject session with expires_at <= started_at
          const invalidExpires = new Date(now.getTime() - 1000).toISOString();
          await expect(
            client.query(
              `INSERT INTO analytics_sessions (visitor_id, session_hash, started_at, last_activity_at, consent_policy_version, landing_path, device_class, expires_at)
               VALUES ($1, 'ses_hash_invalid_exp', $2, $3, 'v1', '/', 'desktop', $4)`,
              [visitorId, startedAt, validActivity, invalidExpires],
            ),
          ).rejects.toThrow(/analytics_sessions_expiry_window_check/);
        });
      });

      it('verifies analytics events event_key formatting and timestamp consistency', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create visitor & session
          const visitorRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_visitors (subject_hash, first_seen_at, last_seen_at, expires_at)
             VALUES ('sub_ev_visitor', NOW(), NOW(), NOW() + INTERVAL '30 days')
             RETURNING id`,
          );
          const visitorId = visitorRes.rows[0].id;

          const sessionRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_sessions (visitor_id, session_hash, started_at, last_activity_at, consent_policy_version, landing_path, device_class, expires_at)
             VALUES ($1, 'ses_ev_hash', NOW(), NOW(), 'v1', '/products', 'mobile', NOW() + INTERVAL '1 hour')
             RETURNING id`,
            [visitorId],
          );
          const sessionId = sessionRes.rows[0].id;

          // Occurred at exactly truncated to millisecond
          const occurredMs = Date.now();
          const occurredDate = new Date(occurredMs);
          const occurredAt = occurredDate.toISOString();
          const validKey = `${occurredMs}:12345678-1234-1234-1234-123456789abc`;

          // 1. Insert valid event
          const eventRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_events (
               session_id, event_key, event_type, source, schema_version,
               occurred_at, sampling_fraction, properties
             ) VALUES (
               $1, $2, 'page_view', 'browser', 1,
               $3, 1.0, '{"path":"/products"}'::jsonb
             ) RETURNING id`,
            [sessionId, validKey, occurredAt],
          );
          expect(eventRes.rows[0].id).toBeDefined();

          // 2. Reject event with mismatched timestamp in key
          const mismatchedKey = `${occurredMs + 5000}:12345678-1234-1234-1234-123456789abc`;
          await expect(
            client.query(
              `INSERT INTO analytics_events (
                 session_id, event_key, event_type, source, schema_version,
                 occurred_at, sampling_fraction, properties
               ) VALUES (
                 $1, $2, 'page_view', 'browser', 1,
                 $3, 1.0, '{"path":"/products"}'::jsonb
               )`,
              [sessionId, mismatchedKey, occurredAt],
            ),
          ).rejects.toThrow(/analytics_events_event_key_time_check/);

          // 3. Reject event older than 72 hours
          const oldOccurredMs = Date.now() - 75 * 3600 * 1000;
          const oldOccurredDate = new Date(oldOccurredMs);
          const oldKey = `${oldOccurredMs}:12345678-1234-1234-1234-123456789def`;
          await expect(
            client.query(
              `INSERT INTO analytics_events (
                 session_id, event_key, event_type, source, schema_version,
                 occurred_at, sampling_fraction, properties
               ) VALUES (
                 $1, $2, 'page_view', 'browser', 1,
                 $3, 1.0, '{"path":"/products"}'::jsonb
               )`,
              [sessionId, oldKey, oldOccurredDate.toISOString()],
            ),
          ).rejects.toThrow(/analytics_events_occurred_at_window_check/);
        });
      });

      it('verifies order attributions single touch unique constraint and assisted campaign check', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create user, customer, order
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, phone, status, password_hash)
             VALUES ('attr_test@test.local', '+8801700000088', 'active', 'hash')
             RETURNING id`,
          );
          const userId = userRes.rows[0].id;

          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, full_name)
             VALUES ($1, 'Attribution Tester')
             RETURNING id`,
            [userId],
          );
          const customerId = custRes.rows[0].id;

          const orderRes = await client.query<{ id: string }>(
            `INSERT INTO orders (
               order_number, customer_id, currency, total_minor,
               subtotal_minor, discount_minor, shipping_minor, tax_minor,
               status, payment_status, placed_at, updated_at
             ) VALUES (
               'ORD-ATTR-001', $1, 'BDT', 50000,
               50000, 0, 0, 0,
               'placed', 'paid', NOW(), NOW()
             ) RETURNING id`,
            [customerId],
          );
          const orderId = orderRes.rows[0].id;

          // Create campaign
          const campRes = await client.query<{ id: string }>(
            `INSERT INTO campaigns (name, slug, channel, status, started_at, ends_at, budget_minor)
             VALUES ('Summer Sale', 'summer-sale-db008', 'meta', 'active', NOW(), NOW() + INTERVAL '7 days', 1000000)
             RETURNING id`,
          );
          const campaignId = campRes.rows[0].id;

          // 1. Insert first_touch attribution
          await client.query(
            `INSERT INTO order_attributions (
               order_id, model, campaign_id, touch_snapshot, attribution_window_days, definition_version
             ) VALUES (
               $1, 'first_touch', $2, '{"source":"google"}'::jsonb, 30, 1
             )`,
            [orderId, campaignId],
          );

          // 2. Reject duplicate first_touch for same order
          await expect(
            client.query(
              `INSERT INTO order_attributions (
                 order_id, model, campaign_id, touch_snapshot, attribution_window_days, definition_version
               ) VALUES (
                 $1, 'first_touch', $2, '{"source":"meta"}'::jsonb, 30, 1
               )`,
              [orderId, campaignId],
            ),
          ).rejects.toThrow(/order_attributions_single_touch_unique/);

          // 3. Reject assisted model without campaign_id
          await expect(
            client.query(
              `INSERT INTO order_attributions (
                 order_id, model, campaign_id, touch_snapshot, attribution_window_days, definition_version
               ) VALUES (
                 $1, 'assisted', NULL, '{"source":"organic"}'::jsonb, 30, 1
               )`,
              [orderId],
            ),
          ).rejects.toThrow(/order_attributions_assisted_campaign_check/);

          // 4. Successful assisted model with campaign_id
          const assistedRes = await client.query<{ id: string }>(
            `INSERT INTO order_attributions (
               order_id, model, campaign_id, touch_snapshot, attribution_window_days, definition_version
             ) VALUES (
               $1, 'assisted', $2, '{"source":"meta"}'::jsonb, 30, 1
             ) RETURNING id`,
            [orderId, campaignId],
          );
          expect(assistedRes.rows[0].id).toBeDefined();
        });
      });

      it('verifies direct session deletion while tracked checkout exists fails closed (§ 12)', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Setup visitor & session
          const visitorRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_visitors (subject_hash, first_seen_at, last_seen_at, expires_at)
             VALUES ('sub_checkout_tracked', NOW(), NOW(), NOW() + INTERVAL '30 days')
             RETURNING id`,
          );
          const visitorId = visitorRes.rows[0].id;

          const sessionRes = await client.query<{ id: string }>(
            `INSERT INTO analytics_sessions (visitor_id, session_hash, started_at, last_activity_at, consent_policy_version, landing_path, device_class, expires_at)
             VALUES ($1, 'ses_checkout_tracked', NOW(), NOW(), 'v1', '/checkout', 'desktop', NOW() + INTERVAL '1 hour')
             RETURNING id`,
            [visitorId],
          );
          const sessionId = sessionRes.rows[0].id;

          // Setup user & customer
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, phone, status, password_hash)
             VALUES ('track_check@test.local', '+8801700000089', 'active', 'hash')
             RETURNING id`,
          );
          const userId = userRes.rows[0].id;

          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, full_name)
             VALUES ($1, 'Tracked Checkout Shopper')
             RETURNING id`,
            [userId],
          );
          const customerId = custRes.rows[0].id;

          // Insert tracked checkout_attempt referencing this session
          const checkoutRes = await client.query<{ id: string }>(
            `INSERT INTO checkout_attempts (
               conversion_session_id, conversion_context, customer_id,
               idempotency_key, request_hash, quoted_total_minor, quote_snapshot,
               currency, status, expires_at, updated_at
             ) VALUES (
               $1, '{"schema_version":1,"state":"tracked","consent_policy_version":"v1"}'::jsonb, $2,
               'idemp_track_checkout_001', 'req_hash_track_001', 50000, '{"items":[]}'::jsonb,
               'BDT', 'submitted', NOW() + INTERVAL '1 hour', NOW()
             ) RETURNING id`,
            [sessionId, customerId],
          );
          const checkoutId = checkoutRes.rows[0].id;
          expect(checkoutId).toBeDefined();

          // Direct session deletion MUST fail closed because setting conversion_session_id = NULL
          // violates checkout_attempts_conversion_context_tracked_check
          await expect(
            client.query(`DELETE FROM analytics_sessions WHERE id = $1`, [
              sessionId,
            ]),
          ).rejects.toThrow(
            /checkout_attempts_conversion_context_tracked_check/,
          );

          // When checkout is atomically updated to summarized (clearing session and policy version),
          // session deletion succeeds cleanly
          await client.query(
            `UPDATE checkout_attempts
             SET conversion_session_id = NULL,
                 conversion_context = '{"schema_version":1,"state":"summarized"}'::jsonb
             WHERE id = $1`,
            [checkoutId],
          );

          const deleteRes = await client.query(
            `DELETE FROM analytics_sessions WHERE id = $1`,
            [sessionId],
          );
          expect(deleteRes.rowCount).toBe(1);
        });
      });

      it('verifies all 3 closed forward foreign keys enforce relational integrity', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // 1. checkout_attempts.conversion_session_id -> analytics_sessions(id)
          const fakeSessionId = '00000000-0000-0000-0000-000000000099';
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, phone, status, password_hash)
             VALUES ('fwd_fk_user@test.local', '+8801700000090', 'active', 'hash')
             RETURNING id`,
          );
          const custRes = await client.query<{ id: string }>(
            `INSERT INTO customer_profiles (user_id, full_name)
             VALUES ($1, 'Fwd FK Shopper')
             RETURNING id`,
            [userRes.rows[0].id],
          );

          await expect(
            client.query(
              `INSERT INTO checkout_attempts (
                 conversion_session_id, conversion_context, customer_id,
                 idempotency_key, request_hash, quoted_total_minor, quote_snapshot,
                 currency, status, expires_at, updated_at
               ) VALUES (
                 $1, '{"schema_version":1,"state":"tracked","consent_policy_version":"v1"}'::jsonb, $2,
                 'idemp_fk_test_001', 'req_hash_fk_001', 50000, '{"items":[]}'::jsonb,
                 'BDT', 'submitted', NOW() + INTERVAL '1 hour', NOW()
               )`,
              [fakeSessionId, custRes.rows[0].id],
            ),
          ).rejects.toThrow(/checkout_attempts_conversion_session_id_fk/);

          // 2. retention_evidence.aggregation_batch_id -> aggregation_batches(id)
          const fakeBatchId = '00000000-0000-0000-0000-000000000088';
          await expect(
            client.query(
              `INSERT INTO retention_evidence (
                 policy_id, aggregation_batch_id, record_count, evidence_hash, verified_at
               ) VALUES (
                 'ret_policy_001', $1, 100, 'evidence_hash_123', NOW()
               )`,
              [fakeBatchId],
            ),
          ).rejects.toThrow(/retention_evidence_aggregation_batch_id_fk/);

          // 3. homepage_section_targets.review_id -> reviews(id)
          const fakeReviewId = '00000000-0000-0000-0000-000000000077';
          const sectionRes = await client.query<{ id: string }>(
            `INSERT INTO homepage_sections (section_key, title, section_type, display_order, active)
             VALUES ('hero_reviews', 'Customer Voices', 'review_grid', 1, true)
             RETURNING id`,
          );
          const sectionId = sectionRes.rows[0].id;

          await expect(
            client.query(
              `INSERT INTO homepage_section_targets (
                 section_id, target_type, review_id, display_order
               ) VALUES (
                 $1, 'review', $2, 1
               )`,
              [sectionId, fakeReviewId],
            ),
          ).rejects.toThrow(/homepage_section_targets_review_id_fk/);
        });
      });

      it('verifies expenses and campaign spend 1-to-1 linkage and bounds', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();

        await withTestRollback(db, async (client) => {
          // Create staff
          const userRes = await client.query<{ id: string }>(
            `INSERT INTO users (email, phone, status, password_hash)
             VALUES ('staff_finance@test.local', '+8801700000091', 'active', 'hash')
             RETURNING id`,
          );
          const staffRes = await client.query<{ id: string }>(
            `INSERT INTO staff_profiles (user_id, full_name, staff_role)
             VALUES ($1, 'Finance Manager', 'admin')
             RETURNING id`,
            [userRes.rows[0].id],
          );
          const staffId = staffRes.rows[0].id;

          // Create campaign
          const campRes = await client.query<{ id: string }>(
            `INSERT INTO campaigns (name, slug, channel, status, started_at, ends_at, budget_minor)
             VALUES ('Winter Ads', 'winter-ads-008', 'google', 'active', NOW(), NOW() + INTERVAL '10 days', 5000000)
             RETURNING id`,
          );
          const campaignId = campRes.rows[0].id;

          // 1. Insert valid expense
          const expRes = await client.query<{ id: string }>(
            `INSERT INTO expenses (
               category, amount_minor, currency, incurred_on,
               entered_by_staff_id, description, status
             ) VALUES (
               'advertising', 250000, 'BDT', CURRENT_DATE,
               $1, 'Google Ads November invoice', 'posted'
             ) RETURNING id`,
            [staffId],
          );
          const expenseId = expRes.rows[0].id;

          // 2. Reject expense with amount_minor <= 0
          await expect(
            client.query(
              `INSERT INTO expenses (
                 category, amount_minor, currency, incurred_on,
                 entered_by_staff_id, description, status
               ) VALUES (
                 'advertising', 0, 'BDT', CURRENT_DATE,
                 $1, 'Invalid zero expense', 'draft'
               )`,
              [staffId],
            ),
          ).rejects.toThrow(/expenses_amount_minor_check/);

          // 3. Insert valid campaign_spend referencing the expense
          const spendRes = await client.query<{ id: string }>(
            `INSERT INTO campaign_spend (
               campaign_id, expense_id, spend_date, amount_minor, currency, source, external_key
             ) VALUES (
               $1, $2, CURRENT_DATE, 250000, 'BDT', 'google_ads_api', 'inv_google_nov_001'
             ) RETURNING id`,
            [campaignId, expenseId],
          );
          expect(spendRes.rows[0].id).toBeDefined();

          // 4. Reject second campaign_spend referencing the same expense (1-to-1 unique)
          await expect(
            client.query(
              `INSERT INTO campaign_spend (
                 campaign_id, expense_id, spend_date, amount_minor, currency, source, external_key
               ) VALUES (
                 $1, $2, CURRENT_DATE, 250000, 'BDT', 'google_ads_api', 'inv_google_nov_002'
               )`,
              [campaignId, expenseId],
            ),
          ).rejects.toThrow(/campaign_spend_expense_id_unique/);
        });
      });
    });
  });
});
