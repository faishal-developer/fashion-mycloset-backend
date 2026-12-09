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
import type { OrderCreditRecord } from '../../src/modules/finance/finance.types.js';
import type { PaymentAttemptRecord } from '../../src/modules/finance/payments.types.js';

describe('PAY-001: Actual COD Collections and Receivable-Based Payment Projection', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let financeService: FinanceService;
  let paymentsService: PaymentsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // 1. Finance Manager (has finance.manage, finance.view, orders.view)
  const staffFinanceManager: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000601',
    userId: '00000000-0000-4000-8000-000000000611',
    roleCode: 'finance_manager',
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

  // 2. Finance Viewer (has finance.view, orders.view, but NOT finance.manage)
  const staffFinanceViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000602',
    userId: '00000000-0000-4000-8000-000000000612',
    roleCode: 'viewer',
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

  // 3. Orders Staff (has orders.manage, orders.view, but NOT finance.manage or finance.view)
  const staffOrdersOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000603',
    userId: '00000000-0000-4000-8000-000000000613',
    roleCode: 'order_clerk',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.manage', 'orders.view']),
    hasPermission: (code: string) =>
      ['orders.manage', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.manage', 'orders.view'].includes(c)),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFinanceManager.staffId) return staffFinanceManager;
      if (staffFinanceViewOnly.staffId === staffId) return staffFinanceViewOnly;
      if (staffOrdersOnly.staffId === staffId) return staffOrdersOnly;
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

  interface SeedDeliveredOrderParams {
    orderId?: string;
    subtotalMinor?: bigint;
    discountMinor?: bigint;
    deliveryMinor?: bigint;
    taxMinor?: bigint;
    payableMinor?: bigint;
    shipmentStatus?: 'delivered' | 'shipped' | 'booked';
    creditTotalMinor?: bigint;
  }

  function seedTestOrder(params: SeedDeliveredOrderParams = {}) {
    const orderId = params.orderId ?? randomUUID();
    const orderItemId = randomUUID();
    const variantId = randomUUID();

    const subtotal = params.subtotalMinor ?? 120000n;
    const discount = params.discountMinor ?? 0n;
    const delivery = params.deliveryMinor ?? 20000n;
    const tax = params.taxMinor ?? 10000n;
    const payable = params.payableMinor ?? subtotal - discount + delivery + tax;

    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: randomUUID(),
      public_number: `ORD-${orderId.substring(0, 8)}`,
      placed_as_guest: false,
      fulfillment_status: 'delivered',
      payment_status: 'pending',
      currency: 'BDT',
      subtotal_minor: subtotal,
      discount_minor: discount,
      delivery_minor: delivery,
      tax_minor: tax,
      payable_minor: payable,
      cost_basis_snapshot: { basis: 'test' },
      placed_at: new Date('2026-10-20T10:00:00Z'),
      delivered_at: new Date('2026-10-20T14:00:00Z'),
      cancelled_at: null,
      revision: 1n,
      updated_at: new Date('2026-10-20T14:00:00Z'),
      created_at: new Date('2026-10-20T10:00:00Z'),
      guest_access_token_hash: null,
      demographic_consent_id: null,
      demographic_snapshot: null,
    };

    const orderItem: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: variantId,
      line_number: 1,
      title: 'Premium Shirt',
      sku: 'SHIRT-BLU-M',
      quantity: 1,
      unit_price_minor: subtotal,
      subtotal_minor: subtotal,
      discount_minor: discount,
      delivery_minor: delivery,
      tax_minor: tax,
      payable_minor: payable,
      unit_cost: '60000.000000',
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem]);

    const shipmentId = randomUUID();
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier: 'RedX',
      merchant_account: 'manual',
      booking_key: randomUUID(),
      tracking_number: 'REDX-12345',
      status: params.shipmentStatus ?? 'delivered',
      delivery_cost_minor: delivery,
      cod_expected_minor: payable,
      shipped_at: new Date('2026-10-20T11:00:00Z'),
      delivered_at:
        params.shipmentStatus === 'shipped' ||
        params.shipmentStatus === 'booked'
          ? null
          : new Date('2026-10-20T14:00:00Z'),
      delivery_cost_posted_at: new Date('2026-10-20T11:00:00Z'),
      created_at: new Date('2026-10-20T10:30:00Z'),
      updated_at: new Date('2026-10-20T14:00:00Z'),
    };

    const shipmentItem: ShipmentItemRecord = {
      id: randomUUID(),
      shipment_id: shipmentId,
      order_item_id: orderItemId,
      quantity: 1,
      unit_cost: '60000.000000',
      subtotal_minor: subtotal,
      discount_minor: discount,
      tax_minor: tax,
      delivery_revenue_minor: delivery,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItem]);

    if (params.creditTotalMinor && params.creditTotalMinor > 0n) {
      const creditRecord: OrderCreditRecord = {
        id: randomUUID(),
        order_id: orderId,
        credit_number: `CRD-${orderId.substring(0, 8)}`,
        reason: 'Price Concession',
        currency: 'BDT',
        merchandise_minor: params.creditTotalMinor,
        tax_minor: 0n,
        delivery_minor: 0n,
        total_minor: params.creditTotalMinor,
        sign: 1,
        created_by: staffFinanceManager.staffId,
        created_at: new Date('2026-10-20T15:00:00Z'),
      };
      financeService.seedMemoryCredit(creditRecord, []);
    }

    return { orderId, orderItemId, shipmentId, payable };
  }

  // =========================================================================
  // Scenario 01: Happy Path Full COD Collection on Delivered Order
  // =========================================================================
  it('Scenario 01: successfully records full COD collection on delivered order, updating status to paid', async () => {
    const { orderId, payable } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    const idempotencyKey = randomUUID();

    const payload = {
      amountMinor: payable.toString(), // "150000"
      collectedAt: new Date().toISOString(),
      reference: 'REDX-CASH-REC-001',
      reason: 'Full cash collected upon courier delivery',
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': idempotencyKey,
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);

    expect(body.data).toBeDefined();
    expect(body.data.orderId).toBe(orderId);
    expect(body.data.method).toBe('cod');
    expect(body.data.status).toBe('captured');
    expect(body.data.amountMinor).toBe(payable.toString());
    expect(body.data.capturedMinor).toBe(payable.toString());
    expect(body.data.reference).toBe('REDX-CASH-REC-001');
    expect(body.data.currency).toBe('BDT');

    // ETag updated to revision 2
    const updatedOrder = bookingService.getMemoryOrder(orderId)!;
    expect(updatedOrder.revision).toBe(2n);
    expect(updatedOrder.payment_status).toBe('paid');

    const expectedETag = etagService.computeRevisionETag('order', orderId, 2n);
    expect(res.headers.etag).toBe(expectedETag);
  });

  // =========================================================================
  // Scenario 02: Partial COD Collection
  // =========================================================================
  it('Scenario 02: records partial COD collection, setting payment_status to partially_paid', async () => {
    const { orderId } = seedTestOrder(); // payable = 150000
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const payload = {
      amountMinor: '50000',
      collectedAt: new Date().toISOString(),
      reference: 'REDX-PARTIAL-001',
      reason: 'Partial cash collection by customer agreement',
    };

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    const updatedOrder = bookingService.getMemoryOrder(orderId)!;
    expect(updatedOrder.payment_status).toBe('partially_paid');
    expect(updatedOrder.revision).toBe(2n);
  });

  // =========================================================================
  // Scenario 03: Second Partial Collection Completing Balance
  // =========================================================================
  it('Scenario 03: second partial collection completes balance and transitions payment_status to paid', async () => {
    const { orderId } = seedTestOrder(); // payable = 150000
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    let ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    // First collection: 50,000
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: new Date().toISOString(),
        reference: 'REDX-PARTIAL-001',
        reason: 'First installment cash collection',
      },
    });

    // Recompute ETag after revision 2
    ifMatch = etagService.computeRevisionETag('order', orderId, 2n);

    // Second collection: remaining 100,000
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '100000',
        collectedAt: new Date().toISOString(),
        reference: 'REDX-PARTIAL-002',
        reason: 'Final installment cash collection',
      },
    });

    expect(res.statusCode).toBe(201);
    const updatedOrder = bookingService.getMemoryOrder(orderId)!;
    expect(updatedOrder.payment_status).toBe('paid');
    expect(updatedOrder.revision).toBe(3n);
  });

  // =========================================================================
  // Scenario 04: Over-collection Attempt Exceeding Receivable
  // =========================================================================
  it('Scenario 04: rejects collection exceeding current outstanding receivable', async () => {
    const { orderId, payable } = seedTestOrder(); // 150000
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: (payable + 1n).toString(), // 150001
        collectedAt: new Date().toISOString(),
        reference: 'REDX-OVERCOLLECT',
        reason: 'Over collection attempt',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('EXCEEDS_OUTSTANDING_RECEIVABLE');
  });

  // =========================================================================
  // Scenario 05: Prepayment Attempt on Undelivered Order (D = 0)
  // =========================================================================
  it('Scenario 05: rejects collection on undelivered order (prepayment prohibition)', async () => {
    const { orderId } = seedTestOrder({ shipmentStatus: 'shipped' }); // D = 0
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '150000',
        collectedAt: new Date().toISOString(),
        reference: 'PREPAYMENT-ATTEMPT',
        reason: 'Attempted prepayment before delivery',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('NO_OUTSTANDING_RECEIVABLE');
  });

  // =========================================================================
  // Scenario 06: Prior Economic Credit (E) Reduces Receivable
  // =========================================================================
  it('Scenario 06: prior economic credit reduces receivable and caps maximum collection', async () => {
    // D = 150000, E = 50000 => S = 100000
    const { orderId } = seedTestOrder({ creditTotalMinor: 50000n });
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    // Attempting to collect 100001 must fail
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '100001',
        collectedAt: new Date().toISOString(),
        reference: 'REDX-TOO-MUCH',
        reason: 'Attempting to collect beyond credit-reduced balance',
      },
    });

    expect(failRes.statusCode).toBe(422);

    // Collecting exactly 100000 succeeds and marks paid
    const successRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '100000',
        collectedAt: new Date().toISOString(),
        reference: 'REDX-CREDIT-REDUCED',
        reason: 'Collecting net receivable after credit',
      },
    });

    expect(successRes.statusCode).toBe(201);
    const updatedOrder = bookingService.getMemoryOrder(orderId)!;
    expect(updatedOrder.payment_status).toBe('paid');
  });

  // =========================================================================
  // Scenario 07: Fully Credited Delivered Order (S = 0) Rejects Collection
  // =========================================================================
  it('Scenario 07: fully credited delivered order rejects collection and remains unpaid with 0 receivable', async () => {
    // D = 150000, E = 150000 => S = 0
    const { orderId } = seedTestOrder({ creditTotalMinor: 150000n });
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '1000',
        collectedAt: new Date().toISOString(),
        reference: 'REDX-FULLY-CREDITED',
        reason: 'Collection attempt on fully credited order',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.details[0].code).toBe('NO_OUTSTANDING_RECEIVABLE');
  });

  // =========================================================================
  // Scenario 08: Closes Pending COD Intent Upon Full Collection
  // =========================================================================
  it('Scenario 08: closes pending COD intent upon full collection without counting it as cash', async () => {
    const { orderId, payable } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    // Seed initial pending payment attempt
    const pendingAttemptId = randomUUID();
    const pendingAttempt: PaymentAttemptRecord = {
      id: pendingAttemptId,
      order_id: orderId,
      method: 'cod',
      provider: 'manual',
      merchant_account: 'manual',
      provider_reference: null,
      idempotency_key: randomUUID(),
      amount_minor: payable,
      captured_minor: 0n,
      currency: 'BDT',
      status: 'pending',
      captured_at: null,
      updated_at: new Date('2026-10-20T10:00:00Z'),
      created_at: new Date('2026-10-20T10:00:00Z'),
    };
    paymentsService.seedMemoryPaymentAttempt(pendingAttempt);

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: payable.toString(),
        collectedAt: new Date().toISOString(),
        reference: 'FULL-COLLECT-CLOSE-INTENT',
        reason: 'Full cash collection closing pending intent',
      },
    });

    expect(res.statusCode).toBe(201);

    // Verify pending intent transitioned to cancelled
    const updatedPending =
      paymentsService.getMemoryPaymentAttempt(pendingAttemptId)!;
    expect(updatedPending.status).toBe('cancelled');
  });

  // =========================================================================
  // Scenario 09: Future Skew Validation (> 5 minutes in future)
  // =========================================================================
  it('Scenario 09: rejects collectedAt timestamp more than 5 minutes in future', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const futureDate = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes in future

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: futureDate,
        reference: 'FUTURE-REF',
        reason: 'Future timestamp test',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.details[0].code).toBe('FUTURE_TIMESTAMP_EXCEEDED');
  });

  // =========================================================================
  // Scenario 10: Reason String Length Validation (< 5 or > 500 chars)
  // =========================================================================
  it('Scenario 10: rejects reason with fewer than 5 characters', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: new Date().toISOString(),
        reference: 'VALID-REF',
        reason: 'bad', // < 5 chars
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.details[0].code).toBe('INVALID_REASON');
  });

  // =========================================================================
  // Scenario 11: Reference Length Validation (empty or > 160 chars)
  // =========================================================================
  it('Scenario 11: rejects empty reference string', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: new Date().toISOString(),
        reference: '   ', // whitespace only
        reason: 'Valid test reason description',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.details[0].code).toBe('INVALID_REFERENCE');
  });

  // =========================================================================
  // Scenario 12: Non-positive / Non-integer Amount Validation
  // =========================================================================
  it('Scenario 12: rejects non-positive amount string "0"', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '0',
        collectedAt: new Date().toISOString(),
        reference: 'VALID-REF',
        reason: 'Zero amount collection test',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.details[0].code).toBe('INVALID_AMOUNT_MINOR');
  });

  // =========================================================================
  // Scenario 13: Unknown Field Injection in Request Body
  // =========================================================================
  it('Scenario 13: rejects unknown properties in request payload with UNKNOWN_FIELD', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: new Date().toISOString(),
        reference: 'VALID-REF',
        reason: 'Valid test reason description',
        injectedField: 'hack_attempt',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('UNKNOWN_FIELD');
  });

  // =========================================================================
  // Scenario 14: ADR-007 Idempotency Replay (Identical Request)
  // =========================================================================
  it('Scenario 14: returns cached response with Idempotency-Replayed header on identical retry', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    const idempotencyKey = randomUUID();

    const payload = {
      amountMinor: '50000',
      collectedAt: new Date().toISOString(),
      reference: 'REPLAY-REF',
      reason: 'Valid collection for replay test',
    };

    // First attempt
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': idempotencyKey,
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    expect(res1.headers['idempotency-replayed']).toBeUndefined();
    const body1 = JSON.parse(res1.body);

    // Second attempt (identical replay)
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': idempotencyKey,
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const body2 = JSON.parse(res2.body);

    expect(body2.data.id).toBe(body1.data.id);
    expect(body2.data.amountMinor).toBe(body1.data.amountMinor);
  });

  // =========================================================================
  // Scenario 15: ADR-007 Idempotency Conflict (Altered Parameters)
  // =========================================================================
  it('Scenario 15: rejects altered payload with same idempotency key with 409 IDEMPOTENCY_CONFLICT', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    const idempotencyKey = randomUUID();

    // First attempt
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': idempotencyKey,
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: new Date().toISOString(),
        reference: 'ORIGINAL-REF',
        reason: 'Original collection attempt',
      },
    });

    // Second attempt with different amount
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': idempotencyKey,
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '60000', // Changed amount
        collectedAt: new Date().toISOString(),
        reference: 'ORIGINAL-REF',
        reason: 'Original collection attempt',
      },
    });

    expect(conflictRes.statusCode).toBe(409);
    const body = JSON.parse(conflictRes.body);
    expect(body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // =========================================================================
  // Scenario 16: Concurrency Preconditions (If-Match missing / stale)
  // =========================================================================
  it('Scenario 16: enforces parent order ETag validation (428 missing, 412 stale)', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const payload = {
      amountMinor: '50000',
      collectedAt: new Date().toISOString(),
      reference: 'CONCURRENCY-TEST',
      reason: 'Testing concurrency preconditions',
    };

    // Missing If-Match => 428
    const missingRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(missingRes.statusCode).toBe(428);

    // Stale If-Match => 412
    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': 'W/"order:fake-id:999"',
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(staleRes.statusCode).toBe(412);
  });

  // =========================================================================
  // Scenario 17: RBAC Isolation
  // =========================================================================
  it('Scenario 17: enforces RBAC (403 without finance.manage, 401 unauthenticated)', async () => {
    const { orderId } = seedTestOrder();
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    const ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const payload = {
      amountMinor: '50000',
      collectedAt: new Date().toISOString(),
      reference: 'RBAC-TEST',
      reason: 'Testing permission guards',
    };

    // Staff without finance.manage (orders staff)
    const forbiddenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffOrdersOnly.staffId,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(forbiddenRes.statusCode).toBe(403);
    const body = JSON.parse(forbiddenRes.body);
    expect(body.error.code).toBe('PERMISSION_DENIED');

    // Unauthenticated request
    const unauthRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload,
    });
    expect(unauthRes.statusCode).toBe(401);
  });

  // =========================================================================
  // Scenario 18: Keyset Cursor Pagination and Projection on GET /payments
  // =========================================================================
  it('Scenario 18: lists payment attempts with keyset pagination and returns exact financial projection', async () => {
    const { orderId } = seedTestOrder(); // 150000
    const { token: csrfToken, cookie: csrfCookie } = await fetchCsrfToken();

    const order = bookingService.getMemoryOrder(orderId)!;
    let ifMatch = etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    // Post payment 1: 50,000
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '50000',
        collectedAt: new Date().toISOString(),
        reference: 'PAGE-1',
        reason: 'Payment one for pagination test',
      },
    });

    ifMatch = etagService.computeRevisionETag('order', orderId, 2n);

    // Post payment 2: 40,000
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cod-collections`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        cookie: csrfCookie,
        'if-match': ifMatch,
        'idempotency-key': randomUUID(),
        'x-staff-id': staffFinanceManager.staffId,
        'content-type': 'application/json',
      },
      payload: {
        amountMinor: '40000',
        collectedAt: new Date().toISOString(),
        reference: 'PAGE-2',
        reason: 'Payment two for pagination test',
      },
    });

    // Query Page 1 with limit = 1 (viewer role permitted for GET)
    const page1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${orderId}/payments?limit=1`,
      headers: {
        origin,
        'x-staff-id': staffFinanceViewOnly.staffId,
      },
    });

    expect(page1Res.statusCode).toBe(200);
    const page1Body = JSON.parse(page1Res.body);

    expect(page1Body.data).toHaveLength(1);
    expect(page1Body.data[0].amountMinor).toBe('50000');
    expect(page1Body.meta.pagination.hasMore).toBe(true);
    expect(page1Body.meta.pagination.nextCursor).toBeDefined();

    // Verify financial projection in meta
    expect(page1Body.meta.projection).toBeDefined();
    expect(page1Body.meta.projection.paymentStatus).toBe('partially_paid');
    expect(page1Body.meta.projection.recognizedPayableMinor).toBe('150000');
    expect(page1Body.meta.projection.collectedMinor).toBe('90000');
    expect(page1Body.meta.projection.outstandingReceivableMinor).toBe('60000');

    // Query Page 2 with cursor
    const cursor = page1Body.meta.pagination.nextCursor;
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${orderId}/payments?limit=1&cursor=${encodeURIComponent(cursor)}`,
      headers: {
        origin,
        'x-staff-id': staffFinanceViewOnly.staffId,
      },
    });

    expect(page2Res.statusCode).toBe(200);
    const page2Body = JSON.parse(page2Res.body);
    expect(page2Body.data).toHaveLength(1);
    expect(page2Body.data[0].amountMinor).toBe('40000');
    expect(page2Body.meta.pagination.hasMore).toBe(false);
  });
});
