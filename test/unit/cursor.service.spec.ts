import { describe, it, expect } from 'vitest';
import { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';
import { PAGE_LIMIT_POLICIES } from '../../src/modules/platform/pagination/pagination.constants.js';
import type { ActorScope } from '../../src/modules/platform/command/command-receipt.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('FND-007: CursorService (Unit Suite)', () => {
  const secretKey = 'test-cursor-signing-secret-key-32-characters-minimum';
  const cursorService = new CursorService({ secretKey });

  describe('encodeCursor and decodeAndValidateCursor', () => {
    it('encodes and decodes a valid cursor with full payload roundtrip', () => {
      const cursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: '2026-10-25T10:00:00.000Z',
        lastId: 'prod-uuid-999',
        filters: { categoryId: 'cat-1', inStock: true },
        scope: 'public',
      });

      expect(typeof cursor).toBe('string');
      expect(cursor).toContain('.');

      const payload = cursorService.decodeAndValidateCursor(cursor, {
        sort: 'created_at:desc',
        filters: { inStock: true, categoryId: 'cat-1' }, // Different key order
        scope: 'public',
      });

      expect(payload.v).toBe(1);
      expect(payload.sort).toBe('created_at:desc');
      expect(payload.lastValue).toBe('2026-10-25T10:00:00.000Z');
      expect(payload.lastId).toBe('prod-uuid-999');
      expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    });

    it('rejects tampered cursor payload with 400 INVALID_CURSOR', () => {
      const cursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: 'val-1',
        lastId: 'id-1',
      });

      const [encodedPayload, signature] = cursor.split('.');
      // Tamper with payload by replacing one character
      const tamperedPayload = 'A' + encodedPayload.slice(1);
      const tamperedCursor = `${tamperedPayload}.${signature}`;

      expect(() =>
        cursorService.decodeAndValidateCursor(tamperedCursor),
      ).toThrow(DomainException);

      try {
        cursorService.decodeAndValidateCursor(tamperedCursor);
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.INVALID_CURSOR);
        expect(err.getStatus()).toBe(400);
      }
    });

    it('rejects tampered HMAC signature with 400 INVALID_CURSOR', () => {
      const cursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: 'val-1',
        lastId: 'id-1',
      });

      const [encodedPayload, signature] = cursor.split('.');
      const tamperedSig =
        (signature[0] === 'a' ? 'b' : 'a') + signature.slice(1);
      const tamperedCursor = `${encodedPayload}.${tamperedSig}`;

      expect(() =>
        cursorService.decodeAndValidateCursor(tamperedCursor),
      ).toThrow(DomainException);
    });

    it('rejects expired cursor with 400 INVALID_CURSOR', () => {
      const expiredCursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: 'val-1',
        lastId: 'id-1',
        ttlSeconds: -10, // Expired 10 seconds ago
      });

      expect(() =>
        cursorService.decodeAndValidateCursor(expiredCursor),
      ).toThrow(DomainException);

      try {
        cursorService.decodeAndValidateCursor(expiredCursor);
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.INVALID_CURSOR);
        expect(err.message).toContain('expired');
      }
    });

    it('rejects cursor reuse when query filters have changed (Criteria § 11: changed cursor filters 400)', () => {
      const cursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: 'val-1',
        lastId: 'id-1',
        filters: { categoryId: 'clothing' },
      });

      // Attempting to reuse the cursor with different query filters
      expect(() =>
        cursorService.decodeAndValidateCursor(cursor, {
          sort: 'created_at:desc',
          filters: { categoryId: 'shoes' },
        }),
      ).toThrow(DomainException);

      try {
        cursorService.decodeAndValidateCursor(cursor, {
          sort: 'created_at:desc',
          filters: { categoryId: 'shoes' },
        });
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.INVALID_CURSOR);
        expect(err.message).toContain('changed query filters');
      }
    });

    it('normalizes query filters ignoring pagination controls (cursor, limit, sort, page) in filter hash', () => {
      const baseFilters = { search: 'polo', minPrice: 1000 };
      const filtersWithPaginationParams = {
        search: 'polo',
        minPrice: 1000,
        cursor: 'previous-cursor-token',
        limit: 25,
        sort: 'created_at:desc',
        page: 2,
      };

      const hash1 = cursorService.computeFiltersHash(baseFilters);
      const hash2 = cursorService.computeFiltersHash(
        filtersWithPaginationParams,
      );

      expect(hash1).toBe(hash2);
    });

    it('rejects cursor reuse when sort parameter changes', () => {
      const cursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: 'val-1',
        lastId: 'id-1',
      });

      expect(() =>
        cursorService.decodeAndValidateCursor(cursor, {
          sort: 'price_minor:asc',
        }),
      ).toThrow(DomainException);
    });

    it('rejects cursor reuse across different actor scopes (actor crossover prevention)', () => {
      const customerActorA: ActorScope = {
        actorType: 'customer',
        actorId: 'user-aaa-111',
      };
      const customerActorB: ActorScope = {
        actorType: 'customer',
        actorId: 'user-bbb-222',
      };

      const cursor = cursorService.encodeCursor({
        sort: 'created_at:desc',
        lastValue: 'val-1',
        lastId: 'id-1',
        scope: customerActorA,
      });

      // User A can decode their own cursor
      expect(() =>
        cursorService.decodeAndValidateCursor(cursor, {
          sort: 'created_at:desc',
          scope: customerActorA,
        }),
      ).not.toThrow();

      // User B cannot decode User A's cursor
      expect(() =>
        cursorService.decodeAndValidateCursor(cursor, {
          sort: 'created_at:desc',
          scope: customerActorB,
        }),
      ).toThrow(DomainException);

      // Public access cannot decode User A's cursor
      expect(() =>
        cursorService.decodeAndValidateCursor(cursor, {
          sort: 'created_at:desc',
          scope: 'public',
        }),
      ).toThrow(DomainException);
    });
  });

  describe('resolvePageLimit (API § 2.4 Bounds)', () => {
    it('bounds public products between 1 and 48, default 24', () => {
      const policy = PAGE_LIMIT_POLICIES.PUBLIC_PRODUCTS;

      expect(cursorService.resolvePageLimit(undefined, policy)).toBe(24);
      expect(cursorService.resolvePageLimit(0, policy)).toBe(24);
      expect(cursorService.resolvePageLimit(-5, policy)).toBe(24);
      expect(cursorService.resolvePageLimit(10, policy)).toBe(10);
      expect(cursorService.resolvePageLimit(48, policy)).toBe(48);
      expect(cursorService.resolvePageLimit(100, policy)).toBe(48);
    });

    it('bounds admin lists between 1 and 100, default 25', () => {
      const policy = PAGE_LIMIT_POLICIES.ADMIN_LISTS;

      expect(cursorService.resolvePageLimit(undefined, policy)).toBe(25);
      expect(cursorService.resolvePageLimit(50, policy)).toBe(50);
      expect(cursorService.resolvePageLimit(200, policy)).toBe(100);
    });
  });

  describe('buildPage (Page<T> envelope and hasMore seek)', () => {
    interface TestItem {
      id: string;
      createdAt: string;
    }

    const items: TestItem[] = [
      { id: '1', createdAt: '2026-10-25T01:00:00Z' },
      { id: '2', createdAt: '2026-10-25T02:00:00Z' },
      { id: '3', createdAt: '2026-10-25T03:00:00Z' },
    ];

    it('returns hasMore: false and nextCursor: null when fetched count <= limit', () => {
      const page = cursorService.buildPage(
        items.slice(0, 2),
        2, // limit is 2, items length is 2
        (last) => ({
          sort: 'created_at:desc',
          lastValue: last.createdAt,
          lastId: last.id,
        }),
      );

      expect(page.data.length).toBe(2);
      expect(page.meta.pagination.limit).toBe(2);
      expect(page.meta.pagination.hasMore).toBe(false);
      expect(page.meta.pagination.nextCursor).toBeNull();
    });

    it('slices data to limit and generates nextCursor for last item when fetched count > limit', () => {
      // 3 items fetched for limit 2 (the standard limit + 1 probe)
      const page = cursorService.buildPage(items, 2, (last) => ({
        sort: 'created_at:desc',
        lastValue: last.createdAt,
        lastId: last.id,
      }));

      expect(page.data.length).toBe(2);
      expect(page.data[0].id).toBe('1');
      expect(page.data[1].id).toBe('2');
      expect(page.meta.pagination.limit).toBe(2);
      expect(page.meta.pagination.hasMore).toBe(true);
      expect(page.meta.pagination.nextCursor).not.toBeNull();

      // Verify that nextCursor encodes the last sliced item ('2')
      const decoded = cursorService.decodeAndValidateCursor(
        page.meta.pagination.nextCursor!,
        { sort: 'created_at:desc' },
      );
      expect(decoded.lastId).toBe('2');
      expect(decoded.lastValue).toBe('2026-10-25T02:00:00Z');
    });
  });
});
