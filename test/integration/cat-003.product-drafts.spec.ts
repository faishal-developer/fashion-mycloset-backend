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
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { PERMISSIONS_CATALOG } from '../../src/modules/identity/permissions.catalog.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  status: string;
  auth_revision: number;
}

interface StaffProfileRow {
  id: string;
  user_id: string;
  role_id: string;
  display_name: string;
  status: string;
  permission_revision: number;
}

interface StaffRoleRow {
  id: string;
  code: string;
  name: string;
  default_business_access: boolean;
}

interface CategoryRow {
  id: string;
  parent_id: string | null;
  slug: string;
  name_i18n: Record<string, string>;
  status: 'active' | 'archived';
  revision: number;
}

interface BrandRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  logo_asset_id: string | null;
  status: 'active' | 'archived';
  created_at: Date;
  updated_at: Date;
}

interface TagRow {
  id: string;
  slug: string;
  label_i18n: { en?: string; bn?: string };
  created_at: Date;
}

interface MediaAssetRow {
  id: string;
  purpose: string;
  image_url: string;
  thumbnail_url: string | null;
  width: number;
  height: number;
  byte_size: number;
}

interface ProductRow {
  id: string;
  brand_id: string | null;
  primary_category_id: string;
  status: 'draft' | 'published' | 'archived';
  base_cost_minor: string | number;
  specifications: Record<string, unknown>;
  youtube_video_id: string | null;
  video_thumbnail_asset_id: string | null;
  revision: number;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ProductTranslationRow {
  id: string;
  product_id: string;
  locale: string;
  title: string;
  slug: string;
  description: string;
  material: string | null;
  seo_title: string | null;
  meta_description: string | null;
  primary_keyword: string | null;
  secondary_keywords: string[];
  created_at: Date;
  updated_at: Date;
}

interface VariantRow {
  id: string;
  product_id: string;
  sku: string;
  option_signature: string;
  price_minor: string | number;
  compare_at_minor: string | number | null;
  weight_grams: number | null;
  low_stock_threshold: number;
  status: 'active' | 'archived';
  revision: number;
  created_at: Date;
  updated_at: Date;
}

interface InventoryBalanceRow {
  id: string;
  variant_id: string;
  sellable_on_hand: number;
  reserved_quantity: number;
  quarantine_quantity: number;
  damaged_quantity: number;
  weighted_average_cost: string | number;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

interface ProductCategoryRow {
  id: string;
  product_id: string;
  category_id: string;
  created_at: Date;
}

interface ProductTagRow {
  id: string;
  product_id: string;
  tag_id: string;
  created_at: Date;
}

interface ProductMediaRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  asset_id: string;
  alt_i18n: Record<string, string>;
  sort_order: number;
  is_primary: boolean;
  created_at: Date;
}

interface ProductLinkRow {
  id: string;
  product_id: string;
  related_product_id: string;
  kind: 'related' | 'complementary';
  sort_order: number;
  created_at: Date;
}

interface UrlRedirectRow {
  id: string;
  locale: string;
  old_path: string;
  new_path: string;
  status_code: number;
  created_at: Date;
}

describe('CAT-003: Product Drafts, Translations & Admin Projections (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let etagService: ETagService;
  let permissionEvaluatorService: PermissionEvaluatorService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const staffRoles = new Map<string, StaffRoleRow>();

  const categories = new Map<string, CategoryRow>();
  const brands = new Map<string, BrandRow>();
  const tags = new Map<string, TagRow>();
  const mediaAssets = new Map<string, MediaAssetRow>();
  const products = new Map<string, ProductRow>();
  const productTranslations: ProductTranslationRow[] = [];
  const productCategories: ProductCategoryRow[] = [];
  const productTags: ProductTagRow[] = [];
  const variants = new Map<string, VariantRow>();
  const inventoryBalances = new Map<string, InventoryBalanceRow>();
  const productMedia: ProductMediaRow[] = [];
  const productLinks: ProductLinkRow[] = [];
  const urlRedirects = new Map<string, UrlRedirectRow>();

  const auditEvents: Array<Record<string, unknown>> = [];
  const outboxEvents: Array<Record<string, unknown>> = [];

  let superAdminStaff: {
    userId: string;
    staffId: string;
  };

  let makerAgentStaff: {
    userId: string;
    staffId: string;
  };

  let viewerStaff: {
    userId: string;
    staffId: string;
  };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (
      norm.startsWith('BEGIN') ||
      norm.startsWith('COMMIT') ||
      norm.startsWith('ROLLBACK') ||
      norm.startsWith('SET LOCAL')
    ) {
      return { rows: [], rowCount: 0 };
    }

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

    if (
      norm.includes('FROM staff_profiles sp') &&
      norm.includes('WHERE sp.id = $1')
    ) {
      const sp = staffProfiles.get(params[0]);
      if (!sp) return { rows: [], rowCount: 0 };
      const role = staffRoles.get(sp.role_id);
      return {
        rows: [
          {
            id: sp.id,
            user_id: sp.user_id,
            role_id: sp.role_id,
            role_code: role?.code || 'admin',
            role: role?.code || 'admin',
            display_name: sp.display_name,
            status: sp.status,
            permission_revision: sp.permission_revision,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.includes('FROM staff_roles') && norm.includes('WHERE id = $1')) {
      const r = staffRoles.get(params[0]);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }

    if (norm.includes('FROM staff_permission_overrides')) {
      const staffId = params[0];
      if (staffId === makerAgentStaff?.staffId) {
        return {
          rows: [
            { code: 'catalog.view', effect: 'allow' },
            { code: 'catalog.create', effect: 'allow' },
            { code: 'catalog.edit', effect: 'allow' },
          ],
          rowCount: 3,
        };
      }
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

    if (
      norm.includes(
        'SELECT code, default_business_access FROM staff_roles WHERE id = $1',
      )
    ) {
      const r = staffRoles.get(params[0]);
      return {
        rows: r
          ? [
              {
                code: r.code,
                default_business_access: r.default_business_access,
              },
            ]
          : [],
        rowCount: r ? 1 : 0,
      };
    }

    // 2. Audit logs & Outbox
    if (
      norm.includes('INSERT INTO audit_events') ||
      norm.includes('INSERT INTO audit_logs')
    ) {
      auditEvents.push({ sql: norm, params });
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }
    if (norm.includes('INSERT INTO outbox_events')) {
      outboxEvents.push({ sql: norm, params });
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }

    // 3. Category verification
    if (norm.includes('SELECT id, status FROM categories WHERE id = $1')) {
      const cat = categories.get(params[0]);
      return {
        rows: cat ? [{ id: cat.id, status: cat.status }] : [],
        rowCount: cat ? 1 : 0,
      };
    }

    // 4. Brand verification
    if (norm.includes('SELECT id, status FROM brands WHERE id = $1')) {
      const b = brands.get(params[0]);
      return {
        rows: b ? [{ id: b.id, status: b.status }] : [],
        rowCount: b ? 1 : 0,
      };
    }

    // 5. Tag verification
    if (norm.includes('SELECT id FROM tags WHERE id = $1')) {
      const t = tags.get(params[0]);
      return { rows: t ? [{ id: t.id }] : [], rowCount: t ? 1 : 0 };
    }

    // 6. Media asset verification
    if (norm.includes('SELECT id, purpose FROM media_assets WHERE id = $1')) {
      const m = mediaAssets.get(params[0]);
      return {
        rows: m ? [{ id: m.id, purpose: m.purpose }] : [],
        rowCount: m ? 1 : 0,
      };
    }

    // 7. Product translation slug uniqueness checks
    if (
      norm.includes(
        'SELECT product_id FROM product_translations WHERE locale = $1 AND slug = $2',
      )
    ) {
      const locale = params[0];
      const slug = params[1];
      const found = productTranslations.find(
        (t) =>
          t.locale === locale && t.slug.toLowerCase() === slug.toLowerCase(),
      );
      return {
        rows: found ? [{ product_id: found.product_id }] : [],
        rowCount: found ? 1 : 0,
      };
    }
    if (
      norm.includes(
        'SELECT product_id FROM product_translations WHERE locale = $1 AND slug = $2 AND product_id <> $3',
      )
    ) {
      const locale = params[0];
      const slug = params[1];
      const prodId = params[2];
      const found = productTranslations.find(
        (t) =>
          t.locale === locale &&
          t.slug.toLowerCase() === slug.toLowerCase() &&
          t.product_id !== prodId,
      );
      return {
        rows: found ? [{ product_id: found.product_id }] : [],
        rowCount: found ? 1 : 0,
      };
    }

    // 8. Variant SKU uniqueness checks
    if (norm.includes('SELECT id FROM variants WHERE sku = $1')) {
      const sku = params[0];
      const found = Array.from(variants.values()).find(
        (v) => v.sku.toLowerCase() === sku.toLowerCase(),
      );
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
    }

    // 9. Insert Product
    if (norm.includes('INSERT INTO products')) {
      const id = randomUUID();
      const pRow: ProductRow = {
        id,
        brand_id: params[0],
        primary_category_id: params[1],
        status: 'draft',
        base_cost_minor: params[2],
        specifications: JSON.parse(params[3] || '{}'),
        youtube_video_id: params[4],
        video_thumbnail_asset_id: params[5],
        revision: 1,
        published_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      products.set(id, pRow);
      return { rows: [pRow], rowCount: 1 };
    }

    // 10. Insert Product Translation
    if (norm.includes('INSERT INTO product_translations')) {
      const ptId = randomUUID();
      const ptRow: ProductTranslationRow = {
        id: ptId,
        product_id: params[0],
        locale: params[1],
        title: params[2],
        slug: params[3],
        description: params[4],
        material: params[5],
        seo_title: params[6],
        meta_description: params[7],
        primary_keyword: params[8],
        secondary_keywords: JSON.parse(params[9] || '[]'),
        created_at: new Date(),
        updated_at: new Date(),
      };
      productTranslations.push(ptRow);
      return { rows: [ptRow], rowCount: 1 };
    }

    // 11. Insert Product Categories
    if (norm.includes('INSERT INTO product_categories')) {
      const pcRow: ProductCategoryRow = {
        id: randomUUID(),
        product_id: params[0],
        category_id: params[1],
        created_at: new Date(),
      };
      productCategories.push(pcRow);
      return { rows: [pcRow], rowCount: 1 };
    }

    // 12. Insert Product Tags
    if (norm.includes('INSERT INTO product_tags')) {
      const ptRow: ProductTagRow = {
        id: randomUUID(),
        product_id: params[0],
        tag_id: params[1],
        created_at: new Date(),
      };
      productTags.push(ptRow);
      return { rows: [ptRow], rowCount: 1 };
    }

    // 13. Insert Variant
    if (norm.includes('INSERT INTO variants')) {
      const vId = randomUUID();
      const vRow: VariantRow = {
        id: vId,
        product_id: params[0],
        sku: params[1],
        option_signature: '',
        price_minor: params[2],
        compare_at_minor: params[3],
        weight_grams: params[4],
        low_stock_threshold: params[5],
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      variants.set(vId, vRow);
      return { rows: [vRow], rowCount: 1 };
    }

    // 14. Insert Inventory Balance
    if (norm.includes('INSERT INTO inventory_balances')) {
      const ibId = randomUUID();
      const ibRow: InventoryBalanceRow = {
        id: ibId,
        variant_id: params[0],
        sellable_on_hand: 0,
        reserved_quantity: 0,
        quarantine_quantity: 0,
        damaged_quantity: 0,
        weighted_average_cost: '0',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      inventoryBalances.set(ibId, ibRow);
      return { rows: [ibRow], rowCount: 1 };
    }

    // 15. Select Product by ID
    if (norm.includes('FROM products WHERE id = $1')) {
      const p = products.get(params[0]);
      return { rows: p ? [{ ...p }] : [], rowCount: p ? 1 : 0 };
    }

    // 16. Select Product Translations
    if (
      norm.includes(
        'FROM product_translations WHERE product_id = $1 AND locale = $2',
      )
    ) {
      const found = productTranslations.find(
        (t) => t.product_id === params[0] && t.locale === params[1],
      );
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }
    if (norm.includes('FROM product_translations WHERE product_id = $1')) {
      const matches = productTranslations.filter(
        (t) => t.product_id === params[0],
      );
      return { rows: matches.map((m) => ({ ...m })), rowCount: matches.length };
    }

    // 17. Select Variants for Product
    if (norm.includes('FROM variants WHERE product_id = $1')) {
      const matches = Array.from(variants.values()).filter(
        (v) => v.product_id === params[0],
      );
      return { rows: matches.map((m) => ({ ...m })), rowCount: matches.length };
    }

    // 18. Select Product Categories
    if (norm.includes('FROM product_categories WHERE product_id = $1')) {
      const matches = productCategories.filter(
        (pc) => pc.product_id === params[0],
      );
      return { rows: matches.map((m) => ({ ...m })), rowCount: matches.length };
    }

    // 19. Select Product Tags
    if (norm.includes('FROM product_tags WHERE product_id = $1')) {
      const matches = productTags.filter((pt) => pt.product_id === params[0]);
      return { rows: matches.map((m) => ({ ...m })), rowCount: matches.length };
    }

    // 20. Select Product Media
    if (norm.includes('FROM product_media WHERE product_id = $1')) {
      const matches = productMedia.filter((pm) => pm.product_id === params[0]);
      return { rows: matches.map((m) => ({ ...m })), rowCount: matches.length };
    }

    // 21. Select Product Links
    if (norm.includes('FROM product_links WHERE product_id = $1')) {
      const matches = productLinks.filter((pl) => pl.product_id === params[0]);
      return { rows: matches.map((m) => ({ ...m })), rowCount: matches.length };
    }

    // 22. URL Redirects Insert
    if (norm.includes('INSERT INTO url_redirects')) {
      const id = randomUUID();
      const redRow: UrlRedirectRow = {
        id,
        locale: params[0],
        old_path: params[1],
        new_path: params[2],
        status_code: params[3] ?? 301,
        created_at: new Date(),
      };
      urlRedirects.set(`${redRow.locale}:${redRow.old_path}`, redRow);
      return { rows: [redRow], rowCount: 1 };
    }

    // 23. Update Product Translations
    if (norm.includes('UPDATE product_translations SET')) {
      const prodId = params[13];
      const locale = params[14];
      const target = productTranslations.find(
        (t) => t.product_id === prodId && t.locale === locale,
      );
      if (target) {
        if (params[0]) target.title = params[0];
        if (params[1]) target.slug = params[1];
        if (params[2]) target.description = params[2];
        if (params[3]) target.material = params[4];
        if (params[5]) target.seo_title = params[6];
        if (params[7]) target.meta_description = params[8];
        if (params[9]) target.primary_keyword = params[10];
        if (params[11])
          target.secondary_keywords = JSON.parse(params[12] || '[]');
        target.updated_at = new Date();
      }
      return { rows: target ? [{ ...target }] : [], rowCount: target ? 1 : 0 };
    }

    // 24. Delete product categories & tags on patch
    if (norm.includes('DELETE FROM product_categories WHERE product_id = $1')) {
      const prodId = params[0];
      for (let i = productCategories.length - 1; i >= 0; i--) {
        if (productCategories[i].product_id === prodId) {
          productCategories.splice(i, 1);
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (norm.includes('DELETE FROM product_tags WHERE product_id = $1')) {
      const prodId = params[0];
      for (let i = productTags.length - 1; i >= 0; i--) {
        if (productTags[i].product_id === prodId) {
          productTags.splice(i, 1);
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // 25. Update Product
    if (norm.includes('UPDATE products SET')) {
      const prodId = params[7];
      const p = products.get(prodId);
      if (p) {
        p.brand_id = params[0];
        p.primary_category_id = params[1];
        p.base_cost_minor = params[2];
        p.specifications = JSON.parse(params[3] || '{}');
        p.youtube_video_id = params[4];
        p.video_thumbnail_asset_id = params[5];
        p.revision = params[6];
        p.updated_at = new Date();
        return { rows: [{ ...p }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 26. Admin Product List Query
    if (
      norm.includes('FROM products p') &&
      norm.includes('LEFT JOIN product_translations pt')
    ) {
      const rows: any[] = [];
      for (const p of products.values()) {
        const enTrans = productTranslations.find(
          (t) => t.product_id === p.id && t.locale === 'en',
        );
        const v = Array.from(variants.values()).find(
          (va) => va.product_id === p.id,
        );
        const pm = productMedia.find(
          (m) => m.product_id === p.id && m.is_primary,
        );
        const ma = pm ? mediaAssets.get(pm.asset_id) : undefined;

        rows.push({
          id: p.id,
          title: enTrans?.title || 'Untitled',
          sku_summary: v?.sku || '',
          status: p.status,
          primary_category_id: p.primary_category_id,
          revision: p.revision,
          updated_at: p.updated_at,
          created_at: p.created_at,
          image_asset_id: pm?.asset_id || null,
          image_url: ma?.image_url || null,
          image_thumbnail_url: ma?.thumbnail_url || null,
          image_alt: pm?.alt_i18n || null,
        });
      }
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDbService = {
    isConfigured: () => true,
    pool: {
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    },
    getPool: () => mockDbService.pool as any,
    checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
    query: vi
      .fn()
      .mockImplementation((sql, params) => handleQuery(sql, params)),
    getClient: vi.fn().mockImplementation(async () => ({
      query: vi
        .fn()
        .mockImplementation((sql, params) => handleQuery(sql, params)),
      release: vi.fn(),
    })),
  };

  async function getStaffCsrfToken(): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: {
        origin: 'http://localhost:3000',
      },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  }

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDbService)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    etagService = app.get(ETagService);
    permissionEvaluatorService = app.get(PermissionEvaluatorService);

    // Seed roles
    const adminRole: StaffRoleRow = {
      id: randomUUID(),
      code: 'super_admin',
      name: 'Super Admin',
      default_business_access: true,
    };
    const makerRole: StaffRoleRow = {
      id: randomUUID(),
      code: 'maker_agent',
      name: 'Maker Agent',
      default_business_access: false,
    };
    const viewerRole: StaffRoleRow = {
      id: randomUUID(),
      code: 'maker_agent',
      name: 'Catalog Viewer',
      default_business_access: false,
    };
    staffRoles.set(adminRole.id, adminRole);
    staffRoles.set(makerRole.id, makerRole);
    staffRoles.set(viewerRole.id, viewerRole);

    // Seed Super Admin
    const u1: UserRow = {
      id: randomUUID(),
      email_normalized: 'admin@b2cclothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    const sp1: StaffProfileRow = {
      id: randomUUID(),
      user_id: u1.id,
      role_id: adminRole.id,
      display_name: 'Lead Admin',
      status: 'active',
      permission_revision: 1,
    };
    users.set(u1.id, u1);
    staffProfiles.set(sp1.id, sp1);
    superAdminStaff = { userId: u1.id, staffId: sp1.id };

    // Seed Maker Agent (catalog.view, catalog.create, catalog.edit; NO finance.view, NO finance.manage)
    const u2: UserRow = {
      id: randomUUID(),
      email_normalized: 'maker@b2cclothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    const sp2: StaffProfileRow = {
      id: randomUUID(),
      user_id: u2.id,
      role_id: makerRole.id,
      display_name: 'Maker Agent',
      status: 'active',
      permission_revision: 1,
    };
    users.set(u2.id, u2);
    staffProfiles.set(sp2.id, sp2);
    makerAgentStaff = { userId: u2.id, staffId: sp2.id };

    // Seed Viewer (catalog.view only)
    const u3: UserRow = {
      id: randomUUID(),
      email_normalized: 'viewer@b2cclothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    const sp3: StaffProfileRow = {
      id: randomUUID(),
      user_id: u3.id,
      role_id: viewerRole.id,
      display_name: 'Catalog Viewer',
      status: 'active',
      permission_revision: 1,
    };
    users.set(u3.id, u3);
    staffProfiles.set(sp3.id, sp3);
    viewerStaff = { userId: u3.id, staffId: sp3.id };
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  let primaryCatId: string;
  let additionalCatId: string;
  let brandId: string;
  let tagId: string;
  let videoThumbAssetId: string;

  beforeEach(() => {
    permissionEvaluatorService.clearCache();
    auditEvents.length = 0;
    outboxEvents.length = 0;
    products.clear();
    productTranslations.length = 0;
    productCategories.length = 0;
    productTags.length = 0;
    variants.clear();
    inventoryBalances.clear();
    productMedia.length = 0;
    productLinks.length = 0;
    urlRedirects.clear();

    // Seed category
    primaryCatId = randomUUID();
    categories.set(primaryCatId, {
      id: primaryCatId,
      parent_id: null,
      slug: 'clothing',
      name_i18n: { en: 'Clothing', bn: 'পোশাক' },
      status: 'active',
      revision: 1,
    });

    additionalCatId = randomUUID();
    categories.set(additionalCatId, {
      id: additionalCatId,
      parent_id: primaryCatId,
      slug: 'panjabi',
      name_i18n: { en: 'Panjabi', bn: 'পাঞ্জাবি' },
      status: 'active',
      revision: 1,
    });

    // Seed brand
    brandId = randomUUID();
    brands.set(brandId, {
      id: brandId,
      name: 'Aarong',
      slug: 'aarong',
      description: 'Handicrafts',
      logo_asset_id: null,
      status: 'active',
      created_at: new Date(),
      updated_at: new Date(),
    });

    // Seed tag
    tagId = randomUUID();
    tags.set(tagId, {
      id: tagId,
      slug: 'eid-collection',
      label_i18n: { en: 'Eid Collection', bn: 'ঈদ সংগ্রহ' },
      created_at: new Date(),
    });

    // Seed video thumbnail asset
    videoThumbAssetId = randomUUID();
    mediaAssets.set(videoThumbAssetId, {
      id: videoThumbAssetId,
      purpose: 'video_thumbnail',
      image_url: 'https://images.b2cclothmart.com/thumb.webp',
      thumbnail_url: null,
      width: 1280,
      height: 720,
      byte_size: 45000,
    });
  });

  describe('1. Authentication & Authorization Gates', () => {
    it('rejects unauthenticated requests to POST /admin/products with 401', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Panjabi',
              slug: 'panjabi-draft',
              description: 'Cotton Panjabi',
            },
          },
          primaryCategoryId: primaryCatId,
          defaultVariant: {
            sku: 'SKU-001',
            priceMinor: '250000',
          },
        },
      });

      expect(res.statusCode).toBe(401);
    });

    it('rejects staff without catalog.create permission with 403', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': viewerStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Panjabi',
              slug: 'panjabi-draft',
              description: 'Cotton Panjabi',
            },
          },
          primaryCategoryId: primaryCatId,
          defaultVariant: {
            sku: 'SKU-001',
            priceMinor: '250000',
          },
        },
      });

      expect(res.statusCode).toBe(403);
    });

    it('rejects staff without finance.manage from setting baseCostMinor with 403', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': makerAgentStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Panjabi',
              slug: 'panjabi-cost-test',
              description: 'Cotton Panjabi',
            },
          },
          primaryCategoryId: primaryCatId,
          defaultVariant: {
            sku: 'SKU-COST-001',
            priceMinor: '250000',
          },
          baseCostMinor: '180000', // Non-zero cost supplied without finance.manage
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.payload);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
    });
  });

  describe('2. Product Draft Creation & Incomplete Drafts', () => {
    it('creates product draft with default variant and zero inventory balance atomically', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Exclusive Dhakai Jamdani',
              slug: 'exclusive-dhakai-jamdani',
              description: 'Authentic handcrafted Jamdani saree.',
              material: '100% Muslin Cotton',
              seoTitle: 'Exclusive Jamdani Saree',
              metaDescription: 'Shop handcrafted Jamdani sarees online.',
            },
            bn: {
              title: 'এক্সক্লুসিভ ঢাকাই জামদানি',
              slug: 'exclusive-dhakai-jamdani-bn',
              description: 'হাতে বোনা খাঁটি ঢাকাই জামদানি শাড়ি।',
            },
          },
          primaryCategoryId: primaryCatId,
          additionalCategoryIds: [additionalCatId],
          brandId,
          tagIds: [tagId],
          specifications: { Weave: 'Handloom', Length: '5.5 meters' },
          baseCostMinor: '450000',
          youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          videoThumbnailAssetId: videoThumbAssetId,
          defaultVariant: {
            sku: 'JAMDANI-EXC-001',
            priceMinor: '850000',
            compareAtMinor: '950000',
            weightGrams: 500,
            lowStockThreshold: 3,
          },
        },
      });

      expect(res.statusCode).toBe(201);
      const entity = JSON.parse(res.payload);

      // Verifies headers
      expect(res.headers.location).toBe(`/admin/products/${entity.id}`);
      expect(res.headers.etag).toBe(
        etagService.computeRevisionETag('product', entity.id, 1),
      );

      // Verifies entity properties
      expect(entity.id).toBeDefined();
      expect(entity.status).toBe('draft');
      expect(entity.revision).toBe(1);
      expect(entity.primaryCategoryId).toBe(primaryCatId);
      expect(entity.brandId).toBe(brandId);
      expect(entity.additionalCategoryIds).toEqual([additionalCatId]);
      expect(entity.tagIds).toEqual([tagId]);
      expect(entity.youtubeVideoId).toBe('dQw4w9WgXcQ');
      expect(entity.videoThumbnailAssetId).toBe(videoThumbAssetId);

      // Cost field included because actor has finance.view
      expect(entity.baseCostMinor).toBe('450000');

      // Translations verified
      expect(entity.translations.en.title).toBe('Exclusive Dhakai Jamdani');
      expect(entity.translations.bn.title).toBe('এক্সক্লুসিভ ঢাকাই জামদানি');

      // Default variant verified
      expect(entity.defaultVariant).toBeDefined();
      expect(entity.defaultVariant.sku).toBe('JAMDANI-EXC-001');
      expect(entity.defaultVariant.priceMinor).toBe('850000');
      expect(entity.defaultVariant.compareAtMinor).toBe('950000');
      expect(entity.defaultVariant.status).toBe('active');
      expect(entity.defaultVariant.revision).toBe(1);

      // Inventory balance zero initialization verified in DB
      const ibRow = Array.from(inventoryBalances.values()).find(
        (ib) => ib.variant_id === entity.defaultVariant.id,
      );
      expect(ibRow).toBeDefined();
      expect(ibRow?.sellable_on_hand).toBe(0);
      expect(ibRow?.reserved_quantity).toBe(0);
      expect(ibRow?.quarantine_quantity).toBe(0);
      expect(ibRow?.damaged_quantity).toBe(0);
      expect(ibRow?.weighted_average_cost).toBe('0');
      expect(ibRow?.revision).toBe(1);

      // Audit & outbox verified
      expect(auditEvents.length).toBeGreaterThan(0);
      expect(outboxEvents.length).toBeGreaterThan(0);
    });

    it('saves incomplete draft without photos, secondary translation, or optional fields', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': makerAgentStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Incomplete Draft Shirt',
              slug: 'incomplete-draft-shirt',
              description: 'Draft description without full details yet.',
            },
          },
          primaryCategoryId: primaryCatId,
          defaultVariant: {
            sku: 'DRAFT-SHIRT-001',
            priceMinor: '120000',
          },
        },
      });

      expect(res.statusCode).toBe(201);
      const entity = JSON.parse(res.payload);
      expect(entity.status).toBe('draft');
      expect(entity.revision).toBe(1);

      // Cost field omitted because makerAgent does NOT have finance.view
      expect(entity.baseCostMinor).toBeUndefined();

      // Completeness warnings reflect missing fields without blocking draft save
      expect(entity.completenessWarnings).toContain('MISSING_BN_TRANSLATION');
      expect(entity.completenessWarnings).toContain('MISSING_PRIMARY_IMAGE');
      expect(entity.completenessWarnings).toContain('MISSING_SEO_TITLE');
      expect(entity.completenessWarnings).toContain('MISSING_META_DESCRIPTION');
    });
  });

  describe('3. Cost-Safe Admin Projections', () => {
    let createdProductId: string;

    beforeEach(async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Cost Projection Test Product',
              slug: 'cost-projection-test-product',
              description: 'Testing baseCostMinor masking.',
            },
          },
          primaryCategoryId: primaryCatId,
          baseCostMinor: '320000',
          defaultVariant: {
            sku: 'COST-TEST-SKU',
            priceMinor: '500000',
          },
        },
      });
      createdProductId = JSON.parse(res.payload).id;
    });

    it('GET /admin/products/{id} includes baseCostMinor for staff with finance.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/products/${createdProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const entity = JSON.parse(res.payload);
      expect(entity.baseCostMinor).toBe('320000');
      expect(res.headers.etag).toBe(
        etagService.computeRevisionETag('product', createdProductId, 1),
      );
    });

    it('GET /admin/products/{id} completely omits baseCostMinor for staff without finance.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/products/${createdProductId}`,
        headers: {
          'x-staff-id': makerAgentStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const entity = JSON.parse(res.payload);
      expect(entity.baseCostMinor).toBeUndefined();
      expect('baseCostMinor' in entity).toBe(false);
    });

    it('GET /admin/products summary list strictly omits cost fields and nested full graph', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': superAdminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(body.data.length).toBeGreaterThan(0);

      const summary = body.data[0];
      // Verifies projected summary fields
      expect(summary.id).toBe(createdProductId);
      expect(summary.title).toBe('Cost Projection Test Product');
      expect(summary.skuSummary).toBe('COST-TEST-SKU');
      expect(summary.status).toBe('draft');
      expect(summary.revision).toBe(1);

      // Verifies strictly excluded fields (No full graph in list)
      expect(summary.baseCostMinor).toBeUndefined();
      expect(summary.translations).toBeUndefined();
      expect(summary.defaultVariant).toBeUndefined();
      expect(summary.specifications).toBeUndefined();
      expect(summary.description).toBeUndefined();
    });
  });

  describe('4. Concurrency Control & Product Patch Operations', () => {
    let testProductId: string;
    let initialETag: string;

    beforeEach(async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/products',
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              title: 'Patchable Product',
              slug: 'patchable-product',
              description: 'Testing patch mutations.',
            },
          },
          primaryCategoryId: primaryCatId,
          defaultVariant: {
            sku: 'PATCHABLE-SKU-001',
            priceMinor: '199000',
          },
        },
      });
      const data = JSON.parse(res.payload);
      testProductId = data.id;
      initialETag = res.headers.etag as string;
    });

    it('rejects PATCH without If-Match header with 428 Precondition Required', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/products/${testProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          specifications: { Color: 'Navy Blue' },
        },
      });

      expect(res.statusCode).toBe(428);
    });

    it('rejects PATCH with stale ETag with 412 Edit Conflict', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/products/${testProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': 'W/"product:wrong-id:999"',
          origin: 'http://localhost:3000',
        },
        payload: {
          specifications: { Color: 'Navy Blue' },
        },
      });

      expect(res.statusCode).toBe(412);
    });

    it('rejects direct publication attempt via PATCH with 422', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/products/${testProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': initialETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          status: 'published',
        },
      });

      expect(res.statusCode).toBe(422);
    });

    it('successfully patches product fields, increments revision, and returns updated ETag', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/products/${testProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': initialETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          specifications: { Color: 'Navy Blue', Season: 'Eid 2026' },
          brandId,
          additionalCategoryIds: [additionalCatId],
          tagIds: [tagId],
        },
      });

      expect(res.statusCode).toBe(200);
      const entity = JSON.parse(res.payload);
      expect(entity.revision).toBe(2);
      expect(res.headers.etag).toBe(
        etagService.computeRevisionETag('product', testProductId, 2),
      );
      expect(entity.brandId).toBe(brandId);
      expect(entity.specifications).toEqual({
        Color: 'Navy Blue',
        Season: 'Eid 2026',
      });
      expect(entity.additionalCategoryIds).toEqual([additionalCatId]);
      expect(entity.tagIds).toEqual([tagId]);
    });

    it('adding bn translation preserves existing en translation', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/products/${testProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': initialETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            bn: {
              title: 'বাংলা শিরোনাম',
              slug: 'bangla-shironam',
              description: 'বাংলা পণ্যের পূর্ণ বিবরণ।',
            },
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const entity = JSON.parse(res.payload);
      expect(entity.translations.en.title).toBe('Patchable Product');
      expect(entity.translations.bn.title).toBe('বাংলা শিরোনাম');
      expect(entity.translations.bn.slug).toBe('bangla-shironam');
    });

    it('creates 301 URL redirect and emits outbox event when published product slug is altered', async () => {
      // Set product to published directly in DB to simulate published state
      const p = products.get(testProductId)!;
      p.status = 'published';

      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/products/${testProductId}`,
        headers: {
          'x-staff-id': superAdminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': initialETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          translations: {
            en: {
              slug: 'new-published-slug',
            },
          },
        },
      });

      expect(res.statusCode).toBe(200);

      // Verifies 301 redirect entry created
      const redirect = urlRedirects.get(
        'en:/catalog/products/patchable-product',
      );
      expect(redirect).toBeDefined();
      expect(redirect?.new_path).toBe('/catalog/products/new-published-slug');
      expect(redirect?.status_code).toBe(301);

      // Verifies outbox event emitted for cache invalidation
      const navEvent = outboxEvents.some((e) =>
        JSON.stringify(e.params).includes('navigation.cache_invalidated'),
      );
      expect(navEvent).toBe(true);
    });
  });
});
