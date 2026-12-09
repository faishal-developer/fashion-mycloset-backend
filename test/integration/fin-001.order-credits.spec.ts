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
import { ReturnsService } from '../../src/modules/returns/returns.service.js';
import { FinanceService } from '../../src/modules/finance/finance.service.js';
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
  ReturnRecord,
  ReturnItemRecord,
} from '../../src/modules/returns/returns.types.js';

describe('FIN-001: Immutable Economic Return and Price Credits Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let returnsService: ReturnsService;
  let financeService: FinanceService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // 1. Has BOTH orders.refund AND finance.manage (+ finance.view, orders.view)
  const staffFullFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000501',
    userId: '00000000-0000-4000-8000-000000000511',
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
    staffId: '00000000-0000-4000-8000-000000000502',
    userId: '00000000-0000-4000-8000-000000000512',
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
    staffId: '00000000-0000-4000-8000-000000000503',
    userId: '00000000-0000-4000-8000-000000000513',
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

  // 4. View only staff (has finance.view, orders.view)
  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000504',
    userId: '00000000-0000-4000-8000-000000000514',
    roleCode: 'viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.view', 'finance.view']),
    hasPermission: (code: string) =>
      ['orders.view', 'finance.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.view', 'finance.view'].includes(c)),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullFinance.staffId) return staffFullFinance;
      if (staffId === staffRefundOnly.staffId) return staffRefundOnly;
      if (staffId === staffFinanceOnly.staffId) return staffFinanceOnly;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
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
    returnsService = moduleRef.get(ReturnsService);
    financeService = moduleRef.get(FinanceService);
    etagService = moduleRef.get(ETagService);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    bookingService.clearMemoryStore();
    returnsService.clearMemoryStore();
    financeService.clearMemoryStore();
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
    variantId1: string;
    variantId2: string;
    orderItemId1: string;
    orderItemId2: string;
    shipmentId: string;
    shipmentItemId1: string;
    shipmentItemId2: string;
    orderRecord: OrderRecord;
  }

  function seedDeliveredOrderFixture(options?: {
    deliveredMerch1?: string;
    deliveredTax1?: string;
    deliveredMerch2?: string;
    deliveredTax2?: string;
    deliveryRevenue?: string;
    shipmentStatus?: ShipmentRecord['status'];
  }): SeedDeliveredOrderFixture {
    const orderId = randomUUID();
    const variantId1 = randomUUID();
    const variantId2 = randomUUID();
    const orderItemId1 = randomUUID();
    const orderItemId2 = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId1 = randomUUID();
    const shipmentItemId2 = randomUUID();

    const deliveredMerch1 = options?.deliveredMerch1 ?? '50000';
    const deliveredTax1 = options?.deliveredTax1 ?? '0';
    const deliveredMerch2 = options?.deliveredMerch2 ?? '30000';
    const deliveredTax2 = options?.deliveredTax2 ?? '0';
    const deliveryRevenue = options?.deliveryRevenue ?? '5000';
    const shipmentStatus = options?.shipmentStatus ?? 'delivered';

    const now = new Date();

    // 1. Seed Order
    const orderRecord: OrderRecord = {
      id: orderId,
      order_number: 'ORD-FIN1-001',
      customer_id: randomUUID(),
      guest_email: null,
      order_status: 'completed',
      fulfillment_status:
        shipmentStatus === 'delivered' ? 'delivered' : 'shipped',
      currency: 'BDT',
      subtotal_minor: (
        BigInt(deliveredMerch1) + BigInt(deliveredMerch2)
      ).toString(),
      discount_minor: '0',
      shipping_fee_minor: deliveryRevenue,
      tax_minor: (BigInt(deliveredTax1) + BigInt(deliveredTax2)).toString(),
      total_minor: (
        BigInt(deliveredMerch1) +
        BigInt(deliveredMerch2) +
        BigInt(deliveredTax1) +
        BigInt(deliveredTax2) +
        BigInt(deliveryRevenue)
      ).toString(),
      revision: 1n,
      created_at: now,
      updated_at: now,
    };

    const orderItem1: OrderItemRecord = {
      id: orderItemId1,
      order_id: orderId,
      variant_id: variantId1,
      product_id: randomUUID(),
      quantity: 5,
      price_minor: '10000',
      line_subtotal_minor: deliveredMerch1,
      discount_minor: '0',
      tax_minor: deliveredTax1,
      total_minor: deliveredMerch1,
      created_at: now,
    };

    const orderItem2: OrderItemRecord = {
      id: orderItemId2,
      order_id: orderId,
      variant_id: variantId2,
      product_id: randomUUID(),
      quantity: 3,
      price_minor: '10000',
      line_subtotal_minor: deliveredMerch2,
      discount_minor: '0',
      tax_minor: deliveredTax2,
      total_minor: deliveredMerch2,
      created_at: now,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem1, orderItem2]);

    // 2. Seed Shipment
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      tracking_number: 'TRK-FIN1-001',
      status: shipmentStatus,
      delivery_cost_minor: '3000',
      delivery_cost_posted_at: now,
      created_at: now,
      updated_at: now,
    };

    const shipmentItem1: ShipmentItemRecord = {
      id: shipmentItemId1,
      shipment_id: shipmentId,
      order_item_id: orderItemId1,
      quantity: 5,
      unit_cost: '5000.000000',
      merchandise_minor: deliveredMerch1,
      discount_minor: '0',
      tax_minor: deliveredTax1,
      delivery_revenue_minor: deliveryRevenue,
      created_at: now,
      variant_id: variantId1,
    };

    const shipmentItem2: ShipmentItemRecord = {
      id: shipmentItemId2,
      shipment_id: shipmentId,
      order_item_id: orderItemId2,
      quantity: 3,
      unit_cost: '6000.000000',
      merchandise_minor: deliveredMerch2,
      discount_minor: '0',
      tax_minor: deliveredTax2,
      delivery_revenue_minor: '0',
      created_at: now,
      variant_id: variantId2,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [
      shipmentItem1,
      shipmentItem2,
    ]);

    return {
      orderId,
      variantId1,
      variantId2,
      orderItemId1,
      orderItemId2,
      shipmentId,
      shipmentItemId1,
      shipmentItemId2,
      orderRecord,
    };
  }

  function seedInspectedReturn(
    orderId: string,
    orderItemId: string,
    shipmentItemId: string,
    options?: {
      requestedQty?: number;
      sellableQty?: number;
      damagedQty?: number;
      returnStatus?: ReturnRecord['status'];
    },
  ): { returnId: string; returnItemId: string; returnRecord: ReturnRecord } {
    const returnId = randomUUID();
    const returnItemId = randomUUID();
    const now = new Date();

    const requestedQty = options?.requestedQty ?? 2;
    const sellableQty = options?.sellableQty ?? 2;
    const damagedQty = options?.damagedQty ?? 0;
    const returnStatus = options?.returnStatus ?? 'inspected';

    const returnRecord: ReturnRecord = {
      id: returnId,
      order_id: orderId,
      requested_by_customer_id: randomUUID(),
      handled_by_staff_id: staffFullFinance.staffId,
      replacement_order_id: null,
      kind: 'return',
      status: returnStatus,
      reason: 'Customer return',
      received_at: now,
      updated_at: now,
      created_at: now,
    };

    const returnItem: ReturnItemRecord = {
      id: returnItemId,
      return_id: returnId,
      order_item_id: orderItemId,
      shipment_item_id: shipmentItemId,
      requested_quantity: requestedQty,
      received_quantity: requestedQty,
      sellable_quantity: sellableQty,
      damaged_quantity: damagedQty,
      waived_quantity: 0,
      disposition: sellableQty > 0 ? 'sellable' : 'damaged',
      inspected_at: now,
      created_at: now,
    };

    returnsService.seedMemoryReturn(returnRecord, [returnItem]);

    return { returnId, returnItemId, returnRecord };
  }

  // =========================================================================
  // Scenario 01: Happy Path Return-Linked Credit
  // =========================================================================
  it('Scenario 01: successfully posts economic credit for inspected return items, updating order revision and returning OrderCreditView', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { returnId, returnItemId } = seedInspectedReturn(
      fixture.orderId,
      fixture.orderItemId1,
      fixture.shipmentItemId1,
      { requestedQty: 2, sellableQty: 2, damagedQty: 0 },
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      BigInt(fixture.orderRecord.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Refund for 2 inspected pristine units',
        returnId,
        items: [
          {
            orderItemId: fixture.orderItemId1,
            returnItemId,
            quantity: 2,
            merchandiseMinor: '20000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);

    expect(body.data.id).toBeDefined();
    expect(body.data.orderId).toBe(fixture.orderId);
    expect(body.data.returnId).toBe(returnId);
    expect(body.data.direction).toBe('credit');
    expect(body.data.merchandiseMinor).toBe('20000');
    expect(body.data.taxMinor).toBe('0');
    expect(body.data.deliveryMinor).toBe('0');
    expect(body.data.totalMinor).toBe('20000');
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].orderItemId).toBe(fixture.orderItemId1);
    expect(body.data.items[0].returnItemId).toBe(returnItemId);
    expect(body.data.items[0].quantity).toBe(2);
    expect(body.data.items[0].merchandiseMinor).toBe('20000');

    // Order revision incremented
    const updatedOrder = bookingService.getMemoryOrder(fixture.orderId);
    expect(updatedOrder!.revision).toBe(2n);

    // Returned ETag matches updated order revision
    const expectedNewETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      2n,
    );
    expect(res.headers.etag).toBe(expectedNewETag);
  });

  // =========================================================================
  // Scenario 02: Happy Path Price Adjustment Credit (quantity = 0)
  // =========================================================================
  it('Scenario 02: successfully posts price adjustment credit with quantity 0 and no returnId link', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      BigInt(fixture.orderRecord.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Post-purchase price match concession of 5,000 minor units',
        items: [
          {
            orderItemId: fixture.orderItemId2,
            returnItemId: null,
            quantity: 0,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);

    expect(body.data.returnId).toBeNull();
    expect(body.data.merchandiseMinor).toBe('5000');
    expect(body.data.totalMinor).toBe('5000');
    expect(body.data.items[0].quantity).toBe(0);
    expect(body.data.items[0].returnItemId).toBeNull();
  });

  // =========================================================================
  // Scenario 03: Mixed Credit (Return Items + Price Adjustment + Delivery)
  // =========================================================================
  it('Scenario 03: posts mixed credit containing return-linked line, price adjustment line, and delivery revenue', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { returnId, returnItemId } = seedInspectedReturn(
      fixture.orderId,
      fixture.orderItemId1,
      fixture.shipmentItemId1,
      { requestedQty: 1, sellableQty: 1, damagedQty: 0 },
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      BigInt(fixture.orderRecord.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason:
          'Mixed return credit + price adjustment + full shipping fee credit',
        returnId,
        deliveryMinor: '5000',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            returnItemId,
            quantity: 1,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
          {
            orderItemId: fixture.orderItemId2,
            returnItemId: null,
            quantity: 0,
            merchandiseMinor: '2000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);

    expect(body.data.merchandiseMinor).toBe('12000'); // 10000 + 2000
    expect(body.data.deliveryMinor).toBe('5000');
    expect(body.data.totalMinor).toBe('17000'); // 12000 + 5000
    expect(body.data.items).toHaveLength(2);
  });

  // =========================================================================
  // Scenario 04: Delivery Revenue Credit bounds check
  // =========================================================================
  it('Scenario 04: crediting delivery revenue beyond recognized delivered delivery fee is rejected with 422 EXCEEDS_DELIVERED_DELIVERY', async () => {
    // Delivered delivery revenue is 5000
    const fixture = seedDeliveredOrderFixture({ deliveryRevenue: '5000' });
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      BigInt(fixture.orderRecord.revision),
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempted excess delivery credit',
        deliveryMinor: '6000', // Exceeds 5000
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '1000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('EXCEEDS_DELIVERED_DELIVERY');
  });

  // =========================================================================
  // Scenario 05: Cumulative Partial Credits on Same Line
  // =========================================================================
  it('Scenario 05: multiple partial credits on same line succeed up to delivered limit, then reject overflow with 422', async () => {
    // Line 1 has delivered merchandise 50,000
    const fixture = seedDeliveredOrderFixture({ deliveredMerch1: '50000' });
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

    // 1. First credit of 30,000
    let orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'First concession of 30,000',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '30000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res1.statusCode).toBe(201);

    // 2. Second credit of 20,000 (consumes remaining eligible 20,000)
    orderETag = etagService.computeRevisionETag('order', fixture.orderId, 2n);
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Second concession of 20,000',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '20000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(res2.statusCode).toBe(201);

    // 3. Third credit of 1 minor unit overflow -> must fail 422
    orderETag = etagService.computeRevisionETag('order', fixture.orderId, 3n);
    const res3 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Third concession attempt exceeding cap',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '1',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res3.statusCode).toBe(422);
    const body = JSON.parse(res3.body);
    expect(body.error.details[0].code).toBe('EXCEEDS_DELIVERED_ELIGIBILITY');
  });

  // =========================================================================
  // Scenario 06: Prior Price Credit reduces remaining Return Eligibility
  // =========================================================================
  it('Scenario 06: prior price adjustment credit reduces remaining line eligibility for subsequent return credit', async () => {
    // Line 1: 5 units delivered @ 10,000 = 50,000 total
    const fixture = seedDeliveredOrderFixture({ deliveredMerch1: '50000' });
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

    // 1. Post price concession of 35,000 (leaves 15,000 remaining on line)
    let orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const resPrice = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Concession prior to return',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '35000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(resPrice.statusCode).toBe(201);

    // 2. Now customer returns 2 units (original unit price 10,000 each = 20,000 original amount)
    const { returnId, returnItemId } = seedInspectedReturn(
      fixture.orderId,
      fixture.orderItemId1,
      fixture.shipmentItemId1,
      { requestedQty: 2, sellableQty: 2, damagedQty: 0 },
    );

    // Attempting to credit full original 20,000 must fail because only 15,000 remains uncredited!
    orderETag = etagService.computeRevisionETag('order', fixture.orderId, 2n);
    const resFail = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Return credit attempting full original amount',
        returnId,
        items: [
          {
            orderItemId: fixture.orderItemId1,
            returnItemId,
            quantity: 2,
            merchandiseMinor: '20000', // Exceeds remaining 15,000!
            taxMinor: '0',
          },
        ],
      },
    });

    expect(resFail.statusCode).toBe(422);
    expect(JSON.parse(resFail.body).error.details[0].code).toBe(
      'EXCEEDS_DELIVERED_ELIGIBILITY',
    );

    // Crediting remaining 15,000 succeeds
    const resSuccess = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Return credit capped by remaining net line eligibility',
        returnId,
        items: [
          {
            orderItemId: fixture.orderItemId1,
            returnItemId,
            quantity: 2,
            merchandiseMinor: '15000', // Capped at remaining 15,000
            taxMinor: '0',
          },
        ],
      },
    });

    expect(resSuccess.statusCode).toBe(201);
  });

  // =========================================================================
  // Scenario 07: Unpaid COD Order Credit (zero cash refund / no payments)
  // =========================================================================
  it('Scenario 07: economic credit on delivered uncollected COD order posts without requiring any payment or refund records', async () => {
    // Uncollected COD order has 0 captured cash
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Unpaid COD order credit concession',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.data.totalMinor).toBe('10000');
  });

  // =========================================================================
  // Scenario 08: ADR-007 Idempotency Replay
  // =========================================================================
  it('Scenario 08: identical idempotency key and payload returns cached response with Idempotency-Replayed: true', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const key = randomUUID();

    const payload = {
      reason: 'Concession idempotency test',
      items: [
        {
          orderItemId: fixture.orderItemId1,
          quantity: 0,
          merchandiseMinor: '5000',
          taxMinor: '0',
        },
      ],
    };

    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload,
    });
    expect(firstRes.statusCode).toBe(201);
    expect(firstRes.headers['idempotency-replayed']).toBeUndefined();

    // Replay call
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload,
    });

    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers['idempotency-replayed']).toBe('true');
    expect(JSON.parse(replayRes.body)).toEqual(JSON.parse(firstRes.body));
  });

  // =========================================================================
  // Scenario 09: ADR-007 Idempotency Conflict
  // =========================================================================
  it('Scenario 09: reusing idempotency key with different payload is rejected with 409 IDEMPOTENCY_CONFLICT', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );
    const key = randomUUID();

    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload: {
        reason: 'Original payload',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
        ],
      },
    });

    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': key,
      },
      payload: {
        reason: 'Altered payload',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '6000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(conflictRes.statusCode).toBe(409);
    expect(JSON.parse(conflictRes.body).error.code).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  // =========================================================================
  // Scenario 10: Undelivered / Failed Delivery Rejection
  // =========================================================================
  it('Scenario 10: credit attempted on order item from undelivered shipment is rejected with 422 LINE_NOT_DELIVERED', async () => {
    // Shipment status is shipped, not delivered
    const fixture = seedDeliveredOrderFixture({ shipmentStatus: 'shipped' });
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempted credit on shipped but undelivered goods',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '1000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.details[0].code).toBe(
      'LINE_NOT_DELIVERED',
    );
  });

  // =========================================================================
  // Scenario 11: Inspected Quantity Ceiling
  // =========================================================================
  it('Scenario 11: crediting quantity exceeding inspected return quantity is rejected with 422 QUANTITY_EXCEEDS_INSPECTED', async () => {
    const fixture = seedDeliveredOrderFixture();
    // Return only has 1 inspected unit
    const { returnId, returnItemId } = seedInspectedReturn(
      fixture.orderId,
      fixture.orderItemId1,
      fixture.shipmentItemId1,
      { requestedQty: 2, sellableQty: 1, damagedQty: 0 },
    );

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempting credit for 2 units when only 1 is inspected',
        returnId,
        items: [
          {
            orderItemId: fixture.orderItemId1,
            returnItemId,
            quantity: 2, // Exceeds 1
            merchandiseMinor: '10000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.details[0].code).toBe(
      'QUANTITY_EXCEEDS_INSPECTED',
    );
  });

  // =========================================================================
  // Scenario 12: Line Allocation Overflow
  // =========================================================================
  it('Scenario 12: crediting merchandise exceeding total delivered allocated line revenue is rejected with 422 EXCEEDS_DELIVERED_ELIGIBILITY', async () => {
    // Delivered merchandise on line 2 is 30,000
    const fixture = seedDeliveredOrderFixture({ deliveredMerch2: '30000' });
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Attempting credit above line allocation',
        items: [
          {
            orderItemId: fixture.orderItemId2,
            quantity: 0,
            merchandiseMinor: '35000', // Exceeds 30,000
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.details[0].code).toBe(
      'EXCEEDS_DELIVERED_ELIGIBILITY',
    );
  });

  // =========================================================================
  // Scenario 13: Zero / Negative Total Rejection
  // =========================================================================
  it('Scenario 13: credit with zero total is rejected with 422 ZERO_TOTAL_CREDIT', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Zero total credit',
        deliveryMinor: '0',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '0',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.details[0].code).toBe(
      'ZERO_TOTAL_CREDIT',
    );
  });

  // =========================================================================
  // Scenario 14: Duplicate Lines in Request
  // =========================================================================
  it('Scenario 14: request containing duplicate (orderItemId, returnItemId) pairs is rejected with 422 DUPLICATE_ITEMS', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Duplicate lines in request',
        items: [
          {
            orderItemId: fixture.orderItemId1,
            quantity: 0,
            merchandiseMinor: '5000',
            taxMinor: '0',
          },
          {
            orderItemId: fixture.orderItemId1, // duplicate
            quantity: 0,
            merchandiseMinor: '2000',
            taxMinor: '0',
          },
        ],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.details[0].code).toBe('DUPLICATE_ITEMS');
  });

  // =========================================================================
  // Scenario 15: Concurrency Control (ETags)
  // =========================================================================
  it('Scenario 15: missing If-Match returns 428 PRECONDITION_REQUIRED, stale order ETag returns 412 EDIT_CONFLICT', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

    const payload = {
      reason: 'Concurrency test',
      items: [
        {
          orderItemId: fixture.orderItemId1,
          quantity: 0,
          merchandiseMinor: '5000',
          taxMinor: '0',
        },
      ],
    };

    // 1. Missing If-Match
    const missingRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(missingRes.statusCode).toBe(428);
    expect(JSON.parse(missingRes.body).error.code).toBe(
      'PRECONDITION_REQUIRED',
    );

    // 2. Stale ETag
    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFullFinance.staffId,
        'if-match': '"00000000-0000-0000-0000-000000000000"',
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(staleRes.statusCode).toBe(412);
    expect(JSON.parse(staleRes.body).error.code).toBe('EDIT_CONFLICT');
  });

  // =========================================================================
  // Scenario 16: Dual-Permission RBAC Isolation
  // =========================================================================
  it('Scenario 16: requires both orders.refund AND finance.manage; missing either is rejected with 403 PERMISSION_DENIED', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const orderETag = etagService.computeRevisionETag(
      'order',
      fixture.orderId,
      1n,
    );

    const payload = {
      reason: 'RBAC isolation test',
      items: [
        {
          orderItemId: fixture.orderItemId1,
          quantity: 0,
          merchandiseMinor: '5000',
          taxMinor: '0',
        },
      ],
    };

    // 1. orders.refund only (lacks finance.manage) -> fails 403
    const refundOnlyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffRefundOnly.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(refundOnlyRes.statusCode).toBe(403);
    expect(JSON.parse(refundOnlyRes.body).error.code).toBe('PERMISSION_DENIED');

    // 2. finance.manage only (lacks orders.refund) -> fails 403
    const financeOnlyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffFinanceOnly.staffId,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(financeOnlyRes.statusCode).toBe(403);
    expect(JSON.parse(financeOnlyRes.body).error.code).toBe(
      'PERMISSION_DENIED',
    );

    // 3. Unauthenticated -> fails 401
    const unauthRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'if-match': orderETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(unauthRes.statusCode).toBe(401);
  });

  // =========================================================================
  // Scenario 17: Keyset Cursor Pagination on Order Credits List
  // =========================================================================
  it('Scenario 17: GET /admin/orders/:orderId/credits returns chronological list with keyset cursor pagination', async () => {
    const fixture = seedDeliveredOrderFixture();
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

    // Create 3 separate credits
    for (let i = 1; i <= 3; i++) {
      const orderETag = etagService.computeRevisionETag(
        'order',
        fixture.orderId,
        BigInt(i),
      );
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/${fixture.orderId}/credits`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': orderETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          reason: `Concession batch ${i}`,
          items: [
            {
              orderItemId: fixture.orderItemId1,
              quantity: 0,
              merchandiseMinor: '1000',
              taxMinor: '0',
            },
          ],
        },
      });
    }

    // Page 1: limit 2
    const page1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits?limit=2`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-staff-id': staffViewOnly.staffId,
      },
    });

    expect(page1Res.statusCode).toBe(200);
    const page1 = JSON.parse(page1Res.body);
    expect(page1.items).toHaveLength(2);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    expect(page1.pageInfo.endCursor).toBeDefined();

    // Page 2: with cursor
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${fixture.orderId}/credits?limit=2&cursor=${encodeURIComponent(page1.pageInfo.endCursor)}`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-staff-id': staffViewOnly.staffId,
      },
    });

    expect(page2Res.statusCode).toBe(200);
    const page2 = JSON.parse(page2Res.body);
    expect(page2.items).toHaveLength(1);
    expect(page2.pageInfo.hasNextPage).toBe(false);
  });
});
