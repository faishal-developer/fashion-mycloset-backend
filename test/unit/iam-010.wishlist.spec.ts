import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  validateWishlistPutInput,
  validateWishlistQueryInput,
} from '../../src/modules/identity/customer-wishlist/customer-wishlist.dto.js';
import { CustomerWishlistService } from '../../src/modules/identity/customer-wishlist/customer-wishlist.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';

describe('IAM-010: Customer Wishlist Unit Tests', () => {
  describe('Input Validation', () => {
    it('accepts empty/undefined body as null variantId', () => {
      expect(validateWishlistPutInput(undefined)).toEqual({ variantId: null });
      expect(validateWishlistPutInput(null)).toEqual({ variantId: null });
      expect(validateWishlistPutInput({})).toEqual({ variantId: null });
    });

    it('rejects non-object body', () => {
      expect(() => validateWishlistPutInput('string')).toThrow(DomainException);
      expect(() => validateWishlistPutInput([1, 2, 3])).toThrow(
        DomainException,
      );
    });

    it('rejects forbidden extraneous fields to prevent mass assignment', () => {
      expect(() =>
        validateWishlistPutInput({
          variantId: '11111111-1111-1111-1111-111111111111',
          customerId: '22222222-2222-2222-2222-222222222222', // forbidden
        }),
      ).toThrow(DomainException);
    });

    it('validates variantId must be a valid UUID or null', () => {
      expect(() =>
        validateWishlistPutInput({
          variantId: 'not-a-valid-uuid',
        }),
      ).toThrow(DomainException);

      const valid = validateWishlistPutInput({
        variantId: '11111111-1111-4111-8111-111111111111',
      });
      expect(valid.variantId).toBe('11111111-1111-4111-8111-111111111111');
    });

    it('validates query pagination: cursor and limit (1..50)', () => {
      expect(validateWishlistQueryInput({})).toEqual({ limit: 20 });
      expect(validateWishlistQueryInput({ limit: '30' })).toEqual({
        limit: 30,
      });
      expect(() => validateWishlistQueryInput({ limit: 0 })).toThrow(
        DomainException,
      );
      expect(() => validateWishlistQueryInput({ limit: 51 })).toThrow(
        DomainException,
      );
      expect(() => validateWishlistQueryInput({ cursor: '' })).toThrow(
        DomainException,
      );
    });
  });

  describe('CustomerWishlistService Operations', () => {
    let service: CustomerWishlistService;
    let mockDb: {
      query: ReturnType<typeof vi.fn>;
    };
    let mockCursorService: {
      decodeAndValidateCursor: ReturnType<typeof vi.fn>;
      buildPage: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      mockDb = {
        query: vi.fn(),
      };
      mockCursorService = {
        decodeAndValidateCursor: vi.fn(),
        buildPage: vi.fn((items, _limit) => ({
          data: items,
          meta: {
            pagination: {
              limit: 20,
              nextCursor: null,
              hasMore: false,
            },
          },
        })),
      };

      service = new CustomerWishlistService(
        mockDb as unknown as DatabaseService,
        mockCursorService as unknown as CursorService,
      );
    });

    it('resolveCustomerId throws 404 NOT_FOUND when customer profile does not exist', async () => {
      mockDb.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(service.resolveCustomerId('user-uuid-1')).rejects.toThrow(
        DomainException,
      );
    });

    it('upsertWishlistItem throws 404 NOT_FOUND if product does not exist in products table', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }); // product check

      await expect(
        service.upsertWishlistItem(
          'user-uuid-1',
          '00000000-0000-0000-0000-000000000000',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('upsertWishlistItem throws 422 VALIDATION_FAILED if variant does not belong to product', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'prod-uuid-1' }] }) // product check
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }); // variant check mismatch

      await expect(
        service.upsertWishlistItem(
          'user-uuid-1',
          'prod-uuid-1',
          'var-foreign-product',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('upsertWishlistItem upserts wishlist item and returns safe ProductCard without cost leakage', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'prod-uuid-1' }] }) // product exists
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'var-uuid-1' }] }) // variant belongs to product
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'wishlist-uuid-1',
              customer_id: 'cust-profile-uuid',
              product_id: 'prod-uuid-1',
              variant_id: 'var-uuid-1',
              created_at: new Date('2026-10-26T10:00:00Z'),
            },
          ],
        }) // upsert query
        // bulk projection queries:
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'prod-uuid-1',
              status: 'published',
              brand_id: 'brand-uuid-1',
              primary_category_id: 'cat-uuid-1',
              video_thumbnail_asset_id: null,
            },
          ],
        }) // products
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              product_id: 'prod-uuid-1',
              locale: 'en',
              title: 'Linen Panjabi',
              slug: 'linen-panjabi',
            },
          ],
        }) // translations
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'brand-uuid-1',
              name: 'Paikari Classic',
              slug: 'paikari-classic',
            },
          ],
        }) // brands
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'cat-uuid-1',
              name: 'Men',
              slug: 'men',
            },
          ],
        }) // categories
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              product_id: 'prod-uuid-1',
              min_price: '185000',
              min_compare_at: '210000',
              has_stock: true,
            },
          ],
        }); // variants

      const res = await service.upsertWishlistItem(
        'user-uuid-1',
        'prod-uuid-1',
        'var-uuid-1',
      );

      expect(res.id).toBe('wishlist-uuid-1');
      expect(res.variantId).toBe('var-uuid-1');
      expect(res.product.title).toBe('Linen Panjabi');
      expect(res.product.slug).toBe('linen-panjabi');
      expect(res.product.brand?.name).toBe('Paikari Classic');
      expect(res.product.primaryCategory.name).toBe('Men');
      expect(res.product.priceFromMinor).toBe(185000);
      expect(res.product.compareAtMinor).toBe(210000);
      expect(res.product.inStock).toBe(true);

      // Verify ZERO cost leakage
      expect((res.product as any).base_cost_minor).toBeUndefined();
      expect((res.product as any).costMinor).toBeUndefined();
    });

    it('upsertWishlistItem handles archived products safely with inStock: false', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'prod-archived-1' }],
        }) // product exists
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'wishlist-uuid-2',
              customer_id: 'cust-profile-uuid',
              product_id: 'prod-archived-1',
              variant_id: null,
              created_at: new Date('2026-10-26T10:00:00Z'),
            },
          ],
        }) // upsert query
        // bulk projection queries:
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'prod-archived-1',
              status: 'archived', // archived!
              brand_id: null,
              primary_category_id: 'cat-uuid-1',
              video_thumbnail_asset_id: null,
            },
          ],
        })
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              product_id: 'prod-archived-1',
              locale: 'en',
              title: 'Archived Silk Shirt',
              slug: 'archived-silk-shirt',
            },
          ],
        })
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cat-uuid-1', name: 'Men', slug: 'men' }],
        })
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              product_id: 'prod-archived-1',
              min_price: '150000',
              min_compare_at: null,
              has_stock: true,
            },
          ],
        });

      const res = await service.upsertWishlistItem(
        'user-uuid-1',
        'prod-archived-1',
      );

      expect(res.product.title).toBe('Archived Silk Shirt');
      expect(res.product.inStock).toBe(false); // archived products are never inStock
    });

    it('removeWishlistItem removes item idempotently with or without variantId', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({ rowCount: 1 }); // delete

      await service.removeWishlistItem('user-uuid-1', 'prod-uuid-1');

      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM wishlist_items'),
        ['cust-profile-uuid', 'prod-uuid-1'],
      );

      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({ rowCount: 1 }); // delete with variant

      await service.removeWishlistItem(
        'user-uuid-1',
        'prod-uuid-1',
        'var-uuid-1',
      );

      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM wishlist_items'),
        ['cust-profile-uuid', 'prod-uuid-1', 'var-uuid-1'],
      );
    });

    it('listWishlist returns paginated Page of WishlistEntry', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // customerId
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'wishlist-uuid-1',
              customer_id: 'cust-profile-uuid',
              product_id: 'prod-uuid-1',
              variant_id: null,
              created_at: new Date('2026-10-26T10:00:00Z'),
            },
          ],
        }) // wishlist rows
        // bulk projection:
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'prod-uuid-1',
              status: 'published',
              brand_id: null,
              primary_category_id: 'cat-uuid-1',
              video_thumbnail_asset_id: null,
            },
          ],
        })
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              product_id: 'prod-uuid-1',
              locale: 'en',
              title: 'Cotton T-Shirt',
              slug: 'cotton-t-shirt',
            },
          ],
        })
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cat-uuid-1', name: 'Casual', slug: 'casual' }],
        })
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              product_id: 'prod-uuid-1',
              min_price: '50000',
              min_compare_at: null,
              has_stock: true,
            },
          ],
        });

      const res = await service.listWishlist('user-uuid-1', { limit: 10 });

      expect(res.data.length).toBe(1);
      expect(res.data[0].product.title).toBe('Cotton T-Shirt');
      expect(res.data[0].product.inStock).toBe(true);
    });
  });
});
