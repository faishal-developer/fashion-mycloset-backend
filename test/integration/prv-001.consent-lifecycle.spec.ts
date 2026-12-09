import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { PrivacyConsentService } from '../../src/modules/privacy/privacy-consent.service.js';
import { PRIVACY_COOKIE_NAMES } from '../../src/modules/privacy/privacy.constants.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  status: string;
  auth_revision: number;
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

interface ConsentEventRow {
  id: string;
  user_id: string | null;
  anonymous_subject_hash: string | null;
  purpose: string;
  decision: string;
  policy_version: string;
  occurred_at: Date;
  source: string;
  created_at: Date;
}

interface OrderRow {
  id: string;
  user_id: string;
  demographic_snapshot: any;
  demographic_consent_id: string | null;
}

describe('PRV-001: Privacy Consent Ledger and Current-Use Gates (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;
  let consentService: PrivacyConsentService;

  const users = new Map<string, UserRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const consentEvents: ConsentEventRow[] = [];
  const orders = new Map<string, OrderRow>();
  const auditEvents: Array<Record<string, unknown>> = [];

  let customer1: {
    userId: string;
    accessToken: string;
  };

  let customer2: {
    userId: string;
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

    // AuthSession queries
    if (norm.includes('FROM auth_sessions') && norm.includes('WHERE id = $1')) {
      const s = authSessions.get(params[0]);
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    if (norm.includes('FROM users') && norm.includes('WHERE id = $1')) {
      const u = users.get(params[0]);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }

    if (
      norm.includes('FROM customer_profiles') &&
      norm.includes('WHERE user_id = $1')
    ) {
      const userId = params[0];
      const u = users.get(userId);
      return {
        rows: u
          ? [{ id: randomUUID(), display_name: 'Customer', locale: 'en' }]
          : [],
        rowCount: u ? 1 : 0,
      };
    }

    // SELECT DISTINCT ON (purpose)
    if (
      norm.includes('FROM consent_events') &&
      norm.includes('DISTINCT ON (purpose)')
    ) {
      const isCustomer = norm.includes('user_id = $1');
      const target = params[0];

      const matches = consentEvents.filter((r) =>
        isCustomer ? r.user_id === target : r.anonymous_subject_hash === target,
      );

      matches.sort((a, b) => {
        if (a.purpose !== b.purpose) return a.purpose.localeCompare(b.purpose);
        if (b.occurred_at.getTime() !== a.occurred_at.getTime()) {
          return b.occurred_at.getTime() - a.occurred_at.getTime();
        }
        if (b.created_at.getTime() !== a.created_at.getTime()) {
          return b.created_at.getTime() - a.created_at.getTime();
        }
        return b.id.localeCompare(a.id);
      });

      const seen = new Set<string>();
      const distinct: ConsentEventRow[] = [];
      for (const m of matches) {
        if (!seen.has(m.purpose)) {
          seen.add(m.purpose);
          distinct.push(m);
        }
      }

      return { rows: distinct, rowCount: distinct.length };
    }

    // SELECT for hasConsent
    if (norm.includes('FROM consent_events') && norm.includes('purpose = $2')) {
      const isCustomer = norm.includes('user_id = $1');
      const target = params[0];
      const purpose = params[1];

      const matches = consentEvents.filter(
        (r) =>
          (isCustomer
            ? r.user_id === target
            : r.anonymous_subject_hash === target) && r.purpose === purpose,
      );

      matches.sort((a, b) => {
        if (b.occurred_at.getTime() !== a.occurred_at.getTime()) {
          return b.occurred_at.getTime() - a.occurred_at.getTime();
        }
        if (b.created_at.getTime() !== a.created_at.getTime()) {
          return b.created_at.getTime() - a.created_at.getTime();
        }
        return b.id.localeCompare(a.id);
      });

      const top = matches[0];
      return {
        rows: top
          ? [{ decision: top.decision, policy_version: top.policy_version }]
          : [],
        rowCount: top ? 1 : 0,
      };
    }

    // INSERT INTO consent_events
    if (norm.includes('INSERT INTO consent_events')) {
      const row: ConsentEventRow = {
        id: params[0],
        user_id: params[1],
        anonymous_subject_hash: params[2],
        purpose: params[3],
        decision: params[4],
        policy_version: params[5],
        occurred_at: params[6],
        source: params[7],
        created_at: new Date(),
      };
      consentEvents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // UPDATE orders (redaction)
    if (
      norm.includes('UPDATE orders') &&
      (norm.includes('SET demographic_snapshot = NULL') ||
        norm.includes('demographic_snapshot ='))
    ) {
      if (
        norm.includes('WHERE user_id = $1') ||
        norm.includes('user_id = $1') ||
        norm.includes('id = ANY') ||
        norm.includes('customer_id IN')
      ) {
        for (const [id, o] of orders.entries()) {
          orders.set(id, {
            ...o,
            demographic_snapshot: null,
            demographic_consent_id: null,
          });
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // INSERT INTO audit_events
    if (norm.includes('INSERT INTO audit_events')) {
      auditEvents.push({
        id: params[0],
        aggregate_type: 'consent',
        aggregate_id: params[1],
        event_type: 'consent.changed',
        actor_id: params[3],
        payload: params[5],
      });
      return { rows: [], rowCount: 1 };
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
    consentService = app.get(PrivacyConsentService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    users.clear();
    authSessions.clear();
    consentEvents.length = 0;
    orders.clear();
    auditEvents.length = 0;

    // Seed Customer 1
    const u1Id = randomUUID();
    const s1Id = randomUUID();
    const u1: UserRow = {
      id: u1Id,
      email_normalized: 'customer1@b2cclothmart.com',
      phone_e164: '+8801700000011',
      status: 'active',
      auth_revision: 1,
    };
    users.set(u1.id, u1);

    const s1: AuthSessionRow = {
      id: s1Id,
      user_id: u1.id,
      refresh_token_hash: 'hash-c1',
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    };
    authSessions.set(s1.id, s1);

    const { accessToken: t1 } = tokenService.issueTokenPair({
      userId: u1.id,
      sessionId: s1.id,
      audience: 'customer',
      authRevision: 1,
    });
    customer1 = { userId: u1.id, accessToken: t1 };

    // Seed Customer 2
    const u2Id = randomUUID();
    const s2Id = randomUUID();
    const u2: UserRow = {
      id: u2Id,
      email_normalized: 'customer2@b2cclothmart.com',
      phone_e164: '+8801700000012',
      status: 'active',
      auth_revision: 1,
    };
    users.set(u2.id, u2);

    const s2: AuthSessionRow = {
      id: s2Id,
      user_id: u2.id,
      refresh_token_hash: 'hash-c2',
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    };
    authSessions.set(s2.id, s2);

    const { accessToken: t2 } = tokenService.issueTokenPair({
      userId: u2.id,
      sessionId: s2.id,
      audience: 'customer',
      authRevision: 1,
    });
    customer2 = { userId: u2.id, accessToken: t2 };
  });

  describe('1. Anonymous Browser Privacy Context & Cookie Lifecycle', () => {
    it('GET /api/v1/privacy/consents returns default unconsented state for new visitor without cookie', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/privacy/consents',
      });

      expect(res.statusCode).toBe(200);
      const state = JSON.parse(res.body);
      expect(state.policyVersion).toBe('2026-10-20');
      expect(state.decisions).toEqual({
        analytics: 'withdraw',
        marketing: 'withdraw',
        restock: 'withdraw',
        order_demographics: 'withdraw',
      });
    });

    it('POST /api/v1/privacy/consents records choices and sets anonymous privacy cookie on guest response', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: {
            analytics: 'grant',
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const state = JSON.parse(res.body);
      expect(state.decisions.analytics).toBe('grant');
      expect(state.decisions.marketing).toBe('withdraw');

      // Verify Set-Cookie emitted for anonymous privacy consent
      const setCookie = res.headers['set-cookie'];
      expect(setCookie).toBeDefined();
      const cookieStr = Array.isArray(setCookie)
        ? setCookie[0]
        : (setCookie as string);
      expect(cookieStr).toContain(PRIVACY_COOKIE_NAMES.insecure);
      expect(cookieStr).toContain('HttpOnly');
      expect(cookieStr).toContain('Path=/api/v1');

      // Verify consent_events row
      expect(consentEvents).toHaveLength(1);
      expect(consentEvents[0].user_id).toBeNull();
      expect(consentEvents[0].anonymous_subject_hash).toBeDefined();
      expect(consentEvents[0].purpose).toBe('analytics');
      expect(consentEvents[0].decision).toBe('grant');
    });

    it('GET /api/v1/privacy/consents with guest cookie returns persisted anonymous decisions', async () => {
      // 1. Initial grant
      const csrf = await getCsrfToken('customer');
      const postRes = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: {
            analytics: 'grant',
            marketing: 'grant',
          },
        },
      });

      const setCookie = postRes.headers['set-cookie'];
      const rawCookiePart = (
        Array.isArray(setCookie) ? setCookie[0] : (setCookie as string)
      ).split(';')[0];

      // 2. Subsequent GET with cookie
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/privacy/consents',
        headers: {
          cookie: rawCookiePart,
        },
      });

      expect(getRes.statusCode).toBe(200);
      const state = JSON.parse(getRes.body);
      expect(state.decisions.analytics).toBe('grant');
      expect(state.decisions.marketing).toBe('grant');
      expect(state.decisions.restock).toBe('withdraw');
    });
  });

  describe('2. Authenticated Customer Ledger & Identity Isolation', () => {
    it('POST /api/v1/privacy/consents with customer JWT binds decisions to account user_id', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: {
            marketing: 'grant',
            restock: 'grant',
          },
        },
      });

      expect(res.statusCode).toBe(200);
      const state = JSON.parse(res.body);
      expect(state.decisions.marketing).toBe('grant');
      expect(state.decisions.restock).toBe('grant');
      expect(state.decisions.analytics).toBe('withdraw');

      expect(consentEvents).toHaveLength(2);
      expect(consentEvents[0].user_id).toBe(customer1.userId);
      expect(consentEvents[0].anonymous_subject_hash).toBeNull();
      expect(consentEvents[1].user_id).toBe(customer1.userId);
    });

    it('guarantees complete isolation between distinct customer accounts', async () => {
      // Customer 1 grants marketing
      const csrf = await getCsrfToken('customer');
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { marketing: 'grant' },
        },
      });

      // Customer 2 inspects their consents
      const res2 = await app.inject({
        method: 'GET',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer2.accessToken}`,
        },
      });

      expect(res2.statusCode).toBe(200);
      const state2 = JSON.parse(res2.body);
      expect(state2.decisions.marketing).toBe('withdraw');
    });

    it('Customer account takes precedence over guest cookie and prevents silent history merge', async () => {
      // 1. Guest grants analytics
      const csrf = await getCsrfToken('customer');
      const guestPost = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { analytics: 'grant' },
        },
      });

      const guestCookiePart = (guestPost.headers['set-cookie'] as string).split(
        ';',
      )[0];

      // 2. Customer 1 logs in and has made NO account-level decisions yet
      // When requesting with both JWT and guest cookie, account precedence strictly applies
      const custGet = await app.inject({
        method: 'GET',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          cookie: guestCookiePart,
        },
      });

      expect(custGet.statusCode).toBe(200);
      const custState = JSON.parse(custGet.body);
      // Must NOT inherit guest analytics grant! Account default is withdraw
      expect(custState.decisions.analytics).toBe('withdraw');
    });
  });

  describe('3. Demographics Withdrawal & Synchronous Redaction', () => {
    it('clears linked order demographic snapshots immediately on order_demographics withdrawal', async () => {
      // 1. Seed customer order with demographic snapshot
      const orderId = randomUUID();
      const consentId = randomUUID();
      orders.set(orderId, {
        id: orderId,
        user_id: customer1.userId,
        demographic_snapshot: { ageBand: '25_34', gender: 'woman' },
        demographic_consent_id: consentId,
      });

      // 2. Grant order_demographics
      const csrf = await getCsrfToken('customer');
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { order_demographics: 'grant' },
        },
      });

      // 3. Withdraw order_demographics
      const withdrawRes = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { order_demographics: 'withdraw' },
        },
      });

      expect(withdrawRes.statusCode).toBe(200);
      const resBody = JSON.parse(withdrawRes.body);
      expect(resBody.decisions.order_demographics).toBe('withdraw');
      expect(resBody.redaction?.status).toBe('complete');

      // Verify order snapshot scrubbed
      const order = orders.get(orderId)!;
      expect(order.demographic_snapshot).toBeNull();
      expect(order.demographic_consent_id).toBeNull();
    });
  });

  describe('4. Security & Rejection Matrix', () => {
    it('rejects POST /api/v1/privacy/consents without CSRF token with 403', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { analytics: 'grant' },
        },
      });

      expect(res.statusCode).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('CSRF_INVALID');
    });

    it('rejects unapproved purpose keys with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { terms_of_service: 'grant' },
        },
      });

      expect(res.statusCode).toBe(422);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
      expect(parsed.error.message).toContain('terms_of_service');
    });

    it('rejects invalid decision values with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'privacy-2026-10',
          decisions: { analytics: 'allow' },
        },
      });

      expect(res.statusCode).toBe(422);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
      expect(parsed.error.message).toContain('allow');
    });

    it('rejects policyVersion exceeding 64 characters with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: 'x'.repeat(65),
          decisions: { analytics: 'grant' },
        },
      });

      expect(res.statusCode).toBe(422);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('5. Current-Use Gate Verification', () => {
    it('blocks gate when consent is not granted, allows when granted', async () => {
      const subject = { type: 'customer' as const, userId: customer1.userId };

      // Before grant: must be false
      expect(await consentService.hasConsent(subject, 'analytics')).toBe(false);

      // Grant
      const csrf = await getCsrfToken('customer');
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { analytics: 'grant' },
        },
      });

      // After grant: must be true
      expect(await consentService.hasConsent(subject, 'analytics')).toBe(true);
      await expect(
        consentService.assertConsent(subject, 'analytics'),
      ).resolves.not.toThrow();

      // But marketing is still false
      expect(await consentService.hasConsent(subject, 'marketing')).toBe(false);
      await expect(
        consentService.assertConsent(subject, 'marketing'),
      ).rejects.toThrow();
    });

    it('blocks gate when policy version is outdated', async () => {
      const subject = { type: 'customer' as const, userId: customer1.userId };

      // Customer consented under policy version '2026-10-20'
      const csrf = await getCsrfToken('customer');
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${customer1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { analytics: 'grant' },
        },
      });

      // Current gate requires bumped policy version '2027-01-01'
      expect(
        await consentService.hasConsent(subject, 'analytics', '2027-01-01'),
      ).toBe(false);
      await expect(
        consentService.assertConsent(subject, 'analytics', '2027-01-01'),
      ).rejects.toThrow();
    });
  });
});
