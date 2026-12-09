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
import { RefundsService } from '../../src/modules/finance/refunds.service.js';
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
import type {
  OrderCreditRecord,
  OrderCreditItemRecord,
} from '../../src/modules/finance/finance.types.js';
import type { PaymentAttemptRecord } from '../../src/modules/finance/payments.types.js';
import type {
  RefundRecord,
  RefundItemRecord,
} from '../../src/modules/finance/refunds.types.js';

describe('PAY-002: Refund Requests, Capacity Reservations and Approval Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let financeService: FinanceService;
  let paymentsService: PaymentsService;
  let refundsService: RefundsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // 1. Has orders.refund, finance.view, orders.view
  const staffFullRefund: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000701',
    userId: '00000000-0000-4000-8000-000000000711',
    roleCode: 'refund_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'orders.refund',
      'finance.manage',
      'finance.view',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'orders.refund',
        'finance.manage',
        'finance.view',
        'orders.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'orders.refund',
          'finance.manage',
          'finance.view',
          'orders.view',
        ].includes(c),
      ),
  };

  // 2. Has finance.view ONLY (lacks orders.refund)
  const staffFinanceViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000702',
    userId: '00000000-0000-4000-8000-000000000712',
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

  // 3. Has orders.refund ONLY (lacks finance.view)
  const staffRefundOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000703',
    userId: '00000000-0000-4000-8000-000000000713',
    roleCode: 'agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.refund']),
    hasPermission: (code: string) => code === 'orders.refund',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'orders.refund'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullRefund.staffId) return staffFullRefund;
      if (staffId === staffFinanceViewOnly.staffId) return staffFinanceViewOnly;
      if (staffId === staffRefundOnly.staffId) return staffRefundOnly;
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
    refundsService = moduleRef.get(RefundsService);
    etagService = moduleRef.get(ETagService);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    bookingService.clearMemoryStore();
    financeService.clearMemoryStore();
    paymentsService.clearMemoryStore();
    refundsService.clearMemoryStore();
  });

  async function fetchCsrfToken(): Promise<{ token: string; cookie: string }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const setCookie = res.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie)
      ? setCookie.join('; ')
      : (setCookie ?? '');
    return { token: body.csrfToken, cookie: cookieStr };
  }

  // Standard Test Fixture Generator
  const createTestFixture = (overrides?: {
    deliveredMerchandise?: string;
    deliveredTax?: string;
    deliveredDelivery?: string;
    capturedCash?: bigint;
    creditMerchandise?: string;
    creditDelivery?: string;
    creditTax?: string;
  }) => {
    const orderId = randomUUID();
    const variantId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const creditId = randomUUID();
    const creditItemId = randomUUID();
    const paymentAttemptId = randomUUID();
    const now = new Date();

    const merchandiseMinor = overrides?.deliveredMerchandise ?? '100000'; // 1000.00 BDT
    const taxMinor = overrides?.deliveredTax ?? '0';
    const deliveryRevenueMinor = overrides?.deliveredDelivery ?? '20000'; // 200.00 BDT
    const captured = overrides?.capturedCash ?? 120000n; // 1200.00 BDT (full paid)
    const creditMerch = overrides?.creditMerchandise ?? '50000'; // 500.00 BDT
    const creditDeliv = overrides?.creditDelivery ?? '10000'; // 100.00 BDT
    const creditTax = overrides?.creditTax ?? '0';
    const creditTotal = (
      BigInt(creditMerch) +
      BigInt(creditDeliv) +
      BigInt(creditTax)
    ).toString();

    const totalMinor = (
      BigInt(merchandiseMinor) +
      BigInt(taxMinor) +
      BigInt(deliveryRevenueMinor)
    ).toString();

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
      subtotal_minor: BigInt(merchandiseMinor),
      discount_minor: 0n,
      delivery_minor: BigInt(deliveryRevenueMinor),
      tax_minor: BigInt(taxMinor),
      payable_minor: BigInt(totalMinor),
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
      price_minor: merchandiseMinor,
      line_subtotal_minor: merchandiseMinor,
      discount_minor: '0',
      tax_minor: taxMinor,
      total_minor: totalMinor,
      created_at: now,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem]);

    // 2. Seed Delivered Shipment
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      tracking_number: 'TRK-REF-001',
      status: 'delivered',
      delivery_cost_minor: deliveryRevenueMinor,
      delivery_cost_posted_at: now,
      created_at: now,
      updated_at: now,
    };

    const shipmentItem: ShipmentItemRecord = {
      id: shipmentItemId,
      shipment_id: shipmentId,
      order_item_id: orderItemId,
      variant_id: variantId,
      quantity: 2,
      unit_cost: '250.000000',
      merchandise_minor: merchandiseMinor,
      discount_minor: '0',
      tax_minor: taxMinor,
      delivery_revenue_minor: deliveryRevenueMinor,
      created_at: now,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItem]);

    // 3. Seed Captured Payment Attempt
    const paymentAttempt: PaymentAttemptRecord = {
      id: paymentAttemptId,
      order_id: orderId,
      method: 'cod',
      provider: 'manual',
      merchant_account: 'cod-desk',
      provider_reference: 'COLL-REF-001',
      idempotency_key: randomUUID(),
      amount_minor: captured,
      captured_minor: captured,
      currency: 'BDT',
      status: 'captured',
      captured_at: now,
      updated_at: now,
      created_at: now,
    };
    paymentsService.seedMemoryPaymentAttempt(paymentAttempt);

    // 4. Seed Positive Economic Credit
    const credit: OrderCreditRecord = {
      id: creditId,
      order_id: orderId,
      return_id: null,
      posted_by_staff_id: staffFullRefund.staffId,
      idempotency_key: randomUUID(),
      direction: 'credit',
      reversal_of_id: null,
      merchandise_minor: creditMerch,
      tax_minor: creditTax,
      delivery_minor: creditDeliv,
      total_minor: creditTotal,
      sign: 1,
      reason: 'Customer return approved',
      posted_at: now,
      created_at: now,
    };
    const creditItem: OrderCreditItemRecord = {
      id: creditItemId,
      credit_id: creditId,
      order_item_id: orderItemId,
      return_item_id: null,
      quantity: 1,
      merchandise_minor: creditMerch,
      tax_minor: creditTax,
      created_at: now,
    };
    financeService.seedMemoryCredit(credit, [creditItem]);

    return {
      orderId,
      orderItemId,
      shipmentId,
      creditId,
      creditItemId,
      paymentAttemptId,
      orderRecord,
    };
  };

  // =========================================================================
  // Scenarios
  // =========================================================================

  it('Scenario 1: Happy Path - Create refund request in requested status under valid order ETag', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const idempotencyKey = randomUUID();

    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Partial cash refund for returned shirt',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '25000',
          taxMinor: '0',
        },
      ],
      deliveryMinor: '5000',
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': idempotencyKey,
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data).toBeDefined();
    expect(body.data.orderId).toBe(fixture.orderId);
    expect(body.data.orderCreditId).toBe(fixture.creditId);
    expect(body.data.paymentAttemptId).toBe(fixture.paymentAttemptId);
    expect(body.data.status).toBe('requested');
    expect(body.data.merchandiseMinor).toBe('25000');
    expect(body.data.deliveryMinor).toBe('5000');
    expect(body.data.taxMinor).toBe('0');
    expect(body.data.totalMinor).toBe('30000');
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].orderItemId).toBe(fixture.orderItemId);
    expect(body.data.items[0].quantity).toBe(1);

    // ETag returns updated order revision ETag (revision 2)
    const expectedNewOrderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      2n,
    );
    expect(res.headers.etag).toBe(expectedNewOrderETag);
  });

  it('Scenario 2: Happy Path - Create refund with approveNow: true directly approves under same actor', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Immediate manager approved refund',
      approveNow: true,
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '20000',
          taxMinor: '0',
        },
      ],
      deliveryMinor: '0',
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data.status).toBe('approved');
    expect(body.data.totalMinor).toBe('20000');
  });

  it('Scenario 3: Happy Path - Transition requested -> approved via POST /admin/refunds/:refundId/approve', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 1. Create requested refund
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Refund pending supervisor review',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '20000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const refundId = createRes.json().data.id;

    // 2. Read detail with GET to get refund ETag
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds/${refundId}`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(getRes.statusCode).toBe(200);
    const refundETag = getRes.headers.etag as string;
    expect(refundETag).toBeDefined();

    // 3. Approve refund under refund ETag
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refundId}/approve`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': refundETag,
      },
      payload: {
        reason: 'Confirmed return inspection and approved refund',
      },
    });

    expect(approveRes.statusCode).toBe(200);
    const approveBody = approveRes.json();
    expect(approveBody.data.status).toBe('approved');
    expect(approveRes.headers.etag).toBeDefined();
    expect(approveRes.headers.etag).not.toBe(refundETag);
  });

  it('Scenario 4: Ceiling 1 - Over-refund on captured payment is rejected with 422', async () => {
    // Payment captured only 20000 (200 BDT)
    const fixture = createTestFixture({ capturedCash: 20000n });
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Attempt refund of 30000 (exceeds 20000 captured)
    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Attempt excessive refund',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '30000',
          taxMinor: '0',
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('captured payment balance');
  });

  it('Scenario 5: Ceiling 3 - Part-paid COD order with zero refundable liability rejects refund with 422', async () => {
    // Delivered D = 120000, Credit E = 60000 => S = 60000.
    // Captured C = 40000 => N = 40000.
    // Refundable liability = max(N - S, 0) = max(40000 - 60000, 0) = 0!
    const fixture = createTestFixture({ capturedCash: 40000n });
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Refund when customer underpaid',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '10000',
          taxMinor: '0',
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain(
      'available refundable liability',
    );
  });

  it('Scenario 6: Ceiling 3 - Full-paid order with positive refundable liability succeeds within bounds', async () => {
    // D = 120000, E = 60000 => S = 60000.
    // Captured C = 100000 => N = 100000.
    // Refundable liability = max(100000 - 60000, 0) = 40000.
    const fixture = createTestFixture({ capturedCash: 100000n });
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Refund 35000 <= 40000 succeeds
    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Refund within refundable liability',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '35000',
          taxMinor: '0',
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().data.totalMinor).toBe('35000');
  });

  it('Scenario 7: Live reservation in requested status immediately consumes liability and blocks excessive second refund', async () => {
    // Liability is 40000
    const fixture = createTestFixture({ capturedCash: 100000n });
    const csrf = await fetchCsrfToken();
    let orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 1. First refund of 30000 reserves capacity (leaves 10000 available liability)
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'First partial refund',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0, // price adjustment
            merchandiseMinor: '30000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res1.statusCode).toBe(201);
    orderETag = res1.headers.etag as string;

    // 2. Second refund of 15000 exceeds remaining 10000 liability => fails 422
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Second excessive refund',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0,
            merchandiseMinor: '15000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res2.statusCode).toBe(422);
    expect(res2.json().error.code).toBe('VALIDATION_FAILED');
    expect(res2.json().error.message).toContain(
      'available refundable liability',
    );

    // 3. Second refund of 10000 succeeds
    const res3 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Second exact remainder refund',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res3.statusCode).toBe(201);
    expect(res3.json().data.totalMinor).toBe('10000');
  });

  it('Scenario 8: Ceiling 2 - Over-refund on credit line item merchandise is rejected with 422', async () => {
    // Credit item merchandise is 50000
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Request 55000 merchandise on the credit line
    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Exceed line item merchandise',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '55000',
          taxMinor: '0',
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('credit line merchandise');
  });

  it('Scenario 9: Ceiling 2 - Over-refund on credit header delivery fee is rejected with 422', async () => {
    // Credit delivery fee is 10000
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Request delivery fee 12000
    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Exceed credit delivery fee',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '20000',
          taxMinor: '0',
        },
      ],
      deliveryMinor: '12000',
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('credit delivery amount');
  });

  it('Scenario 10: Price adjustment refund with quantity: 0 succeeds within bounds', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Post-delivery courtesy price adjustment refund',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 0, // Zero quantity price credit
          merchandiseMinor: '15000',
          taxMinor: '0',
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().data.items[0].quantity).toBe(0);
    expect(res.json().data.totalMinor).toBe('15000');
  });

  it('Scenario 11: Cross-entity invariant - Active refund reservation blocks credit reversal with 409 RESOURCE_IN_USE', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    let orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 1. Create refund referencing credit
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Active refund reservation',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '20000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    orderETag = createRes.headers.etag as string;

    // 2. Attempt to reverse the referenced order credit
    const revRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${fixture.creditId}/reversal`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempt credit reversal while refund active',
      },
    });

    expect(revRes.statusCode).toBe(409);
    expect(revRes.json().error.code).toBe('RESOURCE_IN_USE');
  });

  it('Scenario 12: Idempotency replay returns 201 with Idempotency-Replayed header', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const key = randomUUID();

    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'Idempotent refund request',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '10000',
          taxMinor: '0',
        },
      ],
    };

    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    expect(res1.headers['idempotency-replayed']).toBeUndefined();

    // Replay with exact same key & payload
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload,
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    expect(res2.json().data.id).toBe(res1.json().data.id);
  });

  it('Scenario 13: Idempotency conflict with modified payload returns 409 IDEMPOTENCY_CONFLICT', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const key = randomUUID();

    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Initial payload reason',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res1.statusCode).toBe(201);

    // Replay with modified reason
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Altered payload reason',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res2.statusCode).toBe(409);
    expect(res2.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('Scenario 14: ETag checks on refund create (missing If-Match -> 428, stale -> 412)', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();

    const payload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'ETag test',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '10000',
          taxMinor: '0',
        },
      ],
    };

    // Missing If-Match => 428
    const resNoEtag = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(resNoEtag.statusCode).toBe(428);
    expect(resNoEtag.json().error.code).toBe('PRECONDITION_REQUIRED');

    // Stale If-Match => 412
    const resStale = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': '"stale-etag-value"',
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(resStale.statusCode).toBe(412);
    expect(resStale.json().error.code).toBe('EDIT_CONFLICT');
  });

  it('Scenario 15: ETag checks on refund approve (missing If-Match -> 428, stale -> 412)', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Refund for approve ETag test',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    const refundId = createRes.json().data.id;

    // Missing If-Match => 428
    const resNoEtag = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refundId}/approve`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
      payload: { reason: 'Approving' },
    });
    expect(resNoEtag.statusCode).toBe(428);
    expect(resNoEtag.json().error.code).toBe('PRECONDITION_REQUIRED');

    // Stale If-Match => 412
    const resStale = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refundId}/approve`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': '"stale-refund-etag"',
      },
      payload: { reason: 'Approving' },
    });
    expect(resStale.statusCode).toBe(412);
    expect(resStale.json().error.code).toBe('EDIT_CONFLICT');
  });

  it('Scenario 16: Invalid transition on approve - already approved refund returns 409 INVALID_TRANSITION', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Create directly with approveNow: true
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Approved refund',
        approveNow: true,
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    const refundId = createRes.json().data.id;

    // Fetch ETag
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds/${refundId}`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    const refundETag = getRes.headers.etag as string;

    // Attempt second approve
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refundId}/approve`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': refundETag,
      },
      payload: { reason: 'Attempt second approve' },
    });

    expect(approveRes.statusCode).toBe(409);
    expect(approveRes.json().error.code).toBe('INVALID_TRANSITION');
  });

  it('Scenario 17: Query / list with keyset pagination and filters (status, orderId)', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    let orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Create refund 1 (requested)
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Refund 1',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
        ],
      },
    });
    orderETag = res1.headers.etag as string;

    // Create refund 2 (approved)
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Refund 2',
        approveNow: true,
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
        ],
      },
    });

    // 1. List with limit=1
    const listRes1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds?limit=1`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(listRes1.statusCode).toBe(200);
    const page1 = listRes1.json();
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeDefined();

    // 2. Query next page using cursor
    const listRes2 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(listRes2.statusCode).toBe(200);
    const page2 = listRes2.json();
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0].id).not.toBe(page1.items[0].id);

    // 3. Filter by status=approved
    const listApproved = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds?status=approved`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(listApproved.statusCode).toBe(200);
    const approvedPage = listApproved.json();
    expect(approvedPage.items.every((i: any) => i.status === 'approved')).toBe(
      true,
    );

    // 4. Filter by orderId
    const listOrder = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds?orderId=${fixture.orderId}`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(listOrder.statusCode).toBe(200);
    expect(
      listOrder.json().items.every((i: any) => i.orderId === fixture.orderId),
    ).toBe(true);
  });

  it('Scenario 18: Detail query GET /admin/refunds/:refundId returns 200 with ETag or 404 for missing', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Refund for detail check',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    const refundId = createRes.json().data.id;

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds/${refundId}`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(refundId);
    expect(res.headers.etag).toBeDefined();

    // Missing ID => 404
    const resNotFound = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds/${randomUUID()}`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
      },
    });
    expect(resNotFound.statusCode).toBe(404);
    expect(resNotFound.json().error.code).toBe('NOT_FOUND');
  });

  it('Scenario 19: Security and RBAC permission guards', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const createPayload = {
      orderCreditId: fixture.creditId,
      paymentAttemptId: fixture.paymentAttemptId,
      reason: 'RBAC test',
      items: [
        {
          orderItemId: fixture.orderItemId,
          quantity: 1,
          merchandiseMinor: '10000',
          taxMinor: '0',
        },
      ],
    };

    // 1. Staff with finance.view only (lacks orders.refund) calling POST /orders/:orderId/refunds => 403
    const resNoRefundPerm = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFinanceViewOnly.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: createPayload,
    });
    expect(resNoRefundPerm.statusCode).toBe(403);
    expect(resNoRefundPerm.json().error.code).toBe('PERMISSION_DENIED');

    // 2. Staff with orders.refund only (lacks finance.view) calling GET /admin/refunds => 403
    const resNoFinanceView = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffRefundOnly.staffId,
      },
    });
    expect(resNoFinanceView.statusCode).toBe(403);
    expect(resNoFinanceView.json().error.code).toBe('PERMISSION_DENIED');

    // 3. Unauthenticated request (no x-staff-id) => 401
    const resUnauth = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: createPayload,
    });
    expect(resUnauth.statusCode).toBe(401);
    expect(resUnauth.json().error.code).toBe('AUTH_REQUIRED');
  });

  it('Scenario 20: Strict input validation rejects unknown keys, duplicate items, uncaptured payment', async () => {
    const fixture = createTestFixture();
    const csrf = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 1. Unknown body key
    const resUnknownKey = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Unknown key',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
        extraKey: 'not_allowed',
      },
    });
    expect(resUnknownKey.statusCode).toBe(422);
    expect(resUnknownKey.json().error.code).toBe('VALIDATION_FAILED');

    // 2. Duplicate orderItemId in items array
    const resDupItem = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: fixture.paymentAttemptId,
        reason: 'Duplicate item',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(resDupItem.statusCode).toBe(422);
    expect(resDupItem.json().error.code).toBe('VALIDATION_FAILED');
    expect(resDupItem.json().error.message).toContain('Duplicate orderItemId');

    // 3. Uncaptured payment attempt
    const uncapturedPaymentId = randomUUID();
    paymentsService.seedMemoryPaymentAttempt({
      id: uncapturedPaymentId,
      order_id: fixture.orderId,
      method: 'cod',
      provider: 'manual',
      merchant_account: 'cod-desk',
      provider_reference: null,
      idempotency_key: randomUUID(),
      amount_minor: 50000n,
      captured_minor: 0n,
      currency: 'BDT',
      status: 'initiated', // not captured!
      captured_at: null,
      updated_at: new Date(),
      created_at: new Date(),
    });

    const resUncaptured = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/refunds`,
      headers: {
        origin,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        orderCreditId: fixture.creditId,
        paymentAttemptId: uncapturedPaymentId,
        reason: 'Refund uncaptured payment',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(resUncaptured.statusCode).toBe(422);
    expect(resUncaptured.json().error.code).toBe('VALIDATION_FAILED');
    expect(resUncaptured.json().error.message).toContain('not captured');
  });
});
