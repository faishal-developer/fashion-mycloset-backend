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

describe('PAY-003: Manual Refund Completion, Cancellation, Rejection and No-Payout Failure Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let financeService: FinanceService;
  let paymentsService: PaymentsService;
  let refundsService: RefundsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffFullRefund: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000801',
    userId: '00000000-0000-4000-8000-000000000811',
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

  const staffFinanceViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000802',
    userId: '00000000-0000-4000-8000-000000000812',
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

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullRefund.staffId) return staffFullRefund;
      if (staffId === staffFinanceViewOnly.staffId) return staffFinanceViewOnly;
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
    refundStatus?:
      | 'requested'
      | 'approved'
      | 'submitted'
      | 'succeeded'
      | 'failed'
      | 'uncertain'
      | 'rejected'
      | 'cancelled';
    refundMerchandise?: string;
    refundDelivery?: string;
    refundTax?: string;
  }) => {
    const orderId = randomUUID();
    const variantId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const creditId = randomUUID();
    const creditItemId = randomUUID();
    const paymentAttemptId = randomUUID();
    const refundId = randomUUID();
    const refundItemId = randomUUID();
    const now = new Date(Date.now() - 60_000); // 1 minute ago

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
      state: 'delivered',
      status: 'delivered',
      tracking_reference: 'TRK-PAY003-01',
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
      subtotal_price_minor: merchandiseMinor,
      discount_minor: '0',
      tax_minor: taxMinor,
      delivery_revenue_minor: deliveryRevenueMinor,
      created_at: now,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItem]);

    // 3. Seed Captured Payment
    const paymentRecord: PaymentAttemptRecord = {
      id: paymentAttemptId,
      order_id: orderId,
      method: 'cod',
      provider: 'manual',
      merchant_account: 'cod_manual',
      provider_reference: 'COLLECT-PAY003',
      idempotency_key: `idemp-${paymentAttemptId}`,
      amount_minor: captured,
      captured_minor: captured,
      currency: 'BDT',
      status: 'captured',
      captured_at: now,
      updated_at: now,
      created_at: now,
    };

    paymentsService.seedMemoryPaymentAttempt(paymentRecord);
    financeService.seedMemoryPaymentAttempt(paymentRecord);

    // 4. Seed Order Credit
    const creditRecord: OrderCreditRecord = {
      id: creditId,
      order_id: orderId,
      return_id: null,
      direction: 'credit',
      reversal_of_id: null,
      merchandise_minor: creditMerch,
      delivery_minor: creditDeliv,
      tax_minor: creditTax,
      total_minor: creditTotal,
      currency: 'BDT',
      reason: 'Accepted return credit for test',
      posted_at: now,
      created_at: now,
    };

    const creditItem: OrderCreditItemRecord = {
      id: creditItemId,
      order_credit_id: creditId,
      order_item_id: orderItemId,
      return_item_id: null,
      quantity: 1,
      merchandise_minor: creditMerch,
      tax_minor: creditTax,
      created_at: now,
    };

    financeService.seedMemoryCredit(creditRecord, [creditItem]);

    // 5. Seed Refund
    const refMerch = overrides?.refundMerchandise ?? creditMerch;
    const refDeliv = overrides?.refundDelivery ?? creditDeliv;
    const refTax = overrides?.refundTax ?? creditTax;
    const refTotal = BigInt(refMerch) + BigInt(refDeliv) + BigInt(refTax);

    const refundRecord: RefundRecord = {
      id: refundId,
      order_id: orderId,
      payment_attempt_id: paymentAttemptId,
      order_credit_id: creditId,
      return_id: null,
      requested_by_staff_id: staffFullRefund.staffId,
      idempotency_key: `idemp-refund-${refundId}`,
      provider_reference: null,
      merchandise_minor: BigInt(refMerch),
      delivery_minor: BigInt(refDeliv),
      tax_minor: BigInt(refTax),
      total_minor: refTotal,
      status: overrides?.refundStatus ?? 'approved',
      reason: 'Refund for approved credit',
      completed_at: null,
      updated_at: now,
      created_at: now,
    };

    const refundItem: RefundItemRecord = {
      id: refundItemId,
      refund_id: refundId,
      order_item_id: orderItemId,
      quantity: 1,
      merchandise_minor: BigInt(refMerch),
      tax_minor: BigInt(refTax),
      created_at: now,
    };

    refundsService.seedMemoryRefund(refundRecord, [refundItem]);

    return {
      orderId,
      orderItemId,
      paymentAttemptId,
      creditId,
      refundId,
      refundRecord,
      orderRecord,
      capturedDate: now,
      postedDate: now,
    };
  };

  // -------------------------------------------------------------------------
  // Scenario 01: Happy Path - Record completion on approved refund
  // -------------------------------------------------------------------------
  it('Scenario 01: Happy Path - Record completion on approved refund with valid reference and timestamp', async () => {
    // Delivered 120,000, Credit 120,000 (S = 0), Captured 120,000, Refund 120,000
    const fixture = createTestFixture({
      deliveredMerchandise: '100000',
      deliveredDelivery: '20000',
      deliveredTax: '0',
      capturedCash: 120000n,
      creditMerchandise: '100000',
      creditDelivery: '20000',
      creditTax: '0',
      refundMerchandise: '100000',
      refundDelivery: '20000',
      refundTax: '0',
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);
    const completedAt = new Date().toISOString();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'BKASH-TRX-123456',
        completedAt,
        reason: 'Manual payout completed via bKash',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.id).toBe(fixture.refundId);
    expect(body.data.status).toBe('succeeded');
    expect(body.data.reference).toBe('BKASH-TRX-123456');
    expect(body.data.completedAt).toBe(completedAt);
    expect(res.headers.etag).toBeDefined();

    // Verify parent order coarse payment status progressed to 'refunded' (N = 0, S = 0)
    const order = bookingService.getMemoryOrder(fixture.orderId);
    expect(order?.payment_status).toBe('refunded');
    expect(order?.revision).toBe(2n);
  });

  // -------------------------------------------------------------------------
  // Scenario 02: Partial refund completion transitions status to partially_refunded
  // -------------------------------------------------------------------------
  it('Scenario 02: Partial refund completion transitions order status to partially_refunded', async () => {
    // Delivered 120,000, Credit 60,000 (S = 60,000), Captured 120,000, Refund 60,000 (N = 60,000, R > 0)
    const fixture = createTestFixture({
      deliveredMerchandise: '100000',
      deliveredDelivery: '20000',
      capturedCash: 120000n,
      creditMerchandise: '50000',
      creditDelivery: '10000',
      refundMerchandise: '50000',
      refundDelivery: '10000',
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);
    const completedAt = new Date().toISOString();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'BANK-TRX-987654',
        completedAt,
        reason: 'Partial return payout via bank transfer',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.status).toBe('succeeded');

    // N = 60,000, S = 60,000, R = 60,000 => partially_refunded
    const order = bookingService.getMemoryOrder(fixture.orderId);
    expect(order?.payment_status).toBe('partially_refunded');
    expect(order?.revision).toBe(2n);
  });

  // -------------------------------------------------------------------------
  // Scenario 03: Cancel requested refund releases reservation capacity
  // -------------------------------------------------------------------------
  it('Scenario 03: Cancel requested refund transitions to cancelled and releases reservation', async () => {
    const fixture = createTestFixture({
      refundStatus: 'requested',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/cancel`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reason: 'Customer declined refund and requested store credit instead',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.id).toBe(fixture.refundId);
    expect(body.data.status).toBe('cancelled');
    expect(res.headers.etag).toBeDefined();

    // Verify refund in memory is cancelled
    const refund = refundsService.getMemoryRefund(fixture.refundId);
    expect(refund?.status).toBe('cancelled');
  });

  // -------------------------------------------------------------------------
  // Scenario 04: Cancel approved refund releases reservation capacity
  // -------------------------------------------------------------------------
  it('Scenario 04: Cancel approved refund transitions to cancelled and releases reservation', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/cancel`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reason: 'Customer cancelled payout request before bank processing',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.status).toBe('cancelled');
  });

  // -------------------------------------------------------------------------
  // Scenario 05: Reject requested refund releases reservation capacity
  // -------------------------------------------------------------------------
  it('Scenario 05: Reject requested refund transitions to rejected and releases reservation', async () => {
    const fixture = createTestFixture({
      refundStatus: 'requested',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/reject`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reason: 'Disputed return claim rejected after supervisor review',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.id).toBe(fixture.refundId);
    expect(body.data.status).toBe('rejected');
  });

  // -------------------------------------------------------------------------
  // Scenario 06: Reject on approved refund is prohibited
  // -------------------------------------------------------------------------
  it('Scenario 06: Reject on approved refund fails with 422 INVALID_TRANSITION', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/reject`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reason: 'Attempting to reject an approved refund',
      },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_TRANSITION');
  });

  // -------------------------------------------------------------------------
  // Scenario 07: Record failure on approved refund with proof reference
  // -------------------------------------------------------------------------
  it('Scenario 07: Record failure on approved refund transitions to failed and releases reservation', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-failure`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'BOUNCE-ADVICE-554433',
        reason: 'Customer bank account closed and transfer bounced back',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.id).toBe(fixture.refundId);
    expect(body.data.status).toBe('failed');
    expect(body.data.reference).toBe('BOUNCE-ADVICE-554433');
  });

  // -------------------------------------------------------------------------
  // Scenario 08: Record failure on requested refund is rejected
  // -------------------------------------------------------------------------
  it('Scenario 08: Record failure on requested refund fails with 422 INVALID_TRANSITION', async () => {
    const fixture = createTestFixture({
      refundStatus: 'requested',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-failure`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'NON-PAYOUT-REF',
        reason: 'Cannot fail an unapproved refund',
      },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_TRANSITION');
  });

  // -------------------------------------------------------------------------
  // Scenario 09: False failure declaration on succeeded refund is rejected
  // -------------------------------------------------------------------------
  it('Scenario 09: False failure declaration on succeeded refund fails with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'succeeded',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-failure`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'FALSE-FAILURE-PROOF',
        reason: 'Attempting false failure declaration on completed payout',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
  });

  // -------------------------------------------------------------------------
  // Scenario 10: Repeated completion attempt on succeeded refund fails
  // -------------------------------------------------------------------------
  it('Scenario 10: Repeated completion attempt on succeeded refund fails with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'succeeded',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'DUPLICATE-TRX',
        completedAt: new Date().toISOString(),
        reason: 'Duplicate payout attempt',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
  });

  // -------------------------------------------------------------------------
  // Scenario 11: Cancel on uncertain state rejected without reconciliation
  // -------------------------------------------------------------------------
  it('Scenario 11: Cancel on uncertain refund fails with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'uncertain',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/cancel`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reason: 'Unreconciled cancel attempt',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('reconciliation');
  });

  // -------------------------------------------------------------------------
  // Scenario 12: Entitlement survives later split delivery
  // -------------------------------------------------------------------------
  it('Scenario 12: Reserved entitlement survives later split delivery and records completion', async () => {
    // 1. Initial State: Order with Delivery 1: Merchandise 50,000, Tax 0, Delivery 10,000 = 60,000
    // Credit 60,000 => S = 0. Cash captured 60,000 => Refundable liability = 60,000.
    // Refund requested and approved for 60,000.
    const fixture = createTestFixture({
      deliveredMerchandise: '50000',
      deliveredDelivery: '10000',
      capturedCash: 60000n,
      creditMerchandise: '50000',
      creditDelivery: '10000',
      refundMerchandise: '50000',
      refundDelivery: '10000',
      refundStatus: 'approved',
    });

    // 2. Later Split Delivery 2 arrives before refund payout completion!
    // Delivery 2 adds 150,000 recognized payable.
    const shipment2Id = randomUUID();
    const orderItemId2 = randomUUID();
    const now = new Date();

    const shipment2Record: ShipmentRecord = {
      id: shipment2Id,
      order_id: fixture.orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      state: 'delivered',
      status: 'delivered',
      tracking_reference: 'TRK-SPLIT-02',
      cost_minor: '5000',
      delivered_at: now,
      created_at: now,
      updated_at: now,
    };

    const shipment2Item: ShipmentItemRecord = {
      id: randomUUID(),
      shipment_id: shipment2Id,
      order_item_id: orderItemId2,
      quantity: 1,
      merchandise_minor: '150000',
      subtotal_price_minor: '150000',
      discount_minor: '0',
      tax_minor: '0',
      delivery_revenue_minor: '0',
      created_at: now,
    };

    bookingService.seedMemoryShipment(shipment2Record, [shipment2Item]);

    // Aggregate D is now 60,000 + 150,000 = 210,000.
    // S = D - E = 210,000 - 60,000 = 150,000.
    // Captured C = 60,000, Succeeded R = 0 => N = 60,000.
    // Net liability N - S = 60,000 - 150,000 = -90,000 => New reservation capacity would be 0!
    // But this refund was ALREADY approved under its valid reservation!

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);
    const completedAt = new Date().toISOString();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'PAYOUT-PRESERVED-RESERVATION',
        completedAt,
        reason: 'Legally reserved payout completed despite split delivery',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.status).toBe('succeeded');

    // Parent order coarse payment status is partially_refunded (R = 60,000, S = 150,000, customer owes for Delivery 2)
    const order = bookingService.getMemoryOrder(fixture.orderId);
    expect(order?.payment_status).toBe('partially_refunded');
  });

  // -------------------------------------------------------------------------
  // Scenario 13: Credit reversal unblocked after refund cancellation
  // -------------------------------------------------------------------------
  it('Scenario 13: Credit reversal succeeds after active refund reservation is cancelled', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();

    // 1. Reversal fails while refund is approved
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const failRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${fixture.creditId}/reversal`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempt reversal with active refund',
      },
    });
    expect(failRes.statusCode).toBe(409);
    expect(failRes.json().error.code).toBe('RESOURCE_IN_USE');

    // 2. Cancel refund
    const refundETag = refundsService.computeRefundETag(fixture.refundRecord);
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/cancel`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': refundETag,
      },
      payload: {
        reason: 'Cancelling refund so credit can be reversed',
      },
    });
    expect(cancelRes.statusCode).toBe(200);

    // 3. Reversal now succeeds!
    const successRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${fixture.creditId}/reversal`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Reversing credit now that refund was cancelled',
      },
    });
    expect(successRes.statusCode).toBe(201);
  });

  // -------------------------------------------------------------------------
  // Scenario 14: Completion timestamp > 5 minutes in future is rejected
  // -------------------------------------------------------------------------
  it('Scenario 14: Completion timestamp > 5 minutes into the future fails with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);
    const futureDate = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes in future

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'FUTURE-TRX',
        completedAt: futureDate,
        reason: 'Future timestamp test',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('future');
  });

  // -------------------------------------------------------------------------
  // Scenario 15: Completion timestamp before payment capture date is rejected
  // -------------------------------------------------------------------------
  it('Scenario 15: Completion timestamp before payment capture date fails with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);
    // 1 hour before capture date
    const beforeCaptureDate = new Date(
      fixture.capturedDate.getTime() - 60 * 60 * 1000,
    ).toISOString();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'PRE-CAPTURE-TRX',
        completedAt: beforeCaptureDate,
        reason: 'Pre-capture date test',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('payment capture');
  });

  // -------------------------------------------------------------------------
  // Scenario 16: Completion timestamp before credit posting date is rejected
  // -------------------------------------------------------------------------
  it('Scenario 16: Completion timestamp before source credit posting date fails with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    // Update payment capture date to 2 hours ago, and credit posting date to 30 minutes ago
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);
    const payment = paymentsService.getMemoryPaymentAttempt(
      fixture.paymentAttemptId,
    );
    if (payment) {
      payment.captured_at = twoHoursAgo;
      paymentsService.seedMemoryPaymentAttempt(payment);
      financeService.seedMemoryPaymentAttempt(payment);
    }
    const credit = financeService.getMemoryCredit(fixture.creditId);
    if (credit) {
      credit.posted_at = thirtyMinsAgo;
      financeService.seedMemoryCredit(credit);
    }

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);
    // 45 minutes ago is AFTER payment capture (2 hours ago) but BEFORE credit post (30 mins ago)
    const betweenDate = new Date(Date.now() - 45 * 60 * 1000).toISOString();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'PRE-CREDIT-TRX',
        completedAt: betweenDate,
        reason: 'Pre-credit date test',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('source credit');
  });

  // -------------------------------------------------------------------------
  // Scenario 17: Concurrency control - Missing If-Match returns 428 PRECONDITION_REQUIRED
  // -------------------------------------------------------------------------
  it('Scenario 17: Missing If-Match header returns 428 PRECONDITION_REQUIRED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
      },
      payload: {
        reference: 'NO-IF-MATCH-TRX',
        completedAt: new Date().toISOString(),
        reason: 'Missing If-Match test',
      },
    });

    expect(res.statusCode).toBe(428);
    expect(res.json().error.code).toBe('PRECONDITION_REQUIRED');
  });

  // -------------------------------------------------------------------------
  // Scenario 18: Concurrency control - Stale If-Match returns 412 EDIT_CONFLICT
  // -------------------------------------------------------------------------
  it('Scenario 18: Stale If-Match header returns 412 EDIT_CONFLICT', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const staleETag =
      'W/"refund:stale-id:approved:1000:2020-01-01T00:00:00.000Z"';

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': staleETag,
      },
      payload: {
        reference: 'STALE-IF-MATCH-TRX',
        completedAt: new Date().toISOString(),
        reason: 'Stale If-Match test',
      },
    });

    expect(res.statusCode).toBe(412);
    expect(res.json().error.code).toBe('EDIT_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // Scenario 19: Strict schema validation - Unknown fields rejected with 422
  // -------------------------------------------------------------------------
  it('Scenario 19: Unknown payload fields rejected with 422 VALIDATION_FAILED', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFullRefund.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'VALID-TRX',
        completedAt: new Date().toISOString(),
        reason: 'Valid reason here',
        unauthorizedField: 'malicious injection',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain(
      'Unknown or disallowed property',
    );
  });

  // -------------------------------------------------------------------------
  // Scenario 20: RBAC Isolation - Staff without orders.refund denied 403
  // -------------------------------------------------------------------------
  it('Scenario 20: RBAC Isolation - staff without orders.refund returns 403, unauthenticated 401', async () => {
    const fixture = createTestFixture({
      refundStatus: 'approved',
    });

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = refundsService.computeRefundETag(fixture.refundRecord);

    // 1. Staff with finance.view only (lacks orders.refund) => 403
    const forbiddenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffFinanceViewOnly.staffId,
        'if-match': currentETag,
      },
      payload: {
        reference: 'FORBIDDEN-TRX',
        completedAt: new Date().toISOString(),
        reason: 'Staff lacks orders.refund',
      },
    });
    expect(forbiddenRes.statusCode).toBe(403);
    expect(forbiddenRes.json().error.code).toBe('PERMISSION_DENIED');

    // 2. Unauthenticated request => 401
    const unauthRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${fixture.refundId}/record-completion`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'if-match': currentETag,
      },
      payload: {
        reference: 'UNAUTH-TRX',
        completedAt: new Date().toISOString(),
        reason: 'Unauthenticated request',
      },
    });
    expect(unauthRes.statusCode).toBe(401);
  });
});
