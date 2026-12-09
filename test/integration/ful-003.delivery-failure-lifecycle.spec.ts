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
import { CheckoutPlacementService } from '../../src/modules/checkout/checkout-placement.service.js';
import { OrderProjectionService } from '../../src/modules/orders/order-projection.service.js';
import { ShipmentBookingService } from '../../src/modules/fulfillment/shipment-booking.service.js';
import { ShipmentEventService } from '../../src/modules/fulfillment/shipment-event.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderStatusEventRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('FUL-003: Delivery and Failure Events with Quantity-Derived Fulfillment States Integration Tests', () => {
  let app: NestFastifyApplication;
  let placementService: CheckoutPlacementService;
  let projectionService: OrderProjectionService;
  let bookingService: ShipmentBookingService;
  let eventService: ShipmentEventService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  const staffDeliveryManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000101',
    userId: '00000000-0000-4000-8000-000000000111',
    roleCode: 'ops_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'delivery.create',
      'delivery.manage',
      'delivery.view',
      'delivery.edit',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'delivery.create',
        'delivery.manage',
        'delivery.view',
        'delivery.edit',
        'orders.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'delivery.create',
          'delivery.manage',
          'delivery.view',
          'delivery.edit',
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
      if (staffId === staffDeliveryManage.staffId) return staffDeliveryManage;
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
    eventService = moduleRef.get(ShipmentEventService);
    etagService = moduleRef.get(ETagService);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    bookingService.clearMemoryStore();
    eventService.clearMemoryStore();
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

  interface SeedItemConfig {
    orderItemId?: string;
    variantId?: string;
    quantity?: number;
    unitPriceMinor?: string;
    discountMinor?: string;
    taxMinor?: string;
    weightedAverageCost?: string;
  }

  interface SeedOrderOptions {
    orderId?: string;
    fulfillmentStatus?:
      | 'pending'
      | 'confirmed'
      | 'processing'
      | 'packed'
      | 'shipped'
      | 'cancelled';
    deliveryMinor?: string;
    items?: SeedItemConfig[];
  }

  async function seedOrderAndShipments(
    options?: SeedOrderOptions,
    shipmentSplits?: Array<{
      items: Array<{ orderItemIndex: number; quantity: number }>;
      deliveryCostMinor?: string;
    }>,
  ) {
    const orderId = options?.orderId ?? randomUUID();
    const fulfillmentStatus = options?.fulfillmentStatus ?? 'confirmed';
    const deliveryMinor = options?.deliveryMinor ?? '60';
    const nowIso = new Date().toISOString();

    const rawItems: SeedItemConfig[] = options?.items ?? [
      {
        orderItemId: randomUUID(),
        variantId: randomUUID(),
        quantity: 2,
        unitPriceMinor: '500',
        discountMinor: '0',
        taxMinor: '0',
        weightedAverageCost: '350.000000',
      },
    ];

    let subtotalAcc = 0n;
    let discountAcc = 0n;
    let taxAcc = 0n;

    const itemRecords: OrderItemRecord[] = rawItems.map((item, idx) => {
      const id = item.orderItemId ?? randomUUID();
      const variantId = item.variantId ?? randomUUID();
      const qty = item.quantity ?? 1;
      const unitPrice = BigInt(item.unitPriceMinor ?? '500');
      const lineSubtotal = unitPrice * BigInt(qty);
      const discount = BigInt(item.discountMinor ?? '0');
      const tax = BigInt(item.taxMinor ?? '0');

      subtotalAcc += lineSubtotal;
      discountAcc += discount;
      taxAcc += tax;

      const cost = item.weightedAverageCost ?? '350.000000';
      eventService.seedMemoryBalance(variantId, 10, qty, cost);
      eventService.seedMemoryReservation({
        orderItemId: id,
        variantId,
        quantity: qty,
      });

      return {
        id,
        order_id: orderId,
        variant_id: variantId,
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
        line_total_minor: (lineSubtotal - discount + tax).toString(),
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
      public_number: `CM-ORD-${Date.now().toString(36).toUpperCase()}`,
      order_status: 'placed',
      fulfillment_status: fulfillmentStatus,
      payment_status: 'unpaid',
      settlement_status: 'unsettled',
      currency: 'BDT',
      subtotal_minor: subtotalAcc.toString(),
      merchandise_discount_minor: discountAcc.toString(),
      delivery_charge_minor: deliveryMinor,
      delivery_discount_minor: '0',
      total_tax_minor: taxAcc.toString(),
      total_payable_minor: payableMinor,
      revision: '1',
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const addressRecord: OrderAddressRecord = {
      id: randomUUID(),
      order_id: orderId,
      address_type: 'shipping',
      recipient_name: 'Test Customer',
      phone_number: '+8801712345678',
      street_address: '123 Test Street',
      city: 'Dhaka',
      district: 'Dhaka',
      postal_code: '1209',
      country: 'BD',
      created_at: nowIso,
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

    const csrf = await fetchCsrfToken();
    const createdShipments: Array<{ id: string; etag: string; shipment: any }> =
      [];

    const splits = shipmentSplits ?? [
      {
        items: itemRecords.map((i, idx) => ({
          orderItemIndex: idx,
          quantity: i.quantity,
        })),
        deliveryCostMinor: '80',
      },
    ];

    let currentOrderRev = 1n;
    for (const split of splits) {
      const orderEtag = etagService.computeRevisionETag(
        'order',
        orderId,
        currentOrderRev,
      );

      const bookingRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/${orderId}/shipments`,
        headers: {
          'x-staff-id': staffDeliveryManage.staffId,
          'if-match': orderEtag,
          'idempotency-key': randomUUID(),
          'x-csrf-token': csrf.token,
          cookie: csrf.cookie,
          origin,
        },
        payload: {
          courier: 'Pathao',
          merchantAccount: 'clothmart-primary',
          deliveryCostMinor: split.deliveryCostMinor ?? '80',
          items: split.items.map((it) => ({
            orderItemId: itemRecords[it.orderItemIndex].id,
            quantity: it.quantity,
          })),
        },
      });

      expect(bookingRes.statusCode).toBe(201);
      const bookingBody = JSON.parse(bookingRes.body);
      const shipment = bookingBody.data;
      const shipmentEtag = bookingRes.headers['etag'] as string;

      createdShipments.push({
        id: shipment.id,
        etag: shipmentEtag,
        shipment,
      });

      currentOrderRev += 1n;
    }

    return {
      orderId,
      order: orderRecord,
      orderItems: itemRecords,
      shipments: createdShipments,
      csrf,
    };
  }

  // =========================================================================
  // Integration Tests
  // =========================================================================

  it('1. Happy Path Full Delivery Lifecycle: booked -> shipped -> out_for_delivery -> delivered with parent order projection', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];
    let currentEtag = shipment.etag;

    // Step 1: Dispatch (shipped)
    const tShipped = new Date(Date.now() - 3600000).toISOString();
    const resShipped = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': currentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: tShipped,
        description: 'Handed over to courier driver',
      },
    });

    expect(resShipped.statusCode).toBe(201);
    currentEtag = resShipped.headers['etag'] as string;

    const orderAfterShipped = bookingService.getMemoryOrder(seed.orderId)!;
    expect(orderAfterShipped.fulfillment_status).toBe('shipped');
    expect(orderAfterShipped.delivered_at).toBeNull();

    // Step 2: Out for delivery
    const tOut = new Date(Date.now() - 1800000).toISOString();
    const resOut = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': currentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: tOut,
        description: 'Rider is on the way to customer address',
      },
    });

    expect(resOut.statusCode).toBe(201);
    currentEtag = resOut.headers['etag'] as string;

    const orderAfterOut = bookingService.getMemoryOrder(seed.orderId)!;
    expect(orderAfterOut.fulfillment_status).toBe('out_for_delivery');
    expect(orderAfterOut.delivered_at).toBeNull();

    // Step 3: Delivered
    const tDelivered = new Date().toISOString();
    const resDelivered = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': currentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: tDelivered,
        description: 'Delivered and signed by customer',
      },
    });

    expect(resDelivered.statusCode).toBe(201);
    const updatedShipment = bookingService.getMemoryShipment(shipment.id)!;
    expect(updatedShipment.status).toBe('delivered');
    expect(updatedShipment.delivered_at).toBe(tDelivered);

    const orderAfterDelivered = bookingService.getMemoryOrder(seed.orderId)!;
    expect(orderAfterDelivered.fulfillment_status).toBe('delivered');
    expect(orderAfterDelivered.delivered_at).toBe(tDelivered);

    // Verify order status events recorded in chronological order
    const statusEvents = eventService.getMemoryOrderStatusEvents(seed.orderId);
    expect(statusEvents.length).toBeGreaterThanOrEqual(3);
    const statuses = statusEvents.map((e) => e.nextStatus);
    expect(statuses).toContain('shipped');
    expect(statuses).toContain('out_for_delivery');
    expect(statuses).toContain('delivered');
  });

  it('2. Failed Delivery and Stock Non-Restoration Invariant: failed_delivery leaves stock untouched', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];
    const variantId = seed.orderItems[0].variant_id;

    // Dispatch
    const resDispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date(Date.now() - 3600000).toISOString(),
      },
    });
    expect(resDispatch.statusCode).toBe(201);
    const dispatchEtag = resDispatch.headers['etag'] as string;

    const balanceAfterDispatch = eventService.getMemoryBalance(variantId)!;
    expect(balanceAfterDispatch.sellableOnHand).toBe(8); // 10 - 2
    expect(balanceAfterDispatch.reservedQuantity).toBe(0); // 2 - 2
    const movementsAfterDispatchCount =
      eventService.getMemoryMovements().length;
    expect(movementsAfterDispatchCount).toBe(1);

    // Mark failed delivery
    const resFail = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': dispatchEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'failed_delivery',
        occurredAt: new Date().toISOString(),
        description: 'Customer phone switched off after 3 attempts',
      },
    });

    expect(resFail.statusCode).toBe(201);
    const updatedShipment = bookingService.getMemoryShipment(shipment.id)!;
    expect(updatedShipment.status).toBe('failed_delivery');
    expect(updatedShipment.delivered_at).toBeNull();

    // Invariant: Failed delivery NEVER restores stock automatically to sellable
    const balanceAfterFail = eventService.getMemoryBalance(variantId)!;
    expect(balanceAfterFail.sellableOnHand).toBe(8);
    expect(balanceAfterFail.reservedQuantity).toBe(0);
    expect(eventService.getMemoryMovements().length).toBe(
      movementsAfterDispatchCount,
    );

    const order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('failed_delivery');
    expect(order.delivered_at).toBeNull();
  });

  it('3. Courier Redelivery Retry: failed_delivery -> out_for_delivery -> delivered succeeds', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Dispatch -> Out for delivery -> Failed delivery
    const t1 = new Date(Date.now() - 7200000).toISOString();
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'shipped', occurredAt: t1 },
    });
    const etag1 = res1.headers['etag'] as string;

    const t2 = new Date(Date.now() - 3600000).toISOString();
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'failed_delivery', occurredAt: t2 },
    });
    expect(res2.statusCode).toBe(201);
    const etag2 = res2.headers['etag'] as string;

    // Retry next morning: failed_delivery -> out_for_delivery
    const t3 = new Date(Date.now() - 1800000).toISOString();
    const resRetry = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag2,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: t3,
        description: 'Redelivery attempt arranged with customer',
      },
    });

    expect(resRetry.statusCode).toBe(201);
    const etag3 = resRetry.headers['etag'] as string;
    expect(bookingService.getMemoryShipment(shipment.id)!.status).toBe(
      'out_for_delivery',
    );
    expect(
      bookingService.getMemoryOrder(seed.orderId)!.fulfillment_status,
    ).toBe('out_for_delivery');

    // Final successful delivery: out_for_delivery -> delivered
    const t4 = new Date().toISOString();
    const resDelivered = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag3,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'delivered', occurredAt: t4 },
    });

    expect(resDelivered.statusCode).toBe(201);
    const finalShipment = bookingService.getMemoryShipment(shipment.id)!;
    expect(finalShipment.status).toBe('delivered');
    expect(finalShipment.delivered_at).toBe(t4);
    expect(
      bookingService.getMemoryOrder(seed.orderId)!.fulfillment_status,
    ).toBe('delivered');
    expect(bookingService.getMemoryOrder(seed.orderId)!.delivered_at).toBe(t4);
  });

  it('4. Parcel Return to Hub: failed_delivery -> returned becomes terminal', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Shipped -> failed_delivery
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date(Date.now() - 3600000).toISOString(),
      },
    });
    const etag1 = res1.headers['etag'] as string;

    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'failed_delivery',
        occurredAt: new Date(Date.now() - 1800000).toISOString(),
      },
    });
    const etag2 = res2.headers['etag'] as string;

    // failed_delivery -> returned
    const resReturn = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag2,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'returned',
        occurredAt: new Date().toISOString(),
        description: 'Customer rejected parcel, courier returned to seller hub',
      },
    });

    expect(resReturn.statusCode).toBe(201);
    const returnEtag = resReturn.headers['etag'] as string;
    expect(bookingService.getMemoryShipment(shipment.id)!.status).toBe(
      'returned',
    );

    // Attempting further transition from terminal returned state fails 409
    const resAfterTerminal = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': returnEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: new Date().toISOString(),
      },
    });

    expect(resAfterTerminal.statusCode).toBe(409);
    const err = JSON.parse(resAfterTerminal.body);
    expect((err.error ?? err).code).toBe('INVALID_TRANSITION');
  });

  it('5. Terminal State Immutability: delivered shipment rejects invalid subsequent forward transitions', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Shipped -> Delivered
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date(Date.now() - 3600000).toISOString(),
      },
    });
    const etag1 = res1.headers['etag'] as string;

    const tDelivered = new Date(Date.now() - 1800000).toISOString();
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: tDelivered,
      },
    });
    expect(res2.statusCode).toBe(201);
    const deliveredEtag = res2.headers['etag'] as string;

    // 1. Re-recording delivered (new key) on already delivered shipment fails 409
    const resDuplicateDelivery = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': deliveredEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: new Date().toISOString(),
      },
    });
    expect(resDuplicateDelivery.statusCode).toBe(409);

    // 2. Transitioning to returned fails 409
    const resReturn = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': deliveredEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'returned',
        occurredAt: new Date().toISOString(),
      },
    });
    expect(resReturn.statusCode).toBe(409);

    // 3. Historical scan claiming to occur AFTER delivery fails 409
    const tAfterDelivery = new Date(Date.now() - 600000).toISOString();
    const resScanAfterDelivery = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': deliveredEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: tAfterDelivery, // 10 mins ago > 30 mins ago
      },
    });
    expect(resScanAfterDelivery.statusCode).toBe(409);
  });

  it('6. Late Manual Historical Fact Preservation: out-of-order courier scan appended without regressing delivered status', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Shipped at 10:00
    const tShipped = '2026-10-30T10:00:00.000Z';
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: tShipped,
      },
    });
    const etag1 = res1.headers['etag'] as string;

    // Directly delivered at 14:00 (out-of-order)
    const tDelivered = '2026-10-30T14:00:00.000Z';
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: tDelivered,
        description: 'Customer delivery confirmed by courier API',
      },
    });
    expect(res2.statusCode).toBe(201);
    const deliveredEtag = res2.headers['etag'] as string;

    const orderBeforeLateFact = bookingService.getMemoryOrder(seed.orderId)!;
    expect(orderBeforeLateFact.fulfillment_status).toBe('delivered');
    expect(orderBeforeLateFact.delivered_at).toBe(tDelivered);
    const revBeforeLateFact = BigInt(orderBeforeLateFact.revision);

    // Now courier syncs earlier missing scan: out_for_delivery at 11:30 (< 14:00)
    const tLateScan = '2026-10-30T11:30:00.000Z';
    const resLateFact = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': deliveredEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: tLateScan,
        description: 'Delayed hub dispatch scan ingestion',
      },
    });

    expect(resLateFact.statusCode).toBe(201);
    const lateFactBody = JSON.parse(resLateFact.body);
    expect(lateFactBody.data.status).toBe('out_for_delivery');
    expect(lateFactBody.data.occurredAt).toBe(tLateScan);

    // INVARIANT: Shipment status must NOT regress to out_for_delivery
    const shipmentAfterLateFact = bookingService.getMemoryShipment(
      shipment.id,
    )!;
    expect(shipmentAfterLateFact.status).toBe('delivered');
    expect(shipmentAfterLateFact.delivered_at).toBe(tDelivered);

    // Parent order remains delivered with intact delivery timestamp
    const orderAfterLateFact = bookingService.getMemoryOrder(seed.orderId)!;
    expect(orderAfterLateFact.fulfillment_status).toBe('delivered');
    expect(orderAfterLateFact.delivered_at).toBe(tDelivered);
    expect(BigInt(orderAfterLateFact.revision)).toBe(revBeforeLateFact + 1n);

    // Event timeline contains all 3 events
    const events = eventService.getMemoryEvents(shipment.id);
    expect(events.length).toBe(3);
    expect(events.some((e) => e.status === 'out_for_delivery')).toBe(true);
  });

  it('7. Quantity-Derived Split Delivery Projection: partial delivery leaves order processing/shipped; full delivery sets delivered_at', async () => {
    // Order with 2 distinct items of quantity 1 each
    const item1Id = randomUUID();
    const item2Id = randomUUID();
    const seed = await seedOrderAndShipments(
      {
        items: [
          { orderItemId: item1Id, quantity: 1, unitPriceMinor: '400' },
          { orderItemId: item2Id, quantity: 1, unitPriceMinor: '600' },
        ],
      },
      [
        {
          items: [{ orderItemIndex: 0, quantity: 1 }],
          deliveryCostMinor: '50',
        },
        {
          items: [{ orderItemIndex: 1, quantity: 1 }],
          deliveryCostMinor: '50',
        },
      ],
    );

    expect(seed.shipments.length).toBe(2);
    const shipmentA = seed.shipments[0];
    const shipmentB = seed.shipments[1];

    // 1. Dispatch Shipment A (quantity 1 of 2 ordered units)
    const resDispatchA = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentA.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: '2026-10-30T09:00:00.000Z',
      },
    });
    expect(resDispatchA.statusCode).toBe(201);
    const etagA1 = resDispatchA.headers['etag'] as string;

    // Remainder is unshipped (Shipment B still booked) -> order is processing
    let order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('processing');
    expect(order.delivered_at).toBeNull();

    // 2. Deliver Shipment A at 11:00
    const tDeliveredA = '2026-10-30T11:00:00.000Z';
    const resDeliverA = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagA1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: tDeliveredA,
      },
    });
    expect(resDeliverA.statusCode).toBe(201);

    // 1 of 2 units delivered, but 1 unit still unshipped -> remains processing, delivered_at remains NULL
    order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('processing');
    expect(order.delivered_at).toBeNull();

    // 3. Dispatch Shipment B at 12:00
    const resDispatchB = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentB.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: '2026-10-30T12:00:00.000Z',
      },
    });
    expect(resDispatchB.statusCode).toBe(201);
    const etagB1 = resDispatchB.headers['etag'] as string;

    // All units dispatched, but only 1 delivered -> order transitions to shipped
    order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('shipped');
    expect(order.delivered_at).toBeNull();

    // 4. Deliver Shipment B at 15:00
    const tDeliveredB = '2026-10-30T15:00:00.000Z';
    const resDeliverB = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagB1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: tDeliveredB,
      },
    });
    expect(resDeliverB.statusCode).toBe(201);

    // 100% of all ordered units delivered -> order transitions to delivered with MAX delivery timestamp
    order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('delivered');
    expect(order.delivered_at).toBe(tDeliveredB);
  });

  it('8. Quantity-Derived Mixed Delivery and Failure: retains shipped status and exposes shipment-level exceptions', async () => {
    const item1Id = randomUUID();
    const item2Id = randomUUID();
    const seed = await seedOrderAndShipments(
      {
        items: [
          { orderItemId: item1Id, quantity: 1 },
          { orderItemId: item2Id, quantity: 1 },
        ],
      },
      [
        { items: [{ orderItemIndex: 0, quantity: 1 }] },
        { items: [{ orderItemIndex: 1, quantity: 1 }] },
      ],
    );

    const [shipmentA, shipmentB] = seed.shipments;

    // Dispatch both
    const resA1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentA.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: '2026-10-30T09:00:00.000Z',
      },
    });
    const etagA = resA1.headers['etag'] as string;

    const resB1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentB.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: '2026-10-30T09:30:00.000Z',
      },
    });
    const etagB = resB1.headers['etag'] as string;

    // Deliver Shipment A
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagA,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: '2026-10-30T12:00:00.000Z',
      },
    });

    // Fail Shipment B
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagB,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'failed_delivery',
        occurredAt: '2026-10-30T14:00:00.000Z',
      },
    });

    // Mixed outcome: not 100% delivered, not 100% failed -> parent order remains 'shipped'
    const order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('shipped');
    expect(order.delivered_at).toBeNull();

    // Verify shipments preserve exact individual statuses
    expect(bookingService.getMemoryShipment(shipmentA.id)!.status).toBe(
      'delivered',
    );
    expect(bookingService.getMemoryShipment(shipmentB.id)!.status).toBe(
      'failed_delivery',
    );
  });

  it('9. All-Failed Whole Order Projection: parent order transitions to failed_delivery when 100% of units fail', async () => {
    const item1Id = randomUUID();
    const item2Id = randomUUID();
    const seed = await seedOrderAndShipments(
      {
        items: [
          { orderItemId: item1Id, quantity: 1 },
          { orderItemId: item2Id, quantity: 1 },
        ],
      },
      [
        { items: [{ orderItemIndex: 0, quantity: 1 }] },
        { items: [{ orderItemIndex: 1, quantity: 1 }] },
      ],
    );

    const [shipmentA, shipmentB] = seed.shipments;

    // Dispatch both
    const resA = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentA.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'shipped', occurredAt: '2026-10-30T08:00:00.000Z' },
    });
    const etagA = resA.headers['etag'] as string;

    const resB = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentB.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'shipped', occurredAt: '2026-10-30T08:30:00.000Z' },
    });
    const etagB = resB.headers['etag'] as string;

    // Fail Shipment A
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagA,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'failed_delivery',
        occurredAt: '2026-10-30T10:00:00.000Z',
      },
    });

    // 1 of 2 failed, 1 still in transit -> parent order remains 'shipped'
    let order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('shipped');

    // Fail Shipment B
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagB,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'failed_delivery',
        occurredAt: '2026-10-30T11:00:00.000Z',
      },
    });

    // 100% of all ordered units failed -> parent order transitions to failed_delivery
    order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('failed_delivery');
    expect(order.delivered_at).toBeNull();
  });

  it('10. Quantity-Derived Out for Delivery Projection: transitions to out_for_delivery only when all units are at that stage', async () => {
    const item1Id = randomUUID();
    const item2Id = randomUUID();
    const seed = await seedOrderAndShipments(
      {
        items: [
          { orderItemId: item1Id, quantity: 1 },
          { orderItemId: item2Id, quantity: 1 },
        ],
      },
      [
        { items: [{ orderItemIndex: 0, quantity: 1 }] },
        { items: [{ orderItemIndex: 1, quantity: 1 }] },
      ],
    );

    const [shipmentA, shipmentB] = seed.shipments;

    // Dispatch both
    const resA = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentA.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'shipped', occurredAt: '2026-10-30T08:00:00.000Z' },
    });
    const etagA = resA.headers['etag'] as string;

    const resB = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipmentB.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { status: 'shipped', occurredAt: '2026-10-30T08:30:00.000Z' },
    });
    const etagB = resB.headers['etag'] as string;

    // Shipment A out for delivery
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentA.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagA,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: '2026-10-30T10:00:00.000Z',
      },
    });

    // Only 1 of 2 out for delivery -> order remains 'shipped'
    let order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('shipped');

    // Shipment B out for delivery
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentB.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etagB,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: '2026-10-30T10:30:00.000Z',
      },
    });

    // 100% of all ordered units are out for delivery -> order transitions to 'out_for_delivery'
    order = bookingService.getMemoryOrder(seed.orderId)!;
    expect(order.fulfillment_status).toBe('out_for_delivery');
    expect(order.delivered_at).toBeNull();
  });

  it('11. Idempotency Replay on Delivery Events: identical replay returns 200 OK; modified payload returns 409', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Dispatch
    const resDispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: '2026-10-30T08:00:00.000Z',
      },
    });
    const dispatchEtag = resDispatch.headers['etag'] as string;

    const idempotencyKey = randomUUID();
    const occurredAt = '2026-10-30T11:00:00.000Z';
    const payload = {
      status: 'delivered',
      occurredAt,
      description: 'Delivered by courier driver',
    };

    // First delivery request -> 201 Created
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': dispatchEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    const body1 = JSON.parse(res1.body);
    const eventId = body1.data.id;

    // Identical replay -> 200 OK with Idempotency-Replayed header
    const resReplay = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': dispatchEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload,
    });
    expect(resReplay.statusCode).toBe(200);
    expect(resReplay.headers['idempotency-replayed']).toBe('true');
    const bodyReplay = JSON.parse(resReplay.body);
    expect(bodyReplay.data.id).toBe(eventId);

    // Reuse idempotency key with differing payload -> 409 IDEMPOTENCY_CONFLICT
    const resConflict = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': dispatchEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'failed_delivery',
        occurredAt,
        description: 'Different description',
      },
    });
    expect(resConflict.statusCode).toBe(409);
    const conflictBody = JSON.parse(resConflict.body);
    expect((conflictBody.error ?? conflictBody).code).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  it('12. Concurrency Preconditions: missing If-Match returns 428; stale If-Match returns 412', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Missing If-Match -> 428
    const resMissing = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date().toISOString(),
      },
    });
    expect(resMissing.statusCode).toBe(428);
    const errMissing = JSON.parse(resMissing.body);
    expect((errMissing.error ?? errMissing).code).toBe('PRECONDITION_REQUIRED');

    // Stale If-Match -> 412
    const resStale = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': 'W/"shipment-stale-hash-12345"',
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date().toISOString(),
      },
    });
    expect(resStale.statusCode).toBe(412);
    const errStale = JSON.parse(resStale.body);
    expect((errStale.error ?? errStale).code).toBe('EDIT_CONFLICT');
  });

  it('13. RBAC and CSRF Protection: unauthorized staff or missing CSRF returns 403', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];

    // Unauthorized staff (delivery.view only, lacking delivery.manage)
    const resForbidden = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date().toISOString(),
      },
    });
    expect(resForbidden.statusCode).toBe(403);

    // Missing CSRF token
    const resCsrf = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shipment.etag,
        'idempotency-key': randomUUID(),
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date().toISOString(),
      },
    });
    expect(resCsrf.statusCode).toBe(403);
  });

  it('14. Keyset Paginated Timeline Query: GET /admin/shipments/:shipmentId/events returns ordered paginated history', async () => {
    const seed = await seedOrderAndShipments();
    const shipment = seed.shipments[0];
    let currentEtag = shipment.etag;

    // Record 3 events at distinct timestamps
    const timestamps = [
      '2026-10-30T09:00:00.000Z',
      '2026-10-30T11:00:00.000Z',
      '2026-10-30T13:00:00.000Z',
    ];
    const statuses = ['shipped', 'out_for_delivery', 'delivered'] as const;

    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/shipments/${shipment.id}/events`,
        headers: {
          'x-staff-id': staffDeliveryManage.staffId,
          'if-match': currentEtag,
          'idempotency-key': randomUUID(),
          'x-csrf-token': seed.csrf.token,
          cookie: seed.csrf.cookie,
          origin,
        },
        payload: {
          status: statuses[i],
          occurredAt: timestamps[i],
          description: `Timeline step ${i + 1}`,
        },
      });
      expect(res.statusCode).toBe(201);
      currentEtag = res.headers['etag'] as string;
    }

    // Query Page 1: limit = 2, sortOrder = desc
    const resPage1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${shipment.id}/events?limit=2&sortOrder=desc`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        origin,
      },
    });
    expect(resPage1.statusCode).toBe(200);
    const bodyPage1 = JSON.parse(resPage1.body);
    expect(bodyPage1.data.length).toBe(2);
    expect(bodyPage1.data[0].status).toBe('delivered');
    expect(bodyPage1.data[1].status).toBe('out_for_delivery');
    expect(bodyPage1.meta.pagination.hasMore).toBe(true);
    expect(bodyPage1.meta.pagination.nextCursor).toBeDefined();

    // Query Page 2: with cursor
    const cursor = encodeURIComponent(bodyPage1.meta.pagination.nextCursor);
    const resPage2 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${shipment.id}/events?limit=2&sortOrder=desc&cursor=${cursor}`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        origin,
      },
    });
    expect(resPage2.statusCode).toBe(200);
    const bodyPage2 = JSON.parse(resPage2.body);
    expect(bodyPage2.data.length).toBe(1);
    expect(bodyPage2.data[0].status).toBe('shipped');
    expect(bodyPage2.meta.pagination.hasMore).toBe(false);
    expect(bodyPage2.meta.pagination.nextCursor).toBeNull();
  });
});
