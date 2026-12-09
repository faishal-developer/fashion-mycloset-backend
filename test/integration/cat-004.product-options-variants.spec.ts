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

interface ProductOptionRow {
  id: string;
  product_id: string;
  code: string;
  label_i18n: Record<string, string>;
  sort_order: number;
  created_at: Date;
}

interface OptionValueRow {
  id: string;
  option_id: string;
  code: string;
  label_i18n: Record<string, string>;
  sort_order: number;
  created_at: Date;
}

interface VariantOptionValueRow {
  id: string;
  variant_id: string;
  option_id: string;
  value_id: string;
  created_at: Date;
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

describe('CAT-004: Product Options and Variants (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let etagService: ETagService;
  let permissionEvaluatorService: PermissionEvaluatorService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const staffRoles = new Map<string, StaffRoleRow>();

  const products = new Map<string, ProductRow>();
  const productOptions = new Map<string, ProductOptionRow>();
  const optionValues = new Map<string, OptionValueRow>();
  const variantOptionValues = new Map<string, VariantOptionValueRow>();
  const variants = new Map<string, VariantRow>();
  const inventoryBalances = new Map<string, InventoryBalanceRow>();
  const orderItems = new Map<string, { id: string; variant_id: string }>();
  const stockMovements = new Map<string, { id: string; variant_id: string }>();

  const auditEvents: Array<Record<string, unknown>> = [];
  const outboxEvents: Array<Record<string, unknown>> = [];

  let adminStaff: {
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

    // 1. SELECT * FROM products WHERE id = $1
    if (norm.includes('FROM products') && norm.includes('WHERE id = $1')) {
      const prodId = params[0];
      const prod = products.get(prodId);
      return { rows: prod ? [{ ...prod }] : [], rowCount: prod ? 1 : 0 };
    }

    // 2. UPDATE products SET revision = $1, updated_at = NOW() WHERE id = $2
    if (norm.startsWith('UPDATE products')) {
      const newRev = Number(params[0]);
      const prodId = params[1];
      const prod = products.get(prodId);
      if (prod) {
        prod.revision = newRev;
        prod.updated_at = new Date();
        products.set(prodId, prod);
        return { rows: [{ ...prod }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 3. SELECT DISTINCT po.code AS option_code, ov.code AS value_code FROM variant_option_values vov
    if (
      norm.includes('FROM variant_option_values vov') &&
      norm.includes('JOIN variants v')
    ) {
      const prodId = params[0];
      const result: Array<{ option_code: string; value_code: string }> = [];
      const seen = new Set<string>();

      for (const vov of variantOptionValues.values()) {
        const v = variants.get(vov.variant_id);
        if (v && v.product_id === prodId) {
          const opt = productOptions.get(vov.option_id);
          const val = optionValues.get(vov.value_id);
          if (opt && val) {
            const key = `${opt.code}:${val.code}`;
            if (!seen.has(key)) {
              seen.add(key);
              result.push({ option_code: opt.code, value_code: val.code });
            }
          }
        }
      }
      return { rows: result, rowCount: result.length };
    }

    // 4. SELECT * FROM product_options WHERE product_id = $1
    if (
      norm.includes('FROM product_options') &&
      norm.includes('WHERE product_id = $1')
    ) {
      const prodId = params[0];
      const rows = Array.from(productOptions.values()).filter(
        (o) => o.product_id === prodId,
      );
      return { rows, rowCount: rows.length };
    }

    // 5. UPDATE product_options SET label_i18n = $1, sort_order = $2 WHERE id = $3
    if (norm.startsWith('UPDATE product_options')) {
      const label =
        typeof params[0] === 'string' ? JSON.parse(params[0]) : params[0];
      const sortOrder = Number(params[1]);
      const optId = params[2];
      const opt = productOptions.get(optId);
      if (opt) {
        opt.label_i18n = label;
        opt.sort_order = sortOrder;
        productOptions.set(optId, opt);
        return { rows: [opt], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 6. INSERT INTO product_options ... RETURNING id
    if (norm.startsWith('INSERT INTO product_options')) {
      const optId = randomUUID();
      const newOpt: ProductOptionRow = {
        id: optId,
        product_id: params[0],
        code: params[1],
        label_i18n:
          typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2],
        sort_order: Number(params[3]),
        created_at: new Date(),
      };
      productOptions.set(optId, newOpt);
      return { rows: [{ id: optId }], rowCount: 1 };
    }

    // 7. SELECT * FROM option_values WHERE option_id = $1
    if (
      norm.includes('FROM option_values') &&
      norm.includes('WHERE option_id = $1')
    ) {
      const optId = params[0];
      const rows = Array.from(optionValues.values()).filter(
        (v) => v.option_id === optId,
      );
      return { rows, rowCount: rows.length };
    }

    // 8. UPDATE option_values SET label_i18n = $1, sort_order = $2 WHERE id = $3
    if (norm.startsWith('UPDATE option_values')) {
      const label =
        typeof params[0] === 'string' ? JSON.parse(params[0]) : params[0];
      const sortOrder = Number(params[1]);
      const valId = params[2];
      const val = optionValues.get(valId);
      if (val) {
        val.label_i18n = label;
        val.sort_order = sortOrder;
        optionValues.set(valId, val);
        return { rows: [val], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 9. INSERT INTO option_values ... RETURNING id
    if (norm.startsWith('INSERT INTO option_values')) {
      const valId = randomUUID();
      const newVal: OptionValueRow = {
        id: valId,
        option_id: params[0],
        code: params[1],
        label_i18n:
          typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2],
        sort_order: Number(params[3]),
        created_at: new Date(),
      };
      optionValues.set(valId, newVal);
      return { rows: [{ id: valId }], rowCount: 1 };
    }

    // 10. DELETE FROM option_values WHERE id = $1
    if (norm.startsWith('DELETE FROM option_values WHERE id = $1')) {
      const valId = params[0];
      optionValues.delete(valId);
      return { rows: [], rowCount: 1 };
    }

    // 11. DELETE FROM option_values WHERE option_id = $1
    if (norm.startsWith('DELETE FROM option_values WHERE option_id = $1')) {
      const optId = params[0];
      for (const [id, val] of optionValues.entries()) {
        if (val.option_id === optId) optionValues.delete(id);
      }
      return { rows: [], rowCount: 1 };
    }

    // 12. DELETE FROM product_options WHERE id = $1
    if (norm.startsWith('DELETE FROM product_options WHERE id = $1')) {
      const optId = params[0];
      productOptions.delete(optId);
      return { rows: [], rowCount: 1 };
    }

    // 13. SELECT po.id AS option_id, po.code AS option_code, ov.id AS value_id, ov.code AS value_code FROM product_options po JOIN option_values ov
    if (
      norm.includes('FROM product_options po') &&
      norm.includes('JOIN option_values ov') &&
      norm.includes('WHERE po.product_id = $1')
    ) {
      const prodId = params[0];
      const rows: any[] = [];
      for (const opt of productOptions.values()) {
        if (opt.product_id === prodId) {
          for (const val of optionValues.values()) {
            if (val.option_id === opt.id) {
              rows.push({
                option_id: opt.id,
                option_code: opt.code,
                value_id: val.id,
                value_code: val.code,
              });
            }
          }
        }
      }
      return { rows, rowCount: rows.length };
    }

    // 14. SELECT id FROM variants WHERE product_id = $1 AND option_signature = $2
    if (
      norm.includes('FROM variants') &&
      norm.includes('WHERE product_id = $1') &&
      norm.includes('option_signature = $2')
    ) {
      const prodId = params[0];
      const sig = params[1];
      const excludeId = params[2];
      const rows = Array.from(variants.values()).filter(
        (v) =>
          v.product_id === prodId &&
          v.option_signature === sig &&
          (!excludeId || v.id !== excludeId),
      );
      return { rows: rows.map((v) => ({ id: v.id })), rowCount: rows.length };
    }

    // 15. SELECT id FROM variants WHERE sku = $1
    if (norm.includes('FROM variants') && norm.includes('WHERE sku = $1')) {
      const sku = params[0];
      const excludeId = params[1];
      const rows = Array.from(variants.values()).filter(
        (v) => v.sku === sku && (!excludeId || v.id !== excludeId),
      );
      return { rows: rows.map((v) => ({ id: v.id })), rowCount: rows.length };
    }

    // 16. INSERT INTO variants ... RETURNING *
    if (norm.startsWith('INSERT INTO variants')) {
      const vId = randomUUID();
      const newVar: VariantRow = {
        id: vId,
        product_id: params[0],
        sku: params[1],
        option_signature: params[2],
        price_minor: params[3],
        compare_at_minor: params[4] ?? null,
        weight_grams: params[5] ?? null,
        low_stock_threshold: params[6] ?? 0,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      variants.set(vId, newVar);
      return { rows: [{ ...newVar }], rowCount: 1 };
    }

    // 17. INSERT INTO variant_option_values
    if (norm.startsWith('INSERT INTO variant_option_values')) {
      const vovId = randomUUID();
      const newVov: VariantOptionValueRow = {
        id: vovId,
        variant_id: params[0],
        option_id: params[1],
        value_id: params[2],
        created_at: new Date(),
      };
      variantOptionValues.set(vovId, newVov);
      return { rows: [{ id: vovId }], rowCount: 1 };
    }

    // 18. INSERT INTO inventory_balances
    if (norm.startsWith('INSERT INTO inventory_balances')) {
      const ibId = randomUUID();
      const newIb: InventoryBalanceRow = {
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
      inventoryBalances.set(ibId, newIb);
      return { rows: [{ id: ibId }], rowCount: 1 };
    }

    // 19. SELECT * FROM variants WHERE id = $1
    if (norm.includes('FROM variants WHERE id = $1')) {
      const vId = params[0];
      const v = variants.get(vId);
      return { rows: v ? [{ ...v }] : [], rowCount: v ? 1 : 0 };
    }

    // 20. Historical checks: order_items & stock_movements
    if (norm.includes('FROM order_items WHERE variant_id = $1')) {
      const vId = params[0];
      const items = Array.from(orderItems.values()).filter(
        (o) => o.variant_id === vId,
      );
      return { rows: items, rowCount: items.length };
    }

    if (norm.includes('FROM stock_movements WHERE variant_id = $1')) {
      const vId = params[0];
      const movements = Array.from(stockMovements.values()).filter(
        (m) => m.variant_id === vId,
      );
      return { rows: movements, rowCount: movements.length };
    }

    // 21. DELETE FROM variant_option_values WHERE variant_id = $1
    if (
      norm.startsWith('DELETE FROM variant_option_values WHERE variant_id = $1')
    ) {
      const vId = params[0];
      for (const [id, vov] of variantOptionValues.entries()) {
        if (vov.variant_id === vId) variantOptionValues.delete(id);
      }
      return { rows: [], rowCount: 1 };
    }

    // 22. UPDATE variants SET ... WHERE id = ... RETURNING *
    if (norm.startsWith('UPDATE variants')) {
      const vId = params[10];
      const v = variants.get(vId);
      if (v) {
        if (params[0] !== null) v.sku = params[0];
        v.option_signature = params[1];
        if (params[2] !== null) v.price_minor = params[2];
        if (params[3] === true) v.compare_at_minor = params[4];
        if (params[5] === true) v.weight_grams = params[6];
        if (params[7] !== null) v.low_stock_threshold = params[7];
        if (params[8] !== null) v.status = params[8];
        v.revision = Number(params[9]);
        v.updated_at = new Date();
        variants.set(vId, v);
        return { rows: [{ ...v }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 23. Variant option mapping for assembleAdminVariant
    if (
      norm.includes('FROM variant_option_values vov') &&
      norm.includes('JOIN product_options po') &&
      norm.includes('WHERE vov.variant_id = $1')
    ) {
      const vId = params[0];
      const rows: any[] = [];
      for (const vov of variantOptionValues.values()) {
        if (vov.variant_id === vId) {
          const opt = productOptions.get(vov.option_id);
          const val = optionValues.get(vov.value_id);
          if (opt && val) {
            rows.push({
              option_id: opt.id,
              option_code: opt.code,
              option_label: opt.label_i18n,
              value_id: val.id,
              value_code: val.code,
              value_label: val.label_i18n,
            });
          }
        }
      }
      return { rows, rowCount: rows.length };
    }

    // 24. Product translations for assembleAdminProduct
    if (norm.includes('FROM product_translations WHERE product_id = $1')) {
      return {
        rows: [
          {
            locale: 'en',
            title: 'Sample Product',
            slug: 'sample-product',
            description: 'Sample description',
            material: 'Cotton',
            seo_title: 'SEO Title',
            meta_description: 'Meta Desc',
            primary_keyword: 'sample',
            secondary_keywords: [],
          },
        ],
        rowCount: 1,
      };
    }

    // 25. All variants for product
    if (
      norm.includes(
        'FROM variants WHERE product_id = $1 ORDER BY created_at ASC',
      )
    ) {
      const prodId = params[0];
      const rows = Array.from(variants.values()).filter(
        (v) => v.product_id === prodId,
      );
      return { rows, rowCount: rows.length };
    }

    // 26. Product options and option values for assembleAdminProduct
    if (
      norm.includes('FROM product_options po') &&
      norm.includes('LEFT JOIN option_values ov') &&
      norm.includes('WHERE po.product_id = $1')
    ) {
      const prodId = params[0];
      const rows: any[] = [];
      for (const opt of productOptions.values()) {
        if (opt.product_id === prodId) {
          const matchingVals = Array.from(optionValues.values()).filter(
            (v) => v.option_id === opt.id,
          );
          if (matchingVals.length > 0) {
            for (const val of matchingVals) {
              rows.push({
                option_id: opt.id,
                option_code: opt.code,
                option_label: opt.label_i18n,
                option_sort_order: opt.sort_order,
                value_id: val.id,
                value_code: val.code,
                value_label: val.label_i18n,
                value_sort_order: val.sort_order,
              });
            }
          } else {
            rows.push({
              option_id: opt.id,
              option_code: opt.code,
              option_label: opt.label_i18n,
              option_sort_order: opt.sort_order,
              value_id: null,
              value_code: null,
              value_label: null,
              value_sort_order: null,
            });
          }
        }
      }
      return { rows, rowCount: rows.length };
    }

    // 27. Product categories, tags, media, links
    if (norm.includes('FROM product_categories WHERE product_id = $1')) {
      return { rows: [], rowCount: 0 };
    }
    if (norm.includes('FROM product_tags WHERE product_id = $1')) {
      return { rows: [], rowCount: 0 };
    }
    if (norm.includes('FROM product_media WHERE product_id = $1')) {
      return { rows: [], rowCount: 0 };
    }
    if (norm.includes('FROM product_links WHERE product_id = $1')) {
      return { rows: [], rowCount: 0 };
    }

    // 28. Audit and Outbox inserts
    if (
      norm.startsWith('INSERT INTO audit_events') ||
      norm.startsWith('INSERT INTO audit_logs')
    ) {
      auditEvents.push({ sql, params });
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO outbox_events')) {
      outboxEvents.push({ sql, params });
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDatabaseService = {
    isConfigured: () => true,
    pool: {
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    },
    getPool: () => mockDatabaseService.pool as any,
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

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDatabaseService)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    etagService = moduleRef.get(ETagService);
    permissionEvaluatorService = moduleRef.get(PermissionEvaluatorService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    permissionEvaluatorService.clearCache();
    // Reset test state
    users.clear();
    staffProfiles.clear();
    staffRoles.clear();
    products.clear();
    productOptions.clear();
    optionValues.clear();
    variantOptionValues.clear();
    variants.clear();
    inventoryBalances.clear();
    orderItems.clear();
    stockMovements.clear();
    auditEvents.length = 0;
    outboxEvents.length = 0;

    // Seed roles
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

    // Seed staff
    const adminUserId = randomUUID();
    const adminStaffId = randomUUID();
    users.set(adminUserId, {
      id: adminUserId,
      email_normalized: 'admin@clothmart.com',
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
      email_normalized: 'viewer@clothmart.com',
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
  });

  // Helper to create a draft product with an initial default variant
  const seedProductWithDefaultVariant = (customSku = 'CLOTH-DEF-001') => {
    const prodId = randomUUID();
    const product: ProductRow = {
      id: prodId,
      brand_id: null,
      primary_category_id: randomUUID(),
      status: 'draft',
      base_cost_minor: '10000',
      specifications: {},
      youtube_video_id: null,
      video_thumbnail_asset_id: null,
      revision: 1,
      published_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    products.set(prodId, product);

    const vId = randomUUID();
    const defaultVariant: VariantRow = {
      id: vId,
      product_id: prodId,
      sku: customSku,
      option_signature: '',
      price_minor: '150000',
      compare_at_minor: '180000',
      weight_grams: 400,
      low_stock_threshold: 5,
      status: 'active',
      revision: 1,
      created_at: new Date(),
      updated_at: new Date(),
    };
    variants.set(vId, defaultVariant);

    const ibId = randomUUID();
    inventoryBalances.set(ibId, {
      id: ibId,
      variant_id: vId,
      sellable_on_hand: 0,
      reserved_quantity: 0,
      quarantine_quantity: 0,
      damaged_quantity: 0,
      weighted_average_cost: '0',
      revision: 1,
      created_at: new Date(),
      updated_at: new Date(),
    });

    return { product, defaultVariant };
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

  describe('1. PUT /admin/products/:productId/options', () => {
    it('enforces RBAC permission (catalog.edit required; viewer gets 403)', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();
      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${product.id}/options`,
        headers: {
          'x-staff-id': viewerStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(403);
    });

    it('requires If-Match header (returns 428 PRECONDITION_REQUIRED when missing)', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${product.id}/options`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(428);
    });

    it('enforces optimistic concurrency (returns 412 EDIT_CONFLICT on stale ETag)', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();
      const staleETag = etagService.computeRevisionETag(
        'product',
        product.id,
        999,
      );

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${product.id}/options`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': staleETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(412);
    });

    it('defines options and values successfully, increments product revision, and returns updated AdminProduct with ETag', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();
      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${product.id}/options`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          options: [
            {
              code: 'color',
              label: { en: 'Color', bn: 'রং' },
              sortOrder: 0,
              values: [
                {
                  code: 'navy-blue',
                  label: { en: 'Navy Blue', bn: 'নেভি ব্লু' },
                  sortOrder: 0,
                },
                { code: 'black', label: { en: 'Black' }, sortOrder: 1 },
              ],
            },
            {
              code: 'size',
              label: { en: 'Size' },
              sortOrder: 1,
              values: [
                { code: 'm', label: { en: 'Medium' }, sortOrder: 0 },
                { code: 'l', label: { en: 'Large' }, sortOrder: 1 },
                { code: 'xl', label: { en: 'XL' }, sortOrder: 2 },
              ],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(product.id);
      expect(body.revision).toBe(2);
      expect(body.options).toHaveLength(2);
      expect(body.options[0].code).toBe('color');
      expect(body.options[0].values).toHaveLength(2);
      expect(body.options[1].code).toBe('size');
      expect(body.options[1].values).toHaveLength(3);

      const expectedETag = etagService.computeRevisionETag(
        'product',
        product.id,
        2,
      );
      expect(res.headers['etag']).toBe(expectedETag);
    });

    it('protects referenced signatures: rejects removing an option dimension referenced by a variant with 409 RESOURCE_IN_USE', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();

      // Seed an option, value, and variant mapping
      const optId = randomUUID();
      productOptions.set(optId, {
        id: optId,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const valId = randomUUID();
      optionValues.set(valId, {
        id: valId,
        option_id: optId,
        code: 'navy-blue',
        label_i18n: { en: 'Navy Blue' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const vId = randomUUID();
      variants.set(vId, {
        id: vId,
        product_id: product.id,
        sku: 'CLOTH-NAVY-001',
        option_signature: 'color:navy-blue',
        price_minor: '150000',
        compare_at_minor: null,
        weight_grams: 400,
        low_stock_threshold: 5,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const vovId = randomUUID();
      variantOptionValues.set(vovId, {
        id: vovId,
        variant_id: vId,
        option_id: optId,
        value_id: valId,
        created_at: new Date(),
      });

      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      // Attempt to replace options without 'color'
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${product.id}/options`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          options: [
            {
              code: 'size',
              label: { en: 'Size' },
              sortOrder: 0,
              values: [{ code: 'm', label: { en: 'Medium' }, sortOrder: 0 }],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('RESOURCE_IN_USE');
      expect(res.json().error.details[0].code).toBe(
        'REFERENCED_OPTION_PROTECTED',
      );
    });

    it('protects referenced signatures: rejects removing a value referenced by a variant with 409 RESOURCE_IN_USE', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();

      const optId = randomUUID();
      productOptions.set(optId, {
        id: optId,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const valId = randomUUID();
      optionValues.set(valId, {
        id: valId,
        option_id: optId,
        code: 'navy-blue',
        label_i18n: { en: 'Navy Blue' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const vId = randomUUID();
      variants.set(vId, {
        id: vId,
        product_id: product.id,
        sku: 'CLOTH-NAVY-002',
        option_signature: 'color:navy-blue',
        price_minor: '150000',
        compare_at_minor: null,
        weight_grams: 400,
        low_stock_threshold: 5,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const vovId = randomUUID();
      variantOptionValues.set(vovId, {
        id: vovId,
        variant_id: vId,
        option_id: optId,
        value_id: valId,
        created_at: new Date(),
      });

      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      // Attempt to replace options retaining 'color', but removing 'navy-blue' and having only 'red'
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${product.id}/options`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('RESOURCE_IN_USE');
      expect(res.json().error.details[0].code).toBe(
        'REFERENCED_OPTION_VALUE_PROTECTED',
      );
    });
  });

  describe('2. POST /admin/products/:productId/variants', () => {
    it('creates variant with parent ETag check, computes canonical signature, initializes zero inventory balance, and increments parent revision', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();

      // Seed options: color (navy-blue, red) and size (m, l, xl)
      const colorOptId = randomUUID();
      productOptions.set(colorOptId, {
        id: colorOptId,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const navyValId = randomUUID();
      optionValues.set(navyValId, {
        id: navyValId,
        option_id: colorOptId,
        code: 'navy-blue',
        label_i18n: { en: 'Navy Blue' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const sizeOptId = randomUUID();
      productOptions.set(sizeOptId, {
        id: sizeOptId,
        product_id: product.id,
        code: 'size',
        label_i18n: { en: 'Size' },
        sortOrder: 1,
        created_at: new Date(),
      });

      const xlValId = randomUUID();
      optionValues.set(xlValId, {
        id: xlValId,
        option_id: sizeOptId,
        code: 'xl',
        label_i18n: { en: 'Extra Large' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${product.id}/variants`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          sku: 'CLOTH-NAVY-XL-001',
          priceMinor: '195000',
          compareAtMinor: '230000',
          weightGrams: 420,
          lowStockThreshold: 8,
          // Intentionally pass size before color to verify canonical sorting
          optionValues: [
            { optionCode: 'size', valueCode: 'xl' },
            { optionCode: 'color', valueCode: 'navy-blue' },
          ],
        },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.productId).toBe(product.id);
      expect(body.sku).toBe('CLOTH-NAVY-XL-001');
      expect(body.priceMinor).toBe('195000');
      expect(body.compareAtMinor).toBe('230000');
      expect(body.status).toBe('active');
      expect(body.revision).toBe(1);
      expect(body.optionSignature).toBe('color:navy-blue|size:xl');
      expect(body.optionValues).toHaveLength(2);

      expect(res.headers['location']).toBe(`/admin/variants/${body.id}`);
      const expectedVariantETag = etagService.computeRevisionETag(
        'variant',
        body.id,
        1,
      );
      expect(res.headers['etag']).toBe(expectedVariantETag);

      // Verify zero-stock inventory balance was created
      const ib = Array.from(inventoryBalances.values()).find(
        (i) => i.variant_id === body.id,
      );
      expect(ib).toBeDefined();
      expect(ib?.sellable_on_hand).toBe(0);
      expect(ib?.reserved_quantity).toBe(0);

      // Verify parent product revision was incremented to 2
      const updatedProduct = products.get(product.id);
      expect(updatedProduct?.revision).toBe(2);
    });

    it('rejects variant when option axes are incomplete with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();

      // Seed 2 options
      const optId1 = randomUUID();
      productOptions.set(optId1, {
        id: optId1,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });
      const valId1 = randomUUID();
      optionValues.set(valId1, {
        id: valId1,
        option_id: optId1,
        code: 'black',
        label_i18n: { en: 'Black' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const optId2 = randomUUID();
      productOptions.set(optId2, {
        id: optId2,
        product_id: product.id,
        code: 'size',
        label_i18n: { en: 'Size' },
        sortOrder: 1,
        created_at: new Date(),
      });
      const valId2 = randomUUID();
      optionValues.set(valId2, {
        id: valId2,
        option_id: optId2,
        code: 'm',
        label_i18n: { en: 'M' },
        sortOrder: 0,
        created_at: new Date(),
      });

      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      // Only supply color, missing size
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${product.id}/variants`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          sku: 'CLOTH-BLACK-001',
          priceMinor: '150000',
          optionValues: [{ optionCode: 'color', valueCode: 'black' }],
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('INCOMPLETE_OPTION_AXES');
    });

    it('rejects duplicate canonical signature on the same product with 422 DUPLICATE_VARIANT_SIGNATURE', async () => {
      const csrf = await getStaffCsrfToken();
      const { product } = seedProductWithDefaultVariant();

      const optId = randomUUID();
      productOptions.set(optId, {
        id: optId,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });
      const valId = randomUUID();
      optionValues.set(valId, {
        id: valId,
        option_id: optId,
        code: 'navy-blue',
        label_i18n: { en: 'Navy Blue' },
        sortOrder: 0,
        created_at: new Date(),
      });

      // Existing variant with signature 'color:navy-blue'
      const existingVarId = randomUUID();
      variants.set(existingVarId, {
        id: existingVarId,
        product_id: product.id,
        sku: 'CLOTH-NAVY-001',
        option_signature: 'color:navy-blue',
        price_minor: '150000',
        compare_at_minor: null,
        weight_grams: 400,
        low_stock_threshold: 5,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${product.id}/variants`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          sku: 'CLOTH-NAVY-NEW-SKU',
          priceMinor: '160000',
          optionValues: [{ optionCode: 'color', valueCode: 'navy-blue' }],
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe(
        'DUPLICATE_VARIANT_SIGNATURE',
      );
    });

    it('rejects duplicate SKU across all variants with 422 DUPLICATE_SKU', async () => {
      const csrf = await getStaffCsrfToken();
      const { product, defaultVariant } = seedProductWithDefaultVariant(
        'EXISTING-GLOBAL-SKU',
      );
      const parentETag = etagService.computeRevisionETag(
        'product',
        product.id,
        product.revision,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/products/${product.id}/variants`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': parentETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          sku: 'EXISTING-GLOBAL-SKU',
          priceMinor: '160000',
          optionValues: [],
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('DUPLICATE_SKU');
    });
  });

  describe('3. PATCH /admin/variants/:variantId', () => {
    it('requires If-Match with variant ETag (428 when missing, 412 on mismatch)', async () => {
      const csrf = await getStaffCsrfToken();
      const { defaultVariant } = seedProductWithDefaultVariant();

      // Missing If-Match
      const resMissing = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: { priceMinor: '160000' },
      });
      expect(resMissing.statusCode).toBe(428);

      // Stale If-Match
      const resStale = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': 'W/"variant:fake:999"',
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: { priceMinor: '160000' },
      });
      expect(resStale.statusCode).toBe(412);
    });

    it('patches pricing, increments variant revision and parent publication revision', async () => {
      const csrf = await getStaffCsrfToken();
      const { product, defaultVariant } = seedProductWithDefaultVariant();
      const variantETag = etagService.computeRevisionETag(
        'variant',
        defaultVariant.id,
        defaultVariant.revision,
      );

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': variantETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          priceMinor: '165000',
          compareAtMinor: '210000',
          lowStockThreshold: 15,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.priceMinor).toBe('165000');
      expect(body.compareAtMinor).toBe('210000');
      expect(body.lowStockThreshold).toBe(15);
      expect(body.revision).toBe(2);

      const expectedETag = etagService.computeRevisionETag(
        'variant',
        defaultVariant.id,
        2,
      );
      expect(res.headers['etag']).toBe(expectedETag);

      // Parent product publication revision incremented
      const updatedProd = products.get(product.id);
      expect(updatedProd?.revision).toBe(2);
    });

    it('rejects compareAtMinor less than priceMinor with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const { defaultVariant } = seedProductWithDefaultVariant();
      const variantETag = etagService.computeRevisionETag(
        'variant',
        defaultVariant.id,
        defaultVariant.revision,
      );

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': variantETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          priceMinor: '200000',
          compareAtMinor: '150000',
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe(
        'COMPARE_AT_LESS_THAN_PRICE',
      );
    });

    it('blocks signature alteration when historical orders exist with 409 RESOURCE_IN_USE', async () => {
      const csrf = await getStaffCsrfToken();
      const { product, defaultVariant } = seedProductWithDefaultVariant();

      // Seed option 'color'
      const optId = randomUUID();
      productOptions.set(optId, {
        id: optId,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });
      const valId = randomUUID();
      optionValues.set(valId, {
        id: valId,
        option_id: optId,
        code: 'red',
        label_i18n: { en: 'Red' },
        sortOrder: 0,
        created_at: new Date(),
      });

      // Record a historical order item for this variant
      const orderItemId = randomUUID();
      orderItems.set(orderItemId, {
        id: orderItemId,
        variant_id: defaultVariant.id,
      });

      const variantETag = etagService.computeRevisionETag(
        'variant',
        defaultVariant.id,
        defaultVariant.revision,
      );

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': variantETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          optionValues: [{ optionCode: 'color', valueCode: 'red' }],
        },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('RESOURCE_IN_USE');
      expect(res.json().error.details[0].code).toBe(
        'VARIANT_SIGNATURE_IMMUTABLE',
      );
    });

    it('blocks signature alteration when historical stock movements exist with 409 RESOURCE_IN_USE', async () => {
      const csrf = await getStaffCsrfToken();
      const { product, defaultVariant } = seedProductWithDefaultVariant();

      const optId = randomUUID();
      productOptions.set(optId, {
        id: optId,
        product_id: product.id,
        code: 'color',
        label_i18n: { en: 'Color' },
        sortOrder: 0,
        created_at: new Date(),
      });
      const valId = randomUUID();
      optionValues.set(valId, {
        id: valId,
        option_id: optId,
        code: 'green',
        label_i18n: { en: 'Green' },
        sortOrder: 0,
        created_at: new Date(),
      });

      // Record a historical stock movement for this variant
      const movId = randomUUID();
      stockMovements.set(movId, { id: movId, variant_id: defaultVariant.id });

      const variantETag = etagService.computeRevisionETag(
        'variant',
        defaultVariant.id,
        defaultVariant.revision,
      );

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': variantETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          optionValues: [{ optionCode: 'color', valueCode: 'green' }],
        },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('RESOURCE_IN_USE');
      expect(res.json().error.details[0].code).toBe(
        'VARIANT_SIGNATURE_IMMUTABLE',
      );
    });
  });

  describe('4. GET /admin/variants/:variantId', () => {
    it('retrieves variant detail with populated option values and ETag', async () => {
      const { defaultVariant } = seedProductWithDefaultVariant();

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/variants/${defaultVariant.id}`,
        headers: {
          'x-staff-id': viewerStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(defaultVariant.id);
      expect(body.sku).toBe(defaultVariant.sku);
      expect(body.priceMinor).toBe(String(defaultVariant.price_minor));
      expect(res.headers['etag']).toBe(
        etagService.computeRevisionETag(
          'variant',
          defaultVariant.id,
          defaultVariant.revision,
        ),
      );
    });

    it('returns 404 NOT_FOUND for non-existent variant ID', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/variants/${randomUUID()}`,
        headers: {
          'x-staff-id': viewerStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    });
  });
});
