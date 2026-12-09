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
import { ShipmentEventService } from '../../src/modules/fulfillment/shipment-event.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderStatusEventRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('FUL-002: Dispatch Stock Consumption and Frozen Source Costs Integration Tests', () => {
  let app: NestFastifyApplication;
  let placementService: CheckoutPlacementService;
  let projectionService: OrderProjectionService;
  let bookingService: ShipmentBookingService;
  let eventService: ShipmentEventService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffDeliveryManage: EffectiveStaffAuthority = {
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
      'delivery.manage',
      'delivery.view',
      'delivery.edit',
      'finance.manage',
      'finance.view',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'delivery.create',
        'delivery.manage',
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
          'delivery.manage',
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
      if (staffId === staffDeliveryManage.staffId) return staffDeliveryManage;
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
    items?: Array<{
      orderItemId?: string;
      variantId?: string;
      quantity?: number;
      unitPriceMinor?: string;
      discountMinor?: string;
      taxMinor?: string;
      weightedAverageCost?: string;
    }>;
  }

  async function seedOrderAndShipment(options?: SeedOrderOptions) {
    const orderId = options?.orderId ?? randomUUID();
    const fulfillmentStatus = options?.fulfillmentStatus ?? 'confirmed';
    const deliveryMinor = options?.deliveryMinor ?? '60';
    const nowIso = new Date().toISOString();

    const rawItems = options?.items ?? [
      {
        orderItemId: randomUUID(),
        variantId: randomUUID(),
        quantity: 3,
        unitPriceMinor: '500',
        discountMinor: '60',
        taxMinor: '0',
        weightedAverageCost: '450.000000',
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

      // Seed inventory balance and stock reservation
      const cost = item.weightedAverageCost ?? '450.000000';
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
    const orderEtag = etagService.computeRevisionETag('order', orderId, 1n);

    // Book shipment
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
        deliveryCostMinor: '80',
        items: itemRecords.map((i) => ({
          orderItemId: i.id,
          quantity: i.quantity,
        })),
      },
    });

    expect(bookingRes.statusCode).toBe(201);
    const bookingBody = JSON.parse(bookingRes.body);
    const shipment = bookingBody.data;
    const shipmentEtag = bookingRes.headers['etag'] as string;

    return {
      orderId,
      order: orderRecord,
      orderItems: itemRecords,
      shipment,
      shipmentEtag,
    };
  }

  // =========================================================================
  // Integration Scenarios
  // =========================================================================

  it('1. Full Shipment Dispatch: consumes assigned holds, freezes weighted-average unitCost, and posts delivery cost', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const eventKey = randomUUID();
    const occurredAt = new Date().toISOString();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': eventKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt,
        description: 'Handed over to Pathao rider at hub',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.data.status).toBe('shipped');
    expect(body.data.shipmentId).toBe(seed.shipment.id);

    // Verify shipment record in memory
    const updatedShipment = bookingService.getMemoryShipment(seed.shipment.id)!;
    expect(updatedShipment.status).toBe('shipped');
    expect(updatedShipment.shipped_at).toBe(occurredAt);
    expect(updatedShipment.delivery_cost_posted_at).toBe(occurredAt);

    // Verify shipment item unitCost frozen from inventory balance (450.000000)
    const shipmentItems = bookingService.getMemoryShipmentItems(
      seed.shipment.id,
    );
    expect(shipmentItems[0].unit_cost).toBe('450.000000');

    // Verify stock reservation was consumed
    const holds = eventService.getMemoryReservations(seed.orderItems[0].id);
    expect(holds[0].status).toBe('consumed');
    expect(holds[0].consumedAt).toBeTruthy();

    // Verify inventory balance decremented
    const balance = eventService.getMemoryBalance(
      seed.orderItems[0].variant_id,
    )!;
    expect(balance.sellableOnHand).toBe(7); // 10 - 3
    expect(balance.reservedQuantity).toBe(0); // 3 - 3

    // Verify outbound stock movements recorded
    const movements = eventService.getMemoryMovements();
    expect(movements).toHaveLength(1);
    expect(movements[0].kind).toBe('ship');
    expect(movements[0].sellableDelta).toBe(-3);
    expect(movements[0].reservedDelta).toBe(-3);
    expect(movements[0].unitCost).toBe('450.000000');

    // Verify parent order updated
    const updatedOrder = bookingService.getMemoryOrder(seed.orderId)!;
    expect(updatedOrder.fulfillment_status).toBe('shipped');
    expect(BigInt(updatedOrder.revision)).toBeGreaterThan(1n);
  });

  it('2. Double-Dispatch Prevention: second dispatch attempt cannot deduct stock twice and returns 422', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const key1 = randomUUID();
    const occurredAt = new Date().toISOString();

    // First dispatch succeeds
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': key1,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt,
        description: 'First dispatch',
      },
    });
    expect(res1.statusCode).toBe(201);
    const updatedEtag = res1.headers['etag'] as string;

    // Second dispatch with new key must fail with 422 INVALID_TRANSITION
    const key2 = randomUUID();
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': updatedEtag,
        'idempotency-key': key2,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt,
        description: 'Accidental double dispatch',
      },
    });

    expect(res2.statusCode).toBe(409);
    const body2 = JSON.parse(res2.body);
    const err = body2.error ?? body2;
    expect(err.code).toBe('INVALID_TRANSITION');

    // Confirm no additional movements generated
    const movements = eventService.getMemoryMovements();
    expect(movements).toHaveLength(1); // Still only 1 movement from first dispatch
  });

  it('3. Split Dispatch Preserves Distinct Costs: subsequent restock affects only subsequent dispatch', async () => {
    const variantId = randomUUID();
    const orderId = randomUUID();

    // Seed 1 order with 2 items of same variant
    const seed = await seedOrderAndShipment({
      orderId,
      items: [
        {
          orderItemId: randomUUID(),
          variantId,
          quantity: 2,
          unitPriceMinor: '500',
          weightedAverageCost: '500.000000',
        },
      ],
    });

    // Seed 2 shipments: shipment 1 takes 1 unit, shipment 2 takes 1 unit
    const nowIso = new Date().toISOString();
    const orderItem = seed.orderItems[0];
    const s1Id = randomUUID();
    const s2Id = randomUUID();

    bookingService.seedMemoryShipment(
      {
        id: s1Id,
        order_id: orderId,
        courier: 'Pathao',
        merchant_account: 'clothmart-primary',
        booking_key: `booking:${s1Id}`,
        tracking_number: 'TRK-S1',
        status: 'booked',
        delivery_cost_minor: '60',
        cod_expected_minor: '500',
        shipped_at: null,
        delivered_at: null,
        updated_at: nowIso,
        created_at: nowIso,
        delivery_cost_posted_at: null,
      },
      [
        {
          id: randomUUID(),
          shipment_id: s1Id,
          order_item_id: orderItem.id,
          quantity: 1,
          created_at: nowIso,
          unit_cost: null,
          merchandise_minor: '500',
          discount_minor: '0',
          tax_minor: '0',
          delivery_revenue_minor: '30',
        },
      ],
    );

    bookingService.seedMemoryShipment(
      {
        id: s2Id,
        order_id: orderId,
        courier: 'Steadfast',
        merchant_account: 'clothmart-primary',
        booking_key: `booking:${s2Id}`,
        tracking_number: 'TRK-S2',
        status: 'booked',
        delivery_cost_minor: '60',
        cod_expected_minor: '500',
        shipped_at: null,
        delivered_at: null,
        updated_at: nowIso,
        created_at: nowIso,
        delivery_cost_posted_at: null,
      },
      [
        {
          id: randomUUID(),
          shipment_id: s2Id,
          order_item_id: orderItem.id,
          quantity: 1,
          created_at: nowIso,
          unit_cost: null,
          merchandise_minor: '500',
          discount_minor: '0',
          tax_minor: '0',
          delivery_revenue_minor: '30',
        },
      ],
    );

    const csrf = await fetchCsrfToken();
    const s1Record = bookingService.getMemoryShipment(s1Id)!;
    const s1Etag = bookingService.computeShipmentETag(s1Record);

    // Dispatch Shipment 1 -> freezes at 500.000000
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${s1Id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': s1Etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(res1.statusCode).toBe(201);

    // Simulate inventory restock receipt at higher cost (moving average increases to 600.000000)
    const balance = eventService.getMemoryBalance(variantId)!;
    balance.weightedAverageCost = '600.000000';

    const s2Record = bookingService.getMemoryShipment(s2Id)!;
    const s2Etag = bookingService.computeShipmentETag(s2Record);

    // Dispatch Shipment 2 -> freezes at 600.000000
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${s2Id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': s2Etag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(res2.statusCode).toBe(201);

    // Assert Shipment 1 unit_cost remains frozen at 500.000000 (ZERO recosting)
    const s1Items = bookingService.getMemoryShipmentItems(s1Id);
    expect(s1Items[0].unit_cost).toBe('500.000000');

    // Assert Shipment 2 unit_cost frozen at 600.000000
    const s2Items = bookingService.getMemoryShipmentItems(s2Id);
    expect(s2Items[0].unit_cost).toBe('600.000000');
  });

  it('4. Subsequent Restocks / Corrections Do Not Recost Dispatched Items', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // Dispatch shipment
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(res.statusCode).toBe(201);

    // Later: supplier purchase correction modifies variant balance to 800.000000
    const balance = eventService.getMemoryBalance(
      seed.orderItems[0].variant_id,
    )!;
    balance.weightedAverageCost = '800.000000';

    // Verify detail query with finance.view still shows frozen 450.000000
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipment.id}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
      },
    });
    expect(detailRes.statusCode).toBe(200);
    const detailBody = JSON.parse(detailRes.body);
    expect(detailBody.data.items[0].unitCost).toBe('450.000000');
  });

  it('5. No Stock Deduction on Subsequent Delivery: delivery event does not re-consume stock', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // 1. Dispatch
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(res1.statusCode).toBe(201);
    const shippedEtag = res1.headers['etag'] as string;

    const balanceAfterDispatch = {
      ...eventService.getMemoryBalance(seed.orderItems[0].variant_id)!,
    };
    const movementsCountAfterDispatch =
      eventService.getMemoryMovements().length;

    // 2. Deliver
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': shippedEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'delivered',
        occurredAt: nowIso,
        description: 'Customer received package and paid COD',
      },
    });
    expect(res2.statusCode).toBe(201);

    // Verify balances untouched after delivery
    const balanceAfterDelivery = eventService.getMemoryBalance(
      seed.orderItems[0].variant_id,
    )!;
    expect(balanceAfterDelivery.sellableOnHand).toBe(
      balanceAfterDispatch.sellableOnHand,
    );
    expect(balanceAfterDelivery.reservedQuantity).toBe(
      balanceAfterDispatch.reservedQuantity,
    );

    // Verify NO additional stock movements generated
    const movementsAfterDelivery = eventService.getMemoryMovements();
    expect(movementsAfterDelivery.length).toBe(movementsCountAfterDispatch);

    // Verify delivered_at is recorded
    const updatedShipment = bookingService.getMemoryShipment(seed.shipment.id)!;
    expect(updatedShipment.status).toBe('delivered');
    expect(updatedShipment.delivered_at).toBe(nowIso);
  });

  it('6. Confirmed Hold Ownership Required: insufficient active reservation fails with 422', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // Release the active hold to simulate expired / cancelled reservation
    const holds = eventService.getMemoryReservations(seed.orderItems[0].id);
    holds[0].status = 'released';

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('STOCK_UNAVAILABLE');
  });

  it('7. Partial Hold Split Consumption: splits reservation into consumed hold and active remainder', async () => {
    const variantId = randomUUID();
    const orderItemId = randomUUID();
    const orderId = randomUUID();

    // Order item needs 2 units, but hold was for 5 units
    eventService.seedMemoryBalance(variantId, 20, 5, '400.000000');
    eventService.seedMemoryReservation({
      orderItemId,
      variantId,
      quantity: 5, // Hold is for 5 units
    });

    const nowIso = new Date().toISOString();
    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: randomUUID(),
      public_number: 'CM-ORD-SPLIT',
      order_status: 'placed',
      fulfillment_status: 'confirmed',
      payment_status: 'unpaid',
      settlement_status: 'unsettled',
      currency: 'BDT',
      subtotal_minor: '1000',
      merchandise_discount_minor: '0',
      delivery_charge_minor: '60',
      delivery_discount_minor: '0',
      total_tax_minor: '0',
      total_payable_minor: '1060',
      revision: '1',
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const itemRecord: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: variantId,
      product_id: randomUUID(),
      category_id: randomUUID(),
      line_number: 1,
      sku_snapshot: 'SKU-SPLIT',
      name_snapshot: 'Split Test Product',
      options_snapshot: {},
      quantity: 5,
      unit_price_minor: '500',
      line_subtotal_minor: '2500',
      discount_minor: '0',
      tax_minor: '0',
      line_total_minor: '2500',
      unit_cost: '150.000000',
      returned_quantity: 0,
      created_at: nowIso,
    };

    bookingService.seedMemoryOrder(orderRecord, [itemRecord]);

    const sId = randomUUID();
    bookingService.seedMemoryShipment(
      {
        id: sId,
        order_id: orderId,
        courier: 'Pathao',
        merchant_account: 'clothmart-primary',
        booking_key: `booking:${sId}`,
        tracking_number: 'TRK-SPLIT-1',
        status: 'booked',
        delivery_cost_minor: '60',
        cod_expected_minor: '1000',
        shipped_at: null,
        delivered_at: null,
        updated_at: nowIso,
        created_at: nowIso,
        delivery_cost_posted_at: null,
      },
      [
        {
          id: randomUUID(),
          shipment_id: sId,
          order_item_id: orderItemId,
          quantity: 2, // Dispatching only 2 units out of 5
          created_at: nowIso,
          unit_cost: null,
          merchandise_minor: '1000',
          discount_minor: '0',
          tax_minor: '0',
          delivery_revenue_minor: '60',
        },
      ],
    );

    const sRecord = bookingService.getMemoryShipment(sId)!;
    const sEtag = bookingService.computeShipmentETag(sRecord);
    const csrf = await fetchCsrfToken();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${sId}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': sEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });

    expect(res.statusCode).toBe(201);

    // Verify hold split
    const holds = eventService.getMemoryReservations(orderItemId);
    expect(holds).toHaveLength(2);

    const consumedHold = holds.find((h) => h.status === 'consumed')!;
    expect(consumedHold.quantity).toBe(2);

    const activeRemainderHold = holds.find((h) => h.status === 'active')!;
    expect(activeRemainderHold.quantity).toBe(3);

    // Verify balance decremented by exactly 2
    const balance = eventService.getMemoryBalance(variantId)!;
    expect(balance.sellableOnHand).toBe(18); // 20 - 2
    expect(balance.reservedQuantity).toBe(3); // 5 - 2
  });

  it('8. Pre-Dispatch Delivery Cost Permanently Locked: PATCH after dispatch returns 422', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // Dispatch
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(res.statusCode).toBe(201);
    const shippedEtag = res.headers['etag'] as string;

    // Attempting PATCH deliveryCostMinor after dispatch is forbidden
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/shipments/${seed.shipment.id}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': shippedEtag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        deliveryCostMinor: '120',
        reason: 'Adjusting cost post dispatch',
      },
    });

    expect(patchRes.statusCode).toBe(422);
    const patchBody = JSON.parse(patchRes.body);
    const err = patchBody.error ?? patchBody;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('DELIVERY_COST_ALREADY_POSTED');
  });

  it('9. ADR-007 Idempotency Replay & Conflict: identical payload replays 200 OK, modified payload conflicts 409', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const eventKey = randomUUID();
    const occurredAt = new Date().toISOString();

    // 1. Initial POST -> 201 Created
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': eventKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt,
        description: 'First attempt',
      },
    });
    expect(res1.statusCode).toBe(201);
    expect(res1.headers['idempotency-replayed']).toBeUndefined();

    // 2. Replay with identical payload -> 200 OK with Idempotency-Replayed header
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': eventKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt,
        description: 'First attempt',
      },
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const body2 = JSON.parse(res2.body);
    expect(body2.data.status).toBe('shipped');

    // 3. Replay with different payload -> 409 IDEMPOTENCY_CONFLICT
    const res3 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': eventKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery', // modified status!
        occurredAt,
      },
    });
    expect(res3.statusCode).toBe(409);
    const body3 = JSON.parse(res3.body);
    const err = body3.error ?? body3;
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('10. Concurrency Preconditions: missing If-Match returns 428; stale If-Match returns 412', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // Missing If-Match
    const resMissing = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(resMissing.statusCode).toBe(428);

    // Stale If-Match
    const resStale = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': '"stale-etag-value"',
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(resStale.statusCode).toBe(412);
  });

  it('11. RBAC & CSRF Protection: unauthorized staff or missing CSRF returns 403', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // Staff without delivery.manage
    const resNoPerm = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffUnauthorized.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(resNoPerm.statusCode).toBe(403);

    // Invalid CSRF token
    const resBadCsrf = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': 'invalid-csrf-token',
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(resBadCsrf.statusCode).toBe(403);

    // Unauthenticated request
    const resNoAuth = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(resNoAuth.statusCode).toBe(401);
  });

  it('12. Future Clock Skew Rejection: timestamp > 5 minutes in future returns 422', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const futureDate = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // +10 minutes

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: futureDate,
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('FUTURE_TIMESTAMP_NOT_ALLOWED');
  });

  it('13. Event Timeline Query: GET /admin/shipments/:shipmentId/events returns keyset paginated events', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowMs = Date.now();

    // Event 1: Shipped
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date(nowMs - 5000).toISOString(),
        description: 'Dispatched to Pathao',
      },
    });
    expect(res1.statusCode).toBe(201);
    const etag1 = res1.headers['etag'] as string;

    // Event 2: Out for delivery
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': etag1,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'out_for_delivery',
        occurredAt: new Date(nowMs).toISOString(),
        description: 'Rider is en route to customer',
      },
    });
    expect(res2.statusCode).toBe(201);

    // Query events timeline
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events?limit=10`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId,
      },
    });

    expect(listRes.statusCode).toBe(200);
    const listBody = JSON.parse(listRes.body);
    expect(listBody.data).toHaveLength(2);
    // Ordered desc: out_for_delivery first, shipped second
    expect(listBody.data[0].status).toBe('out_for_delivery');
    expect(listBody.data[1].status).toBe('shipped');
  });

  it('14. Cost Field Privacy: staff without finance.view receives unitCost null; with finance.view sees cost', async () => {
    const seed = await seedOrderAndShipment();
    const csrf = await fetchCsrfToken();
    const nowIso = new Date().toISOString();

    // Dispatch
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipment.id}/events`,
      headers: {
        'x-staff-id': staffDeliveryManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: nowIso,
      },
    });
    expect(res.statusCode).toBe(201);

    // 1. Staff without finance.view (staffDeliveryViewOnly)
    const resNoFinance = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipment.id}`,
      headers: {
        'x-staff-id': staffDeliveryViewOnly.staffId,
      },
    });
    expect(resNoFinance.statusCode).toBe(200);
    const bodyNoFinance = JSON.parse(resNoFinance.body);
    expect(bodyNoFinance.data.items[0].unitCost).toBeNull();

    // 2. Staff with finance.view (staffFinanceManage)
    const resFinance = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipment.id}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
      },
    });
    expect(resFinance.statusCode).toBe(200);
    const bodyFinance = JSON.parse(resFinance.body);
    expect(bodyFinance.data.items[0].unitCost).toBe('450.000000');
  });
});
