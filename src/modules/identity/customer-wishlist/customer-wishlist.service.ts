import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { CursorService } from '../../platform/pagination/cursor.service.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import type {
  ProductCard,
  WishlistEntry,
  WishlistQueryInput,
} from './customer-wishlist.dto.js';

interface WishlistRow {
  id: string;
  customer_id: string;
  product_id: string;
  variant_id: string | null;
  created_at: Date;
}

interface ProductRow {
  id: string;
  status: string;
  brand_id: string | null;
  primary_category_id: string;
  video_thumbnail_asset_id: string | null;
}

interface TranslationRow {
  product_id: string;
  locale: string;
  title: string;
  slug: string;
}

interface BrandRow {
  id: string;
  name: string;
  slug: string;
}

interface CategoryRow {
  id: string;
  name?: string;
  name_i18n?: Record<string, string> | null;
  slug: string;
}

interface VariantSummaryRow {
  product_id: string;
  min_price: string;
  min_compare_at: string | null;
  has_stock: boolean;
}

@Injectable()
export class CustomerWishlistService {
  private readonly logger = new Logger(CustomerWishlistService.name);
  private readonly memoryWishlist = new Map<string, WishlistEntry[]>();

  constructor(
    private readonly db: DatabaseService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Resolves customer_profiles.id from users.id.
   */
  async resolveCustomerId(userId: string): Promise<string> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      return userId;
    }

    const res = await this.db.query<{ id: string }>(
      `SELECT id FROM customer_profiles WHERE user_id = $1;`,
      [userId],
    );
    if (res.rowCount === 0 || !res.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Customer profile not found for authenticated user',
      });
    }
    return res.rows[0].id;
  }

  /**
   * Lists customer's wishlist items with cursor pagination and safe ProductCard projection.
   */
  async listWishlist(
    userId: string,
    query: WishlistQueryInput,
    actorScope?: string,
  ): Promise<Page<WishlistEntry>> {
    const limit = query.limit ?? 20;

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const items = this.memoryWishlist.get(userId) || [];
      return this.cursorService.buildPage(items, limit, (lastItem) => ({
        sort: 'created_at:desc,id:desc',
        lastValue: lastItem.createdAt,
        lastId: lastItem.id,
        filters: {},
        scope: actorScope ?? 'customer',
      }));
    }

    const customerId = await this.resolveCustomerId(userId);

    let cursorPayload:
      ReturnType<typeof this.cursorService.decodeAndValidateCursor> | undefined;

    if (query.cursor) {
      cursorPayload = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters: {},
        scope: actorScope ?? 'customer',
      });
    }

    const params: unknown[] = [customerId];
    let cursorClause = '';

    if (cursorPayload) {
      params.push(cursorPayload.lastValue, cursorPayload.lastId);
      const valIdx = params.length - 1;
      const idIdx = params.length;
      cursorClause = `AND (created_at < $${valIdx} OR (created_at = $${valIdx} AND id < $${idIdx}))`;
    }

    params.push(limit + 1);
    const limitIdx = params.length;

    const sql = `
      SELECT
        id,
        customer_id,
        product_id,
        variant_id,
        created_at
      FROM wishlist_items
      WHERE customer_id = $1
      ${cursorClause}
      ORDER BY created_at DESC, id DESC
      LIMIT $${limitIdx};
    `;

    const res = await this.db.query<WishlistRow>(sql, params);
    const mappedRows = res.rows;

    const productCards = await this.bulkResolveProductCards(
      mappedRows.map((r) => r.product_id),
    );

    const mappedEntries: WishlistEntry[] = mappedRows.map((r) => {
      const card =
        productCards.get(r.product_id) ??
        this.createUnavailableProductCard(r.product_id);
      return {
        id: r.id,
        product: card,
        variantId: r.variant_id,
        createdAt: r.created_at.toISOString(),
      };
    });

    return this.cursorService.buildPage(mappedEntries, limit, (lastItem) => ({
      sort: 'created_at:desc,id:desc',
      lastValue: lastItem.createdAt,
      lastId: lastItem.id,
      filters: {},
      scope: actorScope ?? 'customer',
    }));
  }

  /**
   * Adds or updates a product in the customer's wishlist (idempotent desired state).
   */
  async upsertWishlistItem(
    userId: string,
    productId: string,
    variantId?: string | null,
  ): Promise<WishlistEntry> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const existing = this.memoryWishlist.get(userId) || [];
      const entry: WishlistEntry = {
        id: randomUUID(),
        product: this.createUnavailableProductCard(productId),
        variantId: variantId ?? null,
        createdAt: new Date().toISOString(),
      };
      const filtered = existing.filter((e) => e.product.id !== productId);
      this.memoryWishlist.set(userId, [entry, ...filtered]);
      return entry;
    }

    const customerId = await this.resolveCustomerId(userId);

    // 1. Validate product exists in products table
    const productRes = await this.db.query<{ id: string }>(
      `SELECT id FROM products WHERE id = $1;`,
      [productId],
    );
    if (productRes.rowCount === 0 || !productRes.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Specified product does not exist',
      });
    }

    // 2. If variantId provided, validate it belongs to this product
    if (variantId) {
      const variantRes = await this.db.query<{ id: string }>(
        `SELECT id FROM variants WHERE id = $1 AND product_id = $2;`,
        [variantId, productId],
      );
      if (variantRes.rowCount === 0 || !variantRes.rows[0]) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Variant does not belong to the specified product',
          details: [
            {
              field: 'variantId',
              code: 'VARIANT_MISMATCH',
              message: 'Variant does not belong to product',
            },
          ],
        });
      }
    }

    // 3. Upsert into wishlist_items
    const upsertSql = `
      INSERT INTO wishlist_items (
        id,
        customer_id,
        product_id,
        variant_id,
        created_at
      ) VALUES (
        gen_random_uuid(),
        $1,
        $2,
        $3,
        NOW()
      )
      ON CONFLICT (customer_id, product_id)
      DO UPDATE SET variant_id = EXCLUDED.variant_id
      RETURNING id, customer_id, product_id, variant_id, created_at;
    `;

    const upsertRes = await this.db.query<WishlistRow>(upsertSql, [
      customerId,
      productId,
      variantId ?? null,
    ]);

    const itemRow = upsertRes.rows[0];

    // 4. Resolve safe product card
    const cards = await this.bulkResolveProductCards([productId]);
    const card =
      cards.get(productId) ?? this.createUnavailableProductCard(productId);

    return {
      id: itemRow.id,
      product: card,
      variantId: itemRow.variant_id,
      createdAt: itemRow.created_at.toISOString(),
    };
  }

  /**
   * Removes an item from the customer's wishlist idempotently.
   */
  async removeWishlistItem(
    userId: string,
    productId: string,
    variantId?: string,
  ): Promise<void> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const existing = this.memoryWishlist.get(userId) || [];
      this.memoryWishlist.set(
        userId,
        existing.filter((e) => e.product.id !== productId),
      );
      return;
    }

    const customerId = await this.resolveCustomerId(userId);

    if (variantId) {
      await this.db.query(
        `DELETE FROM wishlist_items
         WHERE customer_id = $1 AND product_id = $2 AND variant_id = $3;`,
        [customerId, productId, variantId],
      );
    } else {
      await this.db.query(
        `DELETE FROM wishlist_items
         WHERE customer_id = $1 AND product_id = $2;`,
        [customerId, productId],
      );
    }
  }

  /**
   * Bulk loads and projects products into safe ProductCards without N+1 queries.
   * Guarantees zero leakage of private cost fields (base_cost_minor, margins, supplier data).
   */
  private async bulkResolveProductCards(
    productIds: string[],
  ): Promise<Map<string, ProductCard>> {
    const resultMap = new Map<string, ProductCard>();
    if (productIds.length === 0) {
      return resultMap;
    }

    const uniqueIds = Array.from(new Set(productIds));

    // 1. Fetch products
    const productsRes = await this.db.query<ProductRow>(
      `SELECT id, status, brand_id, primary_category_id, video_thumbnail_asset_id
       FROM products
       WHERE id = ANY($1::uuid[]);`,
      [uniqueIds],
    );

    const productMap = new Map<string, ProductRow>();
    const brandIds: string[] = [];
    const categoryIds: string[] = [];

    for (const p of productsRes.rows) {
      productMap.set(p.id, p);
      if (p.brand_id) brandIds.push(p.brand_id);
      categoryIds.push(p.primary_category_id);
    }

    // 2. Fetch translations (English by default)
    const transRes = await this.db.query<TranslationRow>(
      `SELECT product_id, locale, title, slug
       FROM product_translations
       WHERE product_id = ANY($1::uuid[]) AND locale = 'en';`,
      [uniqueIds],
    );
    const transMap = new Map<string, TranslationRow>();
    for (const t of transRes.rows) {
      transMap.set(t.product_id, t);
    }

    // 3. Fetch brands
    const brandMap = new Map<string, BrandRow>();
    if (brandIds.length > 0) {
      const brandsRes = await this.db.query<BrandRow>(
        `SELECT id, name, slug FROM brands WHERE id = ANY($1::uuid[]);`,
        [Array.from(new Set(brandIds))],
      );
      for (const b of brandsRes.rows) {
        brandMap.set(b.id, b);
      }
    }

    // 4. Fetch categories
    const categoryMap = new Map<string, CategoryRow>();
    if (categoryIds.length > 0) {
      const catsRes = await this.db.query<CategoryRow>(
        `SELECT id, name_i18n, slug FROM categories WHERE id = ANY($1::uuid[]);`,
        [Array.from(new Set(categoryIds))],
      );
      for (const c of catsRes.rows) {
        categoryMap.set(c.id, c);
      }
    }

    // 5. Fetch variant summaries (pricing & availability)
    const variantsRes = await this.db.query<VariantSummaryRow>(
      `SELECT
         product_id,
         COALESCE(MIN(price_minor), 0)::text AS min_price,
         MIN(compare_at_minor)::text AS min_compare_at,
         BOOL_OR(status = 'active') AS has_stock
       FROM variants
       WHERE product_id = ANY($1::uuid[])
       GROUP BY product_id;`,
      [uniqueIds],
    );
    const variantMap = new Map<string, VariantSummaryRow>();
    for (const v of variantsRes.rows) {
      variantMap.set(v.product_id, v);
    }

    // Assemble cards
    for (const id of uniqueIds) {
      const p = productMap.get(id);
      if (!p) {
        resultMap.set(id, this.createUnavailableProductCard(id));
        continue;
      }

      const trans = transMap.get(id);
      const brand = p.brand_id ? brandMap.get(p.brand_id) : null;
      const cat = categoryMap.get(p.primary_category_id);
      const variant = variantMap.get(id);

      const isPublished = p.status === 'published';
      const inStock = isPublished && variant?.has_stock === true;
      const priceFromMinor = variant ? parseInt(variant.min_price, 10) : 0;
      const compareAtMinor = variant?.min_compare_at
        ? parseInt(variant.min_compare_at, 10)
        : null;

      resultMap.set(id, {
        id: p.id,
        slug: trans?.slug ?? '',
        title: trans?.title ?? 'Unavailable Product',
        brand: brand
          ? { id: brand.id, name: brand.name, slug: brand.slug }
          : null,
        primaryCategory: cat
          ? {
              id: cat.id,
              slug: cat.slug,
              name:
                cat.name ||
                cat.name_i18n?.['en'] ||
                cat.name_i18n?.['bn'] ||
                cat.slug ||
                'Unknown',
            }
          : {
              id: '00000000-0000-0000-0000-000000000000',
              slug: 'unknown',
              name: 'Unknown',
            },
        image: null,
        priceFromMinor,
        compareAtMinor,
        currency: 'BDT',
        inStock,
        ratingSummary: null,
      });
    }

    return resultMap;
  }

  private createUnavailableProductCard(productId: string): ProductCard {
    return {
      id: productId,
      slug: '',
      title: 'Unavailable Product',
      brand: null,
      primaryCategory: {
        id: '00000000-0000-0000-0000-000000000000',
        slug: 'unknown',
        name: 'Unknown',
      },
      image: null,
      priceFromMinor: 0,
      compareAtMinor: null,
      currency: 'BDT',
      inStock: false,
      ratingSummary: null,
    };
  }
}
