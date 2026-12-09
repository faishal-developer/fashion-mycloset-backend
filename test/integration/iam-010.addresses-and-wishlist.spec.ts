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

interface UserRow {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string | null;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
  status: string;
  auth_revision: number;
  updated_at: Date;
  created_at: Date;
}

interface CustomerProfileRow {
  id: string;
  user_id: string;
  display_name: string;
  locale: string;
  preferences: Record<string, unknown>;
  updated_at: Date;
  created_at: Date;
}

interface StaffProfileRow {
  id: string;
  user_id: string;
  role_id: string;
  role_code: string;
  display_name: string;
  status: string;
  permission_revision: number;
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  refresh_token_hash: string;
  audience: string;
  auth_revision: number;
  expires_at: string;
  revoked_at: Date | null;
  last_seen_at: Date | null;
  created_at: Date;
}

interface AddressRow {
  id: string;
  customer_id: string;
  label: string;
  recipient_name: string;
  phone_e164: string;
  country_code: string;
  district: string;
  area: string;
  postal_code: string | null;
  address_line: string;
  is_default: boolean;
  updated_at: Date;
  created_at: Date;
}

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

interface VariantRow {
  id: string;
  product_id: string;
  sku: string;
  price_minor: string;
  compare_at_minor: string | null;
  status: string;
}

describe('IAM-010: Saved Addresses and Persistent Wishlist Ownership (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const customerProfiles = new Map<string, CustomerProfileRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const addresses = new Map<string, AddressRow>();
  const wishlistItems = new Map<string, WishlistRow>();
  const products = new Map<string, ProductRow>();
  const variants = new Map<string, VariantRow>();
  const translations = new Map<
    string,
    { product_id: string; locale: string; title: string; slug: string }
  >();
  const brands = new Map<string, { id: string; name: string; slug: string }>();
  const categories = new Map<
    string,
    { id: string; name: string; slug: string }
  >();

  let customerA: {
    userId: string;
    customerId: string;
    accessToken: string;
  };

  let customerB: {
    userId: string;
    customerId: string;
    accessToken: string;
  };

  let staffUser: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim();

    if (
      normalizedSql.startsWith('BEGIN') ||
      normalizedSql.startsWith('COMMIT') ||
      normalizedSql.startsWith('ROLLBACK') ||
      normalizedSql.startsWith('SET LOCAL')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 1. AuthSessionService queries
    if (
      normalizedSql.includes('FROM auth_sessions') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const sessionId = params[0];
      const s = authSessions.get(sessionId);
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    if (
      normalizedSql.includes('FROM users') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const userId = params[0];
      const u = users.get(userId);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }

    if (
      normalizedSql.includes('FROM staff_profiles') &&
      normalizedSql.includes('WHERE user_id = $1')
    ) {
      const userId = params[0];
      const sp = Array.from(staffProfiles.values()).find(
        (p) => p.user_id === userId,
      );
      return { rows: sp ? [{ ...sp }] : [], rowCount: sp ? 1 : 0 };
    }

    // 2. Customer profile resolution
    if (
      normalizedSql.includes('FROM customer_profiles') &&
      normalizedSql.includes('WHERE user_id = $1')
    ) {
      const userId = params[0];
      const cp = Array.from(customerProfiles.values()).find(
        (p) => p.user_id === userId,
      );
      return { rows: cp ? [{ ...cp }] : [], rowCount: cp ? 1 : 0 };
    }

    if (
      normalizedSql.includes('FROM customer_profiles') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const custId = params[0];
      const cp = customerProfiles.get(custId);
      return { rows: cp ? [{ ...cp }] : [], rowCount: cp ? 1 : 0 };
    }

    // 3. Customer Address queries
    if (
      normalizedSql.includes(
        'SELECT count(*)::int AS count FROM customer_addresses',
      ) &&
      normalizedSql.includes('WHERE customer_id = $1')
    ) {
      const custId = params[0];
      const count = Array.from(addresses.values()).filter(
        (a) => a.customer_id === custId,
      ).length;
      return { rows: [{ count: count.toString() }], rowCount: 1 };
    }

    if (
      normalizedSql.includes('UPDATE customer_addresses') &&
      normalizedSql.includes('SET is_default = FALSE')
    ) {
      const custId = params[0];
      const excludeId = params[1];
      for (const [id, addr] of addresses.entries()) {
        if (
          addr.customer_id === custId &&
          addr.is_default &&
          id !== excludeId
        ) {
          addresses.set(id, {
            ...addr,
            is_default: false,
            updated_at: new Date(),
          });
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalizedSql.includes('INSERT INTO customer_addresses')) {
      const id = randomUUID();
      const row: AddressRow = {
        id,
        customer_id: params[0],
        label: params[1],
        recipient_name: params[2],
        phone_e164: params[3],
        country_code: params[4],
        district: params[5],
        area: params[6],
        postal_code: params[7],
        address_line: params[8],
        is_default: params[9],
        created_at: new Date(),
        updated_at: new Date(),
      };
      addresses.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      normalizedSql.includes('SELECT * FROM customer_addresses') &&
      normalizedSql.includes('WHERE id = $1 AND customer_id = $2')
    ) {
      const addrId = params[0];
      const custId = params[1];
      const a = addresses.get(addrId);
      if (a && a.customer_id === custId) {
        return { rows: [{ ...a }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (
      normalizedSql.includes('UPDATE customer_addresses') &&
      normalizedSql.includes('SET') &&
      normalizedSql.includes('WHERE id = $10 AND customer_id = $11')
    ) {
      const addrId = params[9];
      const custId = params[10];
      const existing = addresses.get(addrId);
      if (existing && existing.customer_id === custId) {
        const updated: AddressRow = {
          ...existing,
          label: params[0],
          recipient_name: params[1],
          phone_e164: params[2],
          country_code: params[3],
          district: params[4],
          area: params[5],
          address_line: params[6],
          postal_code: params[7],
          is_default: params[8],
          updated_at: new Date(),
        };
        addresses.set(addrId, updated);
        return { rows: [updated], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (
      normalizedSql.includes('SELECT id FROM customer_addresses') &&
      normalizedSql.includes('WHERE id = $1 AND customer_id = $2')
    ) {
      const addrId = params[0];
      const custId = params[1];
      const a = addresses.get(addrId);
      if (a && a.customer_id === custId) {
        return { rows: [{ id: a.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (
      normalizedSql.includes('DELETE FROM customer_addresses') &&
      normalizedSql.includes('WHERE id = $1 AND customer_id = $2')
    ) {
      const addrId = params[0];
      const custId = params[1];
      const a = addresses.get(addrId);
      if (a && a.customer_id === custId) {
        addresses.delete(addrId);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (
      normalizedSql.includes('FROM customer_addresses') &&
      normalizedSql.includes('WHERE customer_id = $1')
    ) {
      const custId = params[0];
      const limit = (params[1] as number) ?? 21;
      const list = Array.from(addresses.values())
        .filter((a) => a.customer_id === custId)
        .sort((a, b) => {
          if (a.is_default !== b.is_default) return a.is_default ? -1 : 1;
          return b.created_at.getTime() - a.created_at.getTime();
        })
        .slice(0, limit);
      return { rows: list.map((a) => ({ ...a })), rowCount: list.length };
    }

    // 4. Products & Variants queries
    if (normalizedSql.includes('SELECT id FROM products WHERE id = $1')) {
      const prodId = params[0];
      const p = products.get(prodId);
      return { rows: p ? [{ id: p.id }] : [], rowCount: p ? 1 : 0 };
    }

    if (
      normalizedSql.includes(
        'SELECT id FROM variants WHERE id = $1 AND product_id = $2',
      )
    ) {
      const varId = params[0];
      const prodId = params[1];
      const v = variants.get(varId);
      if (v && v.product_id === prodId) {
        return { rows: [{ id: v.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 5. Wishlist queries
    if (
      normalizedSql.includes('INSERT INTO wishlist_items') &&
      normalizedSql.includes('ON CONFLICT (customer_id, product_id)')
    ) {
      const custId = params[0];
      const prodId = params[1];
      const varId = params[2];

      const key = `${custId}:${prodId}`;
      let row = wishlistItems.get(key);
      if (row) {
        row = { ...row, variant_id: varId };
      } else {
        row = {
          id: randomUUID(),
          customer_id: custId,
          product_id: prodId,
          variant_id: varId,
          created_at: new Date(),
        };
      }
      wishlistItems.set(key, row);
      return { rows: [row], rowCount: 1 };
    }

    if (normalizedSql.includes('DELETE FROM wishlist_items')) {
      const custId = params[0];
      const prodId = params[1];
      const varId = params[2];
      const key = `${custId}:${prodId}`;
      const item = wishlistItems.get(key);
      if (item) {
        if (!varId || item.variant_id === varId) {
          wishlistItems.delete(key);
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (
      normalizedSql.includes('FROM wishlist_items') &&
      normalizedSql.includes('WHERE customer_id = $1')
    ) {
      const custId = params[0];
      const limit = (params[1] as number) ?? 21;
      const list = Array.from(wishlistItems.values())
        .filter((w) => w.customer_id === custId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(0, limit);
      return { rows: list.map((w) => ({ ...w })), rowCount: list.length };
    }

    // 6. Bulk resolution queries for products, translations, brands, categories, variants
    if (normalizedSql.includes('FROM products WHERE id = ANY($1::uuid[])')) {
      const ids: string[] = params[0];
      const rows = ids.map((id) => products.get(id)).filter(Boolean);
      return { rows, rowCount: rows.length };
    }

    if (
      normalizedSql.includes(
        'FROM product_translations WHERE product_id = ANY($1::uuid[])',
      )
    ) {
      const ids: string[] = params[0];
      const rows = ids.map((id) => translations.get(id)).filter(Boolean);
      return { rows, rowCount: rows.length };
    }

    if (normalizedSql.includes('FROM brands WHERE id = ANY($1::uuid[])')) {
      const ids: string[] = params[0];
      const rows = ids.map((id) => brands.get(id)).filter(Boolean);
      return { rows, rowCount: rows.length };
    }

    if (normalizedSql.includes('FROM categories WHERE id = ANY($1::uuid[])')) {
      const ids: string[] = params[0];
      const rows = ids.map((id) => categories.get(id)).filter(Boolean);
      return { rows, rowCount: rows.length };
    }

    if (
      normalizedSql.includes(
        'FROM variants WHERE product_id = ANY($1::uuid[]) GROUP BY product_id',
      )
    ) {
      const ids: string[] = params[0];
      const rows = ids
        .map((prodId) => {
          const prodVariants = Array.from(variants.values()).filter(
            (v) => v.product_id === prodId,
          );
          if (prodVariants.length === 0) return null;
          const minPrice = Math.min(
            ...prodVariants.map((v) => parseInt(v.price_minor, 10)),
          );
          const hasStock = prodVariants.some((v) => v.status === 'active');
          return {
            product_id: prodId,
            min_price: minPrice.toString(),
            min_compare_at: null,
            has_stock: hasStock,
          };
        })
        .filter(Boolean);
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const getCsrfToken = async (
    audience: 'customer' | 'staff' = 'customer',
  ): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin: 'http://localhost:3000' },
    });
    const parsed = JSON.parse(res.body);
    return parsed.csrfToken;
  };

  beforeAll(async () => {
    const mockDbService = {
      isConfigured: () => true,
      getPool: () => ({
        query: handleQuery,
        connect: async () => ({ query: handleQuery, release: () => {} }),
        on: () => {},
      }),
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
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(async () => {
    users.clear();
    customerProfiles.clear();
    staffProfiles.clear();
    authSessions.clear();
    addresses.clear();
    wishlistItems.clear();
    products.clear();
    variants.clear();
    translations.clear();
    brands.clear();
    categories.clear();

    // 1. Setup Customer A
    const userA: UserRow = {
      id: 'user-cust-a-uuid',
      email_normalized: 'sakib@example.com',
      phone_e164: '+8801711111111',
      password_hash: 'scrypt$dummy',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: new Date('2026-10-26T10:00:00Z'),
      status: 'active',
      auth_revision: 1,
      created_at: new Date('2026-10-26T10:00:00Z'),
      updated_at: new Date('2026-10-26T10:00:00Z'),
    };
    users.set(userA.id, userA);

    const profileA: CustomerProfileRow = {
      id: 'profile-cust-a-uuid',
      user_id: userA.id,
      display_name: 'Sakib Khan',
      locale: 'en',
      preferences: {},
      created_at: new Date('2026-10-26T10:00:00Z'),
      updated_at: new Date('2026-10-26T10:00:00Z'),
    };
    customerProfiles.set(profileA.id, profileA);

    const sessionA: AuthSessionRow = {
      id: 'session-cust-a-uuid',
      user_id: userA.id,
      refresh_token_hash: 'hash-a',
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(sessionA.id, sessionA);

    const tokenPairA = tokenService.issueTokenPair({
      userId: userA.id,
      sessionId: sessionA.id,
      authRevision: userA.auth_revision,
      audience: 'customer',
    });

    customerA = {
      userId: userA.id,
      customerId: profileA.id,
      accessToken: tokenPairA.accessToken,
    };

    // 2. Setup Customer B
    const userB: UserRow = {
      id: 'user-cust-b-uuid',
      email_normalized: 'shanto@example.com',
      phone_e164: '+8801722222222',
      password_hash: 'scrypt$dummy',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: null,
      status: 'active',
      auth_revision: 1,
      created_at: new Date('2026-10-26T10:00:00Z'),
      updated_at: new Date('2026-10-26T10:00:00Z'),
    };
    users.set(userB.id, userB);

    const profileB: CustomerProfileRow = {
      id: 'profile-cust-b-uuid',
      user_id: userB.id,
      display_name: 'Najmul Shanto',
      locale: 'bn',
      preferences: {},
      created_at: new Date('2026-10-26T10:00:00Z'),
      updated_at: new Date('2026-10-26T10:00:00Z'),
    };
    customerProfiles.set(profileB.id, profileB);

    const sessionB: AuthSessionRow = {
      id: 'session-cust-b-uuid',
      user_id: userB.id,
      refresh_token_hash: 'hash-b',
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(sessionB.id, sessionB);

    const tokenPairB = tokenService.issueTokenPair({
      userId: userB.id,
      sessionId: sessionB.id,
      authRevision: userB.auth_revision,
      audience: 'customer',
    });

    customerB = {
      userId: userB.id,
      customerId: profileB.id,
      accessToken: tokenPairB.accessToken,
    };

    // 3. Setup Staff User
    const userStaff: UserRow = {
      id: 'user-staff-uuid',
      email_normalized: 'admin@b2cclothmart.com',
      phone_e164: '+8801700000000',
      password_hash: 'scrypt$dummy',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: null,
      status: 'active',
      auth_revision: 1,
      created_at: new Date('2026-10-26T10:00:00Z'),
      updated_at: new Date('2026-10-26T10:00:00Z'),
    };
    users.set(userStaff.id, userStaff);

    const profileStaff: StaffProfileRow = {
      id: 'staff-profile-uuid',
      user_id: userStaff.id,
      role_id: 'role-admin',
      role_code: 'admin',
      display_name: 'Store Admin',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(profileStaff.id, profileStaff);

    const sessionStaff: AuthSessionRow = {
      id: 'session-staff-uuid',
      user_id: userStaff.id,
      refresh_token_hash: 'hash-staff',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(sessionStaff.id, sessionStaff);

    const tokenPairStaff = tokenService.issueTokenPair({
      userId: userStaff.id,
      sessionId: sessionStaff.id,
      authRevision: userStaff.auth_revision,
      audience: 'staff',
    });

    staffUser = {
      userId: userStaff.id,
      staffId: profileStaff.id,
      accessToken: tokenPairStaff.accessToken,
    };

    // 4. Setup catalog fixtures for wishlist
    const prod1: ProductRow = {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'published',
      brand_id: 'brand-uuid-1',
      primary_category_id: 'cat-uuid-1',
      video_thumbnail_asset_id: null,
    };
    products.set(prod1.id, prod1);

    translations.set(prod1.id, {
      product_id: prod1.id,
      locale: 'en',
      title: 'Premium Linen Panjabi',
      slug: 'premium-linen-panjabi',
    });

    const var1: VariantRow = {
      id: '22222222-2222-4222-8222-222222222222',
      product_id: prod1.id,
      sku: 'PLP-M',
      price_minor: '195000',
      compare_at_minor: '220000',
      status: 'active',
    };
    variants.set(var1.id, var1);

    brands.set('brand-uuid-1', {
      id: 'brand-uuid-1',
      name: 'Paikari Classic',
      slug: 'paikari-classic',
    });

    categories.set('cat-uuid-1', {
      id: 'cat-uuid-1',
      name: 'Ethnic Wear',
      slug: 'ethnic-wear',
    });

    const prodArchived: ProductRow = {
      id: '33333333-3333-4333-8333-333333333333',
      status: 'archived',
      brand_id: null,
      primary_category_id: 'cat-uuid-1',
      video_thumbnail_asset_id: null,
    };
    products.set(prodArchived.id, prodArchived);

    translations.set(prodArchived.id, {
      product_id: prodArchived.id,
      locale: 'en',
      title: 'Archived Silk Shirt',
      slug: 'archived-silk-shirt',
    });
  });

  describe('Authentication and Audience Boundaries', () => {
    it('GET /api/v1/me/addresses rejects unauthenticated request with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/addresses',
      });
      expect(res.statusCode).toBe(401);
    });

    it('GET /api/v1/me/addresses rejects staff token with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/addresses',
        headers: {
          authorization: `Bearer ${staffUser.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(401);
    });

    it('GET /api/v1/me/wishlist rejects unauthenticated request with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/wishlist',
      });
      expect(res.statusCode).toBe(401);
    });

    it('GET /api/v1/me/wishlist rejects staff token with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/wishlist',
        headers: {
          authorization: `Bearer ${staffUser.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('Saved Addresses Lifecycle and Concurrency', () => {
    it('creates address, returns 201 with strong ETag, and lists via GET', async () => {
      const csrfToken = await getCsrfToken('customer');

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/addresses',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          postalCode: '1209',
          addressLine: 'House 12, Road 5',
          isDefault: true,
        },
      });

      expect(createRes.statusCode).toBe(201);
      const etag = createRes.headers['etag'];
      expect(etag).toBeDefined();

      const created = JSON.parse(createRes.payload);
      expect(created.label).toBe('Home');
      expect(created.isDefault).toBe(true);

      // GET /api/v1/me/addresses returns the address
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/me/addresses',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
        },
      });

      expect(listRes.statusCode).toBe(200);
      const listBody = JSON.parse(listRes.payload);
      expect(listBody.data.length).toBe(1);
      expect(listBody.data[0].id).toBe(created.id);
    });

    it('PATCH /api/v1/me/addresses/:id enforces If-Match and updates address', async () => {
      const csrfToken = await getCsrfToken('customer');

      // 1. Create address
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/addresses',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          label: 'Office',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Gulshan',
          addressLine: 'House 1, Road 2',
          isDefault: false,
        },
      });

      expect(createRes.statusCode).toBe(201);
      const initialEtag = createRes.headers['etag'] as string;
      const created = JSON.parse(createRes.payload);

      // 2. Patch without If-Match returns 428 PRECONDITION_REQUIRED
      const patchNoIfMatch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/me/addresses/${created.id}`,
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          label: 'Headquarters',
        },
      });
      expect(patchNoIfMatch.statusCode).toBe(428);

      // 3. Patch with stale If-Match returns 412 EDIT_CONFLICT
      const patchStale = await app.inject({
        method: 'PATCH',
        url: `/api/v1/me/addresses/${created.id}`,
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'if-match': '"stale-etag-value"',
        },
        payload: {
          label: 'Headquarters',
        },
      });
      expect(patchStale.statusCode).toBe(412);

      // 4. Patch with valid If-Match succeeds and returns updated ETag
      const patchOk = await app.inject({
        method: 'PATCH',
        url: `/api/v1/me/addresses/${created.id}`,
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'if-match': initialEtag,
        },
        payload: {
          label: 'Headquarters',
        },
      });
      expect(patchOk.statusCode).toBe(200);
      const updated = JSON.parse(patchOk.payload);
      expect(updated.label).toBe('Headquarters');
      expect(patchOk.headers['etag']).toBeDefined();
    });

    it('enforces cross-customer address isolation (IDOR protection)', async () => {
      const csrfTokenA = await getCsrfToken('customer');
      const csrfTokenB = await getCsrfToken('customer');

      // Create address owned by Customer A
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/addresses',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenA,
        },
        payload: {
          label: 'Private Villa',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Baridhara',
          addressLine: 'Secret Road 9',
        },
      });
      const addrA = JSON.parse(createRes.payload);
      const etagA = createRes.headers['etag'] as string;

      // Customer B attempts to PATCH Customer A's address -> 404 NOT_FOUND
      const patchOther = await app.inject({
        method: 'PATCH',
        url: `/api/v1/me/addresses/${addrA.id}`,
        headers: {
          authorization: `Bearer ${customerB.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenB,
          'if-match': etagA,
        },
        payload: {
          label: 'Stolen Villa',
        },
      });
      expect(patchOther.statusCode).toBe(404);

      // Customer B attempts to DELETE Customer A's address -> 404 NOT_FOUND
      const deleteOther = await app.inject({
        method: 'DELETE',
        url: `/api/v1/me/addresses/${addrA.id}`,
        headers: {
          authorization: `Bearer ${customerB.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenB,
        },
      });
      expect(deleteOther.statusCode).toBe(404);

      // Customer A deletes own address -> 204 NO_CONTENT
      const deleteOwn = await app.inject({
        method: 'DELETE',
        url: `/api/v1/me/addresses/${addrA.id}`,
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenA,
        },
      });
      expect(deleteOwn.statusCode).toBe(204);
    });
  });

  describe('Persistent Wishlist Ownership and Idempotency', () => {
    it('PUT /api/v1/me/wishlist/:productId adds item to wishlist and returns safe ProductCard', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          variantId: '22222222-2222-4222-8222-222222222222',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.product.title).toBe('Premium Linen Panjabi');
      expect(body.product.inStock).toBe(true);
      expect(body.product.priceFromMinor).toBe(195000);
      expect(body.variantId).toBe('22222222-2222-4222-8222-222222222222');

      // Verify ZERO cost leakage
      expect(body.product.base_cost_minor).toBeUndefined();
      expect(body.product.costMinor).toBeUndefined();
    });

    it('rejects variant mismatch with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getCsrfToken('customer');

      // Put foreign variant that does not belong to product 1
      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          variantId: '99999999-9999-4999-8999-999999999999',
        },
      });

      expect(res.statusCode).toBe(422);
    });

    it('idempotent repeated PUT updates desired state without creating duplicates', async () => {
      const csrfToken = await getCsrfToken('customer');

      // 1. Add without variant
      const res1 = await app.inject({
        method: 'PUT',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {},
      });
      expect(res1.statusCode).toBe(200);

      // 2. Add again with variant
      const res2 = await app.inject({
        method: 'PUT',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          variantId: '22222222-2222-4222-8222-222222222222',
        },
      });
      expect(res2.statusCode).toBe(200);

      // 3. List wishlist for customer A -> exactly 1 entry
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/me/wishlist',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
        },
      });
      expect(listRes.statusCode).toBe(200);
      const listBody = JSON.parse(listRes.payload);
      expect(listBody.data.length).toBe(1);
      expect(listBody.data[0].variantId).toBe(
        '22222222-2222-4222-8222-222222222222',
      );
    });

    it('renders archived products safely with inStock: false', async () => {
      const csrfToken = await getCsrfToken('customer');

      // Add archived product
      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/me/wishlist/33333333-3333-4333-8333-333333333333',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.product.title).toBe('Archived Silk Shirt');
      expect(body.product.inStock).toBe(false);
    });

    it('enforces cross-customer wishlist isolation and handles idempotent DELETE', async () => {
      const csrfTokenA = await getCsrfToken('customer');

      // Customer A has item in wishlist
      await app.inject({
        method: 'PUT',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenA,
        },
      });

      // Customer B views wishlist -> items is empty
      const listB = await app.inject({
        method: 'GET',
        url: '/api/v1/me/wishlist',
        headers: {
          authorization: `Bearer ${customerB.accessToken}`,
        },
      });
      expect(listB.statusCode).toBe(200);
      const bodyB = JSON.parse(listB.payload);
      expect(bodyB.data.length).toBe(0);

      // Customer A deletes item from wishlist -> 204
      const deleteRes = await app.inject({
        method: 'DELETE',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenA,
        },
      });
      expect(deleteRes.statusCode).toBe(204);

      // Deleting again is idempotent -> 204
      const deleteAgain = await app.inject({
        method: 'DELETE',
        url: '/api/v1/me/wishlist/11111111-1111-4111-8111-111111111111',
        headers: {
          authorization: `Bearer ${customerA.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfTokenA,
        },
      });
      expect(deleteAgain.statusCode).toBe(204);
    });
  });
});
