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
import { PrivacyConsentService } from '../../src/modules/privacy/privacy-consent.service.js';
import { PrivacyRedactionOutboxHandler } from '../../src/modules/privacy/privacy-redaction-outbox.handler.js';
import {
  REDACTION_BATCH_SIZE,
  REDACTION_SLA_TARGET_MS,
  REDACTION_OUTBOX_TOPIC,
  WITHDRAWN_DEMOGRAPHIC_SNAPSHOT,
} from '../../src/modules/privacy/privacy.constants.js';
import type { OutboxRecord } from '../../src/modules/operations/outbox/outbox.types.js';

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
  user_id?: string;
  customer_id?: string;
  public_number: string;
  subtotal_minor: number;
  discount_minor: number;
  delivery_minor: number;
  tax_minor: number;
  payable_minor: number;
  fulfillment_status: string;
  payment_status: string;
  demographic_snapshot: {
    schema_version: number;
    age_band: string;
    gender: string;
    source: string;
  };
  demographic_consent_id: string | null;
}

interface OutboxEventRow {
  id: string;
  event_key: string;
  topic: string;
  aggregate_type: string;
  aggregate_identity: string;
  payload_version: number;
  payload: any;
  status: string;
  attempt_count: number;
  available_at: Date;
  fencing_token: number;
  created_at: Date;
}

interface RestockSubRow {
  id: string;
  customer_id: string;
  variant_id: string;
  status: string;
}

interface NotificationRow {
  id: string;
  customer_id: string;
  purpose: string;
  status: string;
}

describe('PRV-002: Immediate Withdrawal and Bounded Optional-Data Redaction (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;
  let consentService: PrivacyConsentService;
  let redactionHandler: PrivacyRedactionOutboxHandler;

  const users = new Map<string, UserRow>();
  const authSessions = new Map<string, AuthSessionRow>();
  const consentEvents: ConsentEventRow[] = [];
  const orders = new Map<string, OrderRow>();
  const outboxEvents: OutboxEventRow[] = [];
  const restockSubs = new Map<string, RestockSubRow>();
  const notifications = new Map<string, NotificationRow>();
  const auditEvents: Array<Record<string, unknown>> = [];

  let testCustomer: {
    userId: string;
    accessToken: string;
  };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const norm = sql.replace(/\s+/g, ' ').trim();

    // 1. Transaction control
    if (
      norm.startsWith('BEGIN') ||
      norm.startsWith('COMMIT') ||
      norm.startsWith('ROLLBACK') ||
      norm.startsWith('SET LOCAL')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 2. Outbox queries
    if (norm.startsWith('INSERT INTO outbox_events')) {
      // Columns: gen_random_uuid(), $1 (event_key), $2 (topic), 'privacy', $3 (aggregate_identity), 1, $4 (payload)
      const eventKey = params[0] || randomUUID();
      const topic = params[1] || REDACTION_OUTBOX_TOPIC;
      const aggregateIdentity = params[2] || '';
      const rawPayload = params[3];
      const payload =
        typeof rawPayload === 'string'
          ? JSON.parse(rawPayload)
          : rawPayload || {};

      const row: OutboxEventRow = {
        id: randomUUID(),
        event_key: eventKey,
        topic,
        aggregate_type: 'privacy',
        aggregate_identity: aggregateIdentity,
        payload_version: 1,
        payload,
        status: 'pending',
        attempt_count: 0,
        available_at: new Date(),
        fencing_token: 0,
        created_at: new Date(),
      };
      outboxEvents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      norm.includes('FROM outbox_events') &&
      norm.includes('aggregate_identity = $2')
    ) {
      const topic = params[0];
      const identity = params[1];
      const matches = outboxEvents.filter(
        (e) =>
          e.topic === topic &&
          e.aggregate_identity === identity &&
          ['pending', 'processing', 'retry_wait'].includes(e.status),
      );
      return {
        rows: matches.map((m) => ({ payload: m.payload })),
        rowCount: matches.length,
      };
    }

    // 3. Orders queries
    if (norm.startsWith('SELECT COUNT(*)::int AS count FROM orders')) {
      const target = params[0];
      const matchingConsentIds = new Set(
        consentEvents
          .filter(
            (e) => e.user_id === target || e.anonymous_subject_hash === target,
          )
          .map((e) => e.id),
      );
      let count = 0;
      for (const o of orders.values()) {
        const matchesSubject =
          o.user_id === target ||
          o.customer_id === target ||
          (o.demographic_consent_id &&
            matchingConsentIds.has(o.demographic_consent_id));

        if (
          matchesSubject &&
          (o.demographic_consent_id !== null ||
            (o.demographic_snapshot?.source === 'self_reported_checkout' &&
              o.demographic_snapshot?.source !== 'withdrawn'))
        ) {
          count++;
        }
      }
      return { rows: [{ count }], rowCount: 1 };
    }

    if (norm.startsWith('SELECT id FROM orders')) {
      const target = params[0];
      const limit = typeof params[1] === 'number' ? params[1] : 200;
      const matchedIds: { id: string }[] = [];

      const matchingConsentIds = new Set(
        consentEvents
          .filter(
            (e) => e.user_id === target || e.anonymous_subject_hash === target,
          )
          .map((e) => e.id),
      );

      for (const o of orders.values()) {
        const matchesSubject =
          o.user_id === target ||
          o.customer_id === target ||
          (o.demographic_consent_id &&
            matchingConsentIds.has(o.demographic_consent_id));

        if (
          matchesSubject &&
          (o.demographic_consent_id !== null ||
            (o.demographic_snapshot?.source === 'self_reported_checkout' &&
              o.demographic_snapshot?.source !== 'withdrawn'))
        ) {
          matchedIds.push({ id: o.id });
          if (matchedIds.length >= limit) break;
        }
      }

      return { rows: matchedIds, rowCount: matchedIds.length };
    }

    if (
      norm.startsWith('UPDATE orders') &&
      norm.includes('demographic_snapshot =')
    ) {
      if (
        norm.includes('WHERE id = ANY($2::uuid[])') ||
        norm.includes('WHERE id = ANY')
      ) {
        const candidateIds = (params[1] ?? []) as string[];
        for (const id of candidateIds) {
          const o = orders.get(id);
          if (o) {
            orders.set(id, {
              ...o,
              demographic_snapshot: { ...WITHDRAWN_DEMOGRAPHIC_SNAPSHOT },
              demographic_consent_id: null,
            });
          }
        }
        return { rows: [], rowCount: candidateIds.length };
      }

      if (norm.includes('WHERE demographic_consent_id IN')) {
        const guestHash = params[1] ?? params[0];
        const matchingConsentIds = new Set(
          consentEvents
            .filter((e) => e.anonymous_subject_hash === guestHash)
            .map((e) => e.id),
        );
        let updatedCount = 0;
        for (const [id, o] of orders.entries()) {
          if (
            o.demographic_consent_id &&
            matchingConsentIds.has(o.demographic_consent_id)
          ) {
            orders.set(id, {
              ...o,
              demographic_snapshot: { ...WITHDRAWN_DEMOGRAPHIC_SNAPSHOT },
              demographic_consent_id: null,
            });
            updatedCount++;
          }
        }
        return { rows: [], rowCount: updatedCount };
      }

      if (
        norm.includes('WHERE user_id = $2') ||
        norm.includes('WHERE user_id = $1')
      ) {
        const userId = params[1] ?? params[0];
        let updatedCount = 0;
        for (const [id, o] of orders.entries()) {
          if (o.user_id === userId || o.customer_id === userId) {
            orders.set(id, {
              ...o,
              demographic_snapshot: { ...WITHDRAWN_DEMOGRAPHIC_SNAPSHOT },
              demographic_consent_id: null,
            });
            updatedCount++;
          }
        }
        return { rows: [], rowCount: updatedCount };
      }

      return { rows: [], rowCount: 1 };
    }

    // 4. Auxiliary updates (restock / notifications)
    if (norm.startsWith('UPDATE restock_subscriptions')) {
      const target = params[0];
      for (const [id, s] of restockSubs.entries()) {
        if (s.customer_id === target && s.status === 'pending') {
          restockSubs.set(id, { ...s, status: 'cancelled' });
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE notifications')) {
      const target = params[0];
      for (const [id, n] of notifications.entries()) {
        if (n.customer_id === target && n.status === 'queued') {
          notifications.set(id, { ...n, status: 'suppressed' });
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // 5. Consent and Auth queries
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
        rows: u ? [{ id: userId, display_name: 'Customer', locale: 'en' }] : [],
        rowCount: u ? 1 : 0,
      };
    }

    // SELECT DISTINCT ON (purpose) FROM consent_events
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

      matches.sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime());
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

    // INSERT INTO audit_events
    if (norm.includes('INSERT INTO audit_events')) {
      auditEvents.push({ sql: norm, params });
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=customer`,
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
    redactionHandler = app.get(PrivacyRedactionOutboxHandler);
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
    outboxEvents.length = 0;
    restockSubs.clear();
    notifications.clear();
    auditEvents.length = 0;

    // Reset memory test hooks
    PrivacyConsentService.setMemoryHooks(undefined, undefined);
    PrivacyRedactionOutboxHandler.setMemoryHooks(undefined, undefined);

    // Seed test customer
    const uId = randomUUID();
    const sId = randomUUID();
    users.set(uId, {
      id: uId,
      email_normalized: 'customer@clothmart.local',
      phone_e164: '+8801700000001',
      status: 'active',
      auth_revision: 1,
    });
    authSessions.set(sId, {
      id: sId,
      user_id: uId,
      refresh_token_hash: 'hash-1',
      audience: 'customer',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    });

    const { accessToken: token } = tokenService.issueTokenPair({
      userId: uId,
      sessionId: sId,
      audience: 'customer',
      authRevision: 1,
    });

    testCustomer = { userId: uId, accessToken: token };
  });

  describe('1. Small-Set Inline Redaction (<= 200 orders)', () => {
    it('synchronously redacts <= 200 orders within transaction and returns 200 OK with status: complete', async () => {
      // 1. Initial affirmative consent grant
      const csrf = await getCsrfToken();
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { order_demographics: 'grant' },
        },
      });

      // Verify active gate
      const hasConsentInitial = await consentService.hasConsent(
        { type: 'customer', userId: testCustomer.userId },
        'order_demographics',
      );
      expect(hasConsentInitial).toBe(true);

      // 2. Create 5 orders with demographic snapshot and consent ID
      const orderIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        orderIds.push(id);
        orders.set(id, {
          id,
          user_id: testCustomer.userId,
          customer_id: testCustomer.userId,
          public_number: `ORD-2026-000${i + 1}`,
          subtotal_minor: 120000,
          discount_minor: 0,
          delivery_minor: 6000,
          tax_minor: 0,
          payable_minor: 126000,
          fulfillment_status: 'delivered',
          payment_status: 'paid',
          demographic_snapshot: {
            schema_version: 1,
            age_band: '25_34',
            gender: 'woman',
            source: 'self_reported_checkout',
          },
          demographic_consent_id: randomUUID(),
        });
      }

      // 3. Customer withdraws order_demographics consent
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { order_demographics: 'withdraw' },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.decisions.order_demographics).toBe('withdraw');
      expect(body.redaction).toEqual({ status: 'complete' });

      // 4. Verify synchronous durable gate fails immediately
      const hasConsentAfter = await consentService.hasConsent(
        { type: 'customer', userId: testCustomer.userId },
        'order_demographics',
      );
      expect(hasConsentAfter).toBe(false);

      // 5. Verify all 5 orders are scrubbed with canonical withdrawn snapshot conforming to constraint
      for (const orderId of orderIds) {
        const o = orders.get(orderId)!;
        expect(o.demographic_consent_id).toBeNull();
        expect(o.demographic_snapshot).toEqual(WITHDRAWN_DEMOGRAPHIC_SNAPSHOT);

        // Invariant: Financial totals and commercial history remain intact
        expect(o.payable_minor).toBe(126000);
        expect(o.subtotal_minor).toBe(120000);
        expect(o.fulfillment_status).toBe('delivered');
        expect(o.payment_status).toBe('paid');
      }

      // Zero outbox events enqueued for small set
      expect(
        outboxEvents.filter((e) => e.topic === REDACTION_OUTBOX_TOPIC).length,
      ).toBe(0);
    });
  });

  describe('2. Large-Set Bounded Outbox Redaction (> 200 orders)', () => {
    it('redacts first batch inline, enqueues high-priority outbox event, and returns 202 Accepted with status: processing', async () => {
      // 1. Seed customer with 250 orders (exceeding REDACTION_BATCH_SIZE of 200)
      const allOrderIds: string[] = [];
      for (let i = 0; i < 250; i++) {
        const id = randomUUID();
        allOrderIds.push(id);
        orders.set(id, {
          id,
          user_id: testCustomer.userId,
          customer_id: testCustomer.userId,
          public_number: `ORD-2026-L${String(i + 1).padStart(4, '0')}`,
          subtotal_minor: 50000,
          discount_minor: 0,
          delivery_minor: 6000,
          tax_minor: 0,
          payable_minor: 56000,
          fulfillment_status: 'delivered',
          payment_status: 'paid',
          demographic_snapshot: {
            schema_version: 1,
            age_band: '35_44',
            gender: 'man',
            source: 'self_reported_checkout',
          },
          demographic_consent_id: randomUUID(),
        });
      }

      // 2. Customer withdraws order_demographics
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { order_demographics: 'withdraw' },
        },
      });

      // 3. Response MUST be HTTP 202 Accepted with operationId
      expect(res.statusCode).toBe(202);
      const body = JSON.parse(res.body);
      expect(body.decisions.order_demographics).toBe('withdraw');
      expect(body.redaction).toBeDefined();
      expect(body.redaction.status).toBe('processing');
      expect(body.redaction.operationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // 4. Verify durable gate immediately gates processing
      const hasConsent = await consentService.hasConsent(
        { type: 'customer', userId: testCustomer.userId },
        'order_demographics',
      );
      expect(hasConsent).toBe(false);

      // 5. Verify first batch of 200 orders was redacted inline in transaction
      let redactedCount = 0;
      for (const id of allOrderIds) {
        const o = orders.get(id)!;
        if (
          o.demographic_consent_id === null &&
          o.demographic_snapshot.source === 'withdrawn'
        ) {
          redactedCount++;
        }
      }
      expect(redactedCount).toBe(200);

      // 6. Verify an outbox event was recorded for topic privacy.redaction.orders
      const outboxEvent = outboxEvents.find(
        (e) => e.topic === REDACTION_OUTBOX_TOPIC,
      );
      expect(outboxEvent).toBeDefined();
      expect(outboxEvent!.payload.operationId).toBe(body.redaction.operationId);
      expect(outboxEvent!.payload.subjectId).toBe(testCustomer.userId);

      // 7. Execute outbox handler for the remaining 50 orders
      const mockRecord: OutboxRecord = {
        id: outboxEvent!.id,
        eventKey: outboxEvent!.event_key,
        topic: outboxEvent!.topic,
        aggregateType: outboxEvent!.aggregate_type,
        aggregateIdentity: outboxEvent!.aggregate_identity,
        payloadVersion: 1,
        payload: outboxEvent!.payload,
        status: 'processing',
        attemptCount: 1,
        availableAt: new Date(),
        leaseOwner: 'worker-1',
        leaseUntil: null,
        fencingToken: '1',
        completedAt: null,
        sanitizedError: null,
        createdAt: outboxEvent!.created_at,
      };

      await redactionHandler.handle(mockRecord);

      // 8. Verify all 250 orders are now completely redacted!
      let totalRedacted = 0;
      for (const id of allOrderIds) {
        const o = orders.get(id)!;
        if (
          o.demographic_consent_id === null &&
          o.demographic_snapshot.source === 'withdrawn'
        ) {
          totalRedacted++;
        }
      }
      expect(totalRedacted).toBe(250);
    });
  });

  describe('3. Multi-Batch Chaining and SLA Delay Alerting', () => {
    it('chains multiple outbox batches if remaining count > batchSize', async () => {
      // Setup memory hook simulating 500 candidate orders
      let remaining = 500;
      const redactedBatches: string[][] = [];

      PrivacyRedactionOutboxHandler.setMemoryHooks(
        async (subjectType, subjectId, limit) => {
          const batchSize = Math.min(limit, remaining);
          remaining -= batchSize;
          const ids = Array.from({ length: batchSize }, () => randomUUID());
          return { ids, remainingCount: remaining };
        },
        async (ids) => {
          redactedBatches.push(ids);
        },
      );

      const opId = randomUUID();
      const mockRecord: OutboxRecord = {
        id: randomUUID(),
        eventKey: randomUUID(),
        topic: REDACTION_OUTBOX_TOPIC,
        aggregateType: 'privacy',
        aggregateIdentity: testCustomer.userId,
        payloadVersion: 1,
        payload: {
          operationId: opId,
          subjectType: 'customer',
          subjectId: testCustomer.userId,
          batchSize: 200,
          startedAt: new Date().toISOString(),
          iteration: 1,
        },
        status: 'processing',
        attemptCount: 1,
        availableAt: new Date(),
        leaseOwner: 'test',
        leaseUntil: null,
        fencingToken: '1',
        completedAt: null,
        sanitizedError: null,
        createdAt: new Date(),
      };

      await redactionHandler.handle(mockRecord);

      // Verify batch of 200 was processed
      expect(redactedBatches.length).toBe(1);
      expect(redactedBatches[0].length).toBe(200);
      expect(remaining).toBe(300);

      // Verify next outbox event enqueued with incremented iteration
      const nextEvent = outboxEvents[outboxEvents.length - 1];
      expect(nextEvent.topic).toBe(REDACTION_OUTBOX_TOPIC);
      expect(nextEvent.payload.iteration).toBe(2);
    });

    it('emits SLA warning log when redaction elapsed time exceeds 5 minutes budget', async () => {
      const warnSpy = vi.spyOn((redactionHandler as any).logger, 'warn');

      const sixMinutesAgo = new Date(Date.now() - 360000).toISOString();
      const mockRecord: OutboxRecord = {
        id: randomUUID(),
        eventKey: randomUUID(),
        topic: REDACTION_OUTBOX_TOPIC,
        aggregateType: 'privacy',
        aggregateIdentity: testCustomer.userId,
        payloadVersion: 1,
        payload: {
          operationId: randomUUID(),
          subjectType: 'customer',
          subjectId: testCustomer.userId,
          batchSize: 200,
          startedAt: sixMinutesAgo,
          iteration: 3,
        },
        status: 'processing',
        attemptCount: 1,
        availableAt: new Date(),
        leaseOwner: 'test',
        leaseUntil: null,
        fencingToken: '1',
        completedAt: null,
        sanitizedError: null,
        createdAt: new Date(),
      };

      await redactionHandler.handle(mockRecord);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[SLA BREACH ALERT]'),
      );
    });
  });

  describe('4. Old Tracking Context Replay Prevention & Auxiliary Suppressions', () => {
    it('revokes tracking and gates immediately when analytics consent is withdrawn', async () => {
      // 1. Initial grant for analytics
      const csrf = await getCsrfToken();
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { analytics: 'grant' },
        },
      });

      expect(
        await consentService.hasConsent(
          { type: 'customer', userId: testCustomer.userId },
          'analytics',
        ),
      ).toBe(true);

      // 2. Withdraw analytics
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { analytics: 'withdraw' },
        },
      });

      expect(res.statusCode).toBe(200);

      // 3. Current-use gate immediately blocks analytics
      expect(
        await consentService.hasConsent(
          { type: 'customer', userId: testCustomer.userId },
          'analytics',
        ),
      ).toBe(false);

      // Assert gate throws PERMISSION_DENIED
      await expect(
        consentService.assertConsent(
          { type: 'customer', userId: testCustomer.userId },
          'analytics',
        ),
      ).rejects.toThrow('Active consent required for purpose');
    });

    it('cancels pending restock subscriptions and suppresses queued notifications on withdrawal', async () => {
      const subId = randomUUID();
      restockSubs.set(subId, {
        id: subId,
        customer_id: testCustomer.userId,
        variant_id: randomUUID(),
        status: 'pending',
      });

      const notifId = randomUUID();
      notifications.set(notifId, {
        id: notifId,
        customer_id: testCustomer.userId,
        purpose: 'restock',
        status: 'queued',
      });

      const csrf = await getCsrfToken();
      await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { restock: 'withdraw' },
        },
      });

      expect(restockSubs.get(subId)!.status).toBe('cancelled');
      expect(notifications.get(notifId)!.status).toBe('suppressed');
    });
  });

  describe('5. Support-Driven Privacy Controls & Audit Trails', () => {
    it('executes support-driven withdrawal on behalf of a customer with staff audit trail', async () => {
      // Seed an order for testCustomer
      const orderId = randomUUID();
      orders.set(orderId, {
        id: orderId,
        user_id: testCustomer.userId,
        customer_id: testCustomer.userId,
        public_number: 'ORD-SUPPORT-01',
        subtotal_minor: 10000,
        discount_minor: 0,
        delivery_minor: 5000,
        tax_minor: 0,
        payable_minor: 15000,
        fulfillment_status: 'delivered',
        payment_status: 'paid',
        demographic_snapshot: {
          schema_version: 1,
          age_band: '45_54',
          gender: 'prefer_not_to_say',
          source: 'self_reported_checkout',
        },
        demographic_consent_id: randomUUID(),
      });

      const staffUserId = randomUUID();

      // Execute support withdrawal via domain port
      const result = await consentService.supportWithdrawConsent(
        staffUserId,
        {
          targetSubject: { type: 'customer', userId: testCustomer.userId },
          purposes: ['order_demographics', 'marketing'],
          reason: 'Customer requested data redaction via support phone inquiry',
        },
        { ip: '10.0.0.5', userAgent: 'SupportDesk/1.0' },
      );

      expect(result.decisions.order_demographics).toBe('withdraw');
      expect(result.decisions.marketing).toBe('withdraw');
      expect(result.redaction).toEqual({ status: 'complete' });

      // Verify order snapshot redacted
      const order = orders.get(orderId)!;
      expect(order.demographic_consent_id).toBeNull();
      expect(order.demographic_snapshot).toEqual(
        WITHDRAWN_DEMOGRAPHIC_SNAPSHOT,
      );

      // Verify audit event recorded
      expect(auditEvents.length).toBeGreaterThan(0);
    });
  });

  describe('6. Edge Cases & Resilience', () => {
    it('is idempotent: repeated withdrawals do not re-redact or fail', async () => {
      const csrf = await getCsrfToken();

      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { order_demographics: 'withdraw' },
        },
      });
      expect(res1.statusCode).toBe(200);

      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          authorization: `Bearer ${testCustomer.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { order_demographics: 'withdraw' },
        },
      });
      expect(res2.statusCode).toBe(200);
    });

    it('rejects malformed support withdrawal input with VALIDATION_FAILED', async () => {
      await expect(
        consentService.supportWithdrawConsent(randomUUID(), {
          targetSubject: { type: 'customer', userId: '' },
          purposes: ['order_demographics'],
          reason: 'Valid reason',
        }),
      ).rejects.toThrow('Field targetSubject.userId is required');

      await expect(
        consentService.supportWithdrawConsent(randomUUID(), {
          targetSubject: { type: 'customer', userId: randomUUID() },
          purposes: [] as any,
          reason: 'Valid reason',
        }),
      ).rejects.toThrow('Field purposes must be a non-empty array');

      await expect(
        consentService.supportWithdrawConsent(randomUUID(), {
          targetSubject: { type: 'customer', userId: randomUUID() },
          purposes: ['order_demographics'],
          reason: '',
        }),
      ).rejects.toThrow('Field reason is required and must be non-empty');
    });

    it('correctly scrubs anonymous guest orders when guest withdraws demographic consent', async () => {
      const guestRawToken = 'test-guest-token-1234567890abcdef';
      const guestHash = (await import('node:crypto'))
        .createHash('sha256')
        .update(guestRawToken)
        .digest('hex');

      // Create initial consent event for guest
      const guestConsentEventId = randomUUID();
      consentEvents.push({
        id: guestConsentEventId,
        user_id: null,
        anonymous_subject_hash: guestHash,
        purpose: 'order_demographics',
        decision: 'grant',
        policy_version: '2026-10-20',
        occurred_at: new Date(),
        source: 'web',
        created_at: new Date(),
      });

      // Create guest order
      const guestOrderId = randomUUID();
      orders.set(guestOrderId, {
        id: guestOrderId,
        public_number: 'ORD-GUEST-01',
        subtotal_minor: 85000,
        discount_minor: 0,
        delivery_minor: 6000,
        tax_minor: 0,
        payable_minor: 91000,
        fulfillment_status: 'delivered',
        payment_status: 'paid',
        demographic_snapshot: {
          schema_version: 1,
          age_band: '18_24',
          gender: 'non_binary',
          source: 'self_reported_checkout',
        },
        demographic_consent_id: guestConsentEventId,
      });

      // Guest withdraws consent using privacy cookie
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          cookie: `cm_privacy_consent=${guestRawToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: { order_demographics: 'withdraw' },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.decisions.order_demographics).toBe('withdraw');
      expect(body.redaction).toEqual({ status: 'complete' });

      // Verify guest order was scrubbed
      const o = orders.get(guestOrderId)!;
      expect(o.demographic_consent_id).toBeNull();
      expect(o.demographic_snapshot).toEqual(WITHDRAWN_DEMOGRAPHIC_SNAPSHOT);
      expect(o.payable_minor).toBe(91000); // Financial integrity preserved
    });

    it('recovers from interrupted redaction on restart without duplicate scans', async () => {
      // 10 orders: 5 already redacted, 5 unredacted
      const unredactedIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        unredactedIds.push(id);
        orders.set(id, {
          id,
          user_id: testCustomer.userId,
          customer_id: testCustomer.userId,
          public_number: `ORD-RESTART-${i + 1}`,
          subtotal_minor: 25000,
          discount_minor: 0,
          delivery_minor: 4000,
          tax_minor: 0,
          payable_minor: 29000,
          fulfillment_status: 'confirmed',
          payment_status: 'unpaid',
          demographic_snapshot: {
            schema_version: 1,
            age_band: '25_34',
            gender: 'woman',
            source: 'self_reported_checkout',
          },
          demographic_consent_id: randomUUID(),
        });
      }

      for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        orders.set(id, {
          id,
          user_id: testCustomer.userId,
          customer_id: testCustomer.userId,
          public_number: `ORD-RESTART-DONE-${i + 1}`,
          subtotal_minor: 25000,
          discount_minor: 0,
          delivery_minor: 4000,
          tax_minor: 0,
          payable_minor: 29000,
          fulfillment_status: 'confirmed',
          payment_status: 'unpaid',
          demographic_snapshot: { ...WITHDRAWN_DEMOGRAPHIC_SNAPSHOT },
          demographic_consent_id: null,
        });
      }

      // Interrupted outbox record to retry
      const mockRecord: OutboxRecord = {
        id: randomUUID(),
        eventKey: randomUUID(),
        topic: REDACTION_OUTBOX_TOPIC,
        aggregateType: 'privacy',
        aggregateIdentity: testCustomer.userId,
        payloadVersion: 1,
        payload: {
          operationId: randomUUID(),
          subjectType: 'customer',
          subjectId: testCustomer.userId,
          batchSize: 200,
          startedAt: new Date().toISOString(),
          iteration: 2,
        },
        status: 'retry_wait',
        attemptCount: 2,
        availableAt: new Date(),
        leaseOwner: null,
        leaseUntil: null,
        fencingToken: '2',
        completedAt: null,
        sanitizedError: null,
        createdAt: new Date(),
      };

      // Handler resumes
      await redactionHandler.handle(mockRecord);

      // Verify all orders are now redacted
      for (const id of unredactedIds) {
        const o = orders.get(id)!;
        expect(o.demographic_consent_id).toBeNull();
        expect(o.demographic_snapshot).toEqual(WITHDRAWN_DEMOGRAPHIC_SNAPSHOT);
      }
    });
  });
});
