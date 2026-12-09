import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';

describe('CAT-007: Product-Card Resolution & Member Recommendations (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;

  // In-memory data store for mock DB
  const users = new Map<string, any>();
  const customerProfiles = new Map<string, any>();
  const authSessions = new Map<string, any>();
  const consentEvents: any[] = [];
  const categories = new Map<string, any>();
  const brands = new Map<string, any>();
  const products = new Map<string, any>();
  const productTranslations = new Map<string, any>();
  const productCategories = new Map<string, any>();
  const variants = new Map<string, any>();
  const inventoryBalances = new Map<string, any>();
  const mediaAssets = new Map<string, any>();
  const productMedia = new Map<string, any>();
  const orders: any[] = [];
  const orderItems: any[] = [];
  const productRankings = new Map<string, any>();

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const norm = sql.trim().replace(/\s+/g, ' ');

    if (
      norm.startsWith('BEGIN') ||
      norm.startsWith('COMMIT') ||
      norm.startsWith('ROLLBACK') ||
      norm.startsWith('SAVEPOINT')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 1. Auth Sessions
    if (norm.includes('FROM auth_sessions WHERE id = $1')) {
      const sid = params[0];
      const s = authSessions.get(sid);
      return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // 2. Users
    if (norm.includes('FROM users WHERE id = $1')) {
      const uid = params[0];
      const u = users.get(uid);
      return u ? { rows: [u], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // 3. Customer Profile
    if (norm.includes('FROM customer_profiles WHERE user_id = $1')) {
      const uid = params[0];
      const cp = Array.from(customerProfiles.values()).find(
        (p) => p.user_id === uid,
      );
      return cp ? { rows: [cp], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // 4. Privacy Consent Events
    if (norm.includes('FROM consent_events') && norm.includes('user_id = $1')) {
      const uid = params[0];
      const userEvents = consentEvents.filter((e) => e.user_id === uid);
      // Group by purpose, select latest
      const map = new Map<string, any>();
      for (const ev of userEvents) {
        if (!map.has(ev.purpose)) {
          map.set(ev.purpose, ev);
        } else {
          const existing = map.get(ev.purpose);
          if (new Date(ev.occurred_at) > new Date(existing.occurred_at)) {
            map.set(ev.purpose, ev);
          }
        }
      }
      return { rows: Array.from(map.values()), rowCount: map.size };
    }

    // 5. Delivered Order Categories
    if (
      norm.includes('FROM order_items oi JOIN orders o ON o.id = oi.order_id')
    ) {
      const customerId = params[0];
      const deliveredOrders = orders.filter(
        (o) =>
          o.customer_id === customerId && o.fulfillment_status === 'delivered',
      );
      const deliveredOrderIds = new Set(deliveredOrders.map((o) => o.id));
      const catIds = new Set<string>();
      for (const item of orderItems) {
        if (deliveredOrderIds.has(item.order_id)) {
          catIds.add(item.category_id);
        }
      }
      const rows = Array.from(catIds).map((catId) => ({ category_id: catId }));
      return { rows, rowCount: rows.length };
    }

    // 6. Product Cards Resolution (POST /catalog/product-cards)
    // Query pattern: WHERE p.id = ANY($2::uuid[]) AND p.status = 'published'
    if (
      norm.includes("WHERE p.id = ANY($2::uuid[]) AND p.status = 'published'")
    ) {
      const locale = params[0] || 'en';
      const requestedIds: string[] = params[1] || [];

      const rows: any[] = [];
      for (const id of requestedIds) {
        const prod = products.get(id);
        if (!prod || prod.status !== 'published') continue;

        const trans = Array.from(productTranslations.values()).find(
          (t) => t.product_id === id && t.locale === locale,
        );
        if (!trans) continue;

        const cat = categories.get(prod.primary_category_id);
        if (!cat || cat.status !== 'active') continue;

        const brand = prod.brand_id ? brands.get(prod.brand_id) : null;
        const pm = Array.from(productMedia.values()).find(
          (m) => m.product_id === id && m.is_primary && !m.variant_id,
        );
        const asset = pm ? mediaAssets.get(pm.asset_id) : null;

        const prodVariants = Array.from(variants.values()).filter(
          (v) => v.product_id === id && v.status === 'active',
        );
        const minPrice = prodVariants.reduce(
          (min, v) =>
            min === null || Number(v.price_minor) < min
              ? Number(v.price_minor)
              : min,
          null as number | null,
        );
        const maxCompare = prodVariants.reduce(
          (max, v) =>
            v.compare_at_minor &&
            (max === null || Number(v.compare_at_minor) > max)
              ? Number(v.compare_at_minor)
              : max,
          null as number | null,
        );

        let inStock = false;
        for (const v of prodVariants) {
          const ib = inventoryBalances.get(v.id);
          if (ib && ib.sellable_on_hand - ib.reserved_quantity > 0) {
            inStock = true;
            break;
          }
        }

        rows.push({
          id: prod.id,
          created_at: prod.created_at,
          slug: trans.slug,
          title: trans.title,
          primary_category_id: prod.primary_category_id,
          cat_slug: cat.slug,
          cat_name: cat.name_i18n,
          brand_id: brand ? brand.id : null,
          brand_name: brand ? brand.name : null,
          brand_slug: brand ? brand.slug : null,
          image_url: asset?.image_url || null,
          thumbnail_url: asset?.thumbnail_url || null,
          width: asset?.width || null,
          height: asset?.height || null,
          byte_size: asset?.byte_size || null,
          alt_i18n: pm?.alt_i18n || null,
          min_price: minPrice,
          max_compare: maxCompare,
          in_stock: inStock,
        });
      }

      return { rows, rowCount: rows.length };
    }

    // 7. Member Recommendations Query (Purchase Category or Fallback)
    // Matches recommendation or fallback query
    if (
      norm.includes('FROM products p JOIN product_translations pt') &&
      norm.includes('bestseller')
    ) {
      const locale = params[0] || 'en';
      const isCategoryFilter = norm.includes(
        'p.primary_category_id = ANY($2::uuid[])',
      );
      const targetCategoryIds: string[] = isCategoryFilter ? params[1] : [];
      const limit = isCategoryFilter ? params[2] : params[1];

      let candidateRows: any[] = [];

      for (const prod of products.values()) {
        if (prod.status !== 'published') continue;

        if (isCategoryFilter) {
          const matchesPrimary = targetCategoryIds.includes(
            prod.primary_category_id,
          );
          const matchesSec = Array.from(productCategories.values()).some(
            (pc) =>
              pc.product_id === prod.id &&
              targetCategoryIds.includes(pc.category_id),
          );
          if (!matchesPrimary && !matchesSec) continue;
        }

        const trans = Array.from(productTranslations.values()).find(
          (t) => t.product_id === prod.id && t.locale === locale,
        );
        if (!trans) continue;

        const cat = categories.get(prod.primary_category_id);
        if (!cat || cat.status !== 'active') continue;

        const prodVariants = Array.from(variants.values()).filter(
          (v) => v.product_id === prod.id && v.status === 'active',
        );

        let inStock = false;
        for (const v of prodVariants) {
          const ib = inventoryBalances.get(v.id);
          if (ib && ib.sellable_on_hand - ib.reserved_quantity > 0) {
            inStock = true;
            break;
          }
        }
        if (!inStock) continue; // Must be in-stock for recommendations

        const brand = prod.brand_id ? brands.get(prod.brand_id) : null;
        const pm = Array.from(productMedia.values()).find(
          (m) => m.product_id === prod.id && m.is_primary && !m.variant_id,
        );
        const asset = pm ? mediaAssets.get(pm.asset_id) : null;

        const minPrice = prodVariants.reduce(
          (min, v) =>
            min === null || Number(v.price_minor) < min
              ? Number(v.price_minor)
              : min,
          null as number | null,
        );
        const maxCompare = prodVariants.reduce(
          (max, v) =>
            v.compare_at_minor &&
            (max === null || Number(v.compare_at_minor) > max)
              ? Number(v.compare_at_minor)
              : max,
          null as number | null,
        );

        const ranking = productRankings.get(prod.id);
        const rankingPosition =
          ranking && ranking.ranking_kind === 'bestseller'
            ? ranking.position
            : 999999;

        candidateRows.push({
          id: prod.id,
          created_at: prod.created_at,
          slug: trans.slug,
          title: trans.title,
          primary_category_id: prod.primary_category_id,
          cat_slug: cat.slug,
          cat_name: cat.name_i18n,
          brand_id: brand ? brand.id : null,
          brand_name: brand ? brand.name : null,
          brand_slug: brand ? brand.slug : null,
          image_url: asset?.image_url || null,
          thumbnail_url: asset?.thumbnail_url || null,
          width: asset?.width || null,
          height: asset?.height || null,
          byte_size: asset?.byte_size || null,
          alt_i18n: pm?.alt_i18n || null,
          min_price: minPrice,
          max_compare: maxCompare,
          in_stock: true,
          ranking_position: rankingPosition,
        });
      }

      // Order by COALESCE(pr.position, 999999) ASC, p.created_at DESC, p.id DESC
      candidateRows.sort((a, b) => {
        if (a.ranking_position !== b.ranking_position) {
          return a.ranking_position - b.ranking_position;
        }
        const timeDiff =
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        if (timeDiff !== 0) return timeDiff;
        return b.id.localeCompare(a.id);
      });

      const sliced = candidateRows.slice(0, limit);
      return { rows: sliced, rowCount: sliced.length };
    }

    return { rows: [], rowCount: 0 };
  };

  beforeAll(async () => {
    const mockDbService = {
      isConfigured: () => true,
      query: handleQuery,
      pool: {
        query: handleQuery,
        connect: async () => ({ query: handleQuery, release: () => {} }),
        on: () => {},
      },
      getPool: () => mockDbService.pool as any,
      checkHealth: async () => ({ isHealthy: true, latencyMs: 1 }),
      getClient: async () => ({
        query: handleQuery,
        release: () => {},
      }),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDbService)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    tokenService = app.get(TokenService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  // Test Entities
  const customerId = randomUUID();
  const customerUserId = randomUUID();
  let customerAccessToken: string;

  const categoryClothingId = randomUUID();
  const categoryShoesId = randomUUID();
  const brandNikeId = randomUUID();

  const publishedProd1Id = randomUUID();
  const publishedProd2Id = randomUUID();
  const publishedProd3Id = randomUUID();
  const draftProdId = randomUUID();
  const archivedProdId = randomUUID();

  beforeEach(() => {
    users.clear();
    customerProfiles.clear();
    authSessions.clear();
    consentEvents.length = 0;
    categories.clear();
    brands.clear();
    products.clear();
    productTranslations.clear();
    productCategories.clear();
    variants.clear();
    inventoryBalances.clear();
    mediaAssets.clear();
    productMedia.clear();
    orders.length = 0;
    orderItems.length = 0;
    productRankings.clear();

    // 1. Setup Customer User & Session
    users.set(customerUserId, {
      id: customerUserId,
      status: 'active',
      auth_revision: 1,
      email_normalized: 'customer@example.com',
      created_at: new Date(),
      updated_at: new Date(),
    });

    customerProfiles.set(customerId, {
      id: customerId,
      user_id: customerUserId,
      display_name: 'Customer One',
      locale: 'en',
    });

    const sessionId = randomUUID();
    authSessions.set(sessionId, {
      id: sessionId,
      user_id: customerUserId,
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    });

    const { accessToken } = tokenService.issueTokenPair({
      userId: customerUserId,
      sessionId,
      audience: 'customer',
      authRevision: 1,
    });
    customerAccessToken = accessToken;

    // 2. Setup Categories & Brands
    categories.set(categoryClothingId, {
      id: categoryClothingId,
      slug: 'clothing',
      name_i18n: { en: 'Clothing', bn: 'পোশাক' },
      status: 'active',
      created_at: new Date(),
    });

    categories.set(categoryShoesId, {
      id: categoryShoesId,
      slug: 'shoes',
      name_i18n: { en: 'Shoes', bn: 'জুতা' },
      status: 'active',
      created_at: new Date(),
    });

    brands.set(brandNikeId, {
      id: brandNikeId,
      name: 'Nike',
      slug: 'nike',
      status: 'active',
      created_at: new Date(),
    });

    // 3. Setup Products
    // Prod 1: Published, in Clothing category, in stock
    products.set(publishedProd1Id, {
      id: publishedProd1Id,
      primary_category_id: categoryClothingId,
      brand_id: brandNikeId,
      status: 'published',
      created_at: new Date('2026-10-01T10:00:00Z'),
    });
    productTranslations.set(`${publishedProd1Id}-en`, {
      id: randomUUID(),
      product_id: publishedProd1Id,
      locale: 'en',
      title: 'Nike Cotton T-Shirt',
      slug: 'nike-cotton-tshirt',
    });
    productTranslations.set(`${publishedProd1Id}-bn`, {
      id: randomUUID(),
      product_id: publishedProd1Id,
      locale: 'bn',
      title: 'নাইকি কটন টি-শার্ট',
      slug: 'nike-cotton-tshirt-bn',
    });
    const v1Id = randomUUID();
    variants.set(v1Id, {
      id: v1Id,
      product_id: publishedProd1Id,
      sku: 'NIKE-TSHIRT-01',
      price_minor: '150000',
      compare_at_minor: '180000',
      status: 'active',
    });
    inventoryBalances.set(v1Id, {
      variant_id: v1Id,
      sellable_on_hand: 10,
      reserved_quantity: 0,
    });

    // Prod 2: Published, in Clothing category, in stock
    products.set(publishedProd2Id, {
      id: publishedProd2Id,
      primary_category_id: categoryClothingId,
      brand_id: brandNikeId,
      status: 'published',
      created_at: new Date('2026-10-02T10:00:00Z'),
    });
    productTranslations.set(`${publishedProd2Id}-en`, {
      id: randomUUID(),
      product_id: publishedProd2Id,
      locale: 'en',
      title: 'Nike Track Pants',
      slug: 'nike-track-pants',
    });
    productTranslations.set(`${publishedProd2Id}-bn`, {
      id: randomUUID(),
      product_id: publishedProd2Id,
      locale: 'bn',
      title: 'নাইকি ট্র্যাক প্যান্টস',
      slug: 'nike-track-pants-bn',
    });
    const v2Id = randomUUID();
    variants.set(v2Id, {
      id: v2Id,
      product_id: publishedProd2Id,
      sku: 'NIKE-PANTS-01',
      price_minor: '250000',
      compare_at_minor: null,
      status: 'active',
    });
    inventoryBalances.set(v2Id, {
      variant_id: v2Id,
      sellable_on_hand: 5,
      reserved_quantity: 0,
    });

    // Prod 3: Published, in Shoes category, in stock
    products.set(publishedProd3Id, {
      id: publishedProd3Id,
      primary_category_id: categoryShoesId,
      brand_id: brandNikeId,
      status: 'published',
      created_at: new Date('2026-10-03T10:00:00Z'),
    });
    productTranslations.set(`${publishedProd3Id}-en`, {
      id: randomUUID(),
      product_id: publishedProd3Id,
      locale: 'en',
      title: 'Nike Running Shoes',
      slug: 'nike-running-shoes',
    });
    productTranslations.set(`${publishedProd3Id}-bn`, {
      id: randomUUID(),
      product_id: publishedProd3Id,
      locale: 'bn',
      title: 'নাইকি রানিং শু',
      slug: 'nike-running-shoes-bn',
    });
    const v3Id = randomUUID();
    variants.set(v3Id, {
      id: v3Id,
      product_id: publishedProd3Id,
      sku: 'NIKE-SHOES-01',
      price_minor: '450000',
      compare_at_minor: '500000',
      status: 'active',
    });
    inventoryBalances.set(v3Id, {
      variant_id: v3Id,
      sellable_on_hand: 8,
      reserved_quantity: 0,
    });

    // Draft Product
    products.set(draftProdId, {
      id: draftProdId,
      primary_category_id: categoryClothingId,
      status: 'draft',
      created_at: new Date('2026-10-04T10:00:00Z'),
    });

    // Archived Product
    products.set(archivedProdId, {
      id: archivedProdId,
      primary_category_id: categoryClothingId,
      status: 'archived',
      created_at: new Date('2026-10-05T10:00:00Z'),
    });
  });

  async function getCsrfToken(): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=customer',
      headers: { origin: 'http://localhost:3000' },
    });
    const body = res.json();
    return body.csrfToken;
  }

  describe('1. POST /api/v1/catalog/product-cards', () => {
    it('resolves published product cards in exact requested order', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/catalog/product-cards',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          ids: [publishedProd3Id, publishedProd1Id, publishedProd2Id],
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');

      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body).toHaveLength(3);

      // Verify exact input order preserved
      expect(body[0].id).toBe(publishedProd3Id);
      expect(body[0].title).toBe('Nike Running Shoes');
      expect(body[0].priceFromMinor).toBe('450000');
      expect(body[0].compareAtMinor).toBe('500000');
      expect(body[0].currency).toBe('BDT');
      expect(body[0].inStock).toBe(true);

      expect(body[1].id).toBe(publishedProd1Id);
      expect(body[1].title).toBe('Nike Cotton T-Shirt');

      expect(body[2].id).toBe(publishedProd2Id);
      expect(body[2].title).toBe('Nike Track Pants');
    });

    it('silently omits draft, archived, or non-existent IDs without error', async () => {
      const csrf = await getCsrfToken();
      const missingId = randomUUID();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/catalog/product-cards',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          ids: [
            publishedProd2Id,
            draftProdId,
            missingId,
            archivedProdId,
            publishedProd1Id,
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveLength(2);
      expect(body[0].id).toBe(publishedProd2Id);
      expect(body[1].id).toBe(publishedProd1Id);
    });

    it('returns empty array if no requested IDs match published products', async () => {
      const csrf = await getCsrfToken();
      const missingId1 = randomUUID();
      const missingId2 = randomUUID();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/catalog/product-cards',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          ids: [missingId1, draftProdId, missingId2],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual([]);
    });

    it('supports ?locale=bn returning Bengali content', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/catalog/product-cards?locale=bn',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          ids: [publishedProd1Id],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].title).toBe('নাইকি কটন টি-শার্ট');
      expect(body[0].primaryCategory.name).toBe('পোশাক');
    });

    it('omits confidential costs and demographic fields from cards', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/catalog/product-cards',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          ids: [publishedProd1Id],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const card = body[0];

      expect(card.baseCostMinor).toBeUndefined();
      expect(card.base_cost_minor).toBeUndefined();
      expect(card.unitCost).toBeUndefined();
      expect(card.unit_cost).toBeUndefined();
      expect(card.demographicSnapshot).toBeUndefined();
      expect(card.demographics).toBeUndefined();
    });

    describe('Validation & Bounds (422 Errors)', () => {
      it('rejects unknown properties in body with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: {
            ids: [publishedProd1Id],
            trackingConsent: true,
          },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects empty ids array with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: { ids: [] },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects more than 20 IDs with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const twentyOneIds = Array.from({ length: 21 }, () => randomUUID());
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: { ids: twentyOneIds },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects invalid UUID strings in ids array with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: { ids: [publishedProd1Id, 'not-a-valid-uuid'] },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects non-array ids with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: { ids: publishedProd1Id },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects non-object body with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: [publishedProd1Id],
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects unknown query parameters with 422 VALIDATION_FAILED', async () => {
        const csrf = await getCsrfToken();
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/catalog/product-cards?unsupportedParam=true',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: { ids: [publishedProd1Id] },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });
    });
  });

  describe('2. GET /api/v1/me/recommendations', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations',
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('AUTH_REQUIRED');
    });

    it('returns bestseller_fallback when member has NO analytics consent (withdrawn/absent)', async () => {
      // Simulate delivered order in Clothing category, but no analytics consent
      const orderId = randomUUID();
      orders.push({
        id: orderId,
        customer_id: customerUserId,
        fulfillment_status: 'delivered',
      });
      orderItems.push({
        id: randomUUID(),
        order_id: orderId,
        category_id: categoryClothingId,
        product_id: publishedProd1Id,
      });

      // No consent in consentEvents -> default is 'withdraw'
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations',
        headers: {
          authorization: `Bearer ${customerAccessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');

      const body = JSON.parse(res.body);
      expect(body.basis).toBe('bestseller_fallback');
      expect(body.asOf).toBeDefined();
      expect(new Date(body.asOf).getTime()).toBeGreaterThan(0);
      expect(Array.isArray(body.products)).toBe(true);
      expect(body.products.length).toBeGreaterThan(0);
    });

    it('returns bestseller_fallback when member consented but has NO delivered orders', async () => {
      // Grant analytics consent
      consentEvents.push({
        id: randomUUID(),
        user_id: customerUserId,
        purpose: 'analytics',
        decision: 'grant',
        policy_version: '2026-03-01',
        occurred_at: new Date(),
        created_at: new Date(),
      });

      // Pending order only (not delivered)
      const orderId = randomUUID();
      orders.push({
        id: orderId,
        customer_id: customerUserId,
        fulfillment_status: 'pending',
      });
      orderItems.push({
        id: randomUUID(),
        order_id: orderId,
        category_id: categoryClothingId,
        product_id: publishedProd1Id,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations',
        headers: {
          authorization: `Bearer ${customerAccessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.basis).toBe('bestseller_fallback');
      expect(body.products.length).toBeGreaterThan(0);
    });

    it('returns purchase_category recommendations when member has analytics consent and delivered orders', async () => {
      // Grant analytics consent
      consentEvents.push({
        id: randomUUID(),
        user_id: customerUserId,
        purpose: 'analytics',
        decision: 'grant',
        policy_version: '2026-03-01',
        occurred_at: new Date(),
        created_at: new Date(),
      });

      // Delivered order in Shoes category
      const orderId = randomUUID();
      orders.push({
        id: orderId,
        customer_id: customerUserId,
        fulfillment_status: 'delivered',
      });
      orderItems.push({
        id: randomUUID(),
        order_id: orderId,
        category_id: categoryShoesId,
        product_id: publishedProd3Id,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations',
        headers: {
          authorization: `Bearer ${customerAccessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.basis).toBe('purchase_category');
      expect(body.asOf).toBeDefined();
      expect(body.products).toHaveLength(1);
      expect(body.products[0].id).toBe(publishedProd3Id);
      expect(body.products[0].primaryCategory.id).toBe(categoryShoesId);
    });

    it('falls back to bestseller_fallback if purchase categories have no in-stock published items', async () => {
      // Grant analytics consent
      consentEvents.push({
        id: randomUUID(),
        user_id: customerUserId,
        purpose: 'analytics',
        decision: 'grant',
        policy_version: '2026-03-01',
        occurred_at: new Date(),
        created_at: new Date(),
      });

      // Delivered order in a category with NO published products
      const emptyCategoryId = randomUUID();
      const orderId = randomUUID();
      orders.push({
        id: orderId,
        customer_id: customerUserId,
        fulfillment_status: 'delivered',
      });
      orderItems.push({
        id: randomUUID(),
        order_id: orderId,
        category_id: emptyCategoryId,
        product_id: randomUUID(),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations',
        headers: {
          authorization: `Bearer ${customerAccessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.basis).toBe('bestseller_fallback');
      expect(body.products.length).toBeGreaterThan(0);
    });

    it('respects deterministic rankings when available', async () => {
      // Set rankings: Prod 2 at position 1, Prod 1 at position 2
      productRankings.set(publishedProd2Id, {
        product_id: publishedProd2Id,
        ranking_kind: 'bestseller',
        position: 1,
      });
      productRankings.set(publishedProd1Id, {
        product_id: publishedProd1Id,
        ranking_kind: 'bestseller',
        position: 2,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations',
        headers: {
          authorization: `Bearer ${customerAccessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.products[0].id).toBe(publishedProd2Id);
      expect(body.products[1].id).toBe(publishedProd1Id);
    });

    it('respects limit parameter up to max 8', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/recommendations?limit=2',
        headers: {
          authorization: `Bearer ${customerAccessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.products).toHaveLength(2);
    });

    describe('Query Validation (422 Errors)', () => {
      it('rejects limit > 8 with 422 VALIDATION_FAILED', async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/me/recommendations?limit=9',
          headers: {
            authorization: `Bearer ${customerAccessToken}`,
          },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects limit < 1 with 422 VALIDATION_FAILED', async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/me/recommendations?limit=0',
          headers: {
            authorization: `Bearer ${customerAccessToken}`,
          },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects non-integer limit with 422 VALIDATION_FAILED', async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/me/recommendations?limit=abc',
          headers: {
            authorization: `Bearer ${customerAccessToken}`,
          },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects unsupported locale with 422 VALIDATION_FAILED', async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/me/recommendations?locale=fr',
          headers: {
            authorization: `Bearer ${customerAccessToken}`,
          },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });

      it('rejects unknown query parameters with 422 VALIDATION_FAILED', async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/me/recommendations?unsupported=1',
          headers: {
            authorization: `Bearer ${customerAccessToken}`,
          },
        });

        expect(res.statusCode).toBe(422);
        const body = JSON.parse(res.body);
        expect(body.error?.code).toBe('VALIDATION_FAILED');
      });
    });
  });
});
