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
import { ShipmentCostAdjustmentService } from '../../src/modules/fulfillment/shipment-cost-adjustment.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('FUL-004: Append-Only Posted Shipment Cost Adjustments Integration Tests', () => {
  let app: NestFastifyApplication;
  let placementService: CheckoutPlacementService;
  let projectionService: OrderProjectionService;
  let bookingService: ShipmentBookingService;
  let eventService: ShipmentEventService;
  let adjustmentService: ShipmentCostAdjustmentService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffFinanceManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000101',
    userId: '00000000-0000-4000-8000-000000000111',
    roleCode: 'finance_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'finance.manage',
      'finance.view',
      'delivery.create',
      'delivery.manage',
      'delivery.view',
      'delivery.edit',
      'orders.view',
    ]),
    hasPermission: (code: string) =>
      [
        'finance.manage',
        'finance.view',
        'delivery.create',
        'delivery.manage',
        'delivery.view',
        'delivery.edit',
        'orders.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'finance.manage',
          'finance.view',
          'delivery.create',
          'delivery.manage',
          'delivery.view',
          'delivery.edit',
          'orders.view',
        ].includes(c),
      ),
  };

  const staffFinanceViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000102',
    userId: '00000000-0000-4000-8000-000000000112',
    roleCode: 'finance_analyst',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.view', 'delivery.view', 'orders.view']),
    hasPermission: (code: string) =>
      ['finance.view', 'delivery.view', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['finance.view', 'delivery.view', 'orders.view'].includes(c),
      ),
  };

  const staffDeliveryManageOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000103',
    userId: '00000000-0000-4000-8000-000000000113',
    roleCode: 'dispatch_lead',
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
      if (staffId === staffFinanceManage.staffId) return staffFinanceManage;
      if (staffId === staffFinanceViewOnly.staffId) return staffFinanceViewOnly;
      if (staffId === staffDeliveryManageOnly.staffId)
        return staffDeliveryManageOnly;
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
    adjustmentService = moduleRef.get(ShipmentCostAdjustmentService);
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
    adjustmentService.clearMemoryStore();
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

  /**
   * Helper to seed an order and book + dispatch a shipment to 'shipped'
   * so that delivery_cost_posted_at is stamped and frozen.
   */
  async function seedDispatchedShipment(deliveryCostMinor = '10000'): Promise<{
    orderId: string;
    shipmentId: string;
    shipmentEtag: string;
    csrf: { token: string; cookie: string };
  }> {
    const csrf = await fetchCsrfToken();
    const orderId = randomUUID();
    const nowIso = new Date().toISOString();

    const orderRecord: OrderRecord = {
      id: orderId,
      public_number: `ORD-${Date.now().toString().slice(-6)}`,
      customer_id: randomUUID(),
      guest_email: null,
      guest_phone: null,
      source_type: 'cart',
      order_status: 'placed',
      fulfillment_status: 'unfulfilled',
      payment_status: 'pending',
      currency: 'BDT',
      subtotal_minor: '20000',
      discount_minor: '0',
      delivery_charge_minor: '120',
      tax_minor: '0',
      payable_minor: '20120',
      paid_minor: '0',
      cancelled_minor: '0',
      total_refunded_minor: '0',
      delivery_address_id: randomUUID(),
      billing_address_id: null,
      notes: null,
      placed_at: nowIso,
      confirmed_at: nowIso,
      packed_at: null,
      shipped_at: null,
      delivered_at: null,
      cancelled_at: null,
      cancel_reason: null,
      revision: 1n,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const itemRecord: OrderItemRecord = {
      id: randomUUID(),
      order_id: orderId,
      variant_id: randomUUID(),
      sku_snapshot: 'SKU-SHIRT-001',
      name_snapshot: 'Oxford Cotton Shirt',
      quantity: 2,
      unit_price_minor: '10000',
      line_subtotal_minor: '20000',
      discount_minor: '0',
      tax_minor: '0',
      total_minor: '20000',
      dispatched_quantity: 0,
      delivered_quantity: 0,
      cancelled_quantity: 0,
      returned_quantity: 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    bookingService.seedMemoryOrder(orderRecord, [itemRecord]);
    eventService.seedMemoryBalance(itemRecord.variant_id, 10, 2, '150.000000');
    eventService.seedMemoryReservation({
      orderItemId: itemRecord.id,
      variantId: itemRecord.variant_id,
      quantity: 2,
    });

    // Book shipment
    const orderEtag = etagService.computeRevisionETag('order', orderId, 1n);
    const bookingRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/shipments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Pathao',
        merchantAccount: 'clothmart-primary',
        deliveryCostMinor,
        items: [{ orderItemId: itemRecord.id, quantity: 2 }],
      },
    });

    expect(bookingRes.statusCode).toBe(201);
    const bookingData = JSON.parse(bookingRes.body).data;
    const shipmentId = bookingData.id;
    let shipmentEtag = bookingRes.headers['etag'] as string;

    // Dispatch shipment to freeze cost & stamp delivery_cost_posted_at
    const eventRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipmentId}/events`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        status: 'shipped',
        occurredAt: new Date().toISOString(),
        description: 'First courier handover and dispatch',
      },
    });

    expect(eventRes.statusCode).toBe(201);
    shipmentEtag = eventRes.headers['etag'] as string;

    return {
      orderId,
      shipmentId,
      shipmentEtag,
      csrf,
    };
  }

  // =========================================================================
  // Scenarios
  // =========================================================================

  it('1. Happy Path Single Upward Adjustment: Appending a positive deltaMinor increases effective delivery cost and records immutable row', async () => {
    const seed = await seedDispatchedShipment('10000'); // 100 BDT
    const idempotencyKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '2500', // +25 BDT fuel surcharge
        reason: 'Courier emergency fuel surcharge',
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.headers['etag']).toBeDefined();
    const body = JSON.parse(res.body);
    expect(body.data).toBeDefined();
    expect(body.data.shipmentId).toBe(seed.shipmentId);
    expect(body.data.deltaMinor).toBe('2500');
    expect(body.data.reason).toBe('Courier emergency fuel surcharge');
    expect(body.data.operationKey).toBe(idempotencyKey);
    expect(body.data.actorStaffId).toBe(staffFinanceManage.staffId);
    expect(body.data.postedAt).toBeDefined();

    // Verify shipment detail projection reflects original and effective delivery cost
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        origin,
      },
    });
    expect(getRes.statusCode).toBe(200);
    const shipmentView = JSON.parse(getRes.body).data;
    expect(shipmentView.deliveryCostMinor).toBe('10000');
    expect(shipmentView.effectiveDeliveryCostMinor).toBe('12500');
  });

  it('2. Happy Path Single Downward Adjustment: Appending a negative deltaMinor decreases effective delivery cost without modifying original posted cost', async () => {
    const seed = await seedDispatchedShipment('10000'); // 100 BDT
    const idempotencyKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '-3000', // -30 BDT credit refund
        reason: 'Courier volume discount rebate credit',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.data.deltaMinor).toBe('-3000');

    // Verify shipment detail reflects reduced effective cost while original remains intact
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        origin,
      },
    });
    expect(getRes.statusCode).toBe(200);
    const shipmentView = JSON.parse(getRes.body).data;
    expect(shipmentView.deliveryCostMinor).toBe('10000');
    expect(shipmentView.effectiveDeliveryCostMinor).toBe('7000');
  });

  it('3. Sequential Adjustments (Correction of a Correction): Multiple signed deltas accumulate accurately and preserve original cost', async () => {
    const seed = await seedDispatchedShipment('10000'); // Base: 10000
    let currentEtag = seed.shipmentEtag;

    // First adjustment: +5000 (Effective: 15000)
    const adj1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': currentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { deltaMinor: '5000', reason: 'Heavy parcel surcharge' },
    });
    expect(adj1Res.statusCode).toBe(201);
    currentEtag = adj1Res.headers['etag'] as string;

    // Second adjustment (correction): -2000 (Effective: 13000)
    const adj2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': currentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '-2000',
        reason: 'Correcting overestimate in heavy parcel surcharge',
      },
    });
    expect(adj2Res.statusCode).toBe(201);
    currentEtag = adj2Res.headers['etag'] as string;

    // Third adjustment: +1000 (Effective: 14000)
    const adj3Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': currentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: { deltaMinor: '1000', reason: 'Toll plaza handling fee' },
    });
    expect(adj3Res.statusCode).toBe(201);

    // Verify shipment detail shows original 10000 and cumulative 14000
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        origin,
      },
    });
    expect(getRes.statusCode).toBe(200);
    const shipmentView = JSON.parse(getRes.body).data;
    expect(shipmentView.deliveryCostMinor).toBe('10000');
    expect(shipmentView.effectiveDeliveryCostMinor).toBe('14000');
  });

  it('4. Pre-Dispatch / Pre-Post Adjustment Rejection: Attempting adjustment when delivery_cost_posted_at is null returns 409 DELIVERY_COST_NOT_POSTED', async () => {
    const csrf = await fetchCsrfToken();
    const orderId = randomUUID();
    const nowIso = new Date().toISOString();

    const orderRecord: OrderRecord = {
      id: orderId,
      public_number: `ORD-${Date.now().toString().slice(-6)}`,
      customer_id: randomUUID(),
      guest_email: null,
      guest_phone: null,
      source_type: 'cart',
      order_status: 'placed',
      fulfillment_status: 'unfulfilled',
      payment_status: 'pending',
      currency: 'BDT',
      subtotal_minor: '10000',
      discount_minor: '0',
      delivery_charge_minor: '60',
      tax_minor: '0',
      payable_minor: '10060',
      paid_minor: '0',
      cancelled_minor: '0',
      total_refunded_minor: '0',
      delivery_address_id: randomUUID(),
      billing_address_id: null,
      notes: null,
      placed_at: nowIso,
      confirmed_at: nowIso,
      packed_at: null,
      shipped_at: null,
      delivered_at: null,
      cancelled_at: null,
      cancel_reason: null,
      revision: 1n,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const itemRecord: OrderItemRecord = {
      id: randomUUID(),
      order_id: orderId,
      variant_id: randomUUID(),
      sku_snapshot: 'SKU-001',
      name_snapshot: 'Item 1',
      quantity: 1,
      unit_price_minor: '10000',
      discount_minor: '0',
      tax_minor: '0',
      total_minor: '10000',
      dispatched_quantity: 0,
      delivered_quantity: 0,
      cancelled_quantity: 0,
      returned_quantity: 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    bookingService.seedMemoryOrder(orderRecord, [itemRecord]);
    eventService.seedMemoryBalance(itemRecord.variant_id, 10, 2, '150.000000');
    eventService.seedMemoryReservation({
      orderItemId: itemRecord.id,
      variantId: itemRecord.variant_id,
      quantity: 2,
    });

    // Book shipment in 'booked' state (NOT dispatched)
    const bookingRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/shipments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        courier: 'Pathao',
        merchantAccount: 'clothmart-primary',
        deliveryCostMinor: '8000',
        items: [{ orderItemId: itemRecord.id, quantity: 1 }],
      },
    });
    expect(bookingRes.statusCode).toBe(201);
    const shipment = JSON.parse(bookingRes.body).data;
    const shipmentEtag = bookingRes.headers['etag'] as string;

    // Attempt cost adjustment before dispatch
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${shipment.id}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '1000',
        reason: 'Premature adjustment attempt',
      },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('DELIVERY_COST_NOT_POSTED');
  });

  it('5. Negative Effective Cost Rejection: Attempting an adjustment where posted_cost + sum(deltas) < 0 returns 422 VALIDATION_FAILED (NEGATIVE_EFFECTIVE_COST)', async () => {
    const seed = await seedDispatchedShipment('5000'); // Base: 5000

    // Attempt delta of -6000 (which would make cumulative cost -1000 < 0)
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '-6000',
        reason: 'Excessive downward credit',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('NEGATIVE_EFFECTIVE_COST');
  });

  it('6. Zero Delta Rejection: Attempting an adjustment with deltaMinor: "0" returns 422 VALIDATION_FAILED (NON_ZERO_REQUIRED)', async () => {
    const seed = await seedDispatchedShipment('5000');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '0',
        reason: 'Zero change adjustment attempt',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('NON_ZERO_REQUIRED');
  });

  it('7. BigInt Range & Overflow Protection: Rejects values exceeding signed 64-bit integer range or causing cumulative sum overflow with 422 VALIDATION_FAILED', async () => {
    const seed = await seedDispatchedShipment('5000');

    // Case A: delta exceeds MAX_BIGINT_64 (2^63 - 1 = 9223372036854775807)
    const resA = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '9223372036854775808', // 2^63
        reason: 'Huge delta exceeding 64-bit signed int',
      },
    });
    expect(resA.statusCode).toBe(422);
    const errA = JSON.parse(resA.body).error ?? JSON.parse(resA.body);
    expect(errA.details[0].code).toBe('OVERFLOW');

    // Case B: delta exceeds MIN_BIGINT_64 (-2^63 = -9223372036854775808)
    const resB = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '-9223372036854775809',
        reason: 'Negative delta exceeding 64-bit signed int',
      },
    });
    expect(resB.statusCode).toBe(422);
    const errB = JSON.parse(resB.body).error ?? JSON.parse(resB.body);
    expect(errB.details[0].code).toBe('OVERFLOW');
  });

  it('8. Invalid / Malformed Delta String: Decimal strings, scientific notation, and non-numeric strings return 422 VALIDATION_FAILED', async () => {
    const seed = await seedDispatchedShipment('5000');

    const invalidDeltas = ['100.5', '1e4', 'fifty', '100BDT', ''];
    for (const badDelta of invalidDeltas) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
        headers: {
          'x-staff-id': staffFinanceManage.staffId,
          'if-match': seed.shipmentEtag,
          'idempotency-key': randomUUID(),
          'x-csrf-token': seed.csrf.token,
          cookie: seed.csrf.cookie,
          origin,
        },
        payload: {
          deltaMinor: badDelta,
          reason: 'Testing malformed delta string',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      const err = body.error ?? body;
      expect(err.code).toBe('VALIDATION_FAILED');
    }
  });

  it('9. Strict Payload Validation (Reject Unknown Fields): Payloads containing unexpected properties return 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
    const seed = await seedDispatchedShipment('5000');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '1500',
        reason: 'Legitimate reason',
        actorStaffId: randomUUID(), // Unknown field
        postedAt: new Date().toISOString(), // Client attempting to dictate postedAt
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('UNKNOWN_FIELD');
  });

  it('10. Idempotency Replay (ADR-007): Identical replay returns 200 OK with Idempotency-Replayed: true without duplicating cost', async () => {
    const seed = await seedDispatchedShipment('10000');
    const idempotencyKey = randomUUID();
    const payload = {
      deltaMinor: '3000',
      reason: 'Special holiday delivery surcharge',
    };

    // First request
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);
    const createdAdj = JSON.parse(res1.body).data;
    const initialEtag = res1.headers['etag'] as string;

    // Identical replay
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': initialEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload,
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const replayBody = JSON.parse(res2.body);
    expect(replayBody.data.id).toBe(createdAdj.id);
    expect(replayBody.data.operationKey).toBe(idempotencyKey);
    expect(replayBody.data.deltaMinor).toBe('3000');

    // Verify cumulative cost was NOT applied twice (should be 13000, not 16000)
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        origin,
      },
    });
    const shipment = JSON.parse(getRes.body).data;
    expect(shipment.effectiveDeliveryCostMinor).toBe('13000');
  });

  it('11. Idempotency Conflict (ADR-007): Reusing idempotency key with different delta, reason, or shipment returns 409 IDEMPOTENCY_CONFLICT', async () => {
    const seed = await seedDispatchedShipment('10000');
    const idempotencyKey = randomUUID();

    // First request
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '2000',
        reason: 'Original adjustment reason',
      },
    });
    expect(res1.statusCode).toBe(201);
    const updatedEtag = res1.headers['etag'] as string;

    // Reuse same key with different deltaMinor
    const resConflict = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': updatedEtag,
        'idempotency-key': idempotencyKey,
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '3500', // Modified!
        reason: 'Original adjustment reason',
      },
    });

    expect(resConflict.statusCode).toBe(409);
    const body = JSON.parse(resConflict.body);
    const err = body.error ?? body;
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('12. Concurrency Preconditions: Missing If-Match returns 428 PRECONDITION_REQUIRED; stale If-Match returns 412 EDIT_CONFLICT', async () => {
    const seed = await seedDispatchedShipment('10000');

    // Case A: Missing If-Match
    const resMissing = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '1000',
        reason: 'Precondition missing test',
      },
    });
    expect(resMissing.statusCode).toBe(428);
    const errMissing =
      JSON.parse(resMissing.body).error ?? JSON.parse(resMissing.body);
    expect(errMissing.code).toBe('PRECONDITION_REQUIRED');

    // Case B: Stale If-Match
    const resStale = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': 'W/"stale-etag-value"',
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '1000',
        reason: 'Stale ETag test',
      },
    });
    expect(resStale.statusCode).toBe(412);
    const errStale =
      JSON.parse(resStale.body).error ?? JSON.parse(resStale.body);
    expect(errStale.code).toBe('EDIT_CONFLICT');
  });

  it('13. RBAC & Permission Separation: Enforces finance.manage for creation and finance.view for querying history', async () => {
    const seed = await seedDispatchedShipment('10000');

    // 1. Staff with delivery.manage only (lacking finance.manage) attempting POST -> 403
    const resUnauthorizedPost = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffDeliveryManageOnly.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '1000',
        reason: 'Unauthorized write attempt',
      },
    });
    expect(resUnauthorizedPost.statusCode).toBe(403);
    const errPost =
      JSON.parse(resUnauthorizedPost.body).error ??
      JSON.parse(resUnauthorizedPost.body);
    expect(errPost.code).toBe('PERMISSION_DENIED');

    // 2. Staff with finance.manage posts successfully
    const resAuthorizedPost = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceManage.staffId,
        'if-match': seed.shipmentEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': seed.csrf.token,
        cookie: seed.csrf.cookie,
        origin,
      },
      payload: {
        deltaMinor: '1000',
        reason: 'Authorized write by finance manager',
      },
    });
    expect(resAuthorizedPost.statusCode).toBe(201);

    // 3. Staff without finance.view attempting GET -> 403
    const resUnauthorizedGet = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffUnauthorized.staffId,
        origin,
      },
    });
    expect(resUnauthorizedGet.statusCode).toBe(403);
    const errGet =
      JSON.parse(resUnauthorizedGet.body).error ??
      JSON.parse(resUnauthorizedGet.body);
    expect(errGet.code).toBe('PERMISSION_DENIED');

    // 4. Staff with finance.view successfully queries GET -> 200
    const resAuthorizedGet = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
      headers: {
        'x-staff-id': staffFinanceViewOnly.staffId,
        origin,
      },
    });
    expect(resAuthorizedGet.statusCode).toBe(200);
    const page = JSON.parse(resAuthorizedGet.body);
    expect(page.data).toBeDefined();
    expect(page.data.length).toBe(1);
    expect(page.data[0].deltaMinor).toBe('1000');
  });

  it('14. Keyset Cursor Pagination & Chronological Ordering: GET /admin/shipments/:shipmentId/cost-adjustments returns chronologically ordered paginated items', async () => {
    const seed = await seedDispatchedShipment('10000');
    let currentEtag = seed.shipmentEtag;

    // Seed 5 adjustments sequentially
    const createdIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments`,
        headers: {
          'x-staff-id': staffFinanceManage.staffId,
          'if-match': currentEtag,
          'idempotency-key': randomUUID(),
          'x-csrf-token': seed.csrf.token,
          cookie: seed.csrf.cookie,
          origin,
        },
        payload: {
          deltaMinor: `${i * 100}`,
          reason: `Sequential adjustment ${i}`,
        },
      });
      expect(res.statusCode).toBe(201);
      const data = JSON.parse(res.body).data;
      createdIds.push(data.id);
      currentEtag = res.headers['etag'] as string;
    }

    // Page 1: limit 2
    const page1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments?limit=2&sortOrder=asc`,
      headers: {
        'x-staff-id': staffFinanceViewOnly.staffId,
        origin,
      },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = JSON.parse(page1Res.body);
    expect(page1.data.length).toBe(2);
    expect(page1.data[0].id).toBe(createdIds[0]);
    expect(page1.data[1].id).toBe(createdIds[1]);
    expect(page1.meta.pagination.hasMore).toBe(true);
    expect(page1.meta.pagination.nextCursor).toBeDefined();

    // Page 2: using cursor from Page 1
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments?limit=2&sortOrder=asc&cursor=${encodeURIComponent(page1.meta.pagination.nextCursor)}`,
      headers: {
        'x-staff-id': staffFinanceViewOnly.staffId,
        origin,
      },
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = JSON.parse(page2Res.body);
    expect(page2.data.length).toBe(2);
    expect(page2.data[0].id).toBe(createdIds[2]);
    expect(page2.data[1].id).toBe(createdIds[3]);
    expect(page2.meta.pagination.hasMore).toBe(true);
    expect(page2.meta.pagination.nextCursor).toBeDefined();

    // Page 3: final item
    const page3Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/shipments/${seed.shipmentId}/cost-adjustments?limit=2&sortOrder=asc&cursor=${encodeURIComponent(page2.meta.pagination.nextCursor)}`,
      headers: {
        'x-staff-id': staffFinanceViewOnly.staffId,
        origin,
      },
    });
    expect(page3Res.statusCode).toBe(200);
    const page3 = JSON.parse(page3Res.body);
    expect(page3.data.length).toBe(1);
    expect(page3.data[0].id).toBe(createdIds[4]);
    expect(page3.meta.pagination.hasMore).toBe(false);
    expect(page3.meta.pagination.nextCursor).toBeNull();
  });
});
