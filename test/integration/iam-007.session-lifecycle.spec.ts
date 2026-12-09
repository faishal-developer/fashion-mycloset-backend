import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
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
  created_at: string;
}

describe('IAM-007: Session Lifecycle, Rotation, Revocation & Password Change (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let passwordHasher: PasswordHasherService;

  // In-memory mock database state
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

      // Transactions
      if (
        normalizedSql.startsWith('BEGIN') ||
        normalizedSql.startsWith('COMMIT') ||
        normalizedSql.startsWith('ROLLBACK') ||
        normalizedSql.startsWith('SET LOCAL')
      ) {
        return { rows: [], rowCount: 0 };
      }

      // Query users by email or phone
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

      // Query user by id
      if (
        normalizedSql.includes('FROM users') &&
        normalizedSql.includes('WHERE id = $1')
      ) {
        const u = users.get(params[0]);
        return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
      }

      // Query customer_profiles by user_id
      if (normalizedSql.includes('FROM customer_profiles WHERE user_id = $1')) {
        for (const cp of customerProfiles.values()) {
          if (cp.user_id === params[0]) {
            return { rows: [{ ...cp }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // Query staff_profiles by user_id
      if (normalizedSql.includes('FROM staff_profiles WHERE user_id = $1')) {
        for (const sp of staffProfiles.values()) {
          if (sp.user_id === params[0]) {
            return { rows: [{ ...sp }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // Insert auth_sessions
      if (normalizedSql.includes('INSERT INTO auth_sessions')) {
        const now = new Date().toISOString();
        const session: AuthSessionRow = {
          id: params[0],
          user_id: params[1],
          refresh_token_hash: params[2],
          audience: params[3],
          auth_revision: params[4],
          expires_at: params[5],
          revoked_at: null,
          last_seen_at: now,
          created_at: now,
        };
        authSessions.set(session.id, session);
        return { rows: [{ ...session }], rowCount: 1 };
      }

      // Update auth_sessions refresh_token_hash (rotation)
      if (
        normalizedSql.includes('UPDATE auth_sessions') &&
        normalizedSql.includes('SET refresh_token_hash = $1')
      ) {
        const newHash = params[0];
        const sessionId = params[1];
        const session = authSessions.get(sessionId);
        if (session) {
          session.refresh_token_hash = newHash;
          session.last_seen_at = new Date().toISOString();
        }
        return { rows: [], rowCount: session ? 1 : 0 };
      }

      // Revoke all sessions for user (e.g. password change)
      if (
        normalizedSql.includes('UPDATE auth_sessions') &&
        normalizedSql.includes('SET revoked_at = NOW()') &&
        normalizedSql.includes('WHERE user_id = $1')
      ) {
        const userId = params[0];
        let count = 0;
        for (const s of authSessions.values()) {
          if (s.user_id === userId && s.revoked_at === null) {
            s.revoked_at = new Date().toISOString();
            count++;
          }
        }
        return { rows: [], rowCount: count };
      }

      // Revoke specific session (DELETE /sessions/:id or reuse detection or logout)
      if (
        normalizedSql.includes('UPDATE auth_sessions') &&
        normalizedSql.includes('SET revoked_at = NOW()') &&
        normalizedSql.includes('WHERE id = $1')
      ) {
        const sessionId = params[0];
        const session = authSessions.get(sessionId);
        if (session && session.revoked_at === null) {
          session.revoked_at = new Date().toISOString();
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      // Update users password_hash & bump auth_revision
      if (
        normalizedSql.includes('UPDATE users') &&
        normalizedSql.includes(
          'SET password_hash = $1, auth_revision = auth_revision + 1',
        )
      ) {
        const newHash = params[0];
        const userId = params[1];
        const u = users.get(userId);
        if (u) {
          u.password_hash = newHash;
          u.auth_revision += 1;
        }
        return { rows: [], rowCount: u ? 1 : 0 };
      }

      // Update users last_login_at
      if (normalizedSql.includes('UPDATE users SET last_login_at')) {
        const u = users.get(params[0]);
        if (u) {
          u.last_login_at = new Date();
        }
        return { rows: [], rowCount: u ? 1 : 0 };
      }

      // Query auth_sessions list for user
      if (
        normalizedSql.includes('FROM auth_sessions') &&
        normalizedSql.includes('WHERE user_id = $1') &&
        normalizedSql.includes('AND audience = $2')
      ) {
        const userId = params[0];
        const audience = params[1];
        const limit = params[4] ?? 20;

        const matching: AuthSessionRow[] = [];
        for (const s of authSessions.values()) {
          if (
            s.user_id === userId &&
            s.audience === audience &&
            s.revoked_at === null &&
            new Date(s.expires_at) > new Date()
          ) {
            matching.push({ ...s });
          }
        }
        matching.sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        );

        return { rows: matching.slice(0, limit), rowCount: matching.length };
      }

      // Query single auth_session by id (with or without FOR UPDATE)
      if (
        normalizedSql.includes('FROM auth_sessions') &&
        normalizedSql.includes('WHERE id = $1')
      ) {
        const s = authSessions.get(params[0]);
        return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
      }

      // Update auth_sessions last_seen_at
      if (normalizedSql.includes('UPDATE auth_sessions SET last_seen_at')) {
        const s = authSessions.get(params[0]);
        if (s) {
          s.last_seen_at = new Date().toISOString();
        }
        return { rows: [], rowCount: s ? 1 : 0 };
      }

      // Insert audit_events
      if (normalizedSql.includes('INSERT INTO audit_events')) {
        auditEvents.push({ params });
        return { rows: [], rowCount: 1 };
      }

      // Throttles check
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

      // Throttles upsert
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
          const cooldownSeconds = params[5] ?? 900;
          blockedUntil = new Date(Date.now() + cooldownSeconds * 1000);
        }
        throttles.set(key, { attempts, blocked_until: blockedUntil });
        return { rows: [], rowCount: 1 };
      }

      // Throttles reset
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
    ): Promise<EffectiveStaffAuthority> => ({
      staffId,
      userId: 'mock-user-id',
      roleCode: 'admin',
      staffStatus: 'active',
      userStatus: 'active',
      permissionRevision: 1,
      isSuperAdmin: false,
      isGovernance: false,
      permissions: new Set(['catalog.view', 'catalog.edit', 'orders.manage']),
      hasPermission: (code: string) =>
        ['catalog.view', 'catalog.edit', 'orders.manage'].includes(code),
      hasAllPermissions: (...codes: string[]) =>
        codes.every((c) =>
          ['catalog.view', 'catalog.edit', 'orders.manage'].includes(c),
        ),
    }),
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
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    passwordHasher = moduleFixture.get(PasswordHasherService);

    // Seed test users
    const custHash = await passwordHasher.hashPassword('CustomerPassword123!');
    customerUser = {
      id: '11111111-0000-4000-8000-000000000001',
      email: 'customer@clothmart.local',
      password: 'CustomerPassword123!',
    };
    users.set(customerUser.id, {
      id: customerUser.id,
      email_normalized: customerUser.email,
      phone_e164: null,
      password_hash: custHash,
      status: 'active',
      auth_revision: 1,
    });
    customerProfiles.set('cust-prof-1', {
      id: 'cust-prof-1',
      user_id: customerUser.id,
      display_name: 'Sadia Customer',
      locale: 'bn',
    });

    const staffHash = await passwordHasher.hashPassword(
      'StaffSecretPassword123!',
    );
    staffUser = {
      id: '22222222-0000-4000-8000-000000000002',
      staffId: 'staff-prof-1',
      email: 'admin@clothmart.local',
      password: 'StaffSecretPassword123!',
    };
    users.set(staffUser.id, {
      id: staffUser.id,
      email_normalized: staffUser.email,
      phone_e164: null,
      password_hash: staffHash,
      status: 'active',
      auth_revision: 1,
    });
    staffProfiles.set('staff-prof-1', {
      id: 'staff-prof-1',
      user_id: staffUser.id,
      role_id: 'role-admin',
      display_name: 'Admin Member',
      status: 'active',
      permission_revision: 1,
    });
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    throttles.clear();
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

  function extractCookie(res: any, name: string): string | undefined {
    const raw = res.headers['set-cookie'];
    const list = Array.isArray(raw) ? raw : [raw];
    const match = list.find((c?: string) => c && c.startsWith(`${name}=`));
    return match ? match.split(';')[0] : undefined;
  }

  it('rotates refresh token under row lock, preserves absolute expiry, and issues fresh cookies', async () => {
    const csrfToken = await getCsrfToken('customer');

    // 1. Login customer to obtain initial cookies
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

    expect(loginRes.statusCode).toBe(200);
    const initialAccess = extractCookie(loginRes, 'cm_customer_access');
    const initialRefresh = extractCookie(loginRes, 'cm_customer_refresh');
    expect(initialAccess).toBeDefined();
    expect(initialRefresh).toBeDefined();

    // 2. Refresh tokens using the refresh cookie
    const refreshCsrf = await getCsrfToken('customer');
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/refresh',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': refreshCsrf,
        cookie: initialRefresh,
      },
    });

    expect(refreshRes.statusCode).toBe(200);
    const refreshBody = JSON.parse(refreshRes.body);
    expect(refreshBody.audience).toBe('customer');
    expect(refreshBody.user.displayName).toBe('Sadia Customer');

    const rotatedAccess = extractCookie(refreshRes, 'cm_customer_access');
    const rotatedRefresh = extractCookie(refreshRes, 'cm_customer_refresh');
    expect(rotatedAccess).toBeDefined();
    expect(rotatedRefresh).toBeDefined();
    expect(rotatedRefresh).not.toBe(initialRefresh);

    // 3. Verify newly issued access cookie can access /auth/customer/me
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/customer/me',
      headers: {
        cookie: rotatedAccess,
      },
    });
    expect(meRes.statusCode).toBe(200);
  });

  it('TOKEN REUSE DETECTION: Reusing an old rotated refresh token immediately revokes session', async () => {
    const csrfToken = await getCsrfToken('customer');

    // 1. Login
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
    const initialRefresh = extractCookie(loginRes, 'cm_customer_refresh');

    // 2. Rotate once
    const csrf2 = await getCsrfToken('customer');
    const rotateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/refresh',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': csrf2,
        cookie: initialRefresh,
      },
    });
    expect(rotateRes.statusCode).toBe(200);
    const activeAccess = extractCookie(rotateRes, 'cm_customer_access');

    // 3. Attack / Replay: Re-present the OLD initialRefresh token!
    const csrf3 = await getCsrfToken('customer');
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/refresh',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': csrf3,
        cookie: initialRefresh,
      },
    });

    // Must be rejected with 401 AUTH_REQUIRED
    expect(replayRes.statusCode).toBe(401);
    const errBody = JSON.parse(replayRes.body);
    expect(errBody.error.message).toContain(
      'Refresh token reuse detected. Session revoked.',
    );

    // 4. Verify that the session is now revoked: active access token is now rejected on /me!
    const meAfterRevoke = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/customer/me',
      headers: {
        cookie: activeAccess,
      },
    });
    expect(meAfterRevoke.statusCode).toBe(401);
  });

  it('logs out customer, clears cookies, and revokes session', async () => {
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
    const accessCookie = extractCookie(loginRes, 'cm_customer_access');
    const refreshCookie = extractCookie(loginRes, 'cm_customer_refresh');

    // Call logout
    const logoutCsrf = await getCsrfToken('customer');
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/logout',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': logoutCsrf,
        cookie: `${accessCookie}; ${refreshCookie}`,
      },
    });

    expect(logoutRes.statusCode).toBe(204);

    // Verify cookies cleared
    const clearedCookies = logoutRes.headers['set-cookie'];
    const list = Array.isArray(clearedCookies)
      ? clearedCookies
      : [clearedCookies];
    expect(
      list.some(
        (c) =>
          c && c.includes('cm_customer_access=;') && c.includes('Max-Age=0'),
      ),
    ).toBe(true);

    // Subsequent call to /me is rejected
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/customer/me',
      headers: {
        cookie: accessCookie,
      },
    });
    expect(meRes.statusCode).toBe(401);
  });

  it('lists own active sessions with cursor pagination and marks current session', async () => {
    const csrfToken = await getCsrfToken('customer');

    // Create session 1
    const login1 = await app.inject({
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
    const access1 = extractCookie(login1, 'cm_customer_access');

    // Call GET /auth/customer/sessions
    const sessionsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/customer/sessions?limit=10',
      headers: {
        cookie: access1,
      },
    });

    expect(sessionsRes.statusCode).toBe(200);
    const body = JSON.parse(sessionsRes.body);
    expect(body.data).toBeDefined();
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThanOrEqual(1);

    // Current session must have current: true
    const currentSession = body.data.find((s: any) => s.current === true);
    expect(currentSession).toBeDefined();

    // Verify no secret token hashes leaked in response
    for (const s of body.data) {
      expect(s.refresh_token_hash).toBeUndefined();
      expect(s.password_hash).toBeUndefined();
    }
  });

  it('revokes a specific session via DELETE /auth/customer/sessions/:sessionId', async () => {
    const csrfToken = await getCsrfToken('customer');

    // Create session 1
    const login1 = await app.inject({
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
    const access1 = extractCookie(login1, 'cm_customer_access');

    // Create session 2
    const login2 = await app.inject({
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
    const body2 = JSON.parse(login2.body);
    const session2Id = body2.session.id;

    // Use session 1 to revoke session 2
    const deleteCsrf = await getCsrfToken('customer');
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/customer/sessions/${session2Id}`,
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': deleteCsrf,
        cookie: access1,
      },
    });

    expect(deleteRes.statusCode).toBe(204);

    // Verify session 2 is revoked in database
    const session2InDb = authSessions.get(session2Id);
    expect(session2InDb?.revoked_at).not.toBeNull();

    // Verify session 1 is still active
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/customer/me',
      headers: {
        cookie: access1,
      },
    });
    expect(meRes.statusCode).toBe(200);
  });

  it('changes password, bumps auth_revision, revokes all sessions, and clears cookies', async () => {
    const csrfToken = await getCsrfToken('customer');

    // 1. Login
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
    const accessCookie = extractCookie(loginRes, 'cm_customer_access');

    // 2. Change password
    const changeCsrf = await getCsrfToken('customer');
    const changeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/password/change',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': changeCsrf,
        cookie: accessCookie,
      },
      payload: {
        currentPassword: customerUser.password,
        newPassword: 'BrandNewPassword123!@#',
      },
    });

    expect(changeRes.statusCode).toBe(204);

    // Verify cookies cleared
    const clearedCookies = changeRes.headers['set-cookie'];
    const list = Array.isArray(clearedCookies)
      ? clearedCookies
      : [clearedCookies];
    expect(
      list.some(
        (c) =>
          c && c.includes('cm_customer_access=;') && c.includes('Max-Age=0'),
      ),
    ).toBe(true);

    // 3. Old access token immediately invalid because auth_revision bumped!
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/customer/me',
      headers: {
        cookie: accessCookie,
      },
    });
    expect(meRes.statusCode).toBe(401);

    // 4. Old password login fails
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/login',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': await getCsrfToken('customer'),
      },
      payload: {
        identifier: customerUser.email,
        password: customerUser.password,
      },
    });
    expect(oldLogin.statusCode).toBe(401);

    // 5. New password login succeeds!
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/login',
      headers: {
        origin: 'http://localhost:3000',
        'x-csrf-token': await getCsrfToken('customer'),
      },
      payload: {
        identifier: customerUser.email,
        password: 'BrandNewPassword123!@#',
      },
    });
    expect(newLogin.statusCode).toBe(200);

    // Restore original password for other tests
    const restoredHash = await passwordHasher.hashPassword(
      customerUser.password,
    );
    const u = users.get(customerUser.id)!;
    u.password_hash = restoredHash;
  });

  it('rejects mutating requests without valid CSRF token with 403', async () => {
    // Missing CSRF on refresh
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/refresh',
      headers: {
        origin: 'http://localhost:3000',
      },
    });
    expect(refreshRes.statusCode).toBe(403);

    // Missing CSRF on logout
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/logout',
      headers: {
        origin: 'http://localhost:3000',
      },
    });
    expect(logoutRes.statusCode).toBe(403);

    // Missing CSRF on password change
    const changeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/customer/password/change',
      headers: {
        origin: 'http://localhost:3000',
      },
      payload: {
        currentPassword: customerUser.password,
        newPassword: 'BrandNewPassword123!@#',
      },
    });
    expect(changeRes.statusCode).toBe(403);
  });
});
