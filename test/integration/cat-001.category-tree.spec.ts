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
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { CategoryService } from '../../src/modules/catalog/category.service.js';
import { PERMISSIONS_CATALOG } from '../../src/modules/identity/permissions.catalog.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';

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

interface AuthSessionRow {
  id: string;
  user_id: string;
  refresh_token_hash: string;
  audience: string;
  auth_revision: number;
  expires_at: Date;
  revoked_at: Date | null;
}

interface CategoryRow {
  id: string;
  parent_id: string | null;
  root_key: string | null;
  slug: string;
  name_i18n: { en?: string; bn?: string };
  description_i18n: { en?: string; bn?: string };
  seo_i18n: Record<string, unknown>;
  sort_order: number;
  status: 'active' | 'archived';
  revision: number;
  created_at: Date;
  updated_at: Date;
}

interface UrlRedirectRow {
  id: string;
  locale: string;
  old_path: string;
  new_path: string;
  status_code: number;
  created_at: Date;
}

interface ProductCategoryRow {
  id: string;
  product_id: string;
  category_id: string;
}

describe('CAT-001: Category Tree & Hierarchy (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;
  let categoryService: CategoryService;
  let permissionEvaluatorService: PermissionEvaluatorService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const staffRoles = new Map<string, StaffRoleRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const categories = new Map<string, CategoryRow>();
  const urlRedirects = new Map<string, UrlRedirectRow>();
  const productCategories: ProductCategoryRow[] = [];
  const primaryCategoryProducts: Array<{
    id: string;
    primary_category_id: string;
  }> = [];
  const auditEvents: Array<Record<string, unknown>> = [];
  const outboxEvents: Array<Record<string, unknown>> = [];

  let adminStaff: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  let unprivilegedStaff: {
    userId: string;
    staffId: string;
    accessToken: string;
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

    if (norm.includes('pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 1 };
    }

    // 1. Auth session validation
    if (norm.includes('FROM auth_sessions') && norm.includes('WHERE id = $1')) {
      const s = authSessions.get(params[0]);
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    if (norm.includes('FROM users') && norm.includes('WHERE id = $1')) {
      const u = users.get(params[0]);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }

    // Staff profile status & permissions join query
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

    if (
      norm.includes('FROM staff_profiles') &&
      norm.includes('WHERE user_id = $1')
    ) {
      const sp = Array.from(staffProfiles.values()).find(
        (p) => p.user_id === params[0],
      );
      return { rows: sp ? [{ ...sp }] : [], rowCount: sp ? 1 : 0 };
    }

    if (norm.includes('FROM staff_roles') && norm.includes('WHERE id = $1')) {
      const r = staffRoles.get(params[0]);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }

    // Permissions evaluation
    if (norm.includes('FROM staff_permission_overrides')) {
      return { rows: [], rowCount: 0 };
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

    if (norm.includes('SELECT code FROM permissions')) {
      return {
        rows: PERMISSIONS_CATALOG.map((p) => ({ code: p.code })),
        rowCount: PERMISSIONS_CATALOG.length,
      };
    }

    // 2. Audit events and outbox events
    if (norm.includes('INSERT INTO audit_events')) {
      auditEvents.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('INSERT INTO outbox_events')) {
      outboxEvents.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }

    // 3. Category queries
    // Seed insert / upsert
    if (
      norm.includes('INSERT INTO categories') &&
      norm.includes('ON CONFLICT (root_key)')
    ) {
      const rootKey = params[0];
      const slug = params[1];
      const name = JSON.parse(params[2]);
      const description = JSON.parse(params[3]);
      const seo = JSON.parse(params[4]);
      const sortOrder = params[5];

      let existing = Array.from(categories.values()).find(
        (c) => c.root_key === rootKey,
      );
      if (!existing) {
        existing = {
          id: randomUUID(),
          parent_id: null,
          root_key: rootKey,
          slug,
          name_i18n: name,
          description_i18n: description,
          seo_i18n: seo,
          sort_order: sortOrder,
          status: 'active',
          revision: 1,
          created_at: new Date(),
          updated_at: new Date(),
        };
        categories.set(existing.id, existing);
      }
      return { rows: [{ id: existing.id }], rowCount: 1 };
    }

    // Public roots query
    if (
      norm.includes('FROM categories c') &&
      norm.includes('c.parent_id IS NULL') &&
      norm.includes("c.status = 'active'")
    ) {
      const roots = Array.from(categories.values())
        .filter((c) => c.parent_id === null && c.status === 'active')
        .sort(
          (a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id),
        );

      const rows = roots.map((c) => ({
        id: c.id,
        root_key: c.root_key,
        slug: c.slug,
        name_i18n: c.name_i18n,
        sort_order: c.sort_order,
        has_children: Array.from(categories.values()).some(
          (child) => child.parent_id === c.id && child.status === 'active',
        ),
      }));
      return { rows, rowCount: rows.length };
    }

    // Find category by slug
    if (
      norm.includes(
        'SELECT id, parent_id, status FROM categories WHERE slug = $1 LIMIT 1',
      )
    ) {
      const slug = params[0];
      const c = Array.from(categories.values()).find(
        (cat) => cat.slug === slug,
      );
      return {
        rows: c ? [{ id: c.id, parent_id: c.parent_id, status: c.status }] : [],
        rowCount: c ? 1 : 0,
      };
    }

    // Check slug collision
    if (
      norm.includes('SELECT 1 FROM categories WHERE slug = $1') &&
      !norm.includes('AND id <> $2')
    ) {
      const slug = params[0];
      const exists = Array.from(categories.values()).some(
        (c) => c.slug === slug,
      );
      return {
        rows: exists ? [{ '?column?': 1 }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (
      norm.includes('SELECT 1 FROM categories WHERE slug = $1 AND id <> $2')
    ) {
      const slug = params[0];
      const id = params[1];
      const exists = Array.from(categories.values()).some(
        (c) => c.slug === slug && c.id !== id,
      );
      return {
        rows: exists ? [{ '?column?': 1 }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    // Find parent by id
    if (
      norm.includes(
        'SELECT id, parent_id, root_key, status FROM categories WHERE id = $1',
      )
    ) {
      const c = categories.get(params[0]);
      return {
        rows: c
          ? [
              {
                id: c.id,
                parent_id: c.parent_id,
                root_key: c.root_key,
                status: c.status,
              },
            ]
          : [],
        rowCount: c ? 1 : 0,
      };
    }

    if (
      norm.includes(
        'SELECT id, parent_id, status FROM categories WHERE id = $1',
      )
    ) {
      const c = categories.get(params[0]);
      return {
        rows: c ? [{ id: c.id, parent_id: c.parent_id, status: c.status }] : [],
        rowCount: c ? 1 : 0,
      };
    }

    // Parent depth inspection: SELECT parent_id FROM categories WHERE id = $1
    if (norm.includes('SELECT parent_id FROM categories WHERE id = $1')) {
      const c = categories.get(params[0]);
      return {
        rows: c ? [{ parent_id: c.parent_id }] : [],
        rowCount: c ? 1 : 0,
      };
    }

    // Query shallow children by parent_id
    if (
      norm.includes('FROM categories c') &&
      norm.includes('c.parent_id = $1') &&
      norm.includes("c.status = 'active'")
    ) {
      const parentId = params[0];
      let limit = 20;
      if (typeof params[params.length - 1] === 'number') {
        limit = params[params.length - 1];
      }

      let childList = Array.from(categories.values())
        .filter((c) => c.parent_id === parentId && c.status === 'active')
        .sort(
          (a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id),
        );

      if (params.length > 2 && typeof params[1] === 'number') {
        const cursorSort = params[1];
        const cursorId = params[2];
        childList = childList.filter(
          (c) =>
            c.sort_order > cursorSort ||
            (c.sort_order === cursorSort && c.id > cursorId),
        );
      }

      const rows = childList.slice(0, limit).map((c) => ({
        id: c.id,
        root_key: c.root_key,
        slug: c.slug,
        name_i18n: c.name_i18n,
        sort_order: c.sort_order,
        has_children: Array.from(categories.values()).some(
          (sub) => sub.parent_id === c.id && sub.status === 'active',
        ),
      }));

      return { rows, rowCount: rows.length };
    }

    // Admin tree list
    if (
      norm.includes('SELECT id, parent_id, root_key, slug, name_i18n') &&
      norm.includes('FROM categories') &&
      !norm.includes('WHERE id = $1')
    ) {
      const includeArchived = !norm.includes("WHERE status = 'active'");
      let list = Array.from(categories.values());
      if (!includeArchived) {
        list = list.filter((c) => c.status === 'active');
      }
      list.sort(
        (a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id),
      );
      return { rows: list.map((c) => ({ ...c })), rowCount: list.length };
    }

    // Fetch for update
    if (norm.includes('FROM categories WHERE id = $1 FOR UPDATE')) {
      const c = categories.get(params[0]);
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    // Insert new category
    if (
      norm.includes('INSERT INTO categories') &&
      norm.includes("VALUES ($1, NULL, $2, $3, $4, $5, $6, 'active', 1, NOW())")
    ) {
      const row: CategoryRow = {
        id: randomUUID(),
        parent_id: params[0],
        root_key: null,
        slug: params[1],
        name_i18n: JSON.parse(params[2]),
        description_i18n: JSON.parse(params[3]),
        seo_i18n: JSON.parse(params[4]),
        sort_order: params[5],
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(row.id, row);
      return { rows: [row], rowCount: 1 };
    }

    // Update category
    if (
      norm.includes('UPDATE categories') &&
      norm.includes('SET parent_id = $1')
    ) {
      const parentId = params[0];
      const slug = params[1];
      const name = JSON.parse(params[2]);
      const description = JSON.parse(params[3]);
      const seo = JSON.parse(params[4]);
      const sortOrder = params[5];
      const revision = params[6];
      const id = params[7];

      const c = categories.get(id);
      if (c) {
        c.parent_id = parentId;
        c.slug = slug;
        c.name_i18n = name;
        c.description_i18n = description;
        c.seo_i18n = seo;
        c.sort_order = sortOrder;
        c.revision = revision;
        c.updated_at = new Date();
      }
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    // Subtree children query
    if (
      norm.includes(
        "SELECT id FROM categories WHERE parent_id = $1 AND status = 'active'",
      )
    ) {
      const parentId = params[0];
      const childIds = Array.from(categories.values())
        .filter((c) => c.parent_id === parentId && c.status === 'active')
        .map((c) => ({ id: c.id }));
      return { rows: childIds, rowCount: childIds.length };
    }

    if (
      norm.includes("WHERE parent_id = ANY($1::uuid[]) AND status = 'active'")
    ) {
      const parentIds: string[] = params[0] || [];
      const hasGrand = Array.from(categories.values()).some(
        (c) => parentIds.includes(c.parent_id || '') && c.status === 'active',
      );
      return {
        rows: hasGrand ? [{ '?column?': 1 }] : [],
        rowCount: hasGrand ? 1 : 0,
      };
    }

    // URL Redirect insert
    if (norm.includes('INSERT INTO url_redirects')) {
      const row: UrlRedirectRow = {
        id: randomUUID(),
        locale: 'en',
        old_path: params[0],
        new_path: params[1],
        status_code: 301,
        created_at: new Date(),
      };
      urlRedirects.set(`${row.locale}:${row.old_path}`, row);
      return { rows: [row], rowCount: 1 };
    }

    // Active children count for archive
    if (
      norm.includes(
        "SELECT COUNT(*)::int AS count FROM categories WHERE parent_id = $1 AND status = 'active'",
      )
    ) {
      const parentId = params[0];
      const count = Array.from(categories.values()).filter(
        (c) => c.parent_id === parentId && c.status === 'active',
      ).length;
      return { rows: [{ count }], rowCount: 1 };
    }

    // Product associations check
    if (
      norm.includes(
        'SELECT COUNT(*)::int AS count FROM product_categories WHERE category_id = $1',
      )
    ) {
      const catId = params[0];
      const count = productCategories.filter(
        (pc) => pc.category_id === catId,
      ).length;
      return { rows: [{ count }], rowCount: 1 };
    }

    if (
      norm.includes(
        'SELECT COUNT(*)::int AS count FROM products WHERE primary_category_id = $1',
      )
    ) {
      const catId = params[0];
      const count = primaryCategoryProducts.filter(
        (p) => p.primary_category_id === catId,
      ).length;
      return { rows: [{ count }], rowCount: 1 };
    }

    // Archive update
    if (
      norm.includes('UPDATE categories') &&
      norm.includes("SET status = 'archived'")
    ) {
      const revision = params[0];
      const id = params[1];
      const c = categories.get(id);
      if (c) {
        c.status = 'archived';
        c.revision = revision;
        c.updated_at = new Date();
      }
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDbService = {
    isConfigured: () => true,
    getPool: () => ({
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    }),
    pool: {
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    },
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
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDbService)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );

    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    tokenService = app.get(TokenService);
    categoryService = app.get(CategoryService);
    permissionEvaluatorService = app.get(PermissionEvaluatorService);
  }, 60000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  }, 30000);

  beforeEach(async () => {
    permissionEvaluatorService.clearCache();
    users.clear();
    staffProfiles.clear();
    staffRoles.clear();
    authSessions.clear();
    categories.clear();
    urlRedirects.clear();
    auditEvents.length = 0;
    outboxEvents.length = 0;
    productCategories.length = 0;
    primaryCategoryProducts.length = 0;

    // Seed Roles
    const adminRole: StaffRoleRow = {
      id: 'role-admin',
      code: 'admin',
      name: 'Admin',
      default_business_access: true,
    };
    const makerRole: StaffRoleRow = {
      id: 'role-maker',
      code: 'maker_agent',
      name: 'Maker Agent',
      default_business_access: false,
    };
    staffRoles.set(adminRole.id, adminRole);
    staffRoles.set(makerRole.id, makerRole);

    // Setup Admin Staff
    const aUser: UserRow = {
      id: randomUUID(),
      email_normalized: 'admin@clothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    users.set(aUser.id, aUser);

    const aStaff: StaffProfileRow = {
      id: randomUUID(),
      user_id: aUser.id,
      role_id: adminRole.id,
      display_name: 'Store Admin',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(aStaff.id, aStaff);

    const aSession: AuthSessionRow = {
      id: randomUUID(),
      user_id: aUser.id,
      refresh_token_hash: 'hash-admin',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    };
    authSessions.set(aSession.id, aSession);

    const { accessToken: adminToken } = tokenService.issueTokenPair({
      userId: aUser.id,
      sessionId: aSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: aStaff.id,
      permissionRevision: 1,
    });

    adminStaff = {
      userId: aUser.id,
      staffId: aStaff.id,
      accessToken: adminToken,
    };

    // Setup Unprivileged Maker Staff
    const mUser: UserRow = {
      id: randomUUID(),
      email_normalized: 'maker@clothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    users.set(mUser.id, mUser);

    const mStaff: StaffProfileRow = {
      id: randomUUID(),
      user_id: mUser.id,
      role_id: makerRole.id,
      display_name: 'Maker Staff',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(mStaff.id, mStaff);

    const mSession: AuthSessionRow = {
      id: randomUUID(),
      user_id: mUser.id,
      refresh_token_hash: 'hash-maker',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    };
    authSessions.set(mSession.id, mSession);

    const { accessToken: makerToken } = tokenService.issueTokenPair({
      userId: mUser.id,
      sessionId: mSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: mStaff.id,
      permissionRevision: 1,
    });

    unprivilegedStaff = {
      userId: mUser.id,
      staffId: mStaff.id,
      accessToken: makerToken,
    };

    // Seed the 4 root categories
    await categoryService.seedRootCategoriesIfMissing();
  });

  const getCsrfToken = async (
    audience: 'customer' | 'staff' = 'staff',
  ): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken;
  };

  describe('1. Public Category Tree Endpoints', () => {
    it('GET /api/v1/catalog/categories returns 4 active root summaries with C300 header', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/categories',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const body = JSON.parse(res.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body).toHaveLength(4);

      const rootKeys = body.map((c: any) => c.rootKey);
      expect(rootKeys).toEqual([
        'clothing',
        'bags',
        'baby-products',
        'jewellery-imitation-gold',
      ]);

      for (const item of body) {
        expect(item.depth).toBe(1);
        expect(item.name).toBeTruthy();
        expect(typeof item.hasChildren).toBe('boolean');
      }
    });

    it('GET /api/v1/catalog/categories with locale=bn resolves Bangla names', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/categories?locale=bn',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const clothing = body.find((c: any) => c.rootKey === 'clothing');
      expect(clothing.name).toBe('পোশাক');
    });

    it('GET /api/v1/catalog/categories/:slug/children returns shallow children page', async () => {
      // Find clothing root
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      // Add a subcategory
      const subcat: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'mens-wear',
        name_i18n: { en: "Men's Wear", bn: 'পুরুষদের পোশাক' },
        description_i18n: { en: 'Men clothing' },
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(subcat.id, subcat);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/categories/clothing/children',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].slug).toBe('mens-wear');
      expect(body.data[0].depth).toBe(2);
      expect(body.meta.pagination.hasMore).toBe(false);
    });

    it('GET /api/v1/catalog/categories/:slug/children returns 404 for unknown slug', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/categories/non-existent-category/children',
      });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('2. Admin Category Creation (POST /api/v1/admin/categories)', () => {
    it('creates Level 2 subcategory under root with ETag header', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const payload = {
        parentId: clothing.id,
        slug: 'womens-wear',
        name: { en: "Women's Wear", bn: 'মহিলাদের পোশাক' },
        description: { en: 'Apparel for women' },
        sortOrder: 10,
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload,
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['etag']).toBeTruthy();
      const body = JSON.parse(res.body);
      expect(body.slug).toBe('womens-wear');
      expect(body.parentId).toBe(clothing.id);
      expect(body.depth).toBe(2);
      expect(body.status).toBe('active');
      expect(body.revision).toBe(1);
    });

    it('creates Level 3 sub-subcategory under Level 2 parent', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      // Create level 2
      const level2: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'traditional-wear',
        name_i18n: { en: 'Traditional Wear' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(level2.id, level2);

      const payload = {
        parentId: level2.id,
        slug: 'sarees',
        name: { en: 'Sarees', bn: 'শাড়ি' },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload,
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.depth).toBe(3);
      expect(body.slug).toBe('sarees');
    });

    it('rejects category creation at depth 4 (Level 4 attempt)', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      // Level 2
      const level2: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'level-2',
        name_i18n: { en: 'Level 2' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(level2.id, level2);

      // Level 3
      const level3: CategoryRow = {
        id: randomUUID(),
        parent_id: level2.id,
        root_key: null,
        slug: 'level-3',
        name_i18n: { en: 'Level 3' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(level3.id, level3);

      // Level 4 attempt under Level 3
      const payload = {
        parentId: level3.id,
        slug: 'level-4-attempt',
        name: { en: 'Level 4 Attempt' },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload,
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('CATEGORY_DEPTH_EXCEEDED');
    });

    it('rejects creation with missing parentId (prevents 5th root)', async () => {
      const csrfToken = await getCsrfToken();

      const payload = {
        slug: 'fifth-root-attempt',
        name: { en: 'Fifth Root' },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload,
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects creation with duplicate slug', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const payload = {
        parentId: clothing.id,
        slug: 'clothing', // already exists as root
        name: { en: 'Clothing Duplicate' },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload,
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('3. Admin Category Retrieval (GET /api/v1/admin/categories)', () => {
    it('returns full CategoryAdminTree with four root nodes', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.roots).toHaveLength(4);
      expect(body.totalNodes).toBe(4);
      for (const root of body.roots) {
        expect(root.rootKey).toBeTruthy();
        expect(root.depth).toBe(1);
        expect(Array.isArray(root.children)).toBe(true);
      }
    });

    it('returns paginated child list when parentId is provided', async () => {
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/categories?parentId=${clothing.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.meta.pagination).toBeTruthy();
    });
  });

  describe('4. Admin Category Editing & URL Redirects (PATCH /api/v1/admin/categories/:id)', () => {
    it('updates root display name and SEO metadata with ETag header', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      // Compute current ETag
      const currentETag = `"${clothing.revision}"`; // test wildcard or exact

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/categories/${clothing.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          name: { en: 'Apparel & Fashion', bn: 'পোশাক ও ফ্যাশন' },
          seo: {
            en: { title: 'Online Fashion & Clothing' },
          },
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['etag']).toBeTruthy();
      const body = JSON.parse(res.body);
      expect(body.name.en).toBe('Apparel & Fashion');
      expect(body.revision).toBe(2);
    });

    it('creates permanent 301 url_redirect when slug is updated', async () => {
      const csrfToken = await getCsrfToken();
      const bags = Array.from(categories.values()).find(
        (c) => c.root_key === 'bags',
      )!;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/categories/${bags.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          slug: 'bags-and-luggage',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.slug).toBe('bags-and-luggage');

      // Verify redirect was created
      const redirect = urlRedirects.get('en:/catalog/categories/bags');
      expect(redirect).toBeTruthy();
      expect(redirect?.new_path).toBe('/catalog/categories/bags-and-luggage');
      expect(redirect?.status_code).toBe(301);
    });

    it('rejects reparenting of a root category', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;
      const bags = Array.from(categories.values()).find(
        (c) => c.root_key === 'bags',
      )!;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/categories/${clothing.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          parentId: bags.id, // Forbidden for roots!
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('ROOT_CATEGORY_PROTECTED');
    });

    it('rejects circular parent-child assignment (cycle detection)', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      // Parent node A
      const nodeA: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'node-a',
        name_i18n: { en: 'Node A' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(nodeA.id, nodeA);

      // Child node B (parent is A)
      const nodeB: CategoryRow = {
        id: randomUUID(),
        parent_id: nodeA.id,
        root_key: null,
        slug: 'node-b',
        name_i18n: { en: 'Node B' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(nodeB.id, nodeB);

      // Attempt to set nodeA's parent to nodeB (A -> B -> A cycle)
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/categories/${nodeA.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          parentId: nodeB.id,
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('INVALID_TRANSITION');
    });

    it('requires If-Match header (428 PRECONDITION_REQUIRED when missing)', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/categories/${clothing.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          name: { en: 'New Name Without ETag' },
        },
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });
  });

  describe('5. Admin Category Archiving (POST /api/v1/admin/categories/:id/archive)', () => {
    it('archives leaf subcategory without products', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const leafCat: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'temporary-promo-category',
        name_i18n: { en: 'Temporary Promo' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 99,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(leafCat.id, leafCat);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/categories/${leafCat.id}/archive`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Promotion ended and collection is discontinued',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.status).toBe('archived');
      expect(body.revision).toBe(2);
    });

    it('rejects archiving root category', async () => {
      const csrfToken = await getCsrfToken();
      const baby = Array.from(categories.values()).find(
        (c) => c.root_key === 'baby-products',
      )!;

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/categories/${baby.id}/archive`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Attempting to archive baby products root',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('ROOT_CATEGORY_PROTECTED');
    });

    it('rejects archiving category with active children (409 RESOURCE_IN_USE)', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      // Parent
      const parentCat: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'parent-with-children',
        name_i18n: { en: 'Parent Category' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(parentCat.id, parentCat);

      // Child
      const childCat: CategoryRow = {
        id: randomUUID(),
        parent_id: parentCat.id,
        root_key: null,
        slug: 'active-child',
        name_i18n: { en: 'Active Child' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(childCat.id, childCat);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/categories/${parentCat.id}/archive`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Archiving parent while children exist',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('RESOURCE_IN_USE');
    });

    it('rejects archiving category with linked products in product_categories', async () => {
      const csrfToken = await getCsrfToken();
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const catWithProd: CategoryRow = {
        id: randomUUID(),
        parent_id: clothing.id,
        root_key: null,
        slug: 'category-with-products',
        name_i18n: { en: 'Category with Products' },
        description_i18n: {},
        seo_i18n: {},
        sort_order: 1,
        status: 'active',
        revision: 1,
        created_at: new Date(),
        updated_at: new Date(),
      };
      categories.set(catWithProd.id, catWithProd);

      // Link product
      productCategories.push({
        id: randomUUID(),
        product_id: randomUUID(),
        category_id: catWithProd.id,
      });

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/categories/${catWithProd.id}/archive`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'if-match': '*',
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Trying to archive category with product links',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('RESOURCE_IN_USE');
    });
  });

  describe('6. Authorization & CSRF Verification', () => {
    it('rejects unauthenticated requests to admin categories', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/categories',
      });

      expect(res.statusCode).toBe(401);
    });

    it('rejects category creation by unprivileged staff (403 FORBIDDEN)', async () => {
      const csrfToken = await getCsrfToken('staff');
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${unprivilegedStaff.accessToken}`,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          parentId: clothing.id,
          slug: 'unauthorized-subcat',
          name: { en: 'Unauthorized' },
        },
      });

      expect(res.statusCode).toBe(403);
    });

    it('rejects mutating request without CSRF token', async () => {
      const clothing = Array.from(categories.values()).find(
        (c) => c.root_key === 'clothing',
      )!;

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/categories',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'content-type': 'application/json',
        },
        payload: {
          parentId: clothing.id,
          slug: 'csrf-missing-attempt',
          name: { en: 'CSRF Missing' },
        },
      });

      expect(res.statusCode).toBe(403);
    });
  });
});
