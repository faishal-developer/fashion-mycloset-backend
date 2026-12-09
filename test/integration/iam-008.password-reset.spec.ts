import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string | null;
  status: 'pending_registration' | 'active' | 'disabled' | 'anonymized';
  auth_revision: number;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
  last_login_at: Date | null;
  updated_at: Date;
  created_at: Date;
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
  status: 'active' | 'disabled';
}

interface VerificationChallengeRow {
  id: string;
  user_id: string | null;
  purpose: string;
  target_hash: string;
  token_hash: string;
  attempt_count: number;
  max_attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
  generation: number;
  last_sent_at: Date | null;
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  refresh_token_hash: string;
  audience: string;
  auth_revision: number;
  expires_at: Date;
  revoked_at: Date | null;
  last_seen_at: Date | null;
  created_at: Date;
}

describe('IAM-008: Password Reset Integration Tests', () => {
  let app: NestFastifyApplication;
  let passwordHasher: PasswordHasherService;
  let otpCryptoService: OtpCryptoService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const customerProfiles = new Map<string, CustomerProfileRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const challenges = new Map<string, VerificationChallengeRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const auditEvents: any[] = [];
  const notifications: any[] = [];
  const throttles = new Map<
    string,
    { attempts: number; blocked_until: Date | null }
  >();

  // Generated numeric OTP store for testing verify
  const lastGeneratedCodes = new Map<string, string>();

  const handleQuery = async (sql: string, params: any[] = []) => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim();

    if (
      normalizedSql === 'BEGIN' ||
      normalizedSql === 'COMMIT' ||
      normalizedSql === 'ROLLBACK'
    ) {
      return { rows: [], rowCount: 0 };
    }

    // SELECT verification_challenges FOR UPDATE
    if (
      normalizedSql.includes('FROM verification_challenges') &&
      normalizedSql.includes('FOR UPDATE')
    ) {
      const id = params[0];
      const ch = challenges.get(id);
      if (!ch) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: ch.id,
            user_id: ch.user_id,
            purpose: ch.purpose,
            target_hash: ch.target_hash,
            token_hash: ch.token_hash,
            attempt_count: ch.attempt_count,
            max_attempts: ch.max_attempts,
            expires_at: ch.expires_at.toISOString(),
            consumed_at: ch.consumed_at ? ch.consumed_at.toISOString() : null,
            generation: ch.generation,
          },
        ],
        rowCount: 1,
      };
    }

    // SELECT users FOR UPDATE
    if (
      normalizedSql.includes('FROM users') &&
      normalizedSql.includes('FOR UPDATE')
    ) {
      const id = params[0];
      const u = users.get(id);
      if (!u) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: u.id,
            status: u.status,
            email_normalized: u.email_normalized,
            phone_e164: u.phone_e164,
            email_verified_at: u.email_verified_at
              ? u.email_verified_at.toISOString()
              : null,
            phone_verified_at: u.phone_verified_at
              ? u.phone_verified_at.toISOString()
              : null,
            auth_revision: u.auth_revision,
          },
        ],
        rowCount: 1,
      };
    }

    // SELECT users by normalized contact
    if (
      normalizedSql.includes(
        'FROM users WHERE (email_normalized = $1 OR phone_e164 = $1)',
      )
    ) {
      const target = params[0];
      const match = Array.from(users.values()).find(
        (u) => u.email_normalized === target || u.phone_e164 === target,
      );
      if (!match) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: match.id,
            status: match.status,
            email_normalized: match.email_normalized,
            phone_e164: match.phone_e164,
            email_verified_at: match.email_verified_at,
            phone_verified_at: match.phone_verified_at,
          },
        ],
        rowCount: 1,
      };
    }

    // SELECT verification_challenges by id
    if (normalizedSql.includes('FROM verification_challenges WHERE id = $1')) {
      const id = params[0];
      const ch = challenges.get(id);
      if (!ch) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: ch.id,
            user_id: ch.user_id,
            purpose: ch.purpose,
            target_hash: ch.target_hash,
            consumed_at: ch.consumed_at,
            last_sent_at: ch.last_sent_at,
            generation: ch.generation,
          },
        ],
        rowCount: 1,
      };
    }

    // SELECT notifications for resend
    if (
      normalizedSql.includes(
        'FROM notifications WHERE deduplication_key LIKE $1',
      )
    ) {
      return {
        rows: [
          {
            destination_ciphertext: otpCryptoService.encryptToBytea(
              'verified@clothmart.local',
            ),
            channel: 'email',
          },
        ],
        rowCount: 1,
      };
    }

    // INSERT verification_challenges
    if (normalizedSql.includes('INSERT INTO verification_challenges')) {
      if (normalizedSql.includes("NULL, 'password_reset'")) {
        const [id, targetHash, tokenHash, expiresAt] = params;
        challenges.set(id, {
          id,
          user_id: null,
          purpose: 'password_reset',
          target_hash: targetHash,
          token_hash: tokenHash,
          attempt_count: 0,
          max_attempts: 5,
          expires_at: new Date(expiresAt),
          consumed_at: null,
          created_at: new Date(),
          generation: 1,
          last_sent_at: new Date(),
        });
      } else {
        const [id, userId, purpose, targetHash, tokenHash, expiresAt] = params;
        challenges.set(id, {
          id,
          user_id: userId,
          purpose,
          target_hash: targetHash,
          token_hash: tokenHash,
          attempt_count: 0,
          max_attempts: 5,
          expires_at: new Date(expiresAt),
          consumed_at: null,
          created_at: new Date(),
          generation: 1,
          last_sent_at: new Date(),
        });
      }
      return { rows: [], rowCount: 1 };
    }

    // UPDATE verification_challenges for resend
    if (
      normalizedSql.includes(
        'UPDATE verification_challenges SET generation = $1',
      )
    ) {
      const [generation, tokenHash, expiresAt, id] = params;
      const ch = challenges.get(id);
      if (ch) {
        ch.generation = generation;
        ch.token_hash = tokenHash;
        ch.attempt_count = 0;
        ch.expires_at = new Date(expiresAt);
        ch.last_sent_at = new Date();
      }
      return { rows: [], rowCount: 1 };
    }

    // UPDATE verification_challenges attempt_count
    if (
      normalizedSql.includes(
        'UPDATE verification_challenges SET attempt_count = $1 WHERE id = $2',
      )
    ) {
      const [attempts, id] = params;
      const ch = challenges.get(id);
      if (ch) ch.attempt_count = attempts;
      return { rows: [], rowCount: 1 };
    }

    // UPDATE users password_hash & auth_revision
    if (
      normalizedSql.includes(
        'UPDATE users SET password_hash = $1, auth_revision = auth_revision + 1',
      )
    ) {
      const [hash, id] = params;
      const u = users.get(id);
      if (u) {
        u.password_hash = hash;
        u.auth_revision += 1;
        u.updated_at = new Date();
      }
      return { rows: [], rowCount: 1 };
    }

    // UPDATE verification_challenges consumed_at
    if (
      normalizedSql.includes(
        'UPDATE verification_challenges SET consumed_at = NOW()',
      )
    ) {
      if (params.length === 3) {
        const [userId, targetHash, currentId] = params;
        for (const ch of challenges.values()) {
          if (
            ch.id !== currentId &&
            ch.purpose === 'password_reset' &&
            !ch.consumed_at &&
            (ch.user_id === userId || ch.target_hash === targetHash)
          ) {
            ch.consumed_at = new Date();
          }
        }
      } else if (params.length === 1) {
        const id = params[0];
        const ch = challenges.get(id);
        if (ch) {
          ch.consumed_at = new Date();
          ch.attempt_count += 1;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // UPDATE auth_sessions revoked_at
    if (
      normalizedSql.includes(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1',
      )
    ) {
      const userId = params[0];
      for (const s of authSessions.values()) {
        if (s.user_id === userId && !s.revoked_at) {
          s.revoked_at = new Date();
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // INSERT notifications
    if (normalizedSql.includes('INSERT INTO notifications')) {
      notifications.push(params);
      return { rows: [], rowCount: 1 };
    }

    // INSERT audit_events
    if (normalizedSql.includes('INSERT INTO audit_events')) {
      auditEvents.push({ params, created_at: new Date() });
      return { rows: [], rowCount: 1 };
    }

    // Security throttles query
    if (normalizedSql.includes('FROM security_throttles')) {
      const key = `${params[0]}:${params[1]}`;
      const record = throttles.get(key);
      if (!record) return { rows: [], rowCount: 0 };
      return {
        rows: [
          { attempts: record.attempts, blocked_until: record.blocked_until },
        ],
        rowCount: 1,
      };
    }

    // Security throttles upsert
    if (normalizedSql.includes('INSERT INTO security_throttles')) {
      const key = `${params[0]}:${params[1]}`;
      const existing = throttles.get(key);
      const attempts = (existing?.attempts ?? 0) + 1;
      let blockedUntil: Date | null = null;
      if (attempts >= params[2]) {
        blockedUntil = new Date(Date.now() + params[3] * 1000);
      }
      throttles.set(key, { attempts, blocked_until: blockedUntil });
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDbClient = {
    query: handleQuery,
    release: () => {},
  };

  const mockDbService = {
    isConfigured: () => true,
    getClient: async () => mockDbClient,
    getPool: () => ({
      connect: async () => mockDbClient,
      query: (text: string, params?: any[]) => handleQuery(text, params),
    }),
    query: handleQuery,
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
    process.env.OTP_HMAC_KEY = 'test-otp-hmac-key-for-integration-tests!';
    process.env.OTP_ENCRYPTION_KEY = 'test-otp-encryption-key-32-bytes!';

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
    otpCryptoService = moduleFixture.get(OtpCryptoService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    users.clear();
    customerProfiles.clear();
    staffProfiles.clear();
    challenges.clear();
    authSessions.clear();
    auditEvents.length = 0;
    notifications.length = 0;
    throttles.clear();
    lastGeneratedCodes.clear();
  });

  async function getCsrfToken(
    audience: 'customer' | 'staff' = 'customer',
  ): Promise<{ token: string; cookies: string[] }> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin: 'http://localhost:3000' },
    });
    const body = JSON.parse(res.payload);
    const cookies = res.headers['set-cookie']
      ? Array.isArray(res.headers['set-cookie'])
        ? res.headers['set-cookie']
        : [res.headers['set-cookie']]
      : [];
    return { token: body.csrfToken, cookies };
  }

  describe('POST /api/v1/auth/password-reset-requests', () => {
    it('initiates challenge for active user with verified email and returns 202', async () => {
      const userId = randomUUID();
      const initialHash = await passwordHasher.hashPassword(
        'InitialPassword123!',
      );
      users.set(userId, {
        id: userId,
        email_normalized: 'verified@clothmart.local',
        phone_e164: null,
        password_hash: initialHash,
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset-requests',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          identifier: 'verified@clothmart.local',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.payload);
      expect(body.challengeId).toBeDefined();
      expect(body.expiresAt).toBeDefined();
      expect(body.resendAfterSeconds).toBe(60);
      expect(body.deliveryState).toBe('accepted');

      expect(challenges.size).toBe(1);
      const ch = challenges.get(body.challengeId);
      expect(ch).toBeDefined();
      expect(ch?.user_id).toBe(userId);
      expect(ch?.purpose).toBe('password_reset');
    });

    it('anti-enumeration: returns indistinguishable 202 without dispatch for unknown account', async () => {
      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset-requests',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          identifier: 'ghost@clothmart.local',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.payload);
      expect(body.challengeId).toBeDefined();
      expect(body.deliveryState).toBe('accepted');
      expect(body.resendAfterSeconds).toBe(60);

      // Challenge created as silent (user_id = null)
      expect(challenges.size).toBe(1);
      const ch = challenges.get(body.challengeId);
      expect(ch?.user_id).toBeNull();
    });

    it('anti-enumeration: returns indistinguishable 202 without dispatch for pending_registration account', async () => {
      const userId = randomUUID();
      users.set(userId, {
        id: userId,
        email_normalized: 'pending@clothmart.local',
        phone_e164: null,
        password_hash: 'hash',
        status: 'pending_registration',
        auth_revision: 1,
        email_verified_at: null,
        phone_verified_at: null,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset-requests',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          identifier: 'pending@clothmart.local',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.payload);
      expect(challenges.get(body.challengeId)?.user_id).toBeNull();
    });
  });

  describe('POST /api/v1/auth/password-reset-requests/:challengeId/resend', () => {
    it('enforces 60-second cooldown on resend (returns 429)', async () => {
      const challengeId = randomUUID();
      challenges.set(challengeId, {
        id: challengeId,
        user_id: randomUUID(),
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'hash',
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(), // Sent just now!
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/password-reset-requests/${challengeId}/resend`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(429);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('RATE_LIMITED');
    });

    it('successfully resends after 60 seconds and updates generation', async () => {
      const challengeId = randomUUID();
      challenges.set(challengeId, {
        id: challengeId,
        user_id: randomUUID(),
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'hash',
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(Date.now() - 65000), // 65 seconds ago
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/auth/password-reset-requests/${challengeId}/resend`,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.payload);
      expect(body.challengeId).toBe(challengeId);
      expect(body.deliveryState).toBe('accepted');

      const ch = challenges.get(challengeId);
      expect(ch?.generation).toBe(2);
    });
  });

  describe('POST /api/v1/auth/password-resets', () => {
    it('successfully resets password, returns 204 No Content without JWT or cookies', async () => {
      const userId = randomUUID();
      const initialPassword = 'InitialOldPassword123!';
      const initialHash = await passwordHasher.hashPassword(initialPassword);
      const email = 'user.reset@clothmart.local';

      users.set(userId, {
        id: userId,
        email_normalized: email,
        phone_e164: null,
        password_hash: initialHash,
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const challengeId = randomUUID();
      const validCode = '582914';
      const targetHash = otpCryptoService.computeTargetHash(email);
      const tokenHash = otpCryptoService.computeTokenHash(
        challengeId,
        'password_reset',
        1,
        validCode,
      );

      challenges.set(challengeId, {
        id: challengeId,
        user_id: userId,
        purpose: 'password_reset',
        target_hash: targetHash,
        token_hash: tokenHash,
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      // Seed an active customer session and an active staff session
      const custSessionId = randomUUID();
      const staffSessionId = randomUUID();
      authSessions.set(custSessionId, {
        id: custSessionId,
        user_id: userId,
        refresh_token_hash: 'hash-1',
        audience: 'customer',
        auth_revision: 1,
        expires_at: new Date(Date.now() + 86400000),
        revoked_at: null,
        last_seen_at: new Date(),
        created_at: new Date(),
      });
      authSessions.set(staffSessionId, {
        id: staffSessionId,
        user_id: userId,
        refresh_token_hash: 'hash-2',
        audience: 'staff',
        auth_revision: 1,
        expires_at: new Date(Date.now() + 43200000),
        revoked_at: null,
        last_seen_at: new Date(),
        created_at: new Date(),
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-resets',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          challengeId,
          code: validCode,
          newPassword: 'BrandNewPassword123!',
        },
      });

      expect(res.statusCode).toBe(204);
      expect(res.payload).toBe('');
      // No set-cookie header with access/refresh tokens
      expect(res.headers['set-cookie']).toBeUndefined();

      // Verify user state: auth_revision bumped, password updated
      const updatedUser = users.get(userId)!;
      expect(updatedUser.auth_revision).toBe(2);
      expect(
        await passwordHasher.verifyPassword(
          'BrandNewPassword123!',
          updatedUser.password_hash!,
        ),
      ).toBe(true);

      // Verify challenge consumed
      const ch = challenges.get(challengeId)!;
      expect(ch.consumed_at).not.toBeNull();

      // Verify universal session revocation across both audiences
      expect(authSessions.get(custSessionId)?.revoked_at).not.toBeNull();
      expect(authSessions.get(staffSessionId)?.revoked_at).not.toBeNull();

      // Verify audit recorded
      expect(auditEvents.length).toBeGreaterThan(0);
    });

    it('rejects incorrect code with generic 422 VERIFICATION_FAILED and records attempt', async () => {
      const userId = randomUUID();
      const email = 'user.failed@clothmart.local';
      users.set(userId, {
        id: userId,
        email_normalized: email,
        phone_e164: null,
        password_hash: 'hash',
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        last_login_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const challengeId = randomUUID();
      const targetHash = otpCryptoService.computeTargetHash(email);
      const tokenHash = otpCryptoService.computeTokenHash(
        challengeId,
        'password_reset',
        1,
        '111111',
      );

      challenges.set(challengeId, {
        id: challengeId,
        user_id: userId,
        purpose: 'password_reset',
        target_hash: targetHash,
        token_hash: tokenHash,
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-resets',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          challengeId,
          code: '999999', // Mismatched code!
          newPassword: 'BrandNewPassword123!',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('VALIDATION_FAILED');

      // Attempt count must be incremented
      const ch = challenges.get(challengeId)!;
      expect(ch.attempt_count).toBe(1);
      expect(ch.consumed_at).toBeNull();
    });

    it('rejects attempts to reuse already consumed challenge (replay prevention)', async () => {
      const challengeId = randomUUID();
      challenges.set(challengeId, {
        id: challengeId,
        user_id: randomUUID(),
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'hash',
        attempt_count: 1,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: new Date(), // Already consumed!
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      const { token, cookies } = await getCsrfToken('customer');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-resets',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          cookie: cookies.join('; '),
          origin: 'http://localhost:3000',
        },
        payload: {
          challengeId,
          code: '123456',
          newPassword: 'BrandNewPassword123!',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.payload);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});
