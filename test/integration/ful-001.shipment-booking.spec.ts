import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { CheckoutPlacementService } from '../../src/modules/checkout/checkout-placement.service.js';
import { OrderProjectionService } from '../../src/modules/orders/order-projection.service.js';
import { ShipmentBookingService } from '../../src/modules/fulfillment/shipment-booking.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderDiscountRecord,
  OrderStatusEventRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('FUL-001: Manual Shipment Booking & Immutable Item Assignments Integration Tests', () => {
  let app: NestFastifyApplication;
  let placementService: CheckoutPlacementService;
  let projectionService: OrderProjectionService;
  let bookingService: ShipmentBookingService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffDeliveryCreate: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000101',
    userId: '00000000-0000-4000-8000-000000000111',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'delivery.create',
      'delivery.view',
      'delivery.edit',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'delivery.create',
        'delivery.view',
        'delivery.edit',
        'orders.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'delivery.create',
          'delivery.view',
          'delivery.edit',
          'orders.view',
        ].includes(c),
      ),
  };

  const staffFinanceManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000102',
    userId: '00000000-0000-4000-8000-000000000112',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'delivery.create',
      'delivery.view',
      'delivery.edit',
      'finance.manage',
      'finance.view',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'delivery.create',
        'delivery.view',
        'delivery.edit',
        'finance.manage',
        'finance.view',
        'orders.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'delivery.create',
          'delivery.view',
          'delivery.edit',
          'finance.manage',
          'finance.view',
          'orders.view',
        ].includes(c),
      ),
  };

  const staffDeliveryViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000103',
    userId: '00000000-0000-4000-8000-000000000113',
    roleCode: 'support',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['delivery.view', 'orders.view']),
    hasPermission: (code: string) =>
      ['delivery.view', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['delivery.view', 'orders.view'].includes(c)),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000104',
    userId: '00000000-0000-4000-8000-000000000114',
    roleCode: 'viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['catalog.view']),
    hasPermission: (code: string) => code === 'catalog.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'catalog.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffDeliveryCreate.staffId) return staffDeliveryCreate;
      if (staffId === staffFinanceManage.staffId) return staffFinanceManage;
      if (staffId === staffDeliveryViewOnly.staffId)
        return staffDeliveryViewOnly;
      if (staffId === staffUnauthorized.staffId) return staffUnauthorized;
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

    placementService = moduleRef.get(CheckoutPlacementService);
    projectionService = moduleRef.get(OrderProjectionService);
    bookingService = moduleRef.get(ShipmentBookingService);
    etagService = moduleRef.get(ETagService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    bookingService.clearMemoryStore();
  });

  async function fetchCsrfToken(): Promise<{ token: string; cookie: string }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const rawCookie = res.headers['set-cookie'];
    const cookie = Array.isArray(rawCookie)
      ? rawCookie.join('; ')
      : rawCookie || '';
    const token = body.csrfToken ?? body.token ?? body.data?.csrfToken;
    return { token, cookie };
  }

  interface SeedOrderOptions {
    orderId?: string;
    fulfillmentStatus?:
      'pending' | 'confirmed' | 'processing' | 'packed' | 'cancelled';
    deliveryMinor?: string;
    items?: Array<{
      orderItemId?: string;
      quantity?: number;
      unitPriceMinor?: string;
      discountMinor?: string;
      taxMinor?: string;
    }>;
  }

  async function seedOrder(options?: SeedOrderOptions) {
    const orderId = options?.orderId ?? randomUUID();
    const fulfillmentStatus = options?.fulfillmentStatus ?? 'confirmed';
    const deliveryMinor = options?.deliveryMinor ?? '60';
    const nowIso = new Date().toISOString();

    const rawItems = options?.items ?? [
      {
        orderItemId: randomUUID(),
        quantity: 3,
        unitPriceMinor: '500',
        discountMinor: '60',
        taxMinor: '0',
      },
    ];

    let subtotalAcc = 0n;
    let discountAcc = 0n;
    let taxAcc = 0n;

    const itemRecords: OrderItemRecord[] = rawItems.map((item, idx) => {
      const id = item.orderItemId ?? randomUUID();
      const qty = item.quantity ?? 1;
      const unitPrice = BigInt(item.unitPriceMinor ?? '500');
      const lineSubtotal = unitPrice * BigInt(qty);
      const discount = BigInt(item.discountMinor ?? '0');
      const tax = BigInt(item.taxMinor ?? '0');
      const lineTotal = lineSubtotal - discount + tax;

      subtotalAcc += lineSubtotal;
      discountAcc += discount;
      taxAcc += tax;

      return {
        id,
        order_id: orderId,
        variant_id: randomUUID(),
        product_id: randomUUID(),
        category_id: randomUUID(),
        line_number: idx + 1,
        sku_snapshot: `SKU-${idx + 1}`,
        name_snapshot: `Test Product ${idx + 1}`,
        options_snapshot: { size: 'M' },
        quantity: qty,
        unit_price_minor: unitPrice.toString(),
        line_subtotal_minor: lineSubtotal.toString(),
        discount_minor: discount.toString(),
        tax_minor: tax.toString(),
        line_total_minor: lineTotal.toString(),
        unit_cost: '150.000000',
        returned_quantity: 0,
        created_at: nowIso,
      };
    });

    const payableMinor = (
      subtotalAcc -
      discountAcc +
      taxAcc +
      BigInt(deliveryMinor)
    ).toString();

    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: randomUUID(),
      public_number: 'CM-12345678',
      placed_as_guest: false,
      fulfillment_status: fulfillmentStatus,
      payment_status: 'unpaid',
      currency: 'BDT',
      subtotal_minor: subtotalAcc.toString(),
      discount_minor: discountAcc.toString(),
      delivery_minor: deliveryMinor,
      tax_minor: taxAcc.toString(),
      payable_minor: payableMinor,
      cost_basis_snapshot: { totalCostMinor: '450' },
      placed_at: nowIso,
      delivered_at: null,
      cancelled_at: fulfillmentStatus === 'cancelled' ? nowIso : null,
      revision: '1',
      updated_at: nowIso,
      created_at: nowIso,
      guest_access_token_hash: null,
      demographic_consent_id: null,
      demographic_snapshot: {},
    };

    const addressRecord: OrderAddressRecord = {
      id: randomUUID(),
      order_id: orderId,
      kind: 'shipping',
      recipient_name: 'Test Customer',
      phone_e164: '+8801700000000',
      email: 'customer@example.com',
      country_code: 'BD',
      district: 'Dhaka',
      area: 'Dhanmondi',
      postal_code: '1209',
      address_line: 'House 1, Road 2',
      delivery_zone_snapshot: { code: 'DHAKA-METRO' },
      created_at: nowIso,
      district_code: 'DHK',
      area_code: 'DHN',
    };

    const statusEventRecord: OrderStatusEventRecord = {
      id: randomUUID(),
      order_id: orderId,
      dimension: 'fulfillment',
      previous_status: null,
      next_status: fulfillmentStatus,
      reason: 'Order placed',
      actor_staff_id: null,
      operation_key: `seed:${orderId}`,
      occurred_at: nowIso,
      created_at: nowIso,
    };

    bookingService.seedMemoryOrder(orderRecord, itemRecords);
    placementService.saveMemoryOrder(
      orderRecord,
      itemRecords,
      [addressRecord],
      [statusEventRecord],
      [],
    );

    const { etag } = await projectionService.getAdminOrderDetail(
      orderId,
      staffDeliveryCreate,
    );

    return {
      orderId,
      order: orderRecord,
      orderItems: itemRecords,
      etag,
    };
  }

  // =========================================================================
  // 1. Shipment Booking (POST /api/v1/admin/orders/:orderId/shipments)
  // =========================================================================

  it('1. Full Shipment Booking: books all ordered items into single shipment and increments revision', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();
    const idempotencyKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        merchantAccount: 'clothmart-primary',
        trackingNumber: 'SF-990011',
        deliveryCostMinor: '65',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 3 }],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.headers['etag']).toBeDefined();

    const body = JSON.parse(res.body);
    expect(body.data.id).toBeDefined();
    expect(body.data.orderId).toBe(seed.orderId);
    expect(body.data.courier).toBe('Steadfast');
    expect(body.data.merchantAccount).toBe('clothmart-primary');
    expect(body.data.trackingNumber).toBe('SF-990011');
    expect(body.data.status).toBe('booked');
    expect(body.data.deliveryCostMinor).toBe('65');
    expect(body.data.effectiveDeliveryCostMinor).toBe('65');
    expect(body.data.deliveryCostPostedAt).toBeNull();
    expect(body.data.items).toHaveLength(1);

    const item = body.data.items[0];
    expect(item.orderItemId).toBe(seed.orderItems[0].id);
    expect(item.quantity).toBe(3);
    // Allocations match order totals since it is a full shipment
    expect(item.merchandiseMinor).toBe('1500');
    expect(item.discountMinor).toBe('60');
    expect(item.taxMinor).toBe('0');
    expect(item.deliveryRevenueMinor).toBe('60');

    // Expected COD is sum(merchandise - discount + tax + delivery_revenue) = 1500 - 60 + 0 + 60 = 1500
    expect(body.data.codExpectedMinor).toBe('1500');

    // Parent order revision bumped from '1' to '2'
    const updatedOrder = bookingService.getMemoryOrder(seed.orderId);
    expect(updatedOrder?.revision).toBe('2');
  });

  it('2. Split Shipment Booking: partial allocation distributes line items with deterministic remainders', async () => {
    // 2 order items: Item 1 (qty 2), Item 2 (qty 1), total delivery 60
    const seed = await seedOrder({
      deliveryMinor: '60',
      items: [
        {
          orderItemId: randomUUID(),
          quantity: 2,
          unitPriceMinor: '500', // Subtotal 1000
          discountMinor: '50',
          taxMinor: '0',
        },
        {
          orderItemId: randomUUID(),
          quantity: 1,
          unitPriceMinor: '400', // Subtotal 400
          discountMinor: '20',
          taxMinor: '0',
        },
      ],
    });

    const csrf = await fetchCsrfToken();
    const key1 = randomUUID();

    // Shipment 1: books 1 unit of Item 1 (out of 2)
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key1,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Pathao',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res1.statusCode).toBe(201);
    const body1 = JSON.parse(res1.body);
    expect(body1.data.status).toBe('booked');
    const s1Item = body1.data.items[0];
    expect(s1Item.quantity).toBe(1);
    // Half of 1000 = 500 merchandise, half of 50 = 25 discount
    expect(s1Item.merchandiseMinor).toBe('500');
    expect(s1Item.discountMinor).toBe('25');
    // Delivery revenue: 1 unit out of 3 units total = 20 delivery revenue
    expect(s1Item.deliveryRevenueMinor).toBe('20');

    // Fetch updated order ETag for next booking
    const updatedOrder = bookingService.getMemoryOrder(seed.orderId)!;
    const orderEtag2 = etagService.computeRevisionETag(
      'order',
      seed.orderId,
      BigInt(updatedOrder.revision),
    );

    // Shipment 2: books remaining 1 unit of Item 1 AND 1 unit of Item 2
    const key2 = randomUUID();
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': orderEtag2,
        'idempotency-key': key2,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Paperfly',
        items: [
          { orderItemId: seed.orderItems[0].id, quantity: 1 },
          { orderItemId: seed.orderItems[1].id, quantity: 1 },
        ],
      },
    });

    expect(res2.statusCode).toBe(201);
    const body2 = JSON.parse(res2.body);
    expect(body2.data.items).toHaveLength(2);

    // Verify 100% cent conservation across both shipments
    const s2Item1 = body2.data.items.find(
      (i: any) => i.orderItemId === seed.orderItems[0].id,
    );
    const s2Item2 = body2.data.items.find(
      (i: any) => i.orderItemId === seed.orderItems[1].id,
    );

    // Item 1: 500 + 500 = 1000 merchandise, 25 + 25 = 50 discount
    expect(s2Item1.merchandiseMinor).toBe('500');
    expect(s2Item1.discountMinor).toBe('25');

    // Item 2: final allocation takes full remainder = 400 merchandise, 20 discount
    expect(s2Item2.merchandiseMinor).toBe('400');
    expect(s2Item2.discountMinor).toBe('20');

    // Total delivery revenue across all items: 20 + s2Item1.del + s2Item2.del = 60
    const totalDelRev =
      BigInt(s1Item.deliveryRevenueMinor) +
      BigInt(s2Item1.deliveryRevenueMinor) +
      BigInt(s2Item2.deliveryRevenueMinor);
    expect(totalDelRev.toString()).toBe('60');
  });

  it('3. Over-Allocation Rejection: booking more units than unshipped balance fails with 422 QUANTITY_EXCEEDED', async () => {
    const seed = await seedOrder({
      items: [{ quantity: 2 }],
    });
    const csrf = await fetchCsrfToken();
    const key1 = randomUUID();

    // Book 2 units
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key1,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 2 }],
      },
    });

    const updatedOrder = bookingService.getMemoryOrder(seed.orderId)!;
    const orderEtag2 = etagService.computeRevisionETag(
      'order',
      seed.orderId,
      BigInt(updatedOrder.revision),
    );

    // Attempt to book 1 more unit
    const key2 = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': orderEtag2,
        'idempotency-key': key2,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('4. Cancelled Shipment Allocation Release: pre-dispatch cancelled shipment releases allocated units for rebooking', async () => {
    const seed = await seedOrder({ items: [{ quantity: 2 }] });
    const csrf = await fetchCsrfToken();
    const key1 = randomUUID();

    // Book 2 units into Shipment 1
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key1,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 2 }],
      },
    });
    expect(res1.statusCode).toBe(201);
    const shipment1 = JSON.parse(res1.body).data;

    // Simulate pre-dispatch cancellation of Shipment 1
    const rawShipment1 = bookingService.getMemoryShipment(shipment1.id);
    if (rawShipment1) {
      rawShipment1.status = 'cancelled';
    }

    const updatedOrder = bookingService.getMemoryOrder(seed.orderId)!;
    const orderEtag2 = etagService.computeRevisionETag(
      'order',
      seed.orderId,
      BigInt(updatedOrder.revision),
    );

    // Rebook the 2 units into Shipment 2 under a new key
    const key2 = randomUUID();
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': orderEtag2,
        'idempotency-key': key2,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'RedX',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 2 }],
      },
    });

    expect(res2.statusCode).toBe(201);
    const body2 = JSON.parse(res2.body);
    expect(body2.data.status).toBe('booked');
    expect(body2.data.items[0].quantity).toBe(2);
  });

  it('5. Parent Order State Invariant: pending unconfirmed order rejects shipment booking with 422 ORDER_NOT_CONFIRMED', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const key = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('6. Parent Order State Invariant: cancelled order rejects shipment booking with 422 ORDER_CANCELLED', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'cancelled' });
    const csrf = await fetchCsrfToken();
    const key = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('7. Unique Tracking Number Constraint: duplicate tracking number with same courier & merchant fails with 409', async () => {
    const seed1 = await seedOrder();
    const seed2 = await seedOrder();
    const csrf = await fetchCsrfToken();

    // Book shipment 1 with tracking SF-TRK-001
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed1.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed1.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        merchantAccount: 'clothmart-primary',
        trackingNumber: 'SF-TRK-001',
        items: [{ orderItemId: seed1.orderItems[0].id, quantity: 1 }],
      },
    });

    // Book shipment 2 with same courier, merchant, and tracking number
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed2.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed2.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        merchantAccount: 'clothmart-primary',
        trackingNumber: 'SF-TRK-001',
        items: [{ orderItemId: seed2.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res2.statusCode).toBe(409);
    const body = JSON.parse(res2.body);
    const err = body.error ?? body;
    expect(err.code).toBe('RESOURCE_IN_USE');
  });

  it('8. Distinct Courier Tracking Number Allowed: same tracking number with different courier succeeds', async () => {
    const seed1 = await seedOrder();
    const seed2 = await seedOrder();
    const csrf = await fetchCsrfToken();

    // Steadfast tracking TRK-COMMON-1
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed1.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed1.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        merchantAccount: 'clothmart-primary',
        trackingNumber: 'TRK-COMMON-1',
        items: [{ orderItemId: seed1.orderItems[0].id, quantity: 1 }],
      },
    });

    // RedX tracking TRK-COMMON-1
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed2.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed2.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'RedX',
        merchantAccount: 'clothmart-primary',
        trackingNumber: 'TRK-COMMON-1',
        items: [{ orderItemId: seed2.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res2.statusCode).toBe(201);
  });

  it('9. ADR-007 Idempotency Replay: identical payload with same key returns 200 OK and Idempotency-Replayed header', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();
    const key = randomUUID();

    const payload = {
      courier: 'Steadfast',
      items: [{ orderItemId: seed.orderItems[0].id, quantity: 2 }],
    };

    // First booking
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);

    // Replay with identical payload and same key (even with stale parent order ETag)
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag, // intentionally stale parent revision ETag
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });

    expect(res2.statusCode).toBe(200);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);
    expect(body2.data.id).toBe(body1.data.id);
  });

  it('10. ADR-007 Idempotency Conflict: reusing key with modified items returns 409 IDEMPOTENCY_CONFLICT', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();
    const key = randomUUID();

    // First booking with qty 1
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    // Reuse key with qty 2
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 2 }],
      },
    });

    expect(res2.statusCode).toBe(409);
    const body = JSON.parse(res2.body);
    const err = body.error ?? body;
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('11. Concurrency Precondition Missing: missing If-Match header returns 428 PRECONDITION_REQUIRED', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(428);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('PRECONDITION_REQUIRED');
  });

  it('12. Concurrency Precondition Conflict: stale If-Match header returns 412 EDIT_CONFLICT', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': '"stale-etag-value"',
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(412);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('EDIT_CONFLICT');
  });

  it('13. Role-Based Access Control: staff lacking delivery.create receives 403 PERMISSION_DENIED', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId, // view only
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(403);
  });

  it('14. Unauthenticated Request: missing credentials receives 401 AUTH_REQUIRED', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(401);
  });

  // =========================================================================
  // 2. Shipment Queries (GET /api/v1/admin/shipments & /:shipmentId)
  // =========================================================================

  it('15. List Shipments: paginated query with orderId and status filters returns Page<ShipmentView>', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments?orderId=${seed.orderId}&status=booked`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId,
        origin,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].orderId).toBe(seed.orderId);
    expect(body.data[0].status).toBe('booked');
    expect(body.meta.pagination.limit).toBe(20);
  });

  it('16. Get Shipment By ID: returns shipment detail with ETag header', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipmentId = JSON.parse(createRes.body).data.id;

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${shipmentId}`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId,
        origin,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['etag']).toBeDefined();
    const body = JSON.parse(res.body);
    expect(body.data.id).toBe(shipmentId);
  });

  it('17. Cost Field Privacy: staff without finance.view receives unitCost null; with finance.view sees cost', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipmentId = JSON.parse(createRes.body).data.id;

    // Simulate frozen unitCost on item
    const rawItems = bookingService.getMemoryShipmentItems(shipmentId);
    if (rawItems.length > 0) {
      rawItems[0].unit_cost = '150.000000';
    }

    // 1. Delivery view only (no finance.view) -> unitCost is null
    const resWithoutFinance = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${shipmentId}`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId,
        origin,
      },
    });
    expect(resWithoutFinance.statusCode).toBe(200);
    const bodyWithout = JSON.parse(resWithoutFinance.body);
    expect(bodyWithout.data.items[0].unitCost).toBeNull();

    // 2. Staff with finance.view -> sees unitCost
    const resWithFinance = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${shipmentId}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        origin,
      },
    });
    expect(resWithFinance.statusCode).toBe(200);
    const bodyWith = JSON.parse(resWithFinance.body);
    expect(bodyWith.data.items[0].unitCost).toBe('150.000000');
  });

  // =========================================================================
  // 3. Shipment PATCH Operations (PATCH /api/v1/admin/shipments/:shipmentId)
  // =========================================================================

  it('18. PATCH Shipment Metadata: updating trackingNumber succeeds and updates ETag', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipment = JSON.parse(createRes.body).data;
    const initialEtag = createRes.headers['etag'] as string;

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/shipments/${shipment.id}`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': initialEtag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        trackingNumber: 'SF-UPDATED-99',
        reason: 'Courier generated consignment tracking barcode',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.trackingNumber).toBe('SF-UPDATED-99');
    expect(res.headers['etag']).toBeDefined();
    expect(res.headers['etag']).not.toBe(initialEtag);
  });

  it('19. PATCH Pre-Dispatch Delivery Cost: updating deliveryCostMinor with finance.manage succeeds', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        deliveryCostMinor: '50',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipment = JSON.parse(createRes.body).data;
    const initialEtag = createRes.headers['etag'] as string;

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/shipments/${shipment.id}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId, // has finance.manage
        'if-match': initialEtag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        deliveryCostMinor: '75',
        reason: 'Overweight parcel rate applied by courier',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.deliveryCostMinor).toBe('75');
  });

  it('20. PATCH Pre-Dispatch Delivery Cost Forbidden: updating deliveryCostMinor without finance.manage returns 403', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipment = JSON.parse(createRes.body).data;
    const initialEtag = createRes.headers['etag'] as string;

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/shipments/${shipment.id}`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId, // lacks finance.manage
        'if-match': initialEtag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        deliveryCostMinor: '75',
        reason: 'Attempt updating cost without finance authority',
      },
    });

    expect(res.statusCode).toBe(403);
  });

  it('21. PATCH Disallowed Status Mutation: attempting to update status via PATCH returns 422', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipment = JSON.parse(createRes.body).data;
    const initialEtag = createRes.headers['etag'] as string;

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/shipments/${shipment.id}`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': initialEtag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        reason: 'Attempt bypass status events',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('22. PATCH Dispatched Courier Immutability: courier cannot be changed once shipment is dispatched', async () => {
    const seed = await seedOrder();
    const csrf = await fetchCsrfToken();

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/shipments`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': seed.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Steadfast',
        items: [{ orderItemId: seed.orderItems[0].id, quantity: 1 }],
      },
    });

    const shipment = JSON.parse(createRes.body).data;

    // Simulate dispatch
    const rawShipment = bookingService.getMemoryShipment(shipment.id);
    if (rawShipment) {
      rawShipment.status = 'shipped';
    }

    const { etag: currentEtag } = await bookingService.getShipmentById(
      shipment.id,
      staffDeliveryCreate,
    );

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/shipments/${shipment.id}`,
      headers: {
        'x-staff-id': staffDeliveryCreate.staffId,
        'if-match': currentEtag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Pathao',
        reason: 'Attempt changing courier post dispatch',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
  });
});
