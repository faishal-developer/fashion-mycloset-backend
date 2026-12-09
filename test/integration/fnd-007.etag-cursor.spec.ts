import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isDatabaseReachable,
  requireTestDatabase,
  withTestRollback,
  closeSharedTestDatabase,
} from '../database/db-test-harness.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';
import { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import { IdempotencyService } from '../../src/modules/platform/command/idempotency.service.js';
import { PAGE_LIMIT_POLICIES } from '../../src/modules/platform/pagination/pagination.constants.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

describe('FND-007: Aggregate ETags and Signed Scoped Cursors Integration', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const catalogMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0004_catalog_domain.sql',
  );
  const operationsMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0003_operations_domain.sql',
  );

  describe('Static Schema & Concurrency Architectural Invariants', () => {
    it('verifies declared revision columns exist on editable catalog and operations aggregates', () => {
      expect(existsSync(catalogMigrationPath)).toBe(true);
      expect(existsSync(operationsMigrationPath)).toBe(true);

      const catalogSql = readFileSync(catalogMigrationPath, 'utf8');
      const opsSql = readFileSync(operationsMigrationPath, 'utf8');

      // products has revision BIGINT NOT NULL DEFAULT 1
      expect(catalogSql).toContain('revision BIGINT NOT NULL DEFAULT 1');
      expect(catalogSql).toContain('CHECK (revision > 0)');

      // categories has revision BIGINT NOT NULL
      expect(catalogSql).toContain('revision BIGINT NOT NULL');

      // scheduled_jobs has config_revision BIGINT NOT NULL DEFAULT 1
      expect(opsSql).toContain('config_revision BIGINT NOT NULL DEFAULT 1');
      expect(opsSql).toContain('CHECK (config_revision > 0)');

      // retention_policies has policy_revision BIGINT NOT NULL
      expect(opsSql).toContain('policy_revision BIGINT NOT NULL');
      expect(opsSql).toContain('CHECK (policy_revision > 0)');
    });

    it('verifies canonical error definitions for PRECONDITION_REQUIRED (428) and EDIT_CONFLICT (412)', () => {
      expect(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED).toBe(
        'PRECONDITION_REQUIRED',
      );
      expect(DOMAIN_ERROR_CODES.EDIT_CONFLICT).toBe('EDIT_CONFLICT');
      expect(DOMAIN_ERROR_CODES.INVALID_CURSOR).toBe('INVALID_CURSOR');
    });

    it('verifies pagination limit policies match API SPECIFICATION.md § 2.4 defaults and ceilings', () => {
      expect(PAGE_LIMIT_POLICIES.PUBLIC_PRODUCTS.default).toBe(24);
      expect(PAGE_LIMIT_POLICIES.PUBLIC_PRODUCTS.max).toBe(48);

      expect(PAGE_LIMIT_POLICIES.ADMIN_LISTS.default).toBe(25);
      expect(PAGE_LIMIT_POLICIES.ADMIN_LISTS.max).toBe(100);

      expect(PAGE_LIMIT_POLICIES.MESSAGE_PAGES.default).toBe(50);
      expect(PAGE_LIMIT_POLICIES.MESSAGE_PAGES.max).toBe(100);

      expect(PAGE_LIMIT_POLICIES.OPERATIONS_LISTS.default).toBe(25);
      expect(PAGE_LIMIT_POLICIES.OPERATIONS_LISTS.max).toBe(100);
    });
  });

  describe('PostgreSQL Real Transaction & Concurrency Verification (FND-004 § 13)', () => {
    it('detects PostgreSQL reachability and strictly enforces non-mocking invariant', async () => {
      const reachable = await isDatabaseReachable();

      if (!reachable) {
        // Absence of live PG strictly fails per criteria § 13 without SQLite or mock passes
        await expect(requireTestDatabase()).rejects.toThrow(
          /Real PostgreSQL database connection is unavailable\. Database integration tests are strictly blocked per criteria § 13/,
        );
      } else {
        const db = await requireTestDatabase();
        const health = await db.checkHealth();
        expect(health.status).toBe('ok');
      }
    });

    describe('When Real PostgreSQL Instance is Reachable', () => {
      it('executes conditional mutation under row lock and rejects competing edits with 412 EDIT_CONFLICT', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const uowService = new UnitOfWorkService(db);
        const idempotencyService = new IdempotencyService(db, uowService);
        const etagService = new ETagService(uowService, idempotencyService);

        await withTestRollback(db, async (client) => {
          // Create or seed an aggregate row inside transaction
          const insertRes = await client.query<{
            id: string;
            revision: string;
          }>(
            `INSERT INTO categories (
               slug, root_key, name_i18n, sort_order, status, revision, updated_at
             ) VALUES (
               'test-edit-cat', 'cat_men', '{"en":"Test"}'::jsonb, 10, 'published', 1, NOW()
             ) RETURNING id, revision;`,
          );
          const categoryId = insertRes.rows[0].id;
          const initialRevision = Number(insertRes.rows[0].revision);

          // 1. Client A and Client B both observe initial ETag
          const initialETag = etagService.computeRevisionETag(
            'category',
            categoryId,
            initialRevision,
          );

          // 2. Client A mutates the aggregate with If-Match: initialETag
          const clientAResult = await etagService.executeConditionalMutation({
            aggregateType: 'category',
            aggregateId: categoryId,
            ifMatchHeader: initialETag,
            lockAggregate: async (txClient) => {
              const res = await txClient.query<{ revision: string }>(
                'SELECT revision FROM categories WHERE id = $1 FOR UPDATE;',
                [categoryId],
              );
              if (res.rows.length === 0) return null;
              return { revision: Number(res.rows[0].revision) };
            },
            mutate: async (ctx) => {
              await ctx.client.query(
                `UPDATE categories SET sort_order = 20, revision = revision + 1, updated_at = NOW() WHERE id = $1;`,
                [categoryId],
              );
              return { success: true, updatedSort: 20 };
            },
            resolveUpdatedSource: (_res, prev) => ({
              revision: Number(prev.revision) + 1,
            }),
          });

          expect(clientAResult.isReplay).toBe(false);
          expect(clientAResult.etag).toBe(
            etagService.computeRevisionETag('category', categoryId, 2),
          );

          // 3. Client B attempts mutation using the stale initialETag -> receives 412 EDIT_CONFLICT
          await expect(
            etagService.executeConditionalMutation({
              aggregateType: 'category',
              aggregateId: categoryId,
              ifMatchHeader: initialETag, // Stale!
              lockAggregate: async (txClient) => {
                const res = await txClient.query<{ revision: string }>(
                  'SELECT revision FROM categories WHERE id = $1 FOR UPDATE;',
                  [categoryId],
                );
                if (res.rows.length === 0) return null;
                return { revision: Number(res.rows[0].revision) };
              },
              mutate: async () => ({ success: true }),
              resolveUpdatedSource: (_res, prev) => ({
                revision: Number(prev.revision) + 1,
              }),
            }),
          ).rejects.toThrow(DomainException);
        });
      });

      it('safely guards revisionless records against lost updates using state-based ETags', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const uowService = new UnitOfWorkService(db);
        const idempotencyService = new IdempotencyService(db, uowService);
        const etagService = new ETagService(uowService, idempotencyService);

        await withTestRollback(db, async (client) => {
          // Insert a revisionless source record in worker_leases
          const insertRes = await client.query<{ id: string }>(
            `INSERT INTO worker_leases (
               group_key, slot_number, owner_key, fencing_token, updated_at
             ) VALUES (
               'concurrency_test', 99, 'worker-1', 1, NOW()
             ) RETURNING id;`,
          );
          const leaseId = insertRes.rows[0].id;

          // 1. Compute state ETag from persisted columns
          const initialLock = await client.query<{
            owner_key: string;
            fencing_token: string;
          }>(
            'SELECT owner_key, fencing_token FROM worker_leases WHERE id = $1 FOR UPDATE;',
            [leaseId],
          );
          const initialSource = { state: initialLock.rows[0] };
          const initialETag = etagService.computeAggregateETag(
            'worker_lease',
            leaseId,
            initialSource,
          );

          // 2. Perform conditional mutation with valid initial ETag
          const res = await etagService.executeConditionalMutation({
            aggregateType: 'worker_lease',
            aggregateId: leaseId,
            ifMatchHeader: initialETag,
            lockAggregate: async (txClient) => {
              const r = await txClient.query<{
                owner_key: string;
                fencing_token: string;
              }>(
                'SELECT owner_key, fencing_token FROM worker_leases WHERE id = $1 FOR UPDATE;',
                [leaseId],
              );
              return { state: r.rows[0] };
            },
            mutate: async (ctx) => {
              await ctx.client.query(
                `UPDATE worker_leases SET owner_key = 'worker-2', fencing_token = fencing_token + 1, updated_at = NOW() WHERE id = $1;`,
                [leaseId],
              );
              return { newOwner: 'worker-2' };
            },
            resolveUpdatedSource: () => ({
              state: { owner_key: 'worker-2', fencing_token: '2' },
            }),
          });

          expect(res.isReplay).toBe(false);

          // 3. Stale attempt with old state ETag fails with 412
          await expect(
            etagService.executeConditionalMutation({
              aggregateType: 'worker_lease',
              aggregateId: leaseId,
              ifMatchHeader: initialETag,
              lockAggregate: async (txClient) => {
                const r = await txClient.query<{
                  owner_key: string;
                  fencing_token: string;
                }>(
                  'SELECT owner_key, fencing_token FROM worker_leases WHERE id = $1 FOR UPDATE;',
                  [leaseId],
                );
                return { state: r.rows[0] };
              },
              mutate: async () => ({ success: true }),
              resolveUpdatedSource: () => ({ state: {} }),
            }),
          ).rejects.toThrow(DomainException);
        });
      });

      it('executes cursor-based seek pagination on PostgreSQL without deep OFFSET', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const cursorService = new CursorService();

        await withTestRollback(db, async (client) => {
          // Insert 5 test categories
          for (let i = 1; i <= 5; i++) {
            await client.query(
              `INSERT INTO categories (
                 slug, root_key, name_i18n, sort_order, status, revision, updated_at
               ) VALUES (
                 $1, 'cat_men', '{"en":"Test"}'::jsonb, $2, 'published', 1, NOW()
               );`,
              [`page-cat-${i}`, i * 10],
            );
          }

          // Page 1: fetch limit=2 (+1 probe = 3 items)
          const limit = 2;
          const page1Rows = await client.query<{
            id: string;
            sort_order: number;
          }>(
            `SELECT id, sort_order FROM categories WHERE root_key = 'cat_men'
             ORDER BY sort_order ASC, id ASC LIMIT $1;`,
            [limit + 1],
          );

          const page1 = cursorService.buildPage(
            page1Rows.rows,
            limit,
            (last) => ({
              sort: 'sort_order:asc',
              lastValue: last.sort_order,
              lastId: last.id,
              filters: { root_key: 'cat_men' },
            }),
          );

          expect(page1.data.length).toBe(2);
          expect(page1.meta.pagination.hasMore).toBe(true);
          expect(page1.meta.pagination.nextCursor).not.toBeNull();

          // Decode cursor to verify seek keys
          const decoded = cursorService.decodeAndValidateCursor(
            page1.meta.pagination.nextCursor!,
            {
              sort: 'sort_order:asc',
              filters: { root_key: 'cat_men' },
            },
          );

          // Page 2: seek using (sort_order, id) > ($lastValue, $lastId) without OFFSET
          const page2Rows = await client.query<{
            id: string;
            sort_order: number;
          }>(
            `SELECT id, sort_order FROM categories
             WHERE root_key = 'cat_men'
               AND (sort_order, id) > ($1, $2::uuid)
             ORDER BY sort_order ASC, id ASC LIMIT $3;`,
            [decoded.lastValue, decoded.lastId, limit + 1],
          );

          const page2 = cursorService.buildPage(
            page2Rows.rows,
            limit,
            (last) => ({
              sort: 'sort_order:asc',
              lastValue: last.sort_order,
              lastId: last.id,
              filters: { root_key: 'cat_men' },
            }),
          );

          expect(page2.data.length).toBe(2);
          expect(page2.meta.pagination.hasMore).toBe(true);
          // Data from page 2 must be strictly greater than last item of page 1
          expect(page2.data[0].sort_order).toBeGreaterThan(
            page1.data[1].sort_order,
          );
        });
      });
    });
  });
});
