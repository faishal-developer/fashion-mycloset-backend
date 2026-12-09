import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';

describe('CAT-006: Public Product Browse, Filters & Bilingual Search (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let cursorService: CursorService;

  // In-memory data store for mock DB
  const categories = new Map<string, any>();
  const brands = new Map<string, any>();
  const collections = new Map<string, any>();
  const collectionProducts = new Map<string, any>();
  const products = new Map<string, any>();
  const productTranslations = new Map<string, any>();
  const productCategories = new Map<string, any>();
  const variants = new Map<string, any>();
  const productOptions = new Map<string, any>();
  const optionValues = new Map<string, any>();
  const variantOptionValues = new Map<string, any>();
  const inventoryBalances = new Map<string, any>();
  const mediaAssets = new Map<string, any>();
  const productMedia = new Map<string, any>();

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

    // 1. Category checks
    if (norm.includes('FROM categories WHERE slug = $1 LIMIT 1')) {
      const slug = params[0];
      const cat = Array.from(categories.values()).find((c) => c.slug === slug);
      return cat ? { rows: [cat], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.includes('cat_tree')) {
      const rootId = params[0];
      const matched = new Set<string>();
      if (categories.has(rootId)) matched.add(rootId);

      // Level 2
      for (const c of categories.values()) {
        if (c.parent_id === rootId && c.status === 'active') {
          matched.add(c.id);
          // Level 3
          for (const gc of categories.values()) {
            if (gc.parent_id === c.id && gc.status === 'active') {
              matched.add(gc.id);
            }
          }
        }
      }
      return {
        rows: Array.from(matched).map((id) => ({ id })),
        rowCount: matched.size,
      };
    }

    // 2. Collection checks
    if (norm.includes('FROM collections WHERE slug = $1 LIMIT 1')) {
      const slug = params[0];
      const col = Array.from(collections.values()).find((c) => c.slug === slug);
      return col ? { rows: [col], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // 3. Brand checks
    if (norm.includes('FROM brands WHERE slug = $1 LIMIT 1')) {
      const slug = params[0];
      const b = Array.from(brands.values()).find((br) => br.slug === slug);
      return b ? { rows: [b], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // 4. Option & value existence check
    if (
      norm.includes('FROM product_options po') &&
      norm.includes('JOIN option_values ov')
    ) {
      if (norm.includes('WHERE po.code = $1 AND ov.code = $2 LIMIT 1')) {
        const optCode = params[0];
        const valCode = params[1];
        const po = Array.from(productOptions.values()).find(
          (p) => p.code === optCode,
        );
        const ov = po
          ? Array.from(optionValues.values()).find(
              (v) => v.option_id === po.id && v.code === valCode,
            )
          : undefined;
        return po && ov
          ? { rows: [{ opt_id: po.id }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      // Metadata query for product filters
      if (norm.includes('ORDER BY po.sort_order ASC')) {
        const rows: any[] = [];
        for (const po of productOptions.values()) {
          for (const ov of optionValues.values()) {
            if (ov.option_id === po.id) {
              rows.push({
                opt_code: po.code,
                opt_label: po.label_i18n,
                val_code: ov.code,
                val_label: ov.label_i18n,
                po_sort: po.sort_order,
                ov_sort: ov.sort_order,
              });
            }
          }
        }
        return { rows, rowCount: rows.length };
      }
    }

    // 5. Product filters queries
    if (
      norm.includes('FROM categories') &&
      norm.includes("WHERE status = 'active' ORDER BY sort_order ASC")
    ) {
      const activeCats = Array.from(categories.values())
        .filter((c) => c.status === 'active')
        .sort((a, b) => a.sort_order - b.sort_order);
      return { rows: activeCats, rowCount: activeCats.length };
    }

    if (
      norm.includes('FROM brands') &&
      norm.includes("WHERE status = 'active' ORDER BY name ASC")
    ) {
      const activeBrands = Array.from(brands.values())
        .filter((b) => b.status === 'active')
        .sort((a, b) => a.name.localeCompare(b.name));
      return { rows: activeBrands, rowCount: activeBrands.length };
    }

    if (norm.includes('SELECT COALESCE(MIN(v.price_minor), 0) AS min_p')) {
      let minP: number | null = null;
      let maxP: number | null = null;
      for (const v of variants.values()) {
        const p = products.get(v.product_id);
        if (p && p.status === 'published' && v.status === 'active') {
          const price = Number(v.price_minor);
          if (minP === null || price < minP) minP = price;
          if (maxP === null || price > maxP) maxP = price;
        }
      }
      return {
        rows: [{ min_p: minP ?? 0, max_p: maxP ?? 0 }],
        rowCount: 1,
      };
    }

    // 6. Main Product Search & Browse query
    if (
      norm.includes('FROM products p') &&
      norm.includes('JOIN product_translations pt')
    ) {
      const targetLocale = params[0];
      const publishedProducts = Array.from(products.values()).filter(
        (p) => p.status === 'published',
      );
      const rows: any[] = [];

      for (const p of publishedProducts) {
        const pt = Array.from(productTranslations.values()).find(
          (t) => t.product_id === p.id && t.locale === targetLocale,
        );
        if (!pt) continue;

        const cat = categories.get(p.primary_category_id);
        if (!cat || cat.status !== 'active') continue;

        const brand = p.brand_id ? brands.get(p.brand_id) : null;
        if (p.brand_id && (!brand || brand.status !== 'active')) continue;

        // Variants for pricing and stock
        const pVariants = Array.from(variants.values()).filter(
          (v) => v.product_id === p.id && v.status === 'active',
        );
        if (pVariants.length === 0) continue;

        let minPrice = Infinity;
        let maxCompare: number | null = null;
        let inStock = false;

        for (const v of pVariants) {
          const pr = Number(v.price_minor);
          if (pr < minPrice) minPrice = pr;
          if (v.compare_at_minor !== null && v.compare_at_minor !== undefined) {
            const comp = Number(v.compare_at_minor);
            if (maxCompare === null || comp > maxCompare) maxCompare = comp;
          }
          const ib = inventoryBalances.get(v.id);
          const sellable = Number(ib?.sellable_on_hand ?? 0);
          const reserved = Number(ib?.reserved_quantity ?? 0);
          if (sellable > reserved) inStock = true;
        }

        // Media
        const pMed = Array.from(productMedia.values()).find(
          (pm) => pm.product_id === p.id && pm.is_primary && !pm.variant_id,
        );
        const asset = pMed ? mediaAssets.get(pMed.asset_id) : null;

        rows.push({
          id: p.id,
          created_at: p.created_at,
          slug: pt.slug,
          title: pt.title,
          description: pt.description,
          primary_category_id: p.primary_category_id,
          cat_slug: cat.slug,
          cat_name: cat.name_i18n,
          brand_id: brand ? brand.id : null,
          brand_name: brand ? brand.name : null,
          brand_slug: brand ? brand.slug : null,
          image_url: asset?.image_url ?? null,
          thumbnail_url: asset?.thumbnail_url ?? null,
          width: asset?.width ?? null,
          height: asset?.height ?? null,
          byte_size: asset?.byte_size ?? null,
          alt_i18n: pMed?.alt_i18n ?? null,
          min_price: minPrice === Infinity ? 0 : minPrice,
          max_compare: maxCompare,
          in_stock: inStock,
        });
      }

      // Apply in-memory filters matching the SQL conditions
      let filtered = rows;

      // Search q filter
      const qParam = params.find(
        (pr) =>
          typeof pr === 'string' && pr.startsWith('%') && pr.endsWith('%'),
      );
      if (qParam) {
        const rawQ = qParam.slice(1, -1).toLowerCase();
        filtered = filtered.filter((r) => {
          return (
            r.title.toLowerCase().includes(rawQ) ||
            r.description.toLowerCase().includes(rawQ) ||
            r.cat_name['en']?.toLowerCase().includes(rawQ) ||
            r.cat_name['bn']?.toLowerCase().includes(rawQ) ||
            (r.brand_name && r.brand_name.toLowerCase().includes(rawQ))
          );
        });
      }

      // Category filter
      const catArrayParam = params.find((pr) => Array.isArray(pr));
      if (catArrayParam) {
        filtered = filtered.filter((r) =>
          catArrayParam.includes(r.primary_category_id),
        );
      }

      // Brand filter
      if (norm.includes('p.brand_id = $')) {
        const bId = params.find(
          (pr) => typeof pr === 'string' && pr.length === 36 && brands.has(pr),
        );
        if (bId) {
          filtered = filtered.filter((r) => r.brand_id === bId);
        }
      }

      // Collection filter
      if (norm.includes('EXISTS ( SELECT 1 FROM collection_products')) {
        const colId = params.find(
          (pr) =>
            typeof pr === 'string' && pr.length === 36 && collections.has(pr),
        );
        if (colId) {
          const colProdIds = new Set(
            Array.from(collectionProducts.values())
              .filter((cp) => cp.collection_id === colId)
              .map((cp) => cp.product_id),
          );
          filtered = filtered.filter((r) => colProdIds.has(r.id));
        }
      }

      // inStock filter: if present in WHERE, inventory_balances will appear more than once in the query
      const ibCount = (norm.match(/inventory_balances/g) || []).length;
      if (ibCount > 1) {
        if (
          norm.includes(
            'NOT EXISTS ( SELECT 1 FROM variants v JOIN inventory_balances',
          )
        ) {
          filtered = filtered.filter((r) => r.in_stock === false);
        } else {
          filtered = filtered.filter((r) => r.in_stock === true);
        }
      }

      // Option filter
      if (norm.includes('po.code = $') && norm.includes('ov.code = $')) {
        for (let i = 0; i < params.length - 1; i++) {
          const optCode = params[i];
          const valCode = params[i + 1];
          if (typeof optCode === 'string' && typeof valCode === 'string') {
            const po = Array.from(productOptions.values()).find(
              (p) => p.code === optCode,
            );
            const ov = po
              ? Array.from(optionValues.values()).find(
                  (v) => v.option_id === po.id && v.code === valCode,
                )
              : undefined;
            if (po && ov) {
              filtered = filtered.filter((r) => {
                const pVars = Array.from(variants.values()).filter(
                  (v) => v.product_id === r.id,
                );
                return pVars.some((v) =>
                  Array.from(variantOptionValues.values()).some(
                    (vov) =>
                      vov.variant_id === v.id &&
                      vov.option_id === po.id &&
                      vov.value_id === ov.id,
                  ),
                );
              });
            }
          }
        }
      }

      // Price filters
      const minMatch = norm.match(/active'\s*\)\s*>=\s*\$(\d+)/);
      if (minMatch) {
        const idx = Number(minMatch[1]) - 1;
        const minP = Number(params[idx]);
        filtered = filtered.filter((r) => r.min_price >= minP);
      }
      const maxMatch = norm.match(/active'\s*\)\s*<=\s*\$(\d+)/);
      if (maxMatch) {
        const idx = Number(maxMatch[1]) - 1;
        const maxP = Number(params[idx]);
        filtered = filtered.filter((r) => r.min_price <= maxP);
      }

      // Sort
      if (norm.includes('ORDER BY min_price ASC')) {
        filtered.sort(
          (a, b) => a.min_price - b.min_price || a.id.localeCompare(b.id),
        );
      } else if (norm.includes('ORDER BY min_price DESC')) {
        filtered.sort(
          (a, b) => b.min_price - a.min_price || b.id.localeCompare(a.id),
        );
      } else {
        // created_at DESC
        filtered.sort(
          (a, b) =>
            new Date(b.created_at).getTime() -
              new Date(a.created_at).getTime() || b.id.localeCompare(a.id),
        );
      }

      // Pagination cursor
      if (norm.includes('p.created_at < $')) {
        const cursorDate = new Date(params[params.length - 3]);
        const cursorId = params[params.length - 2];
        filtered = filtered.filter((r) => {
          const rDate = new Date(r.created_at);
          return (
            rDate < cursorDate ||
            (rDate.getTime() === cursorDate.getTime() && r.id < cursorId)
          );
        });
      }

      const limit = Number(params[params.length - 1] ?? 25);
      return { rows: filtered.slice(0, limit), rowCount: filtered.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDb = {
    isConfigured: () => true,
    pool: {
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    },
    getPool: () => mockDb.pool as any,
    checkHealth: async () => ({ isHealthy: true, latencyMs: 1 }),
    query: vi.fn(handleQuery),
    getClient: vi.fn(async () => ({
      query: vi.fn(handleQuery),
      release: vi.fn(),
    })),
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDb)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    cursorService = moduleRef.get(CursorService);

    // Seed Categories: 3-level tree (Men's -> Shirts -> Casual Shirts)
    const rootCatId = randomUUID();
    categories.set(rootCatId, {
      id: rootCatId,
      slug: 'men',
      name_i18n: { en: 'Men', bn: 'পুরুষ' },
      parent_id: null,
      status: 'active',
      sort_order: 1,
    });

    const subCatId = randomUUID();
    categories.set(subCatId, {
      id: subCatId,
      slug: 'men-shirts',
      name_i18n: { en: 'Shirts', bn: 'শার্ট' },
      parent_id: rootCatId,
      status: 'active',
      sort_order: 1,
    });

    const subSubCatId = randomUUID();
    categories.set(subSubCatId, {
      id: subSubCatId,
      slug: 'men-casual-shirts',
      name_i18n: { en: 'Casual Shirts', bn: 'ক্যাজুয়াল শার্ট' },
      parent_id: subCatId,
      status: 'active',
      sort_order: 1,
    });

    // Seed Brands
    const brandApexId = randomUUID();
    brands.set(brandApexId, {
      id: brandApexId,
      slug: 'apex-brand',
      name: 'Apex Classic',
      status: 'active',
    });

    const brandAarongId = randomUUID();
    brands.set(brandAarongId, {
      id: brandAarongId,
      slug: 'aarong-heritage',
      name: 'Aarong Heritage',
      status: 'active',
    });

    // Seed Collection
    const colSummerId = randomUUID();
    collections.set(colSummerId, {
      id: colSummerId,
      slug: 'summer-sale',
      name: 'Summer Sale',
      status: 'published',
    });

    // Seed Options: Size & Color
    const sizeOptId = randomUUID();
    productOptions.set(sizeOptId, {
      id: sizeOptId,
      code: 'size',
      label_i18n: { en: 'Size', bn: 'সাইজ' },
      sort_order: 1,
    });

    const sizeMValId = randomUUID();
    optionValues.set(sizeMValId, {
      id: sizeMValId,
      option_id: sizeOptId,
      code: 'm',
      label_i18n: { en: 'Medium', bn: 'মিডিয়াম' },
      sort_order: 1,
    });

    const sizeLValId = randomUUID();
    optionValues.set(sizeLValId, {
      id: sizeLValId,
      option_id: sizeOptId,
      code: 'l',
      label_i18n: { en: 'Large', bn: 'লার্জ' },
      sort_order: 2,
    });

    const colorOptId = randomUUID();
    productOptions.set(colorOptId, {
      id: colorOptId,
      code: 'color',
      label_i18n: { en: 'Color', bn: 'রং' },
      sort_order: 2,
    });

    const colorBlueValId = randomUUID();
    optionValues.set(colorBlueValId, {
      id: colorBlueValId,
      option_id: colorOptId,
      code: 'blue',
      label_i18n: { en: 'Blue', bn: 'নীল' },
      sort_order: 1,
    });

    // Seed Media Asset
    const assetId = randomUUID();
    mediaAssets.set(assetId, {
      id: assetId,
      image_url: 'https://cdn.example.com/products/shirt-blue.webp',
      thumbnail_url: 'https://cdn.example.com/products/shirt-blue-thumb.webp',
      width: 800,
      height: 800,
      byte_size: 45000,
      status: 'published',
    });

    // Seed Product 1: Published Cotton Shirt (In Stock, Size M, Blue, Summer Sale)
    const p1Id = randomUUID();
    const p1Date = new Date(Date.now() - 10000);
    products.set(p1Id, {
      id: p1Id,
      status: 'published',
      primary_category_id: subSubCatId,
      brand_id: brandApexId,
      created_at: p1Date,
    });
    productTranslations.set(randomUUID(), {
      product_id: p1Id,
      locale: 'en',
      title: 'Premium Cotton Shirt',
      slug: 'premium-cotton-shirt',
      description: 'Handcrafted luxury cotton shirt for men',
    });
    productTranslations.set(randomUUID(), {
      product_id: p1Id,
      locale: 'bn',
      title: 'প্রিমিয়াম সুতি শার্ট',
      slug: 'premium-cotton-shirt-bn',
      description: 'পুরুষদের জন্য আরামদায়ক সুতি শার্ট',
    });
    const v1Id = randomUUID();
    variants.set(v1Id, {
      id: v1Id,
      product_id: p1Id,
      sku: 'SHIRT-M-BLUE',
      price_minor: '150000', // 1,500 BDT
      compare_at_minor: '180000',
      status: 'active',
    });
    inventoryBalances.set(v1Id, {
      sellable_on_hand: 50,
      reserved_quantity: 5,
    });
    variantOptionValues.set(randomUUID(), {
      variant_id: v1Id,
      option_id: sizeOptId,
      value_id: sizeMValId,
    });
    variantOptionValues.set(randomUUID(), {
      variant_id: v1Id,
      option_id: colorOptId,
      value_id: colorBlueValId,
    });
    collectionProducts.set(randomUUID(), {
      collection_id: colSummerId,
      product_id: p1Id,
    });
    productMedia.set(randomUUID(), {
      product_id: p1Id,
      asset_id: assetId,
      is_primary: true,
      variant_id: null,
      alt_i18n: {
        en: 'Premium Cotton Shirt Blue',
        bn: 'প্রিমিয়াম সুতি শার্ট নীল',
      },
    });

    // Seed Product 2: Published Silk Panjabi (Out of Stock, Size L, Aarong Brand)
    const p2Id = randomUUID();
    const p2Date = new Date(Date.now() - 5000);
    products.set(p2Id, {
      id: p2Id,
      status: 'published',
      primary_category_id: subCatId,
      brand_id: brandAarongId,
      created_at: p2Date,
    });
    productTranslations.set(randomUUID(), {
      product_id: p2Id,
      locale: 'en',
      title: 'Silk Panjabi Celebration',
      slug: 'silk-panjabi-celebration',
      description: 'Festive silk panjabi',
    });
    productTranslations.set(randomUUID(), {
      product_id: p2Id,
      locale: 'bn',
      title: 'সিল্ক পাঞ্জাবি কালেকশন',
      slug: 'silk-panjabi-celebration-bn',
      description: 'উৎসবের সিল্ক পাঞ্জাবি',
    });
    const v2Id = randomUUID();
    variants.set(v2Id, {
      id: v2Id,
      product_id: p2Id,
      sku: 'PANJABI-L-GOLD',
      price_minor: '450000', // 4,500 BDT
      compare_at_minor: null,
      status: 'active',
    });
    inventoryBalances.set(v2Id, {
      sellable_on_hand: 0,
      reserved_quantity: 0,
    });
    variantOptionValues.set(randomUUID(), {
      variant_id: v2Id,
      option_id: sizeOptId,
      value_id: sizeLValId,
    });

    // Seed Product 3: Draft Product (Must be excluded from public browse)
    const p3Id = randomUUID();
    products.set(p3Id, {
      id: p3Id,
      status: 'draft',
      primary_category_id: subCatId,
      brand_id: brandApexId,
      created_at: new Date(),
    });
    productTranslations.set(randomUUID(), {
      product_id: p3Id,
      locale: 'en',
      title: 'Unpublished Draft T-Shirt',
      slug: 'draft-tshirt',
      description: 'Draft item',
    });
    const v3Id = randomUUID();
    variants.set(v3Id, {
      id: v3Id,
      product_id: p3Id,
      sku: 'DRAFT-TSHIRT',
      price_minor: '50000',
      status: 'active',
    });
  }, 60000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  }, 30000);

  describe('1. Default Browse & Cache Headers', () => {
    it('returns published products with default pagination and C60 cache header (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        'public, max-age=60, s-maxage=60',
      );

      const body = res.json();
      expect(body.data).toBeDefined();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBe(2); // Only published items (p1 and p2)
      expect(body.meta.pagination.limit).toBe(24);
      expect(body.meta.pagination.hasMore).toBe(false);

      // Verify draft item is completely excluded
      const titles = body.data.map((i: any) => i.title);
      expect(titles).not.toContain('Unpublished Draft T-Shirt');
    });

    it('omits private purchasing cost fields and verifies canonical product card shape', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products',
      });

      const body = res.json();
      for (const card of body.data) {
        expect(card.id).toBeDefined();
        expect(card.slug).toBeDefined();
        expect(card.title).toBeDefined();
        expect(card.priceFromMinor).toBeDefined();
        expect(card.currency).toBe('BDT');
        expect(typeof card.inStock).toBe('boolean');

        // Security check: private cost fields MUST NOT be present
        expect((card as any).base_cost_minor).toBeUndefined();
        expect((card as any).baseCostMinor).toBeUndefined();
        expect((card as any).weighted_average_cost).toBeUndefined();
      }
    });
  });

  describe('2. Category Subtree & Descendant Expansion (<= 3 levels)', () => {
    it('matches products belonging to parent category or any of its 3-level descendants (200)', async () => {
      // Query with root category 'men': should match p1 (in sub-sub 'men-casual-shirts') and p2 (in sub 'men-shirts')
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?categorySlug=men',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(2);
    });

    it('matches products narrowed to deep leaf category (200)', async () => {
      // Query with leaf 'men-casual-shirts': should only match p1
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?categorySlug=men-casual-shirts',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].title).toBe('Premium Cotton Shirt');
    });

    it('returns 404 for unknown or inactive categorySlug', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?categorySlug=non-existent-cat',
      });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('3. Brand, Collection, Stock & Price Filters', () => {
    it('filters products by brandSlug (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?brandSlug=apex-brand',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].brand.slug).toBe('apex-brand');
    });

    it('filters products by collectionSlug (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?collectionSlug=summer-sale',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].title).toBe('Premium Cotton Shirt');
    });

    it('filters products by inStock=true (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?inStock=true',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].inStock).toBe(true);
      expect(body.data[0].title).toBe('Premium Cotton Shirt');
    });

    it('filters products by inStock=false (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?inStock=false',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].inStock).toBe(false);
      expect(body.data[0].title).toBe('Silk Panjabi Celebration');
    });

    it('filters products by price range (minPriceMinor & maxPriceMinor) (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?minPriceMinor=100000&maxPriceMinor=200000',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].title).toBe('Premium Cotton Shirt');
    });
  });

  describe('4. Option Filters & Strict Unknown Filter Rejection (422)', () => {
    it('filters products by dynamic approved option values (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?option.size=m&option.color=blue',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].title).toBe('Premium Cotton Shirt');
    });

    it('rejects unknown query parameter with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?invalidCustomParam=evilPayload',
      });

      expect(res.statusCode).toBe(422);
      const body = res.json();
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects unknown option code with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?option.unknownOption=xyz',
      });

      expect(res.statusCode).toBe(422);
    });

    it('rejects minPriceMinor > maxPriceMinor with 422', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?minPriceMinor=500000&maxPriceMinor=100000',
      });

      expect(res.statusCode).toBe(422);
    });

    it('rejects limit exceeding 48 with 422', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?limit=100',
      });

      expect(res.statusCode).toBe(422);
    });
  });

  describe('5. Bilingual Search & Contact Scrubbing', () => {
    it('performs English search query and sets Cache-Control: private, no-store (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?q=Cotton',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].title).toBe('Premium Cotton Shirt');
    });

    it('performs Bangla search query with locale=bn (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/catalog/products?q=${encodeURIComponent('পাঞ্জাবি')}&locale=bn`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.data.length).toBe(1);
      expect(body.data[0].title).toBe('সিল্ক পাঞ্জাবি কালেকশন');
    });

    it('rejects search query shorter than 2 characters with 422', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products?q=a',
      });

      expect(res.statusCode).toBe(422);
    });

    it('rejects search query longer than 100 characters with 422', async () => {
      const longQuery = 'a'.repeat(101);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/catalog/products?q=${longQuery}`,
      });

      expect(res.statusCode).toBe(422);
    });
  });

  describe('6. Precomputed Product Filters (/catalog/product-filters)', () => {
    it('returns bounded filter metadata with C300 cache header (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/product-filters?locale=en',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');

      const body = res.json();
      expect(body.categories).toBeDefined();
      expect(body.brands).toBeDefined();
      expect(body.priceRange).toBeDefined();
      expect(body.options).toBeDefined();
      expect(body.sortOptions).toBeDefined();

      // Check category depth hierarchy
      const menCat = body.categories.find((c: any) => c.slug === 'men');
      expect(menCat.depth).toBe(1);
      expect(menCat.hasChildren).toBe(true);

      const casualCat = body.categories.find(
        (c: any) => c.slug === 'men-casual-shirts',
      );
      expect(casualCat.depth).toBe(3);
      expect(casualCat.hasChildren).toBe(false);

      // Check price range
      expect(body.priceRange.currency).toBe('BDT');
      expect(Number(body.priceRange.minPriceMinor)).toBeGreaterThanOrEqual(
        150000,
      );
      expect(Number(body.priceRange.maxPriceMinor)).toBeLessThanOrEqual(450000);

      // Check options
      expect(body.options.length).toBeGreaterThanOrEqual(2);
      const sizeOpt = body.options.find((o: any) => o.code === 'size');
      expect(sizeOpt).toBeDefined();
      expect(sizeOpt.values.some((v: any) => v.code === 'm')).toBe(true);
    });

    it('rejects unknown query parameter on /catalog/product-filters with 422', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/product-filters?unexpectedParam=123',
      });

      expect(res.statusCode).toBe(422);
    });
  });
});
