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
  RefundRecord,
} from '../../src/modules/finance/finance.types.js';
import type { PaymentAttemptRecord } from '../../src/modules/finance/payments.types.js';

describe('FIN-002: Exact Credit Reversal and Signed Eligibility Conservation Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let financeService: FinanceService;
  let paymentsService: PaymentsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // 1. Has BOTH orders.refund AND finance.manage (+ finance.view, orders.view)
  const staffFullFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000601',
    userId: '00000000-0000-4000-8000-000000000611',
    roleCode: 'finance_manager',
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

  // 2. Has orders.refund ONLY (lacks finance.manage)
  const staffRefundOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000602',
    userId: '00000000-0000-4000-8000-000000000612',
    roleCode: 'support_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.refund', 'orders.view']),
    hasPermission: (code: string) =>
      ['orders.refund', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.refund', 'orders.view'].includes(c)),
  };

  // 3. Has finance.manage ONLY (lacks orders.refund)
  const staffFinanceOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000603',
    userId: '00000000-0000-4000-8000-000000000613',
    roleCode: 'accountant',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.manage', 'finance.view', 'orders.view']),
    hasPermission: (code: string) =>
      ['finance.manage', 'finance.view', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['finance.manage', 'finance.view', 'orders.view'].includes(c),
      ),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullFinance.staffId) return staffFullFinance;
      if (staffId === staffRefundOnly.staffId) return staffRefundOnly;
      if (staffId === staffFinanceOnly.staffId) return staffFinanceOnly;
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

  interface SeedDeliveredOrderFixture {
    orderId: string;
    variantId: string;
    orderItemId: string;
    shipmentId: string;
    shipmentItemId: string;
    orderRecord: OrderRecord;
  }

  function seedDeliveredOrderFixture(options?: {
    merchandiseMinor?: string;
    taxMinor?: string;
    deliveryRevenueMinor?: string;
    initialRevision?: bigint;
    paymentStatus?: OrderRecord['payment_status'];
  }): SeedDeliveredOrderFixture {
    const orderId = randomUUID();
    const variantId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const now = new Date();

    const merchandiseMinor = options?.merchandiseMinor ?? '120000';
    const taxMinor = options?.taxMinor ?? '10000';
    const deliveryRevenueMinor = options?.deliveryRevenueMinor ?? '20000';
    const totalMinor = (
      BigInt(merchandiseMinor) +
      BigInt(taxMinor) +
      BigInt(deliveryRevenueMinor)
    ).toString();
    const revision = options?.initialRevision ?? 1n;
    const paymentStatus = options?.paymentStatus ?? 'pending';

    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: randomUUID(),
      public_number: `ORD-${orderId.substring(0, 8)}`,
      placed_as_guest: false,
      fulfillment_status: 'delivered',
      payment_status: paymentStatus,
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
      revision,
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
      quantity: 1,
      price_minor: merchandiseMinor,
      line_subtotal_minor: merchandiseMinor,
      discount_minor: '0',
      tax_minor: taxMinor,
      total_minor: totalMinor,
      created_at: now,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem]);

    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      tracking_number: 'TRK-REV-001',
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
      quantity: 1,
      unit_cost: '60000.000000',
      merchandise_minor: merchandiseMinor,
      discount_minor: '0',
      tax_minor: taxMinor,
      delivery_revenue_minor: deliveryRevenueMinor,
      created_at: now,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItem]);

    return {
      orderId,
      variantId,
      orderItemId,
      shipmentId,
      shipmentItemId,
      orderRecord,
    };
  }

  function seedPositiveCredit(
    orderId: string,
    orderItemId: string,
    options?: {
      merchandiseMinor?: string;
      taxMinor?: string;
      deliveryMinor?: string;
      quantity?: number;
      reason?: string;
    },
  ): {
    creditId: string;
    creditRecord: OrderCreditRecord;
    itemRecord: OrderCreditItemRecord;
  } {
    const creditId = randomUUID();
    const itemId = randomUUID();
    const now = new Date();

    const merchandiseMinor = options?.merchandiseMinor ?? '120000';
    const taxMinor = options?.taxMinor ?? '10000';
    const deliveryMinor = options?.deliveryMinor ?? '20000';
    const quantity = options?.quantity ?? 1;
    const totalMinor = (
      BigInt(merchandiseMinor) +
      BigInt(taxMinor) +
      BigInt(deliveryMinor)
    ).toString();

    const creditRecord: OrderCreditRecord = {
      id: creditId,
      order_id: orderId,
      return_id: null,
      posted_by_staff_id: staffFullFinance.staffId,
      idempotency_key: randomUUID(),
      direction: 'credit',
      reversal_of_id: null,
      merchandise_minor: merchandiseMinor,
      tax_minor: taxMinor,
      delivery_minor: deliveryMinor,
      total_minor: totalMinor,
      sign: 1,
      reason: options?.reason ?? 'Initial concessions credit',
      posted_at: now,
      created_at: now,
    };

    const itemRecord: OrderCreditItemRecord = {
      id: itemId,
      credit_id: creditId,
      order_item_id: orderItemId,
      return_item_id: null,
      quantity,
      merchandise_minor: merchandiseMinor,
      tax_minor: taxMinor,
      created_at: now,
    };

    financeService.seedMemoryCredit(creditRecord, [itemRecord]);

    return { creditId, creditRecord, itemRecord };
  }

  // =========================================================================
  // Scenario 01: Happy Path Credit Reversal
  // =========================================================================
  it('Scenario 01: successfully posts exact reversal of positive credit, incrementing order revision and copying items', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
      {
        merchandiseMinor: '120000',
        taxMinor: '10000',
        deliveryMinor: '20000',
      },
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const idempotencyKey = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': idempotencyKey,
      },
      payload: {
        reason: 'Administrative correction of misallocated concession',
      },
    });

    expect(res.statusCode).toBe(201);
    const expectedNewETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      2n,
    );
    expect(res.headers.etag).toBe(expectedNewETag);

    const body = JSON.parse(res.body);
    expect(body.data.id).toBeDefined();
    expect(body.data.id).not.toBe(creditId);
    expect(body.data.orderId).toBe(fixture.orderId);
    expect(body.data.direction).toBe('reversal');
    expect(body.data.reversalOfId).toBe(creditId);
    expect(body.data.merchandiseMinor).toBe('120000');
    expect(body.data.taxMinor).toBe('10000');
    expect(body.data.deliveryMinor).toBe('20000');
    expect(body.data.totalMinor).toBe('150000');
    expect(body.data.reason).toBe(
      'Administrative correction of misallocated concession',
    );

    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].orderItemId).toBe(fixture.orderItemId);
    expect(body.data.items[0].quantity).toBe(1);
    expect(body.data.items[0].merchandiseMinor).toBe('120000');
    expect(body.data.items[0].taxMinor).toBe('10000');

    // Confirm parent order revision incremented in store
    const updatedOrder = bookingService.getMemoryOrder(fixture.orderId);
    expect(updatedOrder?.revision).toBe(2n);
  });

  // =========================================================================
  // Scenario 02: Reversal Restores Delivered Eligibility
  // =========================================================================
  it('Scenario 02: credit reversal restores delivered eligibility, allowing new credit for original amounts', async () => {
    const fixture = seedDeliveredOrderFixture({
      merchandiseMinor: '100000',
      taxMinor: '10000',
      deliveryRevenueMinor: '20000',
    });
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
      {
        merchandiseMinor: '100000',
        taxMinor: '10000',
        deliveryMinor: '20000',
      },
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    let currentETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 1. Verify that attempting to credit an additional 50000 merchandise fails due to capacity exhaustion
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempting credit beyond delivered amount',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0,
            merchandiseMinor: '50000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(failRes.statusCode).toBe(422);
    const failBody = JSON.parse(failRes.body);
    expect(failBody.error.details[0].code).toBe(
      'EXCEEDS_DELIVERED_ELIGIBILITY',
    );

    // 2. Reverse the original credit
    const revRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Reversing prior credit to restore full revenue eligibility',
      },
    });
    expect(revRes.statusCode).toBe(201);
    currentETag = revRes.headers['etag'] as string;
    expect(currentETag).toBe(
      etagService.computeRevisionETag('order', fixture.orderId, 2n),
    );

    // 3. Now attempt the 50000 merchandise credit again — it MUST succeed now
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason:
          'Now valid because reversal restored delivered revenue eligibility',
        items: [
          {
            orderItemId: fixture.orderItemId,
            quantity: 0,
            merchandiseMinor: '50000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(retryRes.statusCode).toBe(201);
    const retryBody = JSON.parse(retryRes.body);
    expect(retryBody.data.direction).toBe('credit');
    expect(retryBody.data.merchandiseMinor).toBe('50000');
  });

  // =========================================================================
  // Scenario 03: Reversal of a Reversal Forbidden (No Reversal Chains)
  // =========================================================================
  it('Scenario 03: rejecting reversal of an existing reversal with 422 INVALID_SOURCE_DIRECTION', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Perform first valid reversal
    const revRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Valid first reversal',
      },
    });
    expect(revRes.statusCode).toBe(201);
    const reversalCreditId = JSON.parse(revRes.body).data.id;
    const updatedETag = revRes.headers['etag'] as string;

    // Attempt to reverse the reversal itself
    const chainRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${reversalCreditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': updatedETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempting invalid reversal of reversal',
      },
    });

    expect(chainRes.statusCode).toBe(422);
    const body = JSON.parse(chainRes.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('INVALID_SOURCE_DIRECTION');
  });

  // =========================================================================
  // Scenario 04: Duplicate Second Reversal Rejected
  // =========================================================================
  it('Scenario 04: duplicate second reversal attempt on the same source credit fails with 409 ALREADY_REVERSED', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // First reversal
    const rev1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Legitimate original reversal',
      },
    });
    expect(rev1.statusCode).toBe(201);
    const updatedETag = rev1.headers['etag'] as string;

    // Second reversal on same creditId with new idempotency key
    const rev2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': updatedETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempting second duplicate reversal',
      },
    });

    expect(rev2.statusCode).toBe(409);
    const body = JSON.parse(rev2.body);
    expect(body.error.code).toBe('INVALID_TRANSITION');
    expect(body.error.details[0].code).toBe('ALREADY_REVERSED');
  });

  // =========================================================================
  // Scenario 05: Source Credit Not Found
  // =========================================================================
  it('Scenario 05: non-existent creditId returns 404 NOT_FOUND CREDIT_NOT_FOUND', async () => {
    const fixture = seedDeliveredOrderFixture();
    const nonExistentCreditId = randomUUID();

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${nonExistentCreditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Reversing ghost credit',
      },
    });

    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.details[0].code).toBe('CREDIT_NOT_FOUND');
  });

  // =========================================================================
  // Scenario 06: Blocked While Active Refund Exists
  // =========================================================================
  it('Scenario 06: credit reversal blocked with 409 CREDIT_HAS_ACTIVE_REFUNDS for active refund states', async () => {
    const activeStates: RefundRecord['status'][] = [
      'requested',
      'approved',
      'submitted',
      'uncertain',
    ];

    for (const st of activeStates) {
      bookingService.clearMemoryStore();
      financeService.clearMemoryStore();

      const fixture = seedDeliveredOrderFixture();
      const { creditId } = seedPositiveCredit(
        fixture.orderId,
        fixture.orderItemId,
      );

      // Seed an active refund referencing this credit
      const refundRecord: RefundRecord = {
        id: randomUUID(),
        order_id: fixture.orderId,
        payment_attempt_id: randomUUID(),
        order_credit_id: creditId,
        return_id: null,
        requested_by_staff_id: staffFullFinance.staffId,
        idempotency_key: randomUUID(),
        provider_reference: null,
        merchandise_minor: 120000n,
        delivery_minor: 20000n,
        tax_minor: 10000n,
        total_minor: 150000n,
        status: st,
        reason: `Pending refund with status ${st}`,
        completed_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      };
      financeService.seedMemoryRefund(refundRecord);

      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const orderETag = etagService.computeRevisionETag(
        'order',
        fixture.orderId,
        1n,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/credits/${creditId}/reversal`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': orderETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          reason: 'Attempting reversal while refund active',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('RESOURCE_IN_USE');
      expect(body.error.details[0].code).toBe('CREDIT_HAS_ACTIVE_REFUNDS');
    }
  });

  // =========================================================================
  // Scenario 07: Blocked While Succeeded Refund Exists
  // =========================================================================
  it('Scenario 07: credit reversal blocked with 409 CREDIT_HAS_ACTIVE_REFUNDS when succeeded refund exists', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const succeededRefund: RefundRecord = {
      id: randomUUID(),
      order_id: fixture.orderId,
      payment_attempt_id: randomUUID(),
      order_credit_id: creditId,
      return_id: null,
      requested_by_staff_id: staffFullFinance.staffId,
      idempotency_key: randomUUID(),
      provider_reference: 'BKASH-REF-001',
      merchandise_minor: 120000n,
      delivery_minor: 20000n,
      tax_minor: 10000n,
      total_minor: 150000n,
      status: 'succeeded',
      reason: 'Payout succeeded',
      completed_at: new Date(),
      updated_at: new Date(),
      created_at: new Date(),
    };
    financeService.seedMemoryRefund(succeededRefund);

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempting reversal when refund was paid out',
      },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('RESOURCE_IN_USE');
    expect(body.error.details[0].code).toBe('CREDIT_HAS_ACTIVE_REFUNDS');
  });

  // =========================================================================
  // Scenario 08: Inactive Refund Does NOT Block
  // =========================================================================
  it('Scenario 08: inactive terminal refund states (failed, rejected, cancelled) allow reversal to succeed', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const inactiveStatuses: RefundRecord['status'][] = [
      'failed',
      'rejected',
      'cancelled',
    ];
    for (const st of inactiveStatuses) {
      const inactiveRefund: RefundRecord = {
        id: randomUUID(),
        order_id: fixture.orderId,
        payment_attempt_id: randomUUID(),
        order_credit_id: creditId,
        return_id: null,
        requested_by_staff_id: staffFullFinance.staffId,
        idempotency_key: randomUUID(),
        provider_reference: null,
        merchandise_minor: 10000n,
        delivery_minor: 0n,
        tax_minor: 0n,
        total_minor: 10000n,
        status: st,
        reason: `Terminated refund: ${st}`,
        completed_at: new Date(),
        updated_at: new Date(),
        created_at: new Date(),
      };
      financeService.seedMemoryRefund(inactiveRefund);
    }

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Reversing credit with inactive terminal refunds',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.data.direction).toBe('reversal');
  });

  // =========================================================================
  // Scenario 09: Parent Order Payment Status Recalculation
  // =========================================================================
  it('Scenario 09: reversal increases net payable S, transitioning order status from paid back to partially_paid', async () => {
    // 1. Delivered recognized payable D = 100000
    const fixture = seedDeliveredOrderFixture({
      merchandiseMinor: '80000',
      taxMinor: '0',
      deliveryRevenueMinor: '20000',
      paymentStatus: 'paid',
    });

    // 2. Customer paid cash C = 80000
    const paymentRecord: PaymentAttemptRecord = {
      id: randomUUID(),
      order_id: fixture.orderId,
      method: 'cod',
      provider: 'manual',
      merchant_account: 'default',
      provider_reference: 'COD-123',
      idempotency_key: randomUUID(),
      amount_minor: 80000n,
      captured_minor: 80000n,
      currency: 'BDT',
      status: 'captured',
      captured_at: new Date(),
      updated_at: new Date(),
      created_at: new Date(),
    };
    paymentsService.seedMemoryPaymentAttempt(paymentRecord);

    // 3. Positive credit issued for 20000: D = 100000, E = 20000 => S = 80000 => C = 80000 >= S => order was paid
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
      {
        merchandiseMinor: '20000',
        taxMinor: '0',
        deliveryMinor: '0',
      },
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 4. Reverse the 20000 credit => E becomes 0, S becomes 100000 => C = 80000 < S = 100000 => partially_paid
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Restoring full payable requirement',
      },
    });

    expect(res.statusCode).toBe(201);

    // Verify order's payment_status transitioned to partially_paid
    const updatedOrder = bookingService.getMemoryOrder(fixture.orderId);
    expect(updatedOrder?.payment_status).toBe('partially_paid');
  });

  // =========================================================================
  // Scenario 10: Missing If-Match Precondition
  // =========================================================================
  it('Scenario 10: missing If-Match header returns 428 PRECONDITION_REQUIRED', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Missing If-Match header',
      },
    });

    expect(res.statusCode).toBe(428);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('PRECONDITION_REQUIRED');
  });

  // =========================================================================
  // Scenario 11: Stale If-Match Concurrency Precondition
  // =========================================================================
  it('Scenario 11: stale If-Match header returns 412 EDIT_CONFLICT', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const staleETag = `W/"order:${fixture.orderId}:999"`;

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': staleETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Stale ETag header',
      },
    });

    expect(res.statusCode).toBe(412);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('EDIT_CONFLICT');
  });

  // =========================================================================
  // Scenario 12: ADR-007 Idempotency Replay (Identical Request)
  // =========================================================================
  it('Scenario 12: identical request replay returns 201 with Idempotency-Replayed header and identical view', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const idempotencyKey = randomUUID();

    const payload = { reason: 'Accidental price credit reversal' };

    // Initial call
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': idempotencyKey,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    expect(res1.headers['idempotency-replayed']).toBeUndefined();
    const body1 = JSON.parse(res1.body);

    // Replay call
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': idempotencyKey,
      },
      payload,
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const body2 = JSON.parse(res2.body);

    expect(body2.data.id).toBe(body1.data.id);
    expect(body2.data.reversalOfId).toBe(body1.data.reversalOfId);
    expect(body2.data.totalMinor).toBe(body1.data.totalMinor);
  });

  // =========================================================================
  // Scenario 13: ADR-007 Idempotency Conflict (Altered Reason)
  // =========================================================================
  it('Scenario 13: altered payload with identical idempotency key returns 409 IDEMPOTENCY_CONFLICT', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const idempotencyKey = randomUUID();

    // Initial call
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': idempotencyKey,
      },
      payload: { reason: 'Original reversal justification' },
    });
    expect(res1.statusCode).toBe(201);

    // Conflict call
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': idempotencyKey,
      },
      payload: { reason: 'Completely different justification reason' },
    });

    expect(res2.statusCode).toBe(409);
    const body = JSON.parse(res2.body);
    expect(body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // =========================================================================
  // Scenario 14: Reason Length Validation (< 5 or > 500 chars)
  // =========================================================================
  it('Scenario 14: invalid reason lengths (< 5 or > 500 chars) fail with 422 VALIDATION_FAILED INVALID_REASON', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // Too short (< 5 chars)
    const shortRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: { reason: 'bad' },
    });
    expect(shortRes.statusCode).toBe(422);
    expect(JSON.parse(shortRes.body).error.details[0].code).toBe(
      'INVALID_REASON',
    );

    // Too long (> 500 chars)
    const longRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: { reason: 'a'.repeat(501) },
    });
    expect(longRes.statusCode).toBe(422);
    expect(JSON.parse(longRes.body).error.details[0].code).toBe(
      'INVALID_REASON',
    );
  });

  // =========================================================================
  // Scenario 15: Unknown Field Injection in Request Body
  // =========================================================================
  it('Scenario 15: unknown fields in payload fail with 422 VALIDATION_FAILED UNKNOWN_FIELD', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Legitimate reason string',
        unexpectedField: 12345,
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('UNKNOWN_FIELD');
  });

  // =========================================================================
  // Scenario 16: Dual RBAC Isolation (orders.refund + finance.manage)
  // =========================================================================
  it('Scenario 16: dual RBAC enforcement rejects single-permission staff with 403 and unauthenticated with 401', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { creditId } = seedPositiveCredit(
      fixture.orderId,
      fixture.orderItemId,
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    // 1. Staff with orders.refund ONLY (lacks finance.manage) -> 403
    const resRefundOnly = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffRefundOnly.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: { reason: 'Testing RBAC refund-only' },
    });
    expect(resRefundOnly.statusCode).toBe(403);
    expect(JSON.parse(resRefundOnly.body).error.code).toBe('PERMISSION_DENIED');

    // 2. Staff with finance.manage ONLY (lacks orders.refund) -> 403
    const resFinanceOnly = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFinanceOnly.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: { reason: 'Testing RBAC finance-only' },
    });
    expect(resFinanceOnly.statusCode).toBe(403);
    expect(JSON.parse(resFinanceOnly.body).error.code).toBe(
      'PERMISSION_DENIED',
    );

    // 3. Unauthenticated request -> 401
    const resNoAuth = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${creditId}/reversal`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: { reason: 'Testing anonymous request' },
    });
    expect(resNoAuth.statusCode).toBe(401);
  });
});
