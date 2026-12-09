import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { CURRENT_TERMS_VERSION } from '../../src/modules/identity/registration/registration.types.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string;
  email_verified_at: string | null;
  phone_verified_at: string | null;
  status: 'pending_registration' | 'active' | 'disabled' | 'anonymized';
  auth_revision: number;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CustomerProfileRow {
  id: string;
  user_id: string;
  display_name: string;
  locale: string;
  preferences: any;
  created_at: string;
  updated_at: string;
}

interface VerificationChallengeRow {
  id: string;
  user_id: string | null;
  purpose: string;
  target_hash: string;
  token_hash: string;
  attempt_count: number;
  max_attempts: number;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
  generation: number;
  last_sent_at: string | null;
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

interface NotificationRow {
  id: string;
  customer_id: string | null;
  channel: string;
  purpose: string;
  destination_ciphertext: Buffer;
  deduplication_key: string;
  template_key: string;
  template_data: string;
  status: string;
  updated_at: string;
  created_at: string;
}

describe('IAM-005: Customer Registration & Atomic Activation Integration Tests', () => {
  let app: NestFastifyApplication;
  let passwordHasher: PasswordHasherService;
  let otpCryptoService: OtpCryptoService;

  // In-memory test store
  const users = new Map<string, UserRow>();
  const customerProfiles = new Map<string, CustomerProfileRow>();
  const challenges = new Map<string, VerificationChallengeRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const notifications = new Map<string, NotificationRow>();
  const outboxEvents: any[] = [];
  const consentEvents: any[] = [];
  const auditEvents: any[] = [];
  const throttles = new Map<
    string,
    { attempts: number; blocked_until: Date | null }
  >();

  // Tracks plain generated code for test assertions
  const generatedCodes = new Map<string, string>();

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

      // Transaction statements
      if (
        normalizedSql.startsWith('BEGIN') ||
        normalizedSql.startsWith('COMMIT') ||
        normalizedSql.startsWith('ROLLBACK') ||
        normalizedSql.startsWith('SET LOCAL')
      ) {
        return { rows: [], rowCount: 0 };
      }

      // 1. Query users by email or phone
      if (
        normalizedSql.includes('FROM users') &&
        (normalizedSql.includes('email_normalized = $1') ||
          normalizedSql.includes(
            '($1::text IS NOT NULL AND email_normalized = $1)',
          ))
      ) {
        const val = params[0];
        for (const u of users.values()) {
          if (u.email_normalized === val || u.phone_e164 === val) {
            return { rows: [{ ...u }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // 2. Query user by id
      if (normalizedSql.includes('FROM users WHERE id = $1')) {
        const u = users.get(params[0]);
        return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
      }

      // 3. Insert users
      if (normalizedSql.includes('INSERT INTO users')) {
        const id = params[0];
        const email = params[1] || null;
        const phone = params[2] || null;
        const passwordHash = params[3];
        const userRow: UserRow = {
          id,
          email_normalized: email,
          phone_e164: phone,
          password_hash: passwordHash,
          email_verified_at: null,
          phone_verified_at: null,
          status: 'pending_registration',
          auth_revision: 1,
          last_login_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        users.set(id, userRow);
        return { rows: [{ ...userRow }], rowCount: 1 };
      }

      // 4. Update users (activate or update password)
      if (normalizedSql.includes('UPDATE users')) {
        if (normalizedSql.includes("SET status = 'active'")) {
          const u = users.get(params[0]);
          if (u) {
            u.status = 'active';
            if (u.email_normalized)
              u.email_verified_at = new Date().toISOString();
            if (u.phone_e164) u.phone_verified_at = new Date().toISOString();
            u.updated_at = new Date().toISOString();
          }
          return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
        }
        if (normalizedSql.includes('SET password_hash = $1')) {
          const u = users.get(params[1]);
          if (u) {
            u.password_hash = params[0];
            u.updated_at = new Date().toISOString();
          }
          return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
        }
        if (normalizedSql.includes('SET last_login_at')) {
          const u = users.get(params[0]);
          if (u) {
            u.last_login_at = new Date().toISOString();
          }
          return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
        }
      }

      // 5. Query customer_profiles
      if (normalizedSql.includes('FROM customer_profiles WHERE user_id = $1')) {
        for (const cp of customerProfiles.values()) {
          if (cp.user_id === params[0]) {
            return { rows: [{ ...cp }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // 6. Insert / upsert customer_profiles
      if (normalizedSql.includes('INSERT INTO customer_profiles')) {
        const user_id = params[0];
        const display_name = params[1];
        const locale = params[2] || 'en';
        let profile = customerProfiles.get(user_id);
        if (!profile) {
          profile = {
            id: randomUUID(),
            user_id,
            display_name,
            locale,
            preferences: {},
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          customerProfiles.set(user_id, profile);
        } else {
          profile.display_name = display_name;
          profile.locale = locale;
          profile.updated_at = new Date().toISOString();
        }
        return { rows: [{ ...profile }], rowCount: 1 };
      }

      // 7. Query active challenge by target_hash (for cooldown / pending check)
      if (
        normalizedSql.includes('FROM verification_challenges') &&
        normalizedSql.includes('target_hash = $1') &&
        normalizedSql.includes("purpose = 'registration'") &&
        normalizedSql.includes('consumed_at IS NULL')
      ) {
        const targetHash = params[0];
        const active: VerificationChallengeRow[] = [];
        for (const ch of challenges.values()) {
          if (
            ch.target_hash === targetHash &&
            ch.purpose === 'registration' &&
            !ch.consumed_at &&
            new Date(ch.expires_at) > new Date()
          ) {
            active.push(ch);
          }
        }
        active.sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
        );
        return {
          rows: active.slice(0, 1),
          rowCount: active.length > 0 ? 1 : 0,
        };
      }

      // 8. Query challenge by id
      if (
        normalizedSql.includes('FROM verification_challenges WHERE id = $1')
      ) {
        const ch = challenges.get(params[0]);
        return { rows: ch ? [{ ...ch }] : [], rowCount: ch ? 1 : 0 };
      }

      // 9. Insert verification_challenges
      if (normalizedSql.includes('INSERT INTO verification_challenges')) {
        const chRow: VerificationChallengeRow = {
          id: params[0],
          user_id: params[1],
          purpose: params[2],
          target_hash: params[3],
          token_hash: params[4],
          attempt_count: 0,
          max_attempts: 5,
          expires_at: params[5],
          consumed_at: null,
          created_at: new Date().toISOString(),
          generation: 1,
          last_sent_at: new Date().toISOString(),
        };
        challenges.set(chRow.id, chRow);
        return { rows: [{ ...chRow }], rowCount: 1 };
      }

      // 10. Update verification_challenges (resend or verify attempt/consume)
      if (normalizedSql.includes('UPDATE verification_challenges')) {
        if (normalizedSql.includes('SET generation = $1')) {
          const ch = challenges.get(params[3]);
          if (ch) {
            ch.generation = params[0];
            ch.token_hash = params[1];
            ch.attempt_count = 0;
            ch.expires_at = params[2];
            ch.last_sent_at = new Date().toISOString();
          }
          return { rows: ch ? [{ ...ch }] : [], rowCount: ch ? 1 : 0 };
        }
        if (normalizedSql.includes('SET consumed_at = NOW()')) {
          const ch = challenges.get(params[1]);
          if (ch) {
            ch.consumed_at = new Date().toISOString();
            ch.attempt_count = params[0];
          }
          return { rows: ch ? [{ ...ch }] : [], rowCount: ch ? 1 : 0 };
        }
        if (normalizedSql.includes('SET attempt_count = $1')) {
          const ch = challenges.get(params[1]);
          if (ch) {
            ch.attempt_count = params[0];
          }
          return { rows: ch ? [{ ...ch }] : [], rowCount: ch ? 1 : 0 };
        }
      }

      // 11. Insert notifications
      if (normalizedSql.includes('INSERT INTO notifications')) {
        const notif: NotificationRow = {
          id: randomUUID(),
          customer_id: null,
          channel: params[0],
          purpose: 'transactional',
          destination_ciphertext: params[1],
          deduplication_key: params[2],
          template_key: params[3],
          template_data: params[4],
          status: 'queued',
          updated_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        };
        notifications.set(notif.deduplication_key, notif);
        return { rows: [{ ...notif }], rowCount: 1 };
      }

      // 12. Query notifications by deduplication_key like
      if (
        normalizedSql.includes(
          'FROM notifications WHERE deduplication_key LIKE $1',
        )
      ) {
        const prefix = params[0].replace('%', '');
        for (const notif of notifications.values()) {
          if (notif.deduplication_key.startsWith(prefix)) {
            return { rows: [{ ...notif }], rowCount: 1 };
          }
        }
        return { rows: [], rowCount: 0 };
      }

      // 13. Insert consent_events
      if (normalizedSql.includes('INSERT INTO consent_events')) {
        const event = {
          id: randomUUID(),
          user_id: params[0],
          purpose: 'terms_and_conditions',
          decision: 'grant',
          policy_version: params[1],
          occurred_at: new Date().toISOString(),
        };
        consentEvents.push(event);
        return { rows: [{ ...event }], rowCount: 1 };
      }

      // 14. Insert audit_events
      if (normalizedSql.includes('INSERT INTO audit_events')) {
        const audit = {
          id: randomUUID(),
          action: 'auth.registration_completed',
          actor_id: params[0],
          subject_id: params[0],
          metadata: params[1],
        };
        auditEvents.push(audit);
        return { rows: [{ ...audit }], rowCount: 1 };
      }

      // 15. Insert outbox_events
      if (normalizedSql.includes('INSERT INTO outbox_events')) {
        outboxEvents.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }

      // 16. Insert auth_sessions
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

      // 17. Query auth_sessions by id
      if (normalizedSql.includes('FROM auth_sessions WHERE id = $1')) {
        const s = authSessions.get(params[0]);
        return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
      }

      // 18. Update auth_sessions last_seen_at
      if (normalizedSql.includes('UPDATE auth_sessions SET last_seen_at')) {
        const s = authSessions.get(params[0]);
        if (s) s.last_seen_at = new Date().toISOString();
        return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
      }

      // 19. Security throttles table
      if (
        normalizedSql.includes(
          'FROM security_throttles WHERE scope = $1 AND subject_hash = $2',
        )
      ) {
        const key = `${params[0]}:${params[1]}`;
        const record = throttles.get(key);
        if (record) {
          return {
            rows: [
              {
                attempts: record.attempts,
                blocked_until: record.blocked_until
                  ? record.blocked_until.toISOString()
                  : null,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalizedSql.includes('INSERT INTO security_throttles')) {
        const key = `${params[0]}:${params[1]}`;
        const existing = throttles.get(key) || {
          attempts: 0,
          blocked_until: null,
        };
        existing.attempts += 1;
        throttles.set(key, existing);
        return { rows: [{ ...existing }], rowCount: 1 };
      }

      if (
        normalizedSql.includes(
          'DELETE FROM security_throttles WHERE scope = $1 AND subject_hash = $2',
        )
      ) {
        const key = `${params[0]}:${params[1]}`;
        throttles.delete(key);
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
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

    passwordHasher = app.get(PasswordHasherService);
    otpCryptoService = app.get(OtpCryptoService);

    // Spy on otpCryptoService.generateNumericCode so test can know the valid code to submit
    vi.spyOn(otpCryptoService, 'generateNumericCode').mockImplementation(() => {
      const code = '654321';
      return code;
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    users.clear();
    customerProfiles.clear();
    challenges.clear();
    authSessions.clear();
    notifications.clear();
    outboxEvents.length = 0;
    consentEvents.length = 0;
    auditEvents.length = 0;
    throttles.clear();
    generatedCodes.clear();
  });

  async function getCsrfToken(
    audience: 'customer' | 'staff' = 'customer',
  ): Promise<{
    token: string;
    cookies: string[];
  }> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: {
        host: 'localhost',
        origin: 'http://localhost:3000',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    const cookies = res.headers['set-cookie']
      ? Array.isArray(res.headers['set-cookie'])
        ? res.headers['set-cookie']
        : [res.headers['set-cookie']]
      : [];
    return { token: body.csrfToken, cookies };
  }

  describe('Registration Flow & Anti-Enumeration', () => {
    it('successfully starts registration for a new email customer and returns generic 202 challenge', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Alice Wonderland',
          password: 'StrongPassword123!',
          contact: {
            channel: 'email',
            value: 'alice@example.com',
          },
          locale: 'en',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.payload);
      expect(body.challengeId).toBeDefined();
      expect(body.expiresAt).toBeDefined();
      expect(body.resendAfterSeconds).toBe(60);
      expect(body.deliveryState).toBe('accepted');

      // Assert user was created with status = 'pending_registration'
      expect(users.size).toBe(1);
      const user = Array.from(users.values())[0];
      expect(user.email_normalized).toBe('alice@example.com');
      expect(user.status).toBe('pending_registration');
      expect(user.email_verified_at).toBeNull();

      // Assert challenge was created with generation 1
      expect(challenges.size).toBe(1);
      const ch = challenges.get(body.challengeId);
      expect(ch).toBeDefined();
      expect(ch?.generation).toBe(1);
      expect(ch?.attempt_count).toBe(0);
      expect(ch?.max_attempts).toBe(5);

      // Assert notification was created with deduplication key
      expect(notifications.size).toBe(1);
      const notif = notifications.get(`otp:${body.challengeId}:1`);
      expect(notif).toBeDefined();
      expect(notif?.template_key).toBe('customer_registration_otp');
    });

    it('enforces 60-second cooldown on challenge resend', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      // 1. Initial registration
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Bob Builder',
          password: 'StrongPassword123!',
          contact: {
            channel: 'sms',
            value: '+8801712345678',
          },
        },
      });
      expect(regRes.statusCode).toBe(202);
      const challengeId = JSON.parse(regRes.payload).challengeId;

      // 2. Immediate resend within 60s cooldown -> Expect 429
      const resendRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/resend`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {},
      });

      expect(resendRes.statusCode).toBe(429);
      const resendBody = JSON.parse(resendRes.payload);
      expect(resendBody.error.code).toBe('RATE_LIMITED');
      expect(resendBody.error.details[0].code).toBe('COOLDOWN_ACTIVE');
    });

    it('anti-enumeration: existing active account returns identical 202 without altering password or delivering OTP', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      // Seed an active existing user
      const existingId = randomUUID();
      const existingPassword = 'OriginalPassword123!';
      const existingHash = await passwordHasher.hashPassword(existingPassword);
      users.set(existingId, {
        id: existingId,
        email_normalized: 'active.customer@example.com',
        phone_e164: null,
        password_hash: existingHash,
        email_verified_at: new Date().toISOString(),
        phone_verified_at: null,
        status: 'active',
        auth_revision: 1,
        last_login_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Attacker Attempting Overwrite',
          password: 'AttackerPassword123!',
          contact: {
            channel: 'email',
            value: 'active.customer@example.com',
          },
        },
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.payload);
      expect(body.challengeId).toBeDefined();
      expect(body.deliveryState).toBe('accepted');
      expect(body.resendAfterSeconds).toBe(60);

      // Verify existing active user password hash was NOT overwritten
      const user = users.get(existingId);
      expect(user?.password_hash).toBe(existingHash);
      expect(user?.status).toBe('active');

      // Verify no challenge was inserted for this contact
      expect(challenges.size).toBe(0);
      expect(notifications.size).toBe(0);
    });
  });

  describe('Verification & Atomic Activation', () => {
    it('verifies valid code and terms, activates customer, and issues scoped HttpOnly cookies post-commit', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      // 1. Start registration
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Charlie Brown',
          password: 'StrongPassword123!',
          contact: {
            channel: 'email',
            value: 'charlie@example.com',
          },
        },
      });
      expect(regRes.statusCode).toBe(202);
      const challengeId = JSON.parse(regRes.payload).challengeId;

      // 2. Submit wrong code first -> Expect 422
      const wrongCodeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '000000',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
      });
      expect(wrongCodeRes.statusCode).toBe(422);
      expect(challenges.get(challengeId)?.attempt_count).toBe(1);

      // 3. Submit wrong terms version -> Expect 422 TERMS_VERSION_MISMATCH
      const wrongTermsRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '654321',
          acceptedTermsVersion: 'terms-outdated-2021',
        },
      });
      expect(wrongTermsRes.statusCode).toBe(422);
      expect(JSON.parse(wrongTermsRes.payload).error.details[0].code).toBe(
        'TERMS_VERSION_MISMATCH',
      );

      // 4. Submit correct code + valid terms -> Expect 201 AuthContext
      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '654321',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
      });

      expect(verifyRes.statusCode).toBe(201);
      const verifyBody = JSON.parse(verifyRes.payload);

      // Assert AuthContext response shape
      expect(verifyBody.user.displayName).toBe('Charlie Brown');
      expect(verifyBody.audience).toBe('customer');
      expect(verifyBody.session.id).toBeDefined();

      // Zero token strings in response body
      expect(verifyBody.accessToken).toBeUndefined();
      expect(verifyBody.refreshToken).toBeUndefined();
      expect(verifyBody.token).toBeUndefined();

      // Assert scoped HttpOnly browser cookies
      const setCookies = verifyRes.headers['set-cookie'];
      expect(setCookies).toBeDefined();
      const cookieStr = Array.isArray(setCookies)
        ? setCookies.join('; ')
        : String(setCookies);
      expect(cookieStr).toContain('cm_customer_access');
      expect(cookieStr).toContain('cm_customer_refresh');
      expect(cookieStr).toContain('HttpOnly');
      expect(cookieStr).toContain('SameSite=Lax');

      // Assert database state
      const user = Array.from(users.values())[0];
      expect(user.status).toBe('active');
      expect(user.email_verified_at).toBeDefined();
      expect(user.phone_verified_at).toBeNull();

      // Assert terms recorded in consent_events
      expect(consentEvents.length).toBe(1);
      expect(consentEvents[0].policy_version).toBe(CURRENT_TERMS_VERSION);

      // Assert audit log
      expect(auditEvents.length).toBe(1);
      expect(auditEvents[0].action).toBe('auth.registration_completed');

      // 5. Test post-activation access to /auth/customer/me
      const cookiesList = Array.isArray(setCookies) ? setCookies : [setCookies];
      const accessCookie = cookiesList
        .find((c?: string) => Boolean(c && c.includes('cm_customer_access')))
        ?.split(';')[0];

      const meRes = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/customer/me',
        headers: {
          cookie: accessCookie,
        },
      });

      expect(meRes.statusCode).toBe(200);
      const meBody = JSON.parse(meRes.payload);
      expect(meBody.user.id).toBe(user.id);
      expect(meBody.user.displayName).toBe('Charlie Brown');
      expect(meBody.audience).toBe('customer');

      // 6. Replay protection: Attempting to verify again throws 422 ALREADY_CONSUMED
      const replayRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '654321',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
      });
      expect(replayRes.statusCode).toBe(422);
      expect(JSON.parse(replayRes.payload).error.details[0].code).toBe(
        'ALREADY_CONSUMED',
      );
    });

    it('SMS registration activates and marks ONLY phone_verified_at', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Dina Shore',
          password: 'StrongPassword123!',
          contact: {
            channel: 'sms',
            value: '+8801812345678',
          },
        },
      });
      expect(regRes.statusCode).toBe(202);
      const challengeId = JSON.parse(regRes.payload).challengeId;

      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '654321',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
      });

      expect(verifyRes.statusCode).toBe(201);

      const user = Array.from(users.values())[0];
      expect(user.status).toBe('active');
      expect(user.phone_verified_at).toBeDefined();
      expect(user.email_verified_at).toBeNull();
    });

    it('exhausts challenge after 5 failed verification attempts', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Edward Nygma',
          password: 'StrongPassword123!',
          contact: { channel: 'email', value: 'edward@example.com' },
        },
      });
      const challengeId = JSON.parse(regRes.payload).challengeId;

      // Fail 5 times
      for (let i = 1; i <= 5; i++) {
        const failRes = await app.inject({
          method: 'POST',
          url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
            cookie: cookies.join('; '),
            origin: 'http://localhost:3000',
          },
          payload: {
            code: '000000',
            acceptedTermsVersion: CURRENT_TERMS_VERSION,
          },
        });
        expect(failRes.statusCode).toBe(422);
      }

      // 6th attempt with correct code fails due to MAX_ATTEMPTS_EXCEEDED
      const exhaustedRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '654321',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
      });
      expect(exhaustedRes.statusCode).toBe(422);
      expect(JSON.parse(exhaustedRes.payload).error.details[0].code).toBe(
        'MAX_ATTEMPTS_EXCEEDED',
      );
    });

    it('activated user can immediately log in via password login without OTP', async () => {
      const { token: csrfToken, cookies } = await getCsrfToken('customer');

      // 1. Register & verify
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/registrations',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Frank Castle',
          password: 'StrongPassword123!',
          contact: { channel: 'email', value: 'frank@example.com' },
        },
      });
      const challengeId = JSON.parse(regRes.payload).challengeId;

      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/customer/registrations/${challengeId}/verify`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          code: '654321',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
      });
      expect(verifyRes.statusCode).toBe(201);

      // 2. Perform normal password login via POST /auth/customer/login
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrfToken,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          identifier: 'frank@example.com',
          password: 'StrongPassword123!',
        },
      });

      expect(loginRes.statusCode).toBe(200);
      const loginBody = JSON.parse(loginRes.payload);
      expect(loginBody.user.displayName).toBe('Frank Castle');
      expect(loginBody.audience).toBe('customer');
      expect(loginBody.session.id).toBeDefined();
    });
  });
});
