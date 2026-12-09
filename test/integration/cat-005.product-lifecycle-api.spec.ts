import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { PERMISSIONS_CATALOG } from '../../src/modules/identity/permissions.catalog.js';
import { SitemapReconciliationHandler } from '../../src/modules/catalog/sitemap.handler.js';

describe('CAT-005: Product Lifecycle, Media Binding, Redirects & Sitemap (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let etagService: ETagService;
  let sitemapHandler: SitemapReconciliationHandler;

  // In-memory data store for mock DB
  const users = new Map<string, any>();
  const staffProfiles = new Map<string, any>();
  const staffRoles = new Map<string, any>();
  const products = new Map<string, any>();
  const productTranslations = new Map<string, any>();
  const categories = new Map<string, any>();
  const brands = new Map<string, any>();
  const collections = new Map<string, any>();
  const variants = new Map<string, any>();
  const variantOptionValues = new Map<string, any>();
  const productOptions = new Map<string, any>();
  const optionValues = new Map<string, any>();
  const inventoryBalances = new Map<string, any>();
  const mediaAssets = new Map<string, any>();
  const productMedia = new Map<string, any>();
  const productLinks = new Map<string, any>();
  const urlRedirects = new Map<string, any>();
  const outboxEvents: any[] = [];
  const auditEvents: any[] = [];

  let adminStaff: { userId: string; staffId: string };
  let viewerStaff: { userId: string; staffId: string };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const norm = sql.trim().replace(/\s+/g, ' ');

    // Transaction controls
    if (
      norm.startsWith('BEGIN') ||
      norm.startsWith('COMMIT') ||
      norm.startsWith('ROLLBACK') ||
      norm.startsWith('SAVEPOINT')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // Staff & Identity
    if (
      norm.includes('FROM staff_profiles sp') &&
      norm.includes('JOIN users u') &&
      norm.includes('JOIN staff_roles sr')
    ) {
      const staffId = params[0];
      const sp = staffProfiles.get(staffId);
      const u = sp ? users.get(sp.user_id) : undefined;
      const sr = sp ? staffRoles.get(sp.role_id) : undefined;
      if (!sp || !u || !sr) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            staff_id: sp.id,
            user_id: u.id,
            staff_status: sp.status,
            permission_revision: String(sp.permission_revision),
            user_status: u.status,
            role_code: sr.code,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.includes('FROM staff_permission_overrides')) {
      const staffId = params[0];
      if (staffId === viewerStaff?.staffId) {
        return {
          rows: [{ code: 'catalog.view', effect: 'allow' }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('SELECT code FROM permissions')) {
      return {
        rows: PERMISSIONS_CATALOG.map((p) => ({ code: p.code })),
        rowCount: PERMISSIONS_CATALOG.length,
      };
    }

    if (norm.includes('FROM role_permissions')) {
      const nonGov = PERMISSIONS_CATALOG.filter((p) => !p.governanceOnly).map(
        (p) => ({
          code: p.code,
        }),
      );
      return { rows: nonGov, rowCount: nonGov.length };
    }

    // Media Assets queries
    if (norm.includes('FROM media_assets WHERE id = $1')) {
      const id = params[0];
      const ma = mediaAssets.get(id);
      return ma ? { rows: [ma], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('UPDATE media_assets')) {
      for (const [id, ma] of mediaAssets.entries()) {
        if (ma.status === 'ready') {
          mediaAssets.set(id, { ...ma, status: 'published' });
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // Categories
    if (norm.includes('FROM categories WHERE id = $1')) {
      const id = params[0];
      const cat = categories.get(id);
      return cat ? { rows: [cat], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (
      norm.includes("FROM categories WHERE slug = $1 AND status = 'active'")
    ) {
      const slug = params[0];
      const cat = Array.from(categories.values()).find(
        (c) => c.slug === slug && c.status === 'active',
      );
      return cat ? { rows: [cat], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.includes("FROM categories c WHERE c.status = 'active'")) {
      const rows = Array.from(categories.values()).filter(
        (c) => c.status === 'active',
      );
      return { rows, rowCount: rows.length };
    }

    // Brands
    if (norm.includes("FROM brands WHERE id = $1 AND status = 'active'")) {
      const id = params[0];
      const b = brands.get(id);
      return b && b.status === 'active'
        ? { rows: [b], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (norm.includes("FROM brands WHERE slug = $1 AND status = 'active'")) {
      const slug = params[0];
      const b = Array.from(brands.values()).find(
        (br) => br.slug === slug && br.status === 'active',
      );
      return b ? { rows: [b], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.includes("FROM brands b WHERE b.status = 'active'")) {
      const rows = Array.from(brands.values()).filter(
        (b) => b.status === 'active',
      );
      return { rows, rowCount: rows.length };
    }

    // Collections
    if (
      norm.includes("FROM collections WHERE slug = $1 AND status = 'published'")
    ) {
      const slug = params[0];
      const col = Array.from(collections.values()).find(
        (c) => c.slug === slug && c.status === 'published',
      );
      return col ? { rows: [col], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.includes("FROM collections col WHERE col.status = 'published'")) {
      const rows = Array.from(collections.values()).filter(
        (c) => c.status === 'published',
      );
      return { rows, rowCount: rows.length };
    }

    // Variants
    if (norm.includes('FROM variants WHERE id = $1 AND product_id = $2')) {
      const [id, prodId] = params;
      const v = variants.get(id);
      return v && v.product_id === prodId
        ? { rows: [v], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (
      norm.includes("FROM variants WHERE product_id = $1 AND status = 'active'")
    ) {
      const prodId = params[0];
      const rows = Array.from(variants.values()).filter(
        (v) => v.product_id === prodId && v.status === 'active',
      );
      return { rows, rowCount: rows.length };
    }

    // Products
    if (norm.includes('FROM products WHERE id = $1')) {
      const id = params[0];
      const p = products.get(id);
      return p ? { rows: [p], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('UPDATE products')) {
      const prodId = params[params.length - 1];
      const p = products.get(prodId);
      if (p) {
        if (norm.includes("status = 'published'")) {
          p.status = 'published';
          p.published_at = p.published_at || new Date();
        } else if (norm.includes("status = 'archived'")) {
          p.status = 'archived';
        }
        p.revision = Number(p.revision) + 1;
        p.updated_at = new Date();
        products.set(prodId, p);
        return { rows: [p], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // Product Translations
    if (
      norm.includes(
        'FROM product_translations WHERE product_id = $1 AND locale = $2',
      )
    ) {
      const [prodId, locale] = params;
      const rows = Array.from(productTranslations.values()).filter(
        (t) => t.product_id === prodId && t.locale === locale,
      );
      return { rows, rowCount: rows.length };
    }

    if (norm.includes('FROM product_translations WHERE product_id = $1')) {
      const prodId = params[0];
      const rows = Array.from(productTranslations.values()).filter(
        (t) => t.product_id === prodId,
      );
      return { rows, rowCount: rows.length };
    }

    if (
      norm.includes(
        'FROM product_translations pt JOIN products p ON p.id = pt.product_id',
      )
    ) {
      const [slug, locale] = params;
      const trans = Array.from(productTranslations.values()).find(
        (t) => t.slug === slug && t.locale === locale,
      );
      if (!trans) return { rows: [], rowCount: 0 };
      const p = products.get(trans.product_id);
      if (!p) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            product_id: p.id,
            product_status: p.status,
            primary_category_id: p.primary_category_id,
            brand_id: p.brand_id,
            specifications: p.specifications,
            youtube_video_id: p.youtube_video_id,
            video_thumbnail_asset_id: p.video_thumbnail_asset_id,
            revision: p.revision,
            title: trans.title,
            trans_slug: trans.slug,
            description: trans.description,
            material: trans.material,
            seo_title: trans.seo_title,
            meta_description: trans.meta_description,
            primary_keyword: trans.primary_keyword,
            secondary_keywords: trans.secondary_keywords,
          },
        ],
        rowCount: 1,
      };
    }

    // Product Media
    if (norm.startsWith('DELETE FROM product_media WHERE product_id = $1')) {
      const prodId = params[0];
      for (const [id, pm] of productMedia.entries()) {
        if (pm.product_id === prodId) {
          productMedia.delete(id);
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO product_media')) {
      const id = randomUUID();
      const row = {
        id,
        product_id: params[0],
        variant_id: params[1],
        asset_id: params[2],
        alt_i18n:
          typeof params[3] === 'string' ? JSON.parse(params[3]) : params[3],
        sort_order: params[4],
        is_primary: params[5],
        created_at: new Date(),
      };
      productMedia.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      norm.includes(
        'FROM product_media pm JOIN media_assets ma ON ma.id = pm.asset_id',
      )
    ) {
      const prodId = params[0];
      const rows = Array.from(productMedia.values())
        .filter((pm) => pm.product_id === prodId)
        .map((pm) => {
          const ma = mediaAssets.get(pm.asset_id) || {};
          return {
            id: pm.id,
            asset_id: pm.asset_id,
            variant_id: pm.variant_id,
            is_primary: pm.is_primary,
            alt_i18n: pm.alt_i18n,
            sort_order: pm.sort_order,
            asset_status: ma.status || 'ready',
            image_url: ma.image_url,
            thumbnail_url: ma.thumbnail_url,
            width: ma.width,
            height: ma.height,
            byte_size: ma.byte_size,
          };
        });
      return { rows, rowCount: rows.length };
    }

    if (norm.includes('FROM product_media WHERE product_id = $1')) {
      const prodId = params[0];
      const rows = Array.from(productMedia.values()).filter(
        (pm) => pm.product_id === prodId,
      );
      return { rows, rowCount: rows.length };
    }

    // Product Options & Values
    if (norm.includes('FROM product_options po')) {
      const prodId = params[0];
      const rows = Array.from(productOptions.values())
        .filter((po) => po.product_id === prodId)
        .map((po) => ({
          option_id: po.id,
          option_code: po.code,
          option_label: po.label_i18n,
          option_sort_order: po.sort_order,
          value_id: null,
          value_code: null,
          value_label: null,
          value_sort_order: null,
        }));
      return { rows, rowCount: rows.length };
    }

    if (norm.includes('FROM variant_option_values vov')) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM product_links pl')) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM product_categories WHERE product_id = $1')) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM product_tags WHERE product_id = $1')) {
      return { rows: [], rowCount: 0 };
    }

    // URL Redirects
    if (norm.startsWith('INSERT INTO url_redirects')) {
      const id = randomUUID();
      const row = {
        id,
        locale: params[0],
        old_path: params[1],
        new_path: params[2],
        status_code: params[3],
        created_at: new Date(),
      };
      // Upsert by (locale, old_path)
      const existing = Array.from(urlRedirects.values()).find(
        (r) => r.locale === row.locale && r.old_path === row.old_path,
      );
      if (existing) {
        existing.new_path = row.new_path;
        existing.status_code = row.status_code;
        return { rows: [existing], rowCount: 1 };
      }
      urlRedirects.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      norm.includes('FROM url_redirects WHERE locale = $1 AND old_path = $2')
    ) {
      const [locale, oldPath] = params;
      const row = Array.from(urlRedirects.values()).find(
        (r) => r.locale === locale && r.old_path === oldPath,
      );
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM url_redirects WHERE id = $1')) {
      const id = params[0];
      const row = urlRedirects.get(id);
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('DELETE FROM url_redirects WHERE id = $1')) {
      const id = params[0];
      const deleted = urlRedirects.delete(id);
      return { rows: [], rowCount: deleted ? 1 : 0 };
    }

    if (norm.includes('FROM url_redirects')) {
      const rows = Array.from(urlRedirects.values());
      return { rows, rowCount: rows.length };
    }

    // Sitemap reconciliation queries
    if (
      norm.includes(
        'FROM products p JOIN product_translations pt ON pt.product_id = p.id',
      )
    ) {
      const rows = Array.from(products.values())
        .filter((p) => p.status === 'published')
        .map((p) => {
          const t = Array.from(productTranslations.values()).find(
            (tr) => tr.product_id === p.id,
          );
          return {
            id: p.id,
            path: `/catalog/products/${t?.slug || 'slug'}`,
            entity_type: 'product',
            updated_at: p.updated_at,
          };
        });
      return { rows, rowCount: rows.length };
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
    checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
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

    etagService = moduleRef.get(ETagService);
    sitemapHandler = moduleRef.get(SitemapReconciliationHandler);

    // Setup Roles and Users
    const adminRoleId = randomUUID();
    staffRoles.set(adminRoleId, {
      id: adminRoleId,
      code: 'super_admin',
      name: 'Super Admin',
      default_business_access: true,
    });

    const viewerRoleId = randomUUID();
    staffRoles.set(viewerRoleId, {
      id: viewerRoleId,
      code: 'maker_agent',
      name: 'Viewer',
      default_business_access: false,
    });

    const adminUserId = randomUUID();
    const adminStaffId = randomUUID();
    users.set(adminUserId, {
      id: adminUserId,
      email_normalized: 'admin@example.com',
      status: 'active',
      auth_revision: 1,
    });
    staffProfiles.set(adminStaffId, {
      id: adminStaffId,
      user_id: adminUserId,
      role_id: adminRoleId,
      display_name: 'Admin User',
      status: 'active',
      permission_revision: 1,
    });
    adminStaff = { userId: adminUserId, staffId: adminStaffId };

    const viewerUserId = randomUUID();
    const viewerStaffId = randomUUID();
    users.set(viewerUserId, {
      id: viewerUserId,
      email_normalized: 'viewer@example.com',
      status: 'active',
      auth_revision: 1,
    });
    staffProfiles.set(viewerStaffId, {
      id: viewerStaffId,
      user_id: viewerUserId,
      role_id: viewerRoleId,
      display_name: 'Viewer User',
      status: 'active',
      permission_revision: 1,
    });
    viewerStaff = { userId: viewerUserId, staffId: viewerStaffId };
  }, 60000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  }, 30000);

  async function getCsrfToken(): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin: 'http://localhost:3000' },
    });
    const body = res.json();
    return body.csrfToken;
  }

  describe('1. RBAC & Precondition Checks', () => {
    it('rejects PUT /admin/products/:id/media without catalog.edit (403)', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${randomUUID()}/media`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'x-staff-id': viewerStaff.staffId,
          'content-type': 'application/json',
        },
        payload: { items: [] },
      });
      expect(res.statusCode).toBe(403);
    });

    it('rejects PUT /admin/products/:id/media without If-Match (428)', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${randomUUID()}/media`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: { items: [] },
      });
      expect(res.statusCode).toBe(428);
    });

    it('rejects POST /admin/products/:id/publish without If-Match (428)', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${randomUUID()}/publish`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: {},
      });
      expect(res.statusCode).toBe(428);
    });

    it('rejects POST /admin/products/:id/archive without If-Match (428)', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${randomUUID()}/archive`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: { reason: 'Archiving test' },
      });
      expect(res.statusCode).toBe(428);
    });
  });

  describe('2. Media Gallery Binding (PUT /admin/products/:id/media)', () => {
    const prodId = randomUUID();
    const catId = randomUUID();
    const readyAssetId = randomUUID();
    const unreadyAssetId = randomUUID();

    beforeEach(() => {
      categories.set(catId, {
        id: catId,
        slug: 'men-shirts',
        name_i18n: { en: 'Men Shirts', bn: 'ছেলেদের শার্ট' },
        status: 'active',
      });

      products.set(prodId, {
        id: prodId,
        primary_category_id: catId,
        status: 'draft',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      });

      mediaAssets.set(readyAssetId, {
        id: readyAssetId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/ready.png',
        mime_type: 'image/png',
        byte_size: 5000,
        width: 800,
        height: 600,
        status: 'ready',
      });

      mediaAssets.set(unreadyAssetId, {
        id: unreadyAssetId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/unready.png',
        mime_type: 'image/png',
        byte_size: 5000,
        width: 800,
        height: 600,
        status: 'failed',
      });
    });

    it('rejects media binding with unready asset (422 MEDIA_ASSET_NOT_READY)', async () => {
      const csrf = await getCsrfToken();
      const etag = etagService.computeRevisionETag('product', prodId, 1);

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${prodId}/media`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'if-match': etag,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: {
          items: [
            {
              assetId: unreadyAssetId,
              alt: { en: 'Unready image' },
              sortOrder: 0,
              isPrimary: true,
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
    });

    it('binds media gallery successfully, increments revision, and returns new ETag (200)', async () => {
      const csrf = await getCsrfToken();
      const etag = etagService.computeRevisionETag('product', prodId, 1);

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${prodId}/media`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'if-match': etag,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: {
          items: [
            {
              assetId: readyAssetId,
              alt: { en: 'Primary ready image' },
              sortOrder: 0,
              isPrimary: true,
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.revision).toBe(2);
      expect(res.headers.etag).toBe(
        etagService.computeRevisionETag('product', prodId, 2),
      );
    });
  });

  describe('3. Product Publishing & Prerequisites (POST /admin/products/:id/publish)', () => {
    const prodId = randomUUID();
    const catId = randomUUID();
    const assetId = randomUUID();
    const varId = randomUUID();

    beforeEach(() => {
      for (const [id, t] of Array.from(productTranslations.entries())) {
        if (t.product_id === prodId) productTranslations.delete(id);
      }
      for (const [id, pm] of Array.from(productMedia.entries())) {
        if (pm.product_id === prodId) productMedia.delete(id);
      }
      for (const [id, v] of Array.from(variants.entries())) {
        if (v.product_id === prodId) variants.delete(id);
      }

      categories.set(catId, {
        id: catId,
        slug: 'cotton-shirts',
        name_i18n: { en: 'Cotton Shirts' },
        status: 'active',
      });

      products.set(prodId, {
        id: prodId,
        primary_category_id: catId,
        status: 'draft',
        revision: 2,
        created_at: new Date(),
        updated_at: new Date(),
      });

      mediaAssets.set(assetId, {
        id: assetId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/product.webp',
        status: 'ready',
      });

      productMedia.set(randomUUID(), {
        id: randomUUID(),
        product_id: prodId,
        asset_id: assetId,
        variant_id: null,
        alt_i18n: { en: 'Front' },
        sort_order: 0,
        is_primary: true,
      });

      variants.set(varId, {
        id: varId,
        product_id: prodId,
        sku: 'SHIRT-NAVY-M',
        price_minor: '150000',
        status: 'active',
      });

      productTranslations.set(randomUUID(), {
        product_id: prodId,
        locale: 'en',
        title: 'Premium Cotton Shirt',
        slug: 'premium-cotton-shirt',
        description: 'High quality cotton fabric shirt.',
        seo_title: 'Premium Cotton Shirt | ClothMart',
        meta_description: 'Buy premium cotton shirts online in Bangladesh.',
      });
    });

    it('rejects publishing if SEO title is missing (422 MISSING_REQUIRED_SEO)', async () => {
      // Clear SEO title
      for (const [id, t] of productTranslations.entries()) {
        if (t.product_id === prodId) {
          productTranslations.set(id, { ...t, seo_title: null });
        }
      }

      const csrf = await getCsrfToken();
      const etag = etagService.computeRevisionETag('product', prodId, 2);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${prodId}/publish`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'if-match': etag,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: { reason: 'Ready for market' },
      });

      expect(res.statusCode).toBe(422);
    });

    it('publishes product successfully when all prerequisites are met (200)', async () => {
      const csrf = await getCsrfToken();
      const etag = etagService.computeRevisionETag('product', prodId, 2);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${prodId}/publish`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'if-match': etag,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: { reason: 'Spring Campaign Launch' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('published');
      expect(body.revision).toBe(3);
    });
  });

  describe('4. Public Product Detail (GET /catalog/products/:slug)', () => {
    it('returns 404 for draft product', async () => {
      const draftProdId = randomUUID();
      products.set(draftProdId, {
        id: draftProdId,
        status: 'draft',
      });
      productTranslations.set(randomUUID(), {
        product_id: draftProdId,
        locale: 'en',
        slug: 'draft-item-slug',
        title: 'Draft Item',
        description: 'Draft description',
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products/draft-item-slug',
      });

      expect(res.statusCode).toBe(404);
    });

    it('returns 200 ProductDetail for published product with C60 Cache-Control', async () => {
      const pubProdId = randomUUID();
      const pubCatId = randomUUID();
      const pubAssetId = randomUUID();
      const pubVarId = randomUUID();

      categories.set(pubCatId, {
        id: pubCatId,
        slug: 'cotton-shirts',
        name_i18n: { en: 'Cotton Shirts' },
        status: 'active',
      });

      products.set(pubProdId, {
        id: pubProdId,
        primary_category_id: pubCatId,
        status: 'published',
        revision: 3,
        created_at: new Date(),
        updated_at: new Date(),
      });

      mediaAssets.set(pubAssetId, {
        id: pubAssetId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/shirt.webp',
        status: 'published',
        width: 800,
        height: 600,
        byte_size: 5000,
      });

      productMedia.set(randomUUID(), {
        id: randomUUID(),
        product_id: pubProdId,
        asset_id: pubAssetId,
        variant_id: null,
        alt_i18n: { en: 'Front' },
        sort_order: 0,
        is_primary: true,
      });

      variants.set(pubVarId, {
        id: pubVarId,
        product_id: pubProdId,
        sku: 'PUB-SHIRT-M',
        price_minor: '150000',
        status: 'active',
      });

      productTranslations.set(randomUUID(), {
        product_id: pubProdId,
        locale: 'en',
        title: 'Premium Cotton Shirt',
        slug: 'premium-cotton-shirt-public',
        description: 'High quality cotton fabric shirt.',
        seo_title: 'Premium Cotton Shirt | ClothMart',
        meta_description: 'Buy premium cotton shirts online in Bangladesh.',
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products/premium-cotton-shirt-public',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        'public, max-age=60, s-maxage=60',
      );
      const body = res.json();
      expect(body.title).toBe('Premium Cotton Shirt');
      expect(body.currency).toBe('BDT');
      // Verifies cost-safety
      expect(body.baseCostMinor).toBeUndefined();
    });
  });

  describe('5. Product Archiving (POST /admin/products/:id/archive)', () => {
    const prodId = randomUUID();

    beforeEach(() => {
      products.set(prodId, {
        id: prodId,
        primary_category_id: randomUUID(),
        status: 'published',
        revision: 3,
        created_at: new Date(),
        updated_at: new Date(),
      });
      productTranslations.set(randomUUID(), {
        product_id: prodId,
        locale: 'en',
        slug: 'archived-target-shirt',
        title: 'Old Target Shirt',
        description: 'Old shirt',
      });
    });

    it('archives product, increments revision, and marks status archived (200)', async () => {
      const csrf = await getCsrfToken();
      const etag = etagService.computeRevisionETag('product', prodId, 3);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${prodId}/archive`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'if-match': etag,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: { reason: 'End of seasonal run' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('archived');
      expect(body.revision).toBe(4);
    });

    it('subsequent GET /catalog/products/:slug returns 404 for archived product', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products/archived-target-shirt',
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('6. URL Redirects & Path Resolution (/admin/url-redirects & /storefront/resolve-path)', () => {
    let createdRedirectId: string;

    it('creates 301 URL redirect via admin API (201)', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/url-redirects',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
        },
        payload: {
          locale: 'en',
          oldPath: '/old-seasonal-collection',
          newPath: '/catalog/collections/summer-2026',
          statusCode: 301,
        },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.oldPath).toBe('/old-seasonal-collection');
      expect(body.statusCode).toBe(301);
      createdRedirectId = body.id;
      expect(res.headers.location).toBe(
        `/admin/url-redirects/${createdRedirectId}`,
      );
    });

    it('resolves redirected path via GET /storefront/resolve-path (200 with 301 target and C300)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/resolve-path?path=/old-seasonal-collection&locale=en',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        'public, max-age=300, s-maxage=300',
      );
      const body = res.json();
      expect(body.kind).toBe('redirect');
      expect(body.statusCode).toBe(301);
      expect(body.targetPath).toBe('/catalog/collections/summer-2026');
    });

    it('lists URL redirects via GET /admin/url-redirects (200)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/url-redirects',
        headers: {
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(0);
    });

    it('deletes URL redirect via DELETE /admin/url-redirects/:id (204)', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/url-redirects/${createdRedirectId}`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf,
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(204);
    });
  });

  describe('7. Sitemap Reconciliation Handler', () => {
    it('executes sitemap reconciliation chunk and aggregates published entities', async () => {
      const context: any = {
        runId: randomUUID(),
        jobKey: 'sitemap',
        handlerKey: 'sitemap',
        workerId: 'worker-1',
        correlationId: randomUUID(),
        fencingToken: 'fencing-1',
        batchSize: 100,
        parameters: {},
        checkpoint: {},
        isCancellationRequested: () => false,
      };

      const result = await sitemapHandler.executeChunk(context);
      expect(result.isFinished).toBe(true);
      expect(result.processedCount).toBeGreaterThan(0);
      expect(result.checkpoint.lastReconciledAt).toBeDefined();
    });
  });
});
