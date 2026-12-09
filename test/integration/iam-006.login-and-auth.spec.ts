import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string | null;
  status: string;
  auth_revision: number;
  last_login_at?: Date | null;
}

interface CustomerProfileRow {
  id: string;
  user_id: string;
  display_name: string;
  locale: string;
}

interface StaffProfileRow {
  id: string;
  user_id: string;
  role_id: string;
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
  revoked_at: string | null;
  last_seen_at: string | null;
}

describe('IAM-006: Password Login & JWT Validation Integration Tests', () => {
  let app: NestFastifyApplication;
  let passwordHasher: PasswordHasherService;
  let tokenService: TokenService;

  // In-memory test store
  const users = new Map<string, UserRow>();
  const customerProfiles = new Map<string, CustomerProfileRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const auditEvents: any[] = [];
  const throttles = new Map<
    string,
    { attempts: number; blocked_until: Date | null }
  >();

  let customerUser: { id: string; email: string; password: string };
  let staffUser: {
    id: string;
    staffId: string;
    email: string;
    password: string;
  };
  let pendingUser: { id: string; email: string; password: string };
  let disabledUser: { id: string; email: string; password: string };

  const mockDbService = {
    isConfigured: () => true,
    getPool: () => ({
      query: async (sql: string, params?: any[]) =>
        mockDbService.query(sql, params),
      connect: async () => mockDbService.getClient(),
      on: () => {},
    }),
    checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
    getClient: async () => ({
      query: async (sql: string, params?: any[]) =>
        mockDbService.query(sql, params),
      release: () => {},
    }),
    query: async (
      sql: string,
      params: any[] = [],
    ): Promise<{ rows: any[]; rowCount: number }> => {
      const normalizedSql = sql.replace(/\s+/g, ' ').trim();

      // 1. Transaction statements
      if (
        normalizedSql.startsWith('BEGIN') ||
        normalizedSql.startsWith('COMMIT') ||
        normalizedSql.startsWith('ROLLBACK') ||
        normalizedSql.startsWith('SET LOCAL')
      ) {
        return { rows: [], rowCount: 0 };
      }

      // 2. Query users by email or phone
      if (
        normalizedSql.includes('FROM users') &&
        normalizedSql.includes(
          'WHERE ($1::text IS NOT NULL AND email_normalized = $1)',
        )
      ) {
        const email = params[0];
        const phone = params[1];
        for (const u of users.values()) {
          if (
            (email && u.email_normalized === email) ||
            (phone && u.phone_e164 === phone)
          ) {
            return { rows: [{ ...u }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // 3. Query user by id
      if (
        normalizedSql.includes(
          'SELECT id, status, auth_revision, email_normalized, phone_e164 FROM users WHERE id = $1',
        )
      ) {
        const u = users.get(params[0]);
        return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
      }

      // 4. Query customer_profiles by user_id
      if (normalizedSql.includes('FROM customer_profiles WHERE user_id = $1')) {
        for (const cp of customerProfiles.values()) {
          if (cp.user_id === params[0]) {
            return { rows: [{ ...cp }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // 5. Query staff_profiles by user_id
      if (normalizedSql.includes('FROM staff_profiles WHERE user_id = $1')) {
        for (const sp of staffProfiles.values()) {
          if (sp.user_id === params[0]) {
            return { rows: [{ ...sp }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // 6. Insert auth_sessions
      if (normalizedSql.includes('INSERT INTO auth_sessions')) {
        const session: AuthSessionRow = {
          id: params[0],
          user_id: params[1],
          refresh_token_hash: params[2],
          audience: params[3],
          auth_revision: params[4],
          expires_at: params[5],
          revoked_at: null,
          last_seen_at: new Date().toISOString(),
        };
        authSessions.set(session.id, session);
        return { rows: [{ ...session }], rowCount: 1 };
      }

      // 7. Update users last_login_at
      if (normalizedSql.includes('UPDATE users SET last_login_at')) {
        const u = users.get(params[0]);
        if (u) {
          u.last_login_at = new Date();
        }
        return { rows: [], rowCount: u ? 1 : 0 };
      }

      // 8. Query auth_sessions by id
      if (normalizedSql.includes('FROM auth_sessions WHERE id = $1')) {
        const s = authSessions.get(params[0]);
        return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
      }

      // 9. Update auth_sessions last_seen_at
      if (normalizedSql.includes('UPDATE auth_sessions SET last_seen_at')) {
        const s = authSessions.get(params[0]);
        if (s) {
          s.last_seen_at = new Date().toISOString();
        }
        return { rows: [], rowCount: s ? 1 : 0 };
      }

      // 10. Insert audit_events
      if (normalizedSql.includes('INSERT INTO audit_events')) {
        auditEvents.push({ params });
        return { rows: [], rowCount: 1 };
      }

      // 11. Security throttles check
      if (
        normalizedSql.includes(
          'FROM security_throttles WHERE scope = $1 AND subject_hash = $2',
        )
      ) {
        const key = `${params[0]}:${params[1]}`;
        const entry = throttles.get(key);
        if (entry && entry.blocked_until && entry.blocked_until > new Date()) {
          return {
            rows: [
              {
                attempts: entry.attempts,
                blocked_until: entry.blocked_until.toISOString(),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      // 12. Security throttles upsert
      if (normalizedSql.includes('INSERT INTO security_throttles')) {
        const key = `${params[0]}:${params[1]}`;
        const existing = throttles.get(key) ?? {
          attempts: 0,
          blocked_until: null,
        };
        const attempts = existing.attempts + 1;
        const maxAttempts = params[4];
        let blockedUntil = existing.blocked_until;
        if (attempts > maxAttempts) {
          blockedUntil = params[5];
        }
        throttles.set(key, { attempts, blocked_until: blockedUntil });
        return {
          rows: [
            {
              attempts,
              blocked_until: blockedUntil ? blockedUntil.toISOString() : null,
            },
          ],
          rowCount: 1,
        };
      }

      // 13. Security throttles delete
      if (normalizedSql.includes('DELETE FROM security_throttles')) {
        const key = `${params[0]}:${params[1]}`;
        throttles.delete(key);
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      const sp = staffProfiles.get(staffId);
      if (!sp || sp.status !== 'active') {
        throw new Error('Staff not found or disabled');
      }
      return {
        staffId: sp.id,
        userId: sp.user_id,
        roleCode: 'admin',
        staffStatus: 'active',
        userStatus: 'active',
        permissionRevision: sp.permission_revision,
        isSuperAdmin: false,
        isGovernance: false,
        permissions: new Set(['catalog.view', 'catalog.edit']),
        hasPermission: (c: string) =>
          ['catalog.view', 'catalog.edit'].includes(c),
        hasAllPermissions: (...codes: string[]) =>
          codes.every((c) => ['catalog.view', 'catalog.edit'].includes(c)),
      };
    },
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDbService)
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    passwordHasher = app.get(PasswordHasherService);
    tokenService = app.get(TokenService);

    const password = 'StrongPassword123!';
    const passwordHash = await passwordHasher.hashPassword(password);

    // 1. Seed Customer User
    const custId = randomUUID();
    const custEmail = 'jane.customer@example.com';
    users.set(custId, {
      id: custId,
      email_normalized: custEmail,
      phone_e164: '+8801711223344',
      password_hash: passwordHash,
      status: 'active',
      auth_revision: 1,
    });
    customerProfiles.set(custId, {
      id: randomUUID(),
      user_id: custId,
      display_name: 'Jane Customer',
      locale: 'en',
    });
    customerUser = { id: custId, email: custEmail, password };

    // 2. Seed Staff User
    const staffUserId = randomUUID();
    const staffProfileId = randomUUID();
    const staffEmail = 'alex.staff@example.com';
    users.set(staffUserId, {
      id: staffUserId,
      email_normalized: staffEmail,
      phone_e164: null,
      password_hash: passwordHash,
      status: 'active',
      auth_revision: 1,
    });
    staffProfiles.set(staffProfileId, {
      id: staffProfileId,
      user_id: staffUserId,
      role_id: randomUUID(),
      display_name: 'Alex Staff',
      status: 'active',
      permission_revision: 1,
    });
    staffUser = {
      id: staffUserId,
      staffId: staffProfileId,
      email: staffEmail,
      password,
    };

    // 3. Seed Pending User
    const pendingId = randomUUID();
    const pendingEmail = 'pending.user@example.com';
    users.set(pendingId, {
      id: pendingId,
      email_normalized: pendingEmail,
      phone_e164: null,
      password_hash: passwordHash,
      status: 'pending_registration',
      auth_revision: 1,
    });
    pendingUser = { id: pendingId, email: pendingEmail, password };

    // 4. Seed Disabled User
    const disabledId = randomUUID();
    const disabledEmail = 'disabled.user@example.com';
    users.set(disabledId, {
      id: disabledId,
      email_normalized: disabledEmail,
      phone_e164: null,
      password_hash: passwordHash,
      status: 'disabled',
      auth_revision: 1,
    });
    disabledUser = { id: disabledId, email: disabledEmail, password };
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function getCsrfToken(
    audience: 'customer' | 'staff' = 'customer',
  ): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
    });
    const body = JSON.parse(res.payload);
    return body.csrfToken;
  }

  describe('POST /api/v1/auth/customer/login', () => {
    it('rejects login when CSRF token is missing with 403 CSRF_INVALID', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
        },
        payload: {
          identifier: customerUser.email,
          password: customerUser.password,
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('CSRF_INVALID');
    });

    it('rejects malformed login inputs with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: customerUser.email,
          password: 'short',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('successfully authenticates customer with valid password and sets scoped HttpOnly cookies', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: customerUser.email,
          password: customerUser.password,
        },
      });

      expect(res.statusCode).toBe(200);

      // Verify Set-Cookie headers
      const setCookieHeaders = res.headers['set-cookie'];
      expect(setCookieHeaders).toBeDefined();
      const cookiesList = Array.isArray(setCookieHeaders)
        ? setCookieHeaders
        : [setCookieHeaders];

      const rawCookieString = cookiesList.join('; ');
      expect(rawCookieString).toContain('cm_customer_access');
      expect(rawCookieString).toContain('cm_customer_refresh');
      expect(rawCookieString).toContain('HttpOnly');
      expect(rawCookieString).toContain('Path=/api/v1');

      // Verify response body is AuthContext without raw JWT tokens
      const body = JSON.parse(res.payload);
      expect(body.user.id).toBe(customerUser.id);
      expect(body.user.displayName).toBe('Jane Customer');
      expect(body.audience).toBe('customer');
      expect(body.session.id).toBeDefined();
      expect(body.session.accessExpiresAt).toBeDefined();
      expect(body.session.absoluteExpiresAt).toBeDefined();
      expect(body.staff).toBeUndefined();

      // Ensure no raw JWT strings leaked in JSON response body
      expect(JSON.stringify(body)).not.toContain('eyJ');

      // Verify auth_sessions record exists in database
      const session = authSessions.get(body.session.id);
      expect(session).toBeDefined();
      expect(session?.user_id).toBe(customerUser.id);
      expect(session?.audience).toBe('customer');
      expect(session?.refresh_token_hash).toBeDefined();
      expect(session?.revoked_at).toBeNull();
    });

    it('returns generic 401 INVALID_CREDENTIALS when password is wrong', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: customerUser.email,
          password: 'IncorrectPassword123!',
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('INVALID_CREDENTIALS');
      expect(body.error.message).toBe('Invalid credentials');
    });

    it('returns generic 401 INVALID_CREDENTIALS when user does not exist', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: 'nonexistent_user@example.com',
          password: 'SomePassword123!',
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('returns generic 401 INVALID_CREDENTIALS when user is pending_registration', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: pendingUser.email,
          password: pendingUser.password,
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('returns generic 401 INVALID_CREDENTIALS when user is disabled', async () => {
      const csrfToken = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: disabledUser.email,
          password: disabledUser.password,
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('POST /api/v1/auth/staff/login', () => {
    it('successfully authenticates staff and returns role and permissions', async () => {
      const csrfToken = await getCsrfToken('staff');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: staffUser.email,
          password: staffUser.password,
        },
      });

      expect(res.statusCode).toBe(200);

      const body = JSON.parse(res.payload);
      expect(body.user.id).toBe(staffUser.id);
      expect(body.audience).toBe('staff');
      expect(body.staff).toBeDefined();
      expect(body.staff.id).toBe(staffUser.staffId);
      expect(body.staff.role).toBe('admin');
      expect(Array.isArray(body.staff.permissions)).toBe(true);

      const setCookieHeaders = res.headers['set-cookie'];
      const rawCookieString = (
        Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders]
      ).join('; ');
      expect(rawCookieString).toContain('cm_staff_access');
      expect(rawCookieString).toContain('cm_staff_refresh');
    });

    it('rejects staff login when user has no staff profile', async () => {
      const csrfToken = await getCsrfToken('staff');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: customerUser.email,
          password: customerUser.password,
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('GET /api/v1/auth/customer/me', () => {
    let customerCookieHeader: string;
    let customerSessionId: string;

    beforeAll(async () => {
      const csrfToken = await getCsrfToken('customer');
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: customerUser.email,
          password: customerUser.password,
        },
      });

      const rawCookies = loginRes.headers['set-cookie'];
      const cookiesList = Array.isArray(rawCookies) ? rawCookies : [rawCookies];
      customerCookieHeader = cookiesList
        .map((c) => c?.split(';')[0])
        .join('; ');

      const body = JSON.parse(loginRes.payload);
      customerSessionId = body.session.id;
    });

    it('returns 200 with current customer AuthContext when valid access cookie provided', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/customer/me',
        headers: {
          cookie: customerCookieHeader,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.user.id).toBe(customerUser.id);
      expect(body.audience).toBe('customer');
      expect(body.session.id).toBe(customerSessionId);
    });

    it('rejects request with 401 AUTH_REQUIRED when cookie is missing', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/customer/me',
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects request with 401 SESSION_REVOKED when session was revoked in database', async () => {
      const pair = tokenService.issueTokenPair({
        userId: customerUser.id,
        audience: 'customer',
        authRevision: 1,
      });

      authSessions.set(pair.sessionId, {
        id: pair.sessionId,
        user_id: customerUser.id,
        refresh_token_hash: 'dummyhash',
        audience: 'customer',
        auth_revision: 1,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revoked_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/customer/me',
        headers: {
          cookie: `cm_customer_access=${pair.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('SESSION_REVOKED');
    });

    it('immediately rejects request with 401 AUTH_REQUIRED when user auth_revision is incremented', async () => {
      const pair = tokenService.issueTokenPair({
        userId: customerUser.id,
        audience: 'customer',
        authRevision: 1,
      });

      authSessions.set(pair.sessionId, {
        id: pair.sessionId,
        user_id: customerUser.id,
        refresh_token_hash: 'dummyhash2',
        audience: 'customer',
        auth_revision: 1,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revoked_at: null,
        last_seen_at: new Date().toISOString(),
      });

      // Increment auth_revision on user
      const user = users.get(customerUser.id)!;
      user.auth_revision = 2;

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/customer/me',
        headers: {
          cookie: `cm_customer_access=${pair.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('AUTH_REQUIRED');

      // Reset
      user.auth_revision = 1;
    });

    it('rejects customer route when staff cookie is presented (audience isolation)', async () => {
      const staffTokenPair = tokenService.issueTokenPair({
        userId: staffUser.id,
        audience: 'staff',
        authRevision: 1,
        staffId: staffUser.staffId,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/customer/me',
        headers: {
          cookie: `cm_staff_access=${staffTokenPair.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(401);
    });
  });

  describe('GET /api/v1/auth/staff/me', () => {
    let staffCookieHeader: string;

    beforeAll(async () => {
      const csrfToken = await getCsrfToken('staff');
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/staff/login',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
        },
        payload: {
          identifier: staffUser.email,
          password: staffUser.password,
        },
      });

      const rawCookies = loginRes.headers['set-cookie'];
      const cookiesList = Array.isArray(rawCookies) ? rawCookies : [rawCookies];
      staffCookieHeader = cookiesList.map((c) => c?.split(';')[0]).join('; ');
    });

    it('returns 200 with staff AuthContext and live permissions', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        headers: {
          cookie: staffCookieHeader,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.user.id).toBe(staffUser.id);
      expect(body.audience).toBe('staff');
      expect(body.staff.id).toBe(staffUser.staffId);
      expect(body.staff.role).toBe('admin');
      expect(Array.isArray(body.staff.permissions)).toBe(true);
    });

    it('rejects staff route when customer cookie is presented', async () => {
      const custTokenPair = tokenService.issueTokenPair({
        userId: customerUser.id,
        audience: 'customer',
        authRevision: 1,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        headers: {
          cookie: `cm_customer_access=${custTokenPair.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(401);
    });

    it('rejects staff route when staff profile is disabled', async () => {
      const sp = staffProfiles.get(staffUser.staffId)!;
      sp.status = 'disabled';

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/staff/me',
        headers: {
          cookie: staffCookieHeader,
        },
      });

      expect(res.statusCode).toBe(401);

      // Re-enable
      sp.status = 'active';
    });
  });
});
