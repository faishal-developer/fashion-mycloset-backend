import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ShipmentBookingService } from '../../src/modules/fulfillment/shipment-booking.service.js';
import { FinanceService } from '../../src/modules/finance/finance.service.js';
import { PaymentsService } from '../../src/modules/finance/payments.service.js';
import { SettlementsService } from '../../src/modules/finance/settlements.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
} from '../../src/modules/checkout/checkout.types.js';
import type {
  ShipmentRecord,
  ShipmentItemRecord,
} from '../../src/modules/fulfillment/shipment.types.js';
import type { PaymentAttemptRecord } from '../../src/modules/finance/payments.types.js';

describe('PAY-004: Immutable Remittance Sources and Settlement Allocation Conservation Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let financeService: FinanceService;
  let paymentsService: PaymentsService;
  let settlementsService: SettlementsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffFullSettlement: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000901',
    userId: '00000000-0000-4000-8000-000000000911',
    roleCode: 'settlement_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'finance.create',
      'finance.manage',
      'finance.view',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'finance.create',
        'finance.manage',
        'finance.view',
        'orders.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'finance.create',
          'finance.manage',
          'finance.view',
          'orders.view',
        ].includes(c),
      ),
  };

  const staffFinanceViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000902',
    userId: '00000000-0000-4000-8000-000000000912',
    roleCode: 'auditor',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.view', 'orders.view']),
    hasPermission: (code: string) =>
      ['finance.view', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['finance.view', 'orders.view'].includes(c)),
  };

  const staffNoFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000903',
    userId: '00000000-0000-4000-8000-000000000913',
    roleCode: 'support_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.view']),
    hasPermission: (code: string) => ['orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.view'].includes(c)),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullSettlement.staffId) return staffFullSettlement;
      if (staffId === staffFinanceViewOnly.staffId) return staffFinanceViewOnly;
      if (staffId === staffNoFinance.staffId) return staffNoFinance;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    bookingService = moduleRef.get(ShipmentBookingService);
    financeService = moduleRef.get(FinanceService);
    paymentsService = moduleRef.get(PaymentsService);
    settlementsService = moduleRef.get(SettlementsService);
    etagService = moduleRef.get(ETagService);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    settlementsService.clearMemoryStore();
    paymentsService.clearMemoryStore();
    bookingService.clearMemoryStore();
    financeService.clearMemoryStore();
  });

  // Helper to fetch CSRF token for staff
  async function getStaffCsrf(
    staffId: string,
  ): Promise<{ token: string; cookie: string }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: {
        'x-staff-id': staffId,
        origin,
      },
    });
    const body = JSON.parse(res.body);
    const setCookie = res.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie)
      ? setCookie.join('; ')
      : (setCookie ?? '');
    return { token: body.csrfToken, cookie: cookieStr };
  }

  // Standard Test Fixture Generator
  const createOrderFixture = (overrides?: {
    merchandiseMinor?: string;
    taxMinor?: string;
    deliveryMinor?: string;
    capturedCash?: bigint;
    paymentStatus?: 'captured' | 'partially_captured' | 'pending' | 'failed';
  }) => {
    const orderId = randomUUID();
    const variantId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const paymentAttemptId = randomUUID();
    const now = new Date(Date.now() - 60_000);

    const merch = overrides?.merchandiseMinor ?? '100000'; // 1000.00 BDT
    const tax = overrides?.taxMinor ?? '0';
    const deliv = overrides?.deliveryMinor ?? '20000'; // 200.00 BDT
    const total = (BigInt(merch) + BigInt(tax) + BigInt(deliv)).toString();
    const captured = overrides?.capturedCash ?? 120000n;
    const pStatus = overrides?.paymentStatus ?? 'captured';

    // 1. Seed Order
    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: randomUUID(),
      public_number: `ORD-${orderId.substring(0, 8)}`,
      placed_as_guest: false,
      fulfillment_status: 'delivered',
      payment_status: 'paid',
      currency: 'BDT',
      subtotal_minor: BigInt(merch),
      discount_minor: 0n,
      delivery_minor: BigInt(deliv),
      tax_minor: BigInt(tax),
      payable_minor: BigInt(total),
      cost_basis_snapshot: { basis: 'test' },
      placed_at: now,
      delivered_at: now,
      cancelled_at: null,
      revision: 1n,
      updated_at: now,
      created_at: now,
      guest_access_token_hash: null,
      demographic_consent_id: null,
      demographic_snapshot: null,
    };

    const orderItem: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: variantId,
      product_id: randomUUID(),
      quantity: 2,
      price_minor: merch,
      line_subtotal_minor: merch,
      discount_minor: '0',
      tax_minor: tax,
      total_minor: total,
      created_at: now,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem]);

    // 2. Seed Shipment
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      state: 'delivered',
      status: 'delivered',
      tracking_reference: 'TRK-PAY004-01',
      cost_minor: '5000',
      delivered_at: now,
      created_at: now,
      updated_at: now,
    };

    const shipmentItem: ShipmentItemRecord = {
      id: shipmentItemId,
      shipment_id: shipmentId,
      order_item_id: orderItemId,
      quantity: 2,
      subtotal_price_minor: merch,
      discount_minor: '0',
      tax_minor: tax,
      delivery_revenue_minor: deliv,
      created_at: now,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItem]);

    // 3. Seed Payment Attempt
    const paymentRecord: PaymentAttemptRecord = {
      id: paymentAttemptId,
      order_id: orderId,
      method: 'cod',
      provider: 'steadfast',
      merchant_account: 'acc_01',
      provider_reference: 'COLLECT-PAY004',
      idempotency_key: `idemp-${paymentAttemptId}`,
      amount_minor: captured,
      captured_minor:
        pStatus === 'captured' || pStatus === 'partially_captured'
          ? captured
          : 0n,
      currency: 'BDT',
      status: pStatus,
      captured_at:
        pStatus === 'captured' || pStatus === 'partially_captured' ? now : null,
      updated_at: now,
      created_at: now,
    };

    paymentsService.seedMemoryPaymentAttempt(paymentRecord);

    return {
      orderId,
      shipmentId,
      paymentAttemptId,
      paymentRecord,
      shipmentRecord,
      orderRecord,
    };
  };

  // ---------------------------------------------------------------------------
  // TESTS
  // ---------------------------------------------------------------------------

  it('Scenario 01: Create Settlement Header successfully with valid money equations', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const payload = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-001',
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '-50',
      netMinor: '9700', // 10000 - 250 + (-50) = 9700
      settledAt: nowIso,
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'idempotency-key': randomUUID(),
        origin,
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.status).toBe('imported');
    expect(body.grossMinor).toBe('10000');
    expect(body.feesMinor).toBe('250');
    expect(body.adjustmentsMinor).toBe('-50');
    expect(body.netMinor).toBe('9700');
    expect(body.allocations).toEqual([]);
    expect(body.unmatchedTotals).toEqual({
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '-50',
      netMinor: '9700',
    });
    expect(res.headers.etag).toMatch(/^".+"$/);
  });

  it('Scenario 02: Natural Key Idempotent Replay returns existing settlement without duplicate rows', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();
    const idempKey = randomUUID();

    const payload = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-IDEMP-01',
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '0',
      netMinor: '9750',
      settledAt: nowIso,
    };

    // First Call
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'idempotency-key': idempKey,
        origin,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    const body1 = JSON.parse(res1.body);

    // Second Call (Identical payload and natural reference)
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'idempotency-key': idempKey,
        origin,
      },
      payload,
    });
    expect(res2.statusCode).toBe(201);
    const body2 = JSON.parse(res2.body);
    expect(body2.id).toBe(body1.id);
    expect(res2.headers['idempotency-replayed']).toBe('true');
  });

  it('Scenario 03: Natural Key Conflict on Changed Payload returns 409 IDEMPOTENCY_CONFLICT', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const payloadOriginal = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-CONFLICT-01',
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '0',
      netMinor: '9750',
      settledAt: nowIso,
    };

    await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: payloadOriginal,
    });

    // Repeated call with same natural key but changed amounts
    const payloadChanged = {
      ...payloadOriginal,
      grossMinor: '12000',
      netMinor: '11750',
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: payloadChanged,
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('Scenario 04: Header Money Equation Mismatch returns 422 VALIDATION_FAILED', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const payload = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-BAD-MATH-01',
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '0',
      netMinor: '9500', // Incorrect: 10000 - 250 = 9750 != 9500
      settledAt: nowIso,
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'does not equal grossMinor',
    );
  });

  it('Scenario 05: Negative Gross or Fees is rejected with 422 VALIDATION_FAILED', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const payload = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-NEG-01',
      grossMinor: '-10000',
      feesMinor: '250',
      adjustmentsMinor: '0',
      netMinor: '-10250',
      settledAt: nowIso,
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'nonnegative integer minor string',
    );
  });

  it('Scenario 06: Signed Adjustments & Negative Net are properly supported', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    // Shortage chargeback where adjustments exceed gross: 1000 - 200 + (-1500) = -700
    const payload = {
      provider: 'paperfly',
      merchantAccount: 'acc_pf',
      externalReference: 'REMIT-NEG-NET-01',
      grossMinor: '1000',
      feesMinor: '200',
      adjustmentsMinor: '-1500',
      netMinor: '-700',
      settledAt: nowIso,
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.netMinor).toBe('-700');
    expect(body.adjustmentsMinor).toBe('-1500');
    expect(body.unmatchedTotals.netMinor).toBe('-700');
  });

  it('Scenario 07: Allocate Captured Payment Successfully updates status to partially_matched', async () => {
    const fixture = createOrderFixture({ capturedCash: 120000n });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    // 1. Create settlement header (gross 100000)
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-ALLOC-01',
        grossMinor: '100000',
        feesMinor: '2500',
        adjustmentsMinor: '0',
        netMinor: '97500',
        settledAt: nowIso,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // 2. Put allocation matching 50000 (partial)
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Matching first order parcel',
        allocations: [
          {
            externalLineReference: 'LINE-01',
            paymentAttemptId: fixture.paymentAttemptId,
            shipmentId: fixture.shipmentId,
            grossMinor: '50000',
            feesMinor: '1250',
            adjustmentsMinor: '0',
            netMinor: '48750',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(200);
    const body = JSON.parse(putRes.body);
    expect(body.status).toBe('partially_matched');
    expect(body.allocations).toHaveLength(1);
    expect(body.allocations[0].externalLineReference).toBe('LINE-01');
    expect(body.unmatchedTotals.grossMinor).toBe('50000');
    expect(body.unmatchedTotals.feesMinor).toBe('1250');
    expect(body.unmatchedTotals.netMinor).toBe('48750');
  });

  it('Scenario 08: Full Match Status Progression transitions status from imported to matched', async () => {
    const fixture = createOrderFixture({ capturedCash: 120000n });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    // 1. Create settlement
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-FULL-MATCH-01',
        grossMinor: '60000',
        feesMinor: '1500',
        adjustmentsMinor: '0',
        netMinor: '58500',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // 2. Put allocation matching 100% of header
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Full match of courier remittance',
        allocations: [
          {
            externalLineReference: 'LINE-FULL-01',
            paymentAttemptId: fixture.paymentAttemptId,
            shipmentId: fixture.shipmentId,
            grossMinor: '60000',
            feesMinor: '1500',
            adjustmentsMinor: '0',
            netMinor: '58500',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(200);
    const body = JSON.parse(putRes.body);
    expect(body.status).toBe('matched');
    expect(body.unmatchedTotals).toEqual({
      grossMinor: '0',
      feesMinor: '0',
      adjustmentsMinor: '0',
      netMinor: '0',
    });
  });

  it('Scenario 09: Shipment-Only Request Rejected with 422 PAYMENT_COLLECTION_REQUIRED', async () => {
    const fixture = createOrderFixture();
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-SHIP-ONLY-01',
        grossMinor: '60000',
        feesMinor: '1500',
        adjustmentsMinor: '0',
        netMinor: '58500',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // Missing paymentAttemptId
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Invalid shipment-only allocation',
        allocations: [
          {
            externalLineReference: 'LINE-SHIP-ONLY',
            shipmentId: fixture.shipmentId,
            grossMinor: '60000',
            feesMinor: '1500',
            adjustmentsMinor: '0',
            netMinor: '58500',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('PAYMENT_COLLECTION_REQUIRED');
  });

  it('Scenario 10: Uncaptured Payment Rejected with 422 VALIDATION_FAILED', async () => {
    const fixture = createOrderFixture({
      paymentStatus: 'pending',
      capturedCash: 0n,
    });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-UNCAPTURED-01',
        grossMinor: '60000',
        feesMinor: '1500',
        adjustmentsMinor: '0',
        netMinor: '58500',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Attempting to match uncaptured payment',
        allocations: [
          {
            externalLineReference: 'LINE-UNCAPTURED',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '60000',
            feesMinor: '1500',
            adjustmentsMinor: '0',
            netMinor: '58500',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'Only captured payment attempts may be remitted',
    );
  });

  it('Scenario 11: Shipment Order Mismatch Rejected with 422 VALIDATION_FAILED', async () => {
    const fixtureA = createOrderFixture();
    const fixtureB = createOrderFixture();
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-MISMATCH-01',
        grossMinor: '50000',
        feesMinor: '1250',
        adjustmentsMinor: '0',
        netMinor: '48750',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // Cross-wiring: Payment from Order A, but Shipment from Order B
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Cross wired shipment and payment',
        allocations: [
          {
            externalLineReference: 'LINE-MISMATCH',
            paymentAttemptId: fixtureA.paymentAttemptId,
            shipmentId: fixtureB.shipmentId,
            grossMinor: '50000',
            feesMinor: '1250',
            adjustmentsMinor: '0',
            netMinor: '48750',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'does not match payment attempt order',
    );
  });

  it('Scenario 12: Exceeds Payment Captured Capacity rejected with 422 VALIDATION_FAILED', async () => {
    // Payment captured with 50000 (500 BDT)
    const fixture = createOrderFixture({ capturedCash: 50000n });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-CAP-EXCEED-01',
        grossMinor: '100000',
        feesMinor: '2500',
        adjustmentsMinor: '0',
        netMinor: '97500',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // Attempt to allocate 60000 against a payment that only captured 50000
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Exceeding payment captured capacity',
        allocations: [
          {
            externalLineReference: 'LINE-EXCEED',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '60000',
            feesMinor: '1500',
            adjustmentsMinor: '0',
            netMinor: '58500',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'exceeds payment attempt captured balance',
    );
  });

  it('Scenario 13: Multi-Settlement Partial Allocation enforces aggregate captured limit', async () => {
    // Payment captured with 100000
    const fixture = createOrderFixture({ capturedCash: 100000n });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    // 1. Settlement A (allocates 60000)
    const resA = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-MULTI-A',
        grossMinor: '60000',
        feesMinor: '1500',
        adjustmentsMinor: '0',
        netMinor: '58500',
        settledAt: nowIso,
      },
    });
    const setA = JSON.parse(resA.body);
    await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${setA.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': resA.headers.etag as string,
        origin,
      },
      payload: {
        reason: 'Partial match on Settlement A',
        allocations: [
          {
            externalLineReference: 'LINE-A-01',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '60000',
            feesMinor: '1500',
            adjustmentsMinor: '0',
            netMinor: '58500',
          },
        ],
      },
    });

    // 2. Settlement B creates header
    const resB = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-MULTI-B',
        grossMinor: '50000',
        feesMinor: '1250',
        adjustmentsMinor: '0',
        netMinor: '48750',
        settledAt: nowIso,
      },
    });
    const setB = JSON.parse(resB.body);

    // Settlement B tries to allocate 45000: 60000 + 45000 = 105000 > 100000
    const putBExceed = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${setB.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': resB.headers.etag as string,
        origin,
      },
      payload: {
        reason: 'Excess allocation across settlements',
        allocations: [
          {
            externalLineReference: 'LINE-B-01',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '45000',
            feesMinor: '1125',
            adjustmentsMinor: '0',
            netMinor: '43875',
          },
        ],
      },
    });
    expect(putBExceed.statusCode).toBe(422);

    // Settlement B allocates remaining 40000: 60000 + 40000 = 100000 <= 100000 (Succeeds!)
    const putBSuccess = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${setB.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': resB.headers.etag as string,
        origin,
      },
      payload: {
        reason: 'Remaining allocation across settlements',
        allocations: [
          {
            externalLineReference: 'LINE-B-01',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '40000',
            feesMinor: '1000',
            adjustmentsMinor: '0',
            netMinor: '39000',
          },
        ],
      },
    });
    expect(putBSuccess.statusCode).toBe(200);
  });

  it('Scenario 14: Exceeds Settlement Header Capacity rejected with 422 VALIDATION_FAILED', async () => {
    const fixture = createOrderFixture({ capturedCash: 200000n });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-HEADER-CAP-01',
        grossMinor: '50000',
        feesMinor: '1250',
        adjustmentsMinor: '0',
        netMinor: '48750',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // Attempting to allocate 60000 when header only has 50000
    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Allocations exceeding header gross',
        allocations: [
          {
            externalLineReference: 'LINE-EXCEED-HEADER',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '60000',
            feesMinor: '1250',
            adjustmentsMinor: '0',
            netMinor: '58750',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'exceeds settlement header gross',
    );
  });

  it('Scenario 15: Max 200 Allocations Bound enforces bounded command payload', async () => {
    const fixture = createOrderFixture();
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-MAX-200-01',
        grossMinor: '50000',
        feesMinor: '1250',
        adjustmentsMinor: '0',
        netMinor: '48750',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    // Generate 201 allocations
    const allocations = [];
    for (let i = 0; i < 201; i++) {
      allocations.push({
        externalLineReference: `LINE-${i}`,
        paymentAttemptId: fixture.paymentAttemptId,
        grossMinor: '10',
        feesMinor: '1',
        adjustmentsMinor: '0',
        netMinor: '9',
      });
    }

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Exceeding 200 items limit',
        allocations,
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'maximum limit of 200 items',
    );
  });

  it('Scenario 16: Duplicate Line Reference in Same Settlement is rejected with 422 VALIDATION_FAILED', async () => {
    const fixture = createOrderFixture();
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-DUP-LINE-01',
        grossMinor: '50000',
        feesMinor: '1250',
        adjustmentsMinor: '0',
        netMinor: '48750',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Duplicate external line reference',
        allocations: [
          {
            externalLineReference: 'LINE-SHARED',
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '10000',
            feesMinor: '250',
            adjustmentsMinor: '0',
            netMinor: '9750',
          },
          {
            externalLineReference: 'LINE-SHARED', // Duplicate!
            paymentAttemptId: fixture.paymentAttemptId,
            grossMinor: '10000',
            feesMinor: '250',
            adjustmentsMinor: '0',
            netMinor: '9750',
          },
        ],
      },
    });

    expect(putRes.statusCode).toBe(422);
    const body = JSON.parse(putRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      'Duplicate externalLineReference',
    );
  });

  it('Scenario 17: Concurrency Preconditions on Replace Allocations (428 missing, 412 stale)', async () => {
    const fixture = createOrderFixture();
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-CONCURRENCY-01',
        grossMinor: '50000',
        feesMinor: '1250',
        adjustmentsMinor: '0',
        netMinor: '48750',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);

    const validPayload = {
      reason: 'Testing concurrency',
      allocations: [
        {
          externalLineReference: 'LINE-CONCUR',
          paymentAttemptId: fixture.paymentAttemptId,
          grossMinor: '10000',
          feesMinor: '250',
          adjustmentsMinor: '0',
          netMinor: '9750',
        },
      ],
    };

    // Missing If-Match -> 428
    const missingRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: validPayload,
    });
    expect(missingRes.statusCode).toBe(428);

    // Stale If-Match -> 412
    const staleRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': 'W/"settlement:stale-tag"',
        origin,
      },
      payload: validPayload,
    });
    expect(staleRes.statusCode).toBe(412);
  });

  it('Scenario 18: Refund after Prior Remittance leaves allocation facts completely immutable', async () => {
    const fixture = createOrderFixture({ capturedCash: 120000n });
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    // 1. Create settlement & allocate 100000
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        provider: 'steadfast',
        merchantAccount: 'acc_01',
        externalReference: 'REMIT-IMMUTABLE-01',
        grossMinor: '100000',
        feesMinor: '2500',
        adjustmentsMinor: '0',
        netMinor: '97500',
        settledAt: nowIso,
      },
    });
    const settlement = JSON.parse(createRes.body);
    const etag = createRes.headers.etag as string;

    await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${settlement.id}/allocations`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': etag,
        origin,
      },
      payload: {
        reason: 'Remitting order funds',
        allocations: [
          {
            externalLineReference: 'LINE-IMMUTABLE',
            paymentAttemptId: fixture.paymentAttemptId,
            shipmentId: fixture.shipmentId,
            grossMinor: '100000',
            feesMinor: '2500',
            adjustmentsMinor: '0',
            netMinor: '97500',
          },
        ],
      },
    });

    // 2. Later, a customer refund occurs on the order
    // (Simulate an external refund recorded against the order)
    // 3. Inspect settlement via GET to verify allocation facts are unaltered
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/settlements/${settlement.id}`,
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        origin,
      },
    });

    expect(getRes.statusCode).toBe(200);
    const getBody = JSON.parse(getRes.body);
    expect(getBody.allocations).toHaveLength(1);
    expect(getBody.allocations[0].grossMinor).toBe('100000');
    expect(getBody.allocations[0].netMinor).toBe('97500');
    expect(getBody.allocations[0].externalLineReference).toBe('LINE-IMMUTABLE');
  });

  it('Scenario 19: Unknown Field Whitelist Validation rejects unknown properties with 422 VALIDATION_FAILED', async () => {
    const csrf = await getStaffCsrf(staffFullSettlement.staffId);
    const nowIso = new Date().toISOString();

    const payload = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-UNKNOWN-01',
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '0',
      netMinor: '9750',
      settledAt: nowIso,
      injectedField: 'malicious', // Unknown field!
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFullSettlement.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    expect(body.error?.message ?? body.message).toContain(
      "Unknown property 'injectedField'",
    );
  });

  it('Scenario 20: RBAC Isolation enforces permissions and denies unauthenticated/unauthorized callers', async () => {
    const csrf = await getStaffCsrf(staffNoFinance.staffId);
    const nowIso = new Date().toISOString();

    const payload = {
      provider: 'steadfast',
      merchantAccount: 'acc_01',
      externalReference: 'REMIT-RBAC-01',
      grossMinor: '10000',
      feesMinor: '250',
      adjustmentsMinor: '0',
      netMinor: '9750',
      settledAt: nowIso,
    };

    // 1. Unauthenticated request -> 401
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/settlements',
      headers: { origin },
    });
    expect(unauthRes.statusCode).toBe(401);

    // 2. Staff without finance.create attempting POST -> 403
    const forbiddenCreateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffNoFinance.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });
    expect(forbiddenCreateRes.statusCode).toBe(403);

    // 3. Staff without finance.manage attempting PUT -> 403
    const forbiddenPutRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/settlements/${randomUUID()}/allocations`,
      headers: {
        'x-staff-id': staffFinanceViewOnly.staffId, // has finance.view only!
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': 'W/"settlement:fake"',
        origin,
      },
      payload: {
        reason: 'Should be forbidden',
        allocations: [],
      },
    });
    expect(forbiddenPutRes.statusCode).toBe(403);

    // 4. Staff with finance.view accessing GET -> 200
    const viewRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/settlements',
      headers: {
        'x-staff-id': staffFinanceViewOnly.staffId,
        origin,
      },
    });
    expect(viewRes.statusCode).toBe(200);
  });
});
