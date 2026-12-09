import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { TrackingService } from '../../src/modules/analytics/tracking.service.js';
import { EventIntakeService } from '../../src/modules/analytics/event-intake.service.js';
import { canonicalizeJson } from '../../src/modules/platform/command/canonical-digest.util.js';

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

interface VisitorRow {
  id: string;
  subject_hash: string;
  first_seen_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  created_at: Date;
}

interface SessionRow {
  id: string;
  visitor_id: string | null;
  session_hash: string;
  started_at: Date;
  last_activity_at: Date;
  consent_policy_version: string;
  landing_path: string;
  device_class: string;
  expires_at: Date;
  created_at: Date;
}

interface EventRow {
  id: string;
  session_id: string;
  product_id: string | null;
  variant_id: string | null;
  campaign_id: string | null;
  event_key: string;
  event_type: string;
  source: string;
  schema_version: number;
  occurred_at: Date;
  received_at: Date;
  sampling_fraction: number;
  properties: any;
  created_at: Date;
}

interface TouchRow {
  id: string;
  session_id: string;
  campaign_id: string | null;
  occurred_at: Date;
  source: string;
  medium: string;
  creative: string | null;
  expires_at: Date;
  created_at: Date;
}

describe('ANL-001: Server-Bound Tracking Sessions & Bounded Observed-Event Intake (Integration)', () => {
  let app: NestFastifyApplication;
  let trackingService: TrackingService;
  let eventIntakeService: EventIntakeService;

  const consentEvents: ConsentEventRow[] = [];
  const visitors = new Map<string, VisitorRow>();
  const sessions = new Map<string, SessionRow>();
  const events = new Map<string, EventRow>();
  const touches: TouchRow[] = [];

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

    if (norm.includes('INSERT INTO audit_events')) {
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM outbox_events')) {
      return { rows: [], rowCount: 0 };
    }

    // 1. Consent events queries
    if (norm.includes('FROM consent_events') && norm.includes('purpose = $2')) {
      const isCustomer = norm.includes('user_id = $1');
      const target = params[0];
      const purpose = params[1];

      const matches = consentEvents.filter(
        (r) =>
          (isCustomer ? r.user_id === target : r.anonymous_subject_hash === target) &&
          r.purpose === purpose,
      );

      matches.sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime());
      const top = matches[0];
      return {
        rows: top ? [{ decision: top.decision, policy_version: top.policy_version }] : [],
        rowCount: top ? 1 : 0,
      };
    }

    if (norm.includes('FROM consent_events') && norm.includes('DISTINCT ON (purpose)')) {
      const isCustomer = norm.includes('user_id = $1');
      const target = params[0];

      const matches = consentEvents.filter((r) =>
        isCustomer ? r.user_id === target : r.anonymous_subject_hash === target,
      );

      matches.sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime());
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

    // 2. Visitors queries
    if (norm.includes('FROM analytics_visitors WHERE subject_hash = $1')) {
      const v = Array.from(visitors.values()).find((x) => x.subject_hash === params[0]);
      return { rows: v ? [{ ...v }] : [], rowCount: v ? 1 : 0 };
    }

    if (norm.includes('FROM analytics_visitors WHERE id = $1')) {
      const v = visitors.get(params[0]);
      return { rows: v ? [{ ...v }] : [], rowCount: v ? 1 : 0 };
    }

    if (norm.includes('INSERT INTO analytics_visitors')) {
      const now = new Date();
      const subjectHash = params[0];
      let v = Array.from(visitors.values()).find((x) => x.subject_hash === subjectHash);
      if (v) {
        v.last_seen_at = now;
        v.expires_at = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      } else {
        const id = randomUUID();
        v = {
          id,
          subject_hash: subjectHash,
          first_seen_at: now,
          last_seen_at: now,
          expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
          created_at: now,
        };
        visitors.set(id, v);
      }
      return { rows: [{ ...v }], rowCount: 1 };
    }

    if (norm.includes('UPDATE analytics_visitors')) {
      const v = visitors.get(params[2]);
      if (v) {
        v.last_seen_at = params[0];
        v.expires_at = params[1];
      }
      return { rows: [], rowCount: v ? 1 : 0 };
    }

    // 3. Campaigns lookup
    if (norm.includes('FROM campaigns')) {
      return { rows: [], rowCount: 0 };
    }

    // 4. Sessions queries
    if (norm.includes('FROM analytics_sessions')) {
      const s = sessions.get(params[0]);
      if (!s) return { rows: [], rowCount: 0 };
      if (norm.includes('expires_at > NOW()')) {
        if (s.expires_at.getTime() <= Date.now()) {
          return { rows: [], rowCount: 0 };
        }
      }
      if (norm.includes('session_hash = $2')) {
        if (s.session_hash !== params[1]) {
          return { rows: [], rowCount: 0 };
        }
      }
      return { rows: [{ ...s }], rowCount: 1 };
    }

    if (norm.includes('INSERT INTO analytics_sessions')) {
      const now = new Date();
      const row: SessionRow = {
        id: params[0],
        visitor_id: params[1],
        session_hash: params[2],
        started_at: now,
        last_activity_at: now,
        consent_policy_version: '2026-10-20',
        landing_path: params[3],
        device_class: params[4],
        expires_at: new Date(now.getTime() + 30 * 60 * 1000),
        created_at: now,
      };
      sessions.set(row.id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (norm.includes('UPDATE analytics_sessions')) {
      const id = params[params.length - 1];
      const s = sessions.get(id);
      if (s) {
        const now = new Date();
        s.last_activity_at = now;
        s.expires_at = new Date(now.getTime() + 30 * 60 * 1000);
      }
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    // 5. Campaign touches
    if (norm.includes('INSERT INTO campaign_touches')) {
      const row: TouchRow = {
        id: randomUUID(),
        session_id: params[0],
        campaign_id: params[1],
        occurred_at: new Date(),
        source: params[2],
        medium: 'referral',
        creative: null,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        created_at: new Date(),
      };
      touches.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    // 6. Events queries
    if (norm.includes('FROM analytics_events WHERE event_key = $1')) {
      const ev = Array.from(events.values()).find((x) => x.event_key === params[0]);
      return {
        rows: ev
          ? [
            {
              id: ev.id,
              session_id: ev.session_id,
              event_key: ev.event_key,
              event_type: ev.event_type,
              occurred_at: ev.occurred_at,
              properties: ev.properties,
            },
          ]
          : [],
        rowCount: ev ? 1 : 0,
      };
    }

    if (norm.includes('INSERT INTO analytics_events')) {
      const row: EventRow = {
        id: params[0],
        session_id: params[1],
        product_id: params[2],
        variant_id: params[3],
        campaign_id: params[4],
        event_key: params[5],
        event_type: params[6],
        source: 'browser',
        schema_version: 1,
        occurred_at: new Date(params[7]),
        received_at: new Date(),
        sampling_fraction: 1.0,
        properties: typeof params[8] === 'string' ? JSON.parse(params[8]) : params[8],
        created_at: new Date(),
      };
      events.set(row.id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=customer',
      headers: { origin: 'http://localhost:3000' },
    });
    const parsed = JSON.parse(res.body);
    return parsed.csrfToken;
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = 'http://localhost:3000';
    process.env.NODE_ENV = 'test';

    const mockDbService = {
      isConfigured: () => true,
      getPool: () => ({
        query: handleQuery,
        connect: async () => ({ query: handleQuery, release: () => { } }),
        on: () => { },
      }),
      checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
      query: vi.fn().mockImplementation((sql, params) => handleQuery(sql, params)),
      getClient: vi.fn().mockImplementation(async () => ({
        query: vi.fn().mockImplementation((sql, params) => handleQuery(sql, params)),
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

    trackingService = app.get(TrackingService);
    eventIntakeService = app.get(EventIntakeService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    consentEvents.length = 0;
    visitors.clear();
    sessions.clear();
    events.clear();
    touches.length = 0;
    trackingService.clearMemoryStore();
    eventIntakeService.clearMemoryStore();
  });

  // Helper to extract cookie from set-cookie header
  const extractCookie = (res: any, name: string): string | undefined => {
    const rawHeader = res.headers['set-cookie'];
    if (!rawHeader) return undefined;
    const cookies: string[] = Array.isArray(rawHeader) ? rawHeader : [rawHeader];
    for (const cookieStr of cookies) {
      const match = cookieStr.match(new RegExp(`^(?:__Secure-)?${name}=([^;]+)`));
      if (match) return match[1];
    }
    return undefined;
  };

  // Helper to grant analytics consent for an anonymous guest
  const grantAnonymousConsent = async (privacyCookie?: string) => {
    const csrfToken = await getCsrfToken();
    const headers: Record<string, string> = {
      origin: 'http://localhost:3000',
      'x-csrf-token': csrfToken,
    };
    if (privacyCookie) {
      headers['cookie'] = `cm_privacy_consent=${privacyCookie}`;
    }

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/privacy/consents',
      headers,
      payload: {
        policyVersion: '2026-10-20',
        decisions: {
          analytics: 'grant',
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const privacyCookieHeader = extractCookie(res, 'cm_privacy_consent');
    return privacyCookieHeader ?? privacyCookie;
  };

  // ---------------------------------------------------------------------------
  // 1. POST /api/v1/tracking/session
  // ---------------------------------------------------------------------------
  describe('POST /api/v1/tracking/session', () => {
    it('returns trackingEnabled: false and clears cookie if analytics consent is NOT granted', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: { origin: 'http://localhost:3000' },
        payload: {
          landingPath: '/products/eid-collection',
          deviceClass: 'mobile',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.trackingEnabled).toBe(false);
      expect(body.sessionExpiresAt).toBeNull();

      // Should not create session in storage
      expect(sessions.size).toBe(0);
    });

    it('establishes tracking session and issues HttpOnly cookie when analytics consent is granted', async () => {
      const guestCookie = await grantAnonymousConsent();
      expect(guestCookie).toBeDefined();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: {
          landingPath: '/products/silk-panjabi',
          deviceClass: 'desktop',
          campaignCode: 'SUMMER_SALE_2026',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.trackingEnabled).toBe(true);
      expect(body.sessionExpiresAt).toBeDefined();

      const trackingCookie = extractCookie(res, 'cm_tracking');
      expect(trackingCookie).toBeDefined();

      // Check session created in DB
      expect(sessions.size).toBe(1);
      const createdSession = Array.from(sessions.values())[0];
      expect(createdSession.landing_path).toBe('/products/silk-panjabi');
      expect(createdSession.device_class).toBe('desktop');

      // Check campaign touch recorded
      expect(touches.length).toBe(1);
      expect(touches[0].source).toBe('SUMMER_SALE_2026');
      expect(touches[0].session_id).toBe(createdSession.id);
    });

    it('extends existing active session with sliding 30-min inactivity window', async () => {
      const guestCookie = await grantAnonymousConsent();

      // First call: establish session
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: {
          landingPath: '/home',
          deviceClass: 'mobile',
        },
      });
      const trackingCookie = extractCookie(res1, 'cm_tracking');
      expect(trackingCookie).toBeDefined();
      expect(sessions.size).toBe(1);
      const initialSession = Array.from(sessions.values())[0];
      const initialExpiresAt = initialSession.expires_at.getTime();

      // Wait a tick or simulate time forward by 10ms
      await new Promise((r) => setTimeout(r, 20));

      // Second call: reuse tracking cookie
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}; cm_tracking=${trackingCookie}`,
        },
        payload: {
          landingPath: '/category/men',
          deviceClass: 'mobile',
        },
      });

      expect(res2.statusCode).toBe(200);
      const body2 = JSON.parse(res2.body);
      expect(body2.trackingEnabled).toBe(true);

      // Session count should remain 1 (extended, not duplicated)
      expect(sessions.size).toBe(1);
      const updatedSession = Array.from(sessions.values())[0];
      expect(updatedSession.id).toBe(initialSession.id);
      expect(updatedSession.expires_at.getTime()).toBeGreaterThanOrEqual(initialExpiresAt);
    });

    it('creates new session if previous session has reached expiry', async () => {
      const guestCookie = await grantAnonymousConsent();

      // 1. Create initial session
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: {
          landingPath: '/home',
          deviceClass: 'mobile',
        },
      });
      const trackingCookie = extractCookie(res1, 'cm_tracking');
      const initialSession = Array.from(sessions.values())[0];

      // Artificially expire the initial session
      initialSession.expires_at = new Date(Date.now() - 1000);

      // 2. Call again with old cookie
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}; cm_tracking=${trackingCookie}`,
        },
        payload: {
          landingPath: '/products/new-arrival',
          deviceClass: 'mobile',
        },
      });

      expect(res2.statusCode).toBe(200);
      // A fresh session should be established
      expect(sessions.size).toBe(2);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. POST /api/v1/tracking/events
  // ---------------------------------------------------------------------------
  describe('POST /api/v1/tracking/events', () => {
    it('rejects intake with 403 CONSENT_REQUIRED when tracking cookie is missing', async () => {
      const now = Date.now();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: { origin: 'http://localhost:3000' },
        payload: {
          events: [
            {
              eventKey: `${now}:${randomUUID()}`,
              type: 'product_view',
              occurredAt: new Date(now).toISOString(),
            },
          ],
        },
      });

      expect(res.statusCode).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.error?.code ?? parsed.code).toBe('CONSENT_REQUIRED');
    });

    it('rejects intake with 403 CONSENT_REQUIRED when tracking cookie signature is forged', async () => {
      const now = Date.now();
      const fakeCookie = `${randomUUID()}.${randomUUID()}.invalid-signature`;

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${fakeCookie}`,
        },
        payload: {
          events: [
            {
              eventKey: `${now}:${randomUUID()}`,
              type: 'product_view',
              occurredAt: new Date(now).toISOString(),
            },
          ],
        },
      });

      expect(res.statusCode).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.error?.code ?? parsed.code).toBe('CONSENT_REQUIRED');
    });

    it('accepts valid batch and records observed events', async () => {
      const guestCookie = await grantAnonymousConsent();
      const sRes = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: {
          landingPath: '/panjabi',
          deviceClass: 'desktop',
        },
      });
      const trackingCookie = extractCookie(sRes, 'cm_tracking')!;
      expect(trackingCookie).toBeDefined();

      const now = Date.now();
      const eventKey1 = `${now}:${randomUUID()}`;
      const eventKey2 = `${now + 10}:${randomUUID()}`;

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: {
          events: [
            {
              eventKey: eventKey1,
              type: 'page_view',
              occurredAt: new Date(now).toISOString(),
              properties: { pageTitle: 'Panjabi Collection' },
            },
            {
              eventKey: eventKey2,
              type: 'product_impression',
              occurredAt: new Date(now + 10).toISOString(),
              properties: { impressionCount: 12 },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.accepted).toBe(2);
      expect(body.duplicate).toBe(0);
      expect(body.rejected).toBe(0);
      expect(body.results).toHaveLength(2);
      expect(body.results[0].outcome).toBe('accepted');
      expect(body.results[1].outcome).toBe('accepted');

      expect(events.size).toBe(2);
    });

    it('deduplicates re-transmitted identical events returning outcome duplicate', async () => {
      const guestCookie = await grantAnonymousConsent();
      const sRes = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: { landingPath: '/home', deviceClass: 'mobile' },
      });
      const trackingCookie = extractCookie(sRes, 'cm_tracking')!;

      const now = Date.now();
      const eventKey = `${now}:${randomUUID()}`;
      const eventPayload = {
        events: [
          {
            eventKey,
            type: 'page_view',
            occurredAt: new Date(now).toISOString(),
            properties: { test: true },
          },
        ],
      };

      // 1. Initial transmission
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: eventPayload,
      });
      expect(JSON.parse(res1.body).accepted).toBe(1);

      // 2. Duplicate transmission
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: eventPayload,
      });

      expect(res2.statusCode).toBe(200);
      const body2 = JSON.parse(res2.body);
      expect(body2.accepted).toBe(0);
      expect(body2.duplicate).toBe(1);
      expect(body2.rejected).toBe(0);
      expect(body2.results[0].outcome).toBe('duplicate');

      // Database should still contain exactly 1 event
      expect(events.size).toBe(1);
    });

    it('rejects reused eventKey with conflicting payload (code CONFLICT)', async () => {
      const guestCookie = await grantAnonymousConsent();
      const sRes = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: { landingPath: '/home', deviceClass: 'mobile' },
      });
      const trackingCookie = extractCookie(sRes, 'cm_tracking')!;

      const now = Date.now();
      const eventKey = `${now}:${randomUUID()}`;

      // 1. First event
      await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: {
          events: [
            {
              eventKey,
              type: 'product_view',
              occurredAt: new Date(now).toISOString(),
              properties: { color: 'blue' },
            },
          ],
        },
      });

      // 2. Same key but DIFFERENT type or properties
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: {
          events: [
            {
              eventKey,
              type: 'product_view',
              occurredAt: new Date(now).toISOString(),
              properties: { color: 'red' }, // Conflict!
            },
          ],
        },
      });

      expect(res2.statusCode).toBe(200);
      const body2 = JSON.parse(res2.body);
      expect(body2.accepted).toBe(0);
      expect(body2.duplicate).toBe(0);
      expect(body2.rejected).toBe(1);
      expect(body2.results[0].outcome).toBe('rejected');
      expect(body2.results[0].code).toBe('CONFLICT');
    });

    it('rejects prohibited financial event types within batch', async () => {
      const guestCookie = await grantAnonymousConsent();
      const sRes = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: { landingPath: '/home', deviceClass: 'mobile' },
      });
      const trackingCookie = extractCookie(sRes, 'cm_tracking')!;

      const now = Date.now();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: {
          events: [
            {
              eventKey: `${now}:${randomUUID()}`,
              type: 'purchase',
              occurredAt: new Date(now).toISOString(),
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.rejected).toBe(1);
      expect(body.results[0].outcome).toBe('rejected');
      expect(body.results[0].code).toBe('PROHIBITED_FINANCIAL_EVENT');
    });

    it('rejects expired session with 403 CONSENT_REQUIRED (cannot be resurrected)', async () => {
      const guestCookie = await grantAnonymousConsent();
      const sRes = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: { landingPath: '/home', deviceClass: 'mobile' },
      });
      const trackingCookie = extractCookie(sRes, 'cm_tracking')!;

      // Artificially expire the session
      const session = Array.from(sessions.values())[0];
      session.expires_at = new Date(Date.now() - 5000);

      const now = Date.now();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: {
          events: [
            {
              eventKey: `${now}:${randomUUID()}`,
              type: 'page_view',
              occurredAt: new Date(now).toISOString(),
            },
          ],
        },
      });

      expect(res.statusCode).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.error?.code ?? parsed.code).toBe('CONSENT_REQUIRED');
    });

    it('enforces per-session rate limit budget of 120 events per minute', async () => {
      const guestCookie = await grantAnonymousConsent();
      const sRes = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/session',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_privacy_consent=${guestCookie}`,
        },
        payload: { landingPath: '/home', deviceClass: 'mobile' },
      });
      const trackingCookie = extractCookie(sRes, 'cm_tracking')!;

      const session = Array.from(sessions.values())[0];
      // Seed rate window right up to max (120)
      const currentMinute = Math.floor(Date.now() / 60000);
      (eventIntakeService as any).sessionRates.set(session.id, {
        minuteTimestamp: currentMinute,
        count: 120,
      });

      const now = Date.now();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tracking/events',
        headers: {
          origin: 'http://localhost:3000',
          cookie: `cm_tracking=${trackingCookie}`,
        },
        payload: {
          events: [
            {
              eventKey: `${now}:${randomUUID()}`,
              type: 'page_view',
              occurredAt: new Date(now).toISOString(),
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.rejected).toBe(1);
      expect(body.results[0].outcome).toBe('rejected');
      expect(body.results[0].code).toBe('RATE_LIMITED');
    });
  });

  // ---------------------------------------------------------------------------
  // 3. POST /api/v1/diagnostics/browser-events
  // ---------------------------------------------------------------------------
  describe('POST /api/v1/diagnostics/browser-events', () => {
    it('accepts browser diagnostics batch with 202 Accepted and scrubs PII', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/diagnostics/browser-events',
        headers: { origin: 'http://localhost:3000' },
        payload: {
          events: [
            {
              metric: 'INP',
              value: 140,
              route: '/cart',
              userEmail: 'sensitive@clothmart.com',
            },
          ],
        },
      });

      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.body);
      expect(body.accepted).toBe(true);

      const recorded = eventIntakeService.getMemoryDiagnostics();
      expect(recorded.length).toBe(1);
      expect(recorded[0].metric).toBe('INP');
      expect(recorded[0].value).toBe(140);
      expect(recorded[0].userEmail).toBeUndefined();
    });
  });
});
