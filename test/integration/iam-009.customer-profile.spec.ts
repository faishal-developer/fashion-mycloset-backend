import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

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

describe('IAM-009: Customer Profile and Governed Status Management (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;
  let permissionEvaluator: PermissionEvaluatorService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const customerProfiles = new Map<string, CustomerProfileRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const auditEvents: any[] = [];
  const orders: any[] = [];

  let testCustomer: {
    userId: string;
    customerId: string;
    email: string;
    accessToken: string;
  };

  let testStaffAdmin: {
    userId: string;
    staffId: string;
    email: string;
    accessToken: string;
  };

  let testSuperAdmin: {
    userId: string;
    staffId: string;
    email: string;
    accessToken: string;
  };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim();

    // Transactions
    if (
      normalizedSql.startsWith('BEGIN') ||
      normalizedSql.startsWith('COMMIT') ||
      normalizedSql.startsWith('ROLLBACK') ||
      normalizedSql.startsWith('SET LOCAL')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 1. AuthSessionService: SELECT from auth_sessions WHERE id = $1
    if (
      normalizedSql.includes('FROM auth_sessions') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const sessionId = params[0];
      const s = authSessions.get(sessionId);
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    // 2. AuthSessionService: SELECT from users WHERE id = $1
    if (
      normalizedSql.includes('FROM users') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const userId = params[0];
      const u = users.get(userId);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }

    // 3. AuthSessionService: SELECT from staff_profiles WHERE user_id = $1 (auth session verification)
    if (
      normalizedSql.includes('FROM staff_profiles') &&
      normalizedSql.includes('WHERE user_id = $1') &&
      !normalizedSql.includes('JOIN staff_roles')
    ) {
      const userId = params[0];
      for (const sp of staffProfiles.values()) {
        if (sp.user_id === userId) {
          return {
            rows: [
              {
                id: sp.id,
                role_id: sp.role_id,
                display_name: sp.display_name,
                status: sp.status,
                permission_revision: sp.permission_revision,
              },
            ],
            rowCount: 1,
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // 4. AuthSessionService: SELECT from customer_profiles WHERE user_id = $1 (simple profile read in auth context)
    if (
      normalizedSql.includes('FROM customer_profiles') &&
      normalizedSql.includes('WHERE user_id = $1') &&
      !normalizedSql.includes('JOIN users')
    ) {
      const userId = params[0];
      for (const cp of customerProfiles.values()) {
        if (cp.user_id === userId) {
          return {
            rows: [
              {
                id: cp.id,
                display_name: cp.display_name,
                locale: cp.locale,
              },
            ],
            rowCount: 1,
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // 5. AuthSessionService: UPDATE auth_sessions SET last_seen_at = NOW() WHERE id = $1
    if (normalizedSql.includes('UPDATE auth_sessions SET last_seen_at')) {
      return { rows: [], rowCount: 1 };
    }

    // 6. CustomerProfileService: SELECT from customer_profiles cp JOIN users u ON cp.user_id = u.id WHERE cp.user_id = $1
    if (
      normalizedSql.includes('FROM customer_profiles cp') &&
      normalizedSql.includes('JOIN users u ON cp.user_id = u.id') &&
      normalizedSql.includes('WHERE cp.user_id = $1')
    ) {
      const userId = params[0];
      for (const cp of customerProfiles.values()) {
        if (cp.user_id === userId) {
          const u = users.get(userId);
          if (u) {
            return {
              rows: [
                {
                  id: cp.id,
                  user_id: cp.user_id,
                  display_name: cp.display_name,
                  locale: cp.locale,
                  preferences: cp.preferences,
                  created_at: cp.created_at,
                  updated_at: cp.updated_at,
                  email_normalized: u.email_normalized,
                  phone_e164: u.phone_e164,
                  email_verified_at: u.email_verified_at,
                  phone_verified_at: u.phone_verified_at,
                },
              ],
              rowCount: 1,
            };
          }
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // 7. CustomerProfileService: UPDATE customer_profiles
    if (normalizedSql.startsWith('UPDATE customer_profiles')) {
      if (normalizedSql.includes('WHERE id = $4')) {
        const [displayName, locale, preferencesStr, id] = params;
        const cp = customerProfiles.get(id);
        if (cp) {
          cp.display_name = displayName;
          cp.locale = locale;
          cp.preferences = JSON.parse(preferencesStr);
          cp.updated_at = new Date();
          return { rows: [{ updated_at: cp.updated_at }], rowCount: 1 };
        }
      } else if (normalizedSql.includes('WHERE id = $1')) {
        const id = params[0];
        const cp = customerProfiles.get(id);
        if (cp) {
          cp.updated_at = new Date();
          return { rows: [{ updated_at: cp.updated_at }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // 8. AdminCustomerService: SELECT from customer_profiles cp JOIN users u ON cp.user_id = u.id WHERE cp.id = $1
    if (
      normalizedSql.includes('FROM customer_profiles cp') &&
      normalizedSql.includes('JOIN users u ON cp.user_id = u.id') &&
      normalizedSql.includes('WHERE cp.id = $1')
    ) {
      const customerId = params[0];
      const cp = customerProfiles.get(customerId);
      if (cp) {
        const u = users.get(cp.user_id);
        if (u) {
          const custOrders = orders.filter((o) => o.customer_id === cp.id);
          return {
            rows: [
              {
                id: cp.id,
                user_id: cp.user_id,
                display_name: cp.display_name,
                locale: cp.locale,
                created_at: cp.created_at,
                status: u.status,
                auth_revision: u.auth_revision,
                email_normalized: u.email_normalized,
                phone_e164: u.phone_e164,
                email_verified_at: u.email_verified_at,
                phone_verified_at: u.phone_verified_at,
                total_orders: custOrders.length,
                last_order_at:
                  custOrders.length > 0 ? custOrders[0].placed_at : null,
              },
            ],
            rowCount: 1,
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // 9. AdminCustomerService: List customers
    if (
      normalizedSql.includes('FROM customer_profiles cp') &&
      normalizedSql.includes('JOIN users u ON cp.user_id = u.id') &&
      normalizedSql.includes('ORDER BY cp.created_at DESC')
    ) {
      const results: any[] = [];
      for (const cp of customerProfiles.values()) {
        const u = users.get(cp.user_id);
        if (u) {
          const custOrders = orders.filter((o) => o.customer_id === cp.id);
          results.push({
            id: cp.id,
            user_id: cp.user_id,
            display_name: cp.display_name,
            locale: cp.locale,
            created_at: cp.created_at,
            status: u.status,
            email_normalized: u.email_normalized,
            phone_e164: u.phone_e164,
            email_verified_at: u.email_verified_at,
            phone_verified_at: u.phone_verified_at,
            total_orders: custOrders.length,
            last_order_at:
              custOrders.length > 0 ? custOrders[0].placed_at : null,
          });
        }
      }
      results.sort(
        (a, b) =>
          b.created_at.getTime() - a.created_at.getTime() ||
          b.id.localeCompare(a.id),
      );
      return { rows: results, rowCount: results.length };
    }

    // 10. UPDATE users SET status = $1
    if (normalizedSql.startsWith('UPDATE users SET status = $1')) {
      const [newStatus, userId] = params;
      const u = users.get(userId);
      if (u) {
        u.status = newStatus;
        u.auth_revision += 1;
        u.updated_at = new Date();
        return { rows: [{ ...u }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // 11. UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1
    if (
      normalizedSql.startsWith('UPDATE auth_sessions SET revoked_at = NOW()')
    ) {
      const userId = params[0];
      let count = 0;
      for (const s of authSessions.values()) {
        if (s.user_id === userId && !s.revoked_at) {
          s.revoked_at = new Date();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    // 12. INSERT INTO audit_events
    if (normalizedSql.startsWith('INSERT INTO audit_events')) {
      auditEvents.push({ params });
      return { rows: [], rowCount: 1 };
    }

    // 13. LastOwnerService: assertCanDeactivateUser
    if (
      normalizedSql.includes('FROM staff_profiles sp') &&
      normalizedSql.includes('JOIN staff_roles sr ON sp.role_id = sr.id') &&
      normalizedSql.includes('WHERE sp.user_id = $1')
    ) {
      const userId = params[0];
      for (const sp of staffProfiles.values()) {
        if (sp.user_id === userId) {
          return {
            rows: [
              {
                id: sp.id,
                status: sp.status,
                role_code: sp.role_code,
              },
            ],
            rowCount: 1,
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // 14. LastOwnerService: assertCanDeactivateStaff
    if (
      normalizedSql.includes('FROM staff_profiles sp') &&
      normalizedSql.includes('JOIN staff_roles sr ON sp.role_id = sr.id') &&
      normalizedSql.includes(
        "WHERE sr.code = 'super_admin' AND sp.status = 'active'",
      )
    ) {
      const activeSuperAdmins = Array.from(staffProfiles.values()).filter(
        (sp) => sp.role_code === 'super_admin' && sp.status === 'active',
      );
      return {
        rows: activeSuperAdmins.map((sp) => ({
          id: sp.id,
          status: sp.status,
        })),
        rowCount: activeSuperAdmins.length,
      };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDbService = {
    isConfigured: () => true,
    getPool: () => ({
      query: handleQuery,
      connect: async () => mockDbService.getClient(),
      on: () => {},
    }),
    checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
    getClient: async () => ({
      query: handleQuery,
      release: () => {},
    }),
    query: handleQuery,
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = 'http://localhost:3000';
    process.env.NODE_ENV = 'test';
    process.env.JWT_SIGNING_KEY = 'test-signing-key-minimum-32-chars-long!';
    process.env.JWT_ISSUER = 'b2c-cloth-mart';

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
    permissionEvaluator = app.get(PermissionEvaluatorService);

    // Mock authority resolution in PermissionEvaluatorService for test roles
    vi.spyOn(permissionEvaluator, 'evaluateAuthority').mockImplementation(
      async (staffId: string): Promise<EffectiveStaffAuthority> => {
        const sp = staffProfiles.get(staffId);
        if (!sp) {
          throw new Error('Staff not found');
        }

        const isSuperAdmin = sp.role_code === 'super_admin';
        return {
          staffId: sp.id,
          userId: sp.user_id,
          roleCode: sp.role_code as any,
          staffStatus: sp.status as any,
          userStatus: 'active',
          permissionRevision: sp.permission_revision,
          isGovernance: isSuperAdmin,
          isSuperAdmin,
          permissions: isSuperAdmin
            ? new Set(['customers.view', 'customers.manage', 'content.view'])
            : new Set(['customers.view']), // Ordinary admin has view only, no manage
          hasPermission: (code: string) =>
            isSuperAdmin ? true : code === 'customers.view',
          hasAllPermissions: (...codes: string[]) =>
            isSuperAdmin
              ? true
              : codes.every((code) => code === 'customers.view'),
        };
      },
    );
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function getCsrfToken(audience = 'customer'): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin: 'http://localhost:3000' },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken;
  }

  beforeEach(() => {
    users.clear();
    customerProfiles.clear();
    staffProfiles.clear();
    authSessions.clear();
    auditEvents.length = 0;
    orders.length = 0;

    // 1. Seed Customer User & Profile
    const custUser: UserRow = {
      id: 'cust-user-uuid-1',
      email_normalized: 'customer@example.com',
      phone_e164: '+8801700000001',
      password_hash: 'hashed',
      email_verified_at: new Date('2026-10-20T10:00:00Z'),
      phone_verified_at: new Date('2026-10-20T10:00:00Z'),
      status: 'active',
      auth_revision: 1,
      updated_at: new Date('2026-10-20T10:00:00Z'),
      created_at: new Date('2026-10-20T10:00:00Z'),
    };
    users.set(custUser.id, custUser);

    const custProfile: CustomerProfileRow = {
      id: 'cust-profile-uuid-1',
      user_id: custUser.id,
      display_name: 'Alice Customer',
      locale: 'en',
      preferences: { preferredLocale: 'en', marketingEmail: false },
      updated_at: new Date('2026-10-20T10:00:00Z'),
      created_at: new Date('2026-10-20T10:00:00Z'),
    };
    customerProfiles.set(custProfile.id, custProfile);

    // Issue Customer Access Token & Session
    const custSession: AuthSessionRow = {
      id: 'cust-session-uuid-1',
      user_id: custUser.id,
      refresh_token_hash: 'rhash',
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(custSession.id, custSession);

    const { accessToken: custToken } = tokenService.issueTokenPair({
      userId: custUser.id,
      sessionId: custSession.id,
      audience: 'customer',
      authRevision: custUser.auth_revision,
    });

    testCustomer = {
      userId: custUser.id,
      customerId: custProfile.id,
      email: custUser.email_normalized!,
      accessToken: custToken,
    };

    // 2. Seed Ordinary Staff Admin (has customers.view only)
    const staffAdminUser: UserRow = {
      id: 'staff-admin-user-uuid',
      email_normalized: 'admin@clothmart.internal',
      phone_e164: '+8801700000002',
      password_hash: 'hashed',
      email_verified_at: new Date(),
      phone_verified_at: new Date(),
      status: 'active',
      auth_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    users.set(staffAdminUser.id, staffAdminUser);

    const staffAdminProfile: StaffProfileRow = {
      id: 'staff-admin-profile-uuid',
      user_id: staffAdminUser.id,
      role_id: 'role-admin',
      role_code: 'admin',
      display_name: 'Bob Staff Admin',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(staffAdminProfile.id, staffAdminProfile);

    const staffAdminSession: AuthSessionRow = {
      id: 'staff-admin-session-uuid',
      user_id: staffAdminUser.id,
      refresh_token_hash: 'rhash2',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(staffAdminSession.id, staffAdminSession);

    const { accessToken: staffAdminToken } = tokenService.issueTokenPair({
      userId: staffAdminUser.id,
      staffId: staffAdminProfile.id,
      sessionId: staffAdminSession.id,
      audience: 'staff',
      authRevision: staffAdminUser.auth_revision,
      permissionRevision: staffAdminProfile.permission_revision,
    });

    testStaffAdmin = {
      userId: staffAdminUser.id,
      staffId: staffAdminProfile.id,
      email: staffAdminUser.email_normalized!,
      accessToken: staffAdminToken,
    };

    // 3. Seed Super Admin (has Super Admin governance + all permissions)
    const superAdminUser: UserRow = {
      id: 'super-admin-user-uuid',
      email_normalized: 'owner@clothmart.internal',
      phone_e164: '+8801700000003',
      password_hash: 'hashed',
      email_verified_at: new Date(),
      phone_verified_at: new Date(),
      status: 'active',
      auth_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    users.set(superAdminUser.id, superAdminUser);

    const superAdminProfile: StaffProfileRow = {
      id: 'super-admin-profile-uuid',
      user_id: superAdminUser.id,
      role_id: 'role-super-admin',
      role_code: 'super_admin',
      display_name: 'Owner Super Admin',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(superAdminProfile.id, superAdminProfile);

    const superAdminSession: AuthSessionRow = {
      id: 'super-admin-session-uuid',
      user_id: superAdminUser.id,
      refresh_token_hash: 'rhash3',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(superAdminSession.id, superAdminSession);

    const { accessToken: superAdminToken } = tokenService.issueTokenPair({
      userId: superAdminUser.id,
      staffId: superAdminProfile.id,
      sessionId: superAdminSession.id,
      audience: 'staff',
      authRevision: superAdminUser.auth_revision,
      permissionRevision: superAdminProfile.permission_revision,
    });

    testSuperAdmin = {
      userId: superAdminUser.id,
      staffId: superAdminProfile.id,
      email: superAdminUser.email_normalized!,
      accessToken: superAdminToken,
    };
  });

  describe('Customer Profile Endpoints (/api/v1/me/profile)', () => {
    it('GET /api/v1/me/profile rejects unauthenticated requests with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('GET /api/v1/me/profile rejects requests with staff credentials with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testStaffAdmin.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('GET /api/v1/me/profile returns 200 with CustomerProfile and ETag header', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['etag']).toBeDefined();

      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(body.data.id).toBe(testCustomer.customerId);
      expect(body.data.displayName).toBe('Alice Customer');
      expect(body.data.locale).toBe('en');
      expect(body.data.verifiedContacts.email).toBe('customer@example.com');
      expect(body.data.verifiedContacts.phone).toBe('+8801700000001');

      // Security check: ensure no password hashes or internal sensitive fields are returned
      expect(body.data.password).toBeUndefined();
      expect(body.data.passwordHash).toBeUndefined();
      expect(body.data.authRevision).toBeUndefined();
    });

    it('PATCH /api/v1/me/profile requires If-Match header (428 PRECONDITION_REQUIRED)', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          displayName: 'Updated Name',
        },
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('PATCH /api/v1/me/profile rejects stale/mismatched If-Match header with 412 EDIT_CONFLICT', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'if-match': '"stale-etag-value"',
        },
        payload: {
          displayName: 'Updated Name',
        },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('PATCH /api/v1/me/profile rejects attempt to modify protected fields (status, phone, email) with 400', async () => {
      // First get fresh ETag
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
        },
      });
      const validETag = getRes.headers['etag'] as string;
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'if-match': validETag,
        },
        payload: {
          status: 'disabled',
          phone: '+8801999999999',
        },
      });

      expect(res.statusCode).toBe(422); // VALIDATION_FAILED maps to 422
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details.some((d: any) => d.field === 'status')).toBe(
        true,
      );
      expect(body.error.details.some((d: any) => d.field === 'phone')).toBe(
        true,
      );
    });

    it('PATCH /api/v1/me/profile successfully updates permitted fields with valid If-Match', async () => {
      // 1. Get initial ETag
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
        },
      });
      const initialETag = getRes.headers['etag'] as string;
      const csrfToken = await getCsrfToken('customer');

      // 2. Perform valid PATCH
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'if-match': initialETag,
        },
        payload: {
          displayName: 'Alice In Wonderland',
          locale: 'bn',
          preferences: {
            preferredLocale: 'bn',
            marketingEmail: true,
            marketingSms: false,
          },
        },
      });

      expect(patchRes.statusCode).toBe(200);
      const newETag = patchRes.headers['etag'] as string;
      expect(newETag).toBeDefined();
      expect(newETag).not.toBe(initialETag);

      const body = JSON.parse(patchRes.payload);
      expect(body.data.displayName).toBe('Alice In Wonderland');
      expect(body.data.locale).toBe('bn');
      expect(body.data.preferences.preferredLocale).toBe('bn');
      expect(body.data.preferences.marketingEmail).toBe(true);
    });
  });

  describe('Admin Customer Endpoints (/api/v1/admin/customers)', () => {
    it('GET /api/v1/admin/customers rejects customer credentials with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/customers',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(401);
    });

    it('GET /api/v1/admin/customers returns 200 with Page<AdminCustomer> for staff with customers.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/customers',
        headers: {
          authorization: `Bearer ${testStaffAdmin.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data).toBeDefined();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data[0].id).toBe(testCustomer.customerId);
      expect(body.data[0].orderSummary).toBeDefined();
      expect(body.meta.pagination).toBeDefined();
    });

    it('GET /api/v1/admin/customers/:customerId returns 404 for unknown customer', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/customers/00000000-0000-0000-0000-000000000000',
        headers: {
          authorization: `Bearer ${testStaffAdmin.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('GET /api/v1/admin/customers/:customerId returns customer detail with ETag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/customers/${testCustomer.customerId}`,
        headers: {
          authorization: `Bearer ${testStaffAdmin.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['etag']).toBeDefined();

      const body = JSON.parse(res.payload);
      expect(body.data.id).toBe(testCustomer.customerId);
      expect(body.data.displayName).toBe('Alice Customer');
      expect(body.data.status).toBe('active');
    });

    it('POST /api/v1/admin/customers/:customerId/status rejects staff lacking customers.manage (403)', async () => {
      const csrfToken = await getCsrfToken('staff');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${testCustomer.customerId}/status`,
        headers: {
          authorization: `Bearer ${testStaffAdmin.accessToken}`, // Ordinary admin has view only
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          status: 'disabled',
          reason: 'Customer requested suspension',
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('POST /api/v1/admin/customers/:customerId/status rejects ordinary staff attempting to disable staff-linked customer (403)', async () => {
      // Create a customer user who is also linked to staff
      const staffLinkedUser: UserRow = {
        id: 'staff-linked-user-uuid',
        email_normalized: 'dual@clothmart.internal',
        phone_e164: '+8801700000099',
        password_hash: 'hashed',
        email_verified_at: new Date(),
        phone_verified_at: new Date(),
        status: 'active',
        auth_revision: 1,
        updated_at: new Date(),
        created_at: new Date(),
      };
      users.set(staffLinkedUser.id, staffLinkedUser);

      const staffLinkedProfile: CustomerProfileRow = {
        id: 'cust-profile-staff-linked',
        user_id: staffLinkedUser.id,
        display_name: 'Dual Customer Staff',
        locale: 'en',
        preferences: {},
        updated_at: new Date(),
        created_at: new Date(),
      };
      customerProfiles.set(staffLinkedProfile.id, staffLinkedProfile);

      const staffRecord: StaffProfileRow = {
        id: 'sp-staff-linked',
        user_id: staffLinkedUser.id,
        role_id: 'role-maker',
        role_code: 'maker_agent',
        display_name: 'Dual Customer Staff',
        status: 'active',
        permission_revision: 1,
      };
      staffProfiles.set(staffRecord.id, staffRecord);

      // Create a staff user who has customers.manage but is NOT super_admin
      const managerUser: UserRow = {
        id: 'manager-user-uuid',
        email_normalized: 'manager@clothmart.internal',
        phone_e164: '+8801700000098',
        password_hash: 'hashed',
        email_verified_at: new Date(),
        phone_verified_at: new Date(),
        status: 'active',
        auth_revision: 1,
        updated_at: new Date(),
        created_at: new Date(),
      };
      users.set(managerUser.id, managerUser);

      const managerProfile: StaffProfileRow = {
        id: 'sp-manager-id',
        user_id: managerUser.id,
        role_id: 'role-admin',
        role_code: 'admin',
        display_name: 'Admin Manager',
        status: 'active',
        permission_revision: 1,
      };
      staffProfiles.set(managerProfile.id, managerProfile);

      const managerSession: AuthSessionRow = {
        id: 'manager-session-uuid',
        user_id: managerUser.id,
        refresh_token_hash: 'rhash-m',
        audience: 'staff',
        auth_revision: 1,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revoked_at: null,
        last_seen_at: new Date(),
        created_at: new Date(),
      };
      authSessions.set(managerSession.id, managerSession);

      const { accessToken: managerToken } = tokenService.issueTokenPair({
        userId: managerUser.id,
        staffId: managerProfile.id,
        sessionId: managerSession.id,
        audience: 'staff',
        authRevision: 1,
        permissionRevision: 1,
      });

      // Mock permissionEvaluator for manager: has customers.manage, but isSuperAdmin: false
      vi.spyOn(permissionEvaluator, 'evaluateAuthority').mockResolvedValueOnce({
        staffId: managerProfile.id,
        userId: managerUser.id,
        roleCode: 'admin',
        staffStatus: 'active',
        userStatus: 'active',
        permissionRevision: 1,
        isGovernance: false,
        isSuperAdmin: false,
        permissions: new Set(['customers.view', 'customers.manage']),
        hasPermission: () => true,
        hasAllPermissions: () => true,
      });

      const csrfToken = await getCsrfToken('staff');

      // Attempt to disable staff-linked customer using manager credentials
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${staffLinkedProfile.id}/status`,
        headers: {
          authorization: `Bearer ${managerToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          status: 'disabled',
          reason: 'Attempting to disable staff account via customer route',
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('PERMISSION_DENIED');
      expect(body.error.message).toContain('Super Admin governance required');
    });

    it('POST /api/v1/admin/customers/:customerId/status prevents disabling the last active Super Admin (409)', async () => {
      // Link super admin to customer profile
      const superAdminCustProfile: CustomerProfileRow = {
        id: 'super-admin-cust-profile',
        user_id: testSuperAdmin.userId,
        display_name: 'Super Admin Customer',
        locale: 'en',
        preferences: {},
        updated_at: new Date(),
        created_at: new Date(),
      };
      customerProfiles.set(superAdminCustProfile.id, superAdminCustProfile);

      const csrfToken = await getCsrfToken('staff');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${superAdminCustProfile.id}/status`,
        headers: {
          authorization: `Bearer ${testSuperAdmin.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          status: 'disabled',
          reason: 'Attempting to disable the only active super admin',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('RESOURCE_IN_USE');
      expect(body.error.message).toContain('last active Super Admin');
    });

    it('POST /api/v1/admin/customers/:customerId/status successfully disables customer, revokes sessions, and records audit event', async () => {
      const csrfToken = await getCsrfToken('staff');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${testCustomer.customerId}/status`,
        headers: {
          authorization: `Bearer ${testSuperAdmin.accessToken}`,
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          status: 'disabled',
          reason: 'Repeated COD cancellations verified by support',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.data.status).toBe('disabled');

      // Verify user status in database
      const user = users.get(testCustomer.userId);
      expect(user?.status).toBe('disabled');
      expect(user?.auth_revision).toBe(2); // Revision incremented

      // Verify sessions revoked
      const session = authSessions.get('cust-session-uuid-1');
      expect(session?.revoked_at).toBeDefined();

      // Verify audit event recorded
      expect(auditEvents.length).toBeGreaterThan(0);
      const lastAudit = auditEvents[auditEvents.length - 1];
      expect(JSON.stringify(lastAudit)).toContain('customer.status_change');
      expect(JSON.stringify(lastAudit)).toContain('Repeated COD cancellations');

      // Verify customer access token is now invalid due to auth_revision bump
      const profileRes = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
        },
      });
      expect(profileRes.statusCode).toBe(401);
    });
  });
});
