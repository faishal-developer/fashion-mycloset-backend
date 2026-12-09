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

describe('RET-002: Cumulative Physical Receipts and Missing-Parcel Waivers Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let returnsService: ReturnsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // Has inventory.manage & inventory.view, orders.view
  const staffInventoryManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000301',
    userId: '00000000-0000-4000-8000-000000000311',
    roleCode: 'inventory_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'inventory.manage',
      'inventory.view',
      'orders.view',
      'finance.view',
    ]),
    hasPermission: (code: string) =>
      [
        'inventory.manage',
        'inventory.view',
        'orders.view',
        'finance.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'inventory.manage',
          'inventory.view',
          'orders.view',
          'finance.view',
        ].includes(c),
      ),
  };

  // Has orders.manage & orders.view, but NOT inventory.manage
  const staffOrdersManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000302',
    userId: '00000000-0000-4000-8000-000000000312',
    roleCode: 'support_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'orders.manage',
      'orders.view',
      'delivery.view',
      'finance.view',
    ]),
    hasPermission: (code: string) =>
      [
        'orders.manage',
        'orders.view',
        'delivery.view',
        'finance.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'orders.manage',
          'orders.view',
          'delivery.view',
          'finance.view',
        ].includes(c),
      ),
  };

  // Has both inventory.manage and orders.manage
  const staffFullManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000303',
    userId: '00000000-0000-4000-8000-000000000313',
    roleCode: 'ops_director',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'inventory.manage',
      'inventory.view',
      'orders.manage',
      'orders.view',
      'delivery.view',
      'finance.view',
    ]),
    hasPermission: (code: string) =>
      [
        'inventory.manage',
        'inventory.view',
        'orders.manage',
        'orders.view',
        'delivery.view',
        'finance.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'inventory.manage',
          'inventory.view',
          'orders.manage',
          'orders.view',
          'delivery.view',
          'finance.view',
        ].includes(c),
      ),
  };

  // View only staff
  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000304',
    userId: '00000000-0000-4000-8000-000000000314',
    roleCode: 'viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.view', 'inventory.view']),
    hasPermission: (code: string) =>
      ['orders.view', 'inventory.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.view', 'inventory.view'].includes(c)),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffInventoryManage.staffId) return staffInventoryManage;
      if (staffId === staffOrdersManage.staffId) return staffOrdersManage;
      if (staffId === staffFullManage.staffId) return staffFullManage;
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

  interface SeedReturnFixture {
    orderId: string;
    variantId: string;
    orderItemId: string;
    shipmentId: string;
    shipmentItemId: string;
    returnId: string;
    returnItemId: string;
    returnRecord: ReturnRecord;
    returnItemRecord: ReturnItemRecord;
  }

  function seedDeliveredReturnFixture(
    status: ReturnRecord['status'] = 'in_transit',
    options?: {
      requestedQty?: number;
      receivedQty?: number;
      waivedQty?: number;
      frozenUnitCost?: string;
    },
  ): SeedReturnFixture {
    const orderId = randomUUID();
    const variantId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const returnId = randomUUID();
    const returnItemId = randomUUID();

    const requestedQty = options?.requestedQty ?? 5;
    const receivedQty = options?.receivedQty ?? 0;
    const waivedQty = options?.waivedQty ?? 0;
    const frozenCost = options?.frozenUnitCost ?? '150.000000';

    const now = new Date();

    // 1. Seed Order
    const orderRecord: OrderRecord = {
      id: orderId,
      order_number: 'ORD-RET2-001',
      customer_id: randomUUID(),
      guest_email: null,
      order_status: 'completed',
      fulfillment_status: 'delivered',
      currency: 'BDT',
      subtotal_minor: '100000',
      discount_minor: '0',
      shipping_fee_minor: '5000',
      tax_minor: '0',
      total_minor: '105000',
      revision: 1n,
      created_at: now,
      updated_at: now,
    };

    const orderItem: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: variantId,
      product_id: randomUUID(),
      quantity: 10,
      price_minor: '10000',
      line_subtotal_minor: '100000',
      discount_minor: '0',
      tax_minor: '0',
      total_minor: '100000',
      created_at: now,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem]);

    // 2. Seed Delivered Shipment
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      tracking_number: 'TRK-RET2-001',
      status: 'delivered',
      delivery_cost_minor: '5000',
      delivery_cost_posted_at: now,
      created_at: now,
      updated_at: now,
    };

    const shipmentItem: ShipmentItemRecord = {
      id: shipmentItemId,
      shipment_id: shipmentId,
      order_item_id: orderItemId,
      quantity: 10,
      unit_cost: frozenCost,
      merchandise_minor: '100000',
      discount_minor: '0',
      tax_minor: '0',
      delivery_revenue_minor: '5000',
      created_at: now,
      variant_id: variantId,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItem]);

    // 3. Seed Return
    const returnRecord: ReturnRecord = {
      id: returnId,
      order_id: orderId,
      requested_by_customer_id: orderRecord.customer_id,
      handled_by_staff_id: staffOrdersManage.staffId,
      replacement_order_id: null,
      kind: 'return',
      status,
      reason: 'Customer requested return of items',
      received_at:
        status === 'received' ? new Date(now.getTime() - 3600000) : null,
      updated_at: now,
      created_at: now,
    };

    const returnItemRecord: ReturnItemRecord = {
      id: returnItemId,
      return_id: returnId,
      order_item_id: orderItemId,
      shipment_item_id: shipmentItemId,
      requested_quantity: requestedQty,
      received_quantity: receivedQty,
      sellable_quantity: 0,
      damaged_quantity: 0,
      waived_quantity: waivedQty,
      disposition: receivedQty > 0 ? 'quarantine' : 'pending',
      inspected_at: null,
      created_at: now,
    };

    returnsService.seedMemoryReturn(returnRecord, [returnItemRecord]);
    returnsService.seedMemoryBalance(variantId, 20, 0, 0, frozenCost);

    return {
      orderId,
      variantId,
      orderItemId,
      shipmentId,
      shipmentItemId,
      returnId,
      returnItemId,
      returnRecord,
      returnItemRecord,
    };
  }

  // =========================================================================
  // SCENARIO 01: First physical receipt transitions in_transit to received & sets received_at
  // =========================================================================
  it('Scenario 01: successfully records first physical receipt on in_transit return, transitioning to received and setting received_at', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);
    const receiptTime = new Date().toISOString();

    const idempotencyKey = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            receivedQuantity: 2,
          },
        ],
        occurredAt: receiptTime,
        reason: 'Courier parcel batch 1 delivered to hub',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.status).toBe('received');
    expect(body.data.receivedAt).toBe(receiptTime);
    expect(body.data.items[0].receivedQuantity).toBe(2);
    expect(res.headers['etag']).toBeDefined();

    // Verify stock movements
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(1);
    expect(movements[0].kind).toBe('return_receive');
    expect(movements[0].quarantine_delta).toBe(2);
    expect(movements[0].unit_cost).toBe('150.000000');
    expect(movements[0].return_item_id).toBe(fixture.returnItemId);

    // Verify inventory balances
    const balance = returnsService.getMemoryBalance(fixture.variantId);
    expect(balance?.quarantine_quantity).toBe(2);
  });

  // =========================================================================
  // SCENARIO 02: Subsequent cumulative receipt in received state does NOT overwrite received_at
  // =========================================================================
  it('Scenario 02: successfully records subsequent cumulative receipt in received state without overwriting initial received_at', async () => {
    const fixture = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 2,
    });
    const initialReceivedAt =
      fixture.returnRecord.received_at instanceof Date
        ? fixture.returnRecord.received_at.toISOString()
        : new Date(fixture.returnRecord.received_at!).toISOString();

    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);
    const secondBatchTime = new Date().toISOString();

    const idempotencyKey = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            receivedQuantity: 4,
          },
        ],
        occurredAt: secondBatchTime,
        reason: 'Second parcel delivered to hub',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.status).toBe('received');
    // receivedAt must NOT be overwritten!
    expect(body.data.receivedAt).toBe(initialReceivedAt);
    expect(body.data.items[0].receivedQuantity).toBe(4);

    // Verify stock movements: delta is 4 - 2 = 2
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(1);
    expect(movements[0].quarantine_delta).toBe(2);

    // Verify balance
    const balance = returnsService.getMemoryBalance(fixture.variantId);
    expect(balance?.quarantine_quantity).toBe(2);
  });

  // =========================================================================
  // SCENARIO 03: Receipt with new idempotency key but unchanged cumulative totals is a valid no-op
  // =========================================================================
  it('Scenario 03: treats receipt with new idempotency key but unchanged cumulative totals as valid no-op with zero stock effect', async () => {
    const fixture = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 4,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    const idempotencyKey = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            receivedQuantity: 4,
          },
        ],
        occurredAt: new Date().toISOString(),
        reason: 'Unchanged cumulative total recount',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.items[0].receivedQuantity).toBe(4);

    // Zero stock movements created
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(0);

    // Balance unchanged
    const balance = returnsService.getMemoryBalance(fixture.variantId);
    expect(balance?.quarantine_quantity).toBe(0);
  });

  // =========================================================================
  // SCENARIO 04: Exact idempotency replay returns 200 OK with Idempotency-Replayed header
  // =========================================================================
  it('Scenario 04: replays identical receipt request under same idempotency key with 200 OK and Idempotency-Replayed header', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);
    const idempotencyKey = randomUUID();
    const payload = {
      items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 3 }],
      occurredAt: new Date().toISOString(),
      reason: 'Parcel intake',
    };

    // First call
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.headers['idempotency-replayed']).toBeUndefined();

    // Replay with exact same key and payload
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload,
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    expect(JSON.parse(res2.payload).data.id).toBe(fixture.returnId);

    // Stock movements recorded only once
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(1);
    expect(movements[0].quarantine_delta).toBe(3);
  });

  // =========================================================================
  // SCENARIO 05: Reject receipt with same idempotency key but altered payload (409 IDEMPOTENCY_CONFLICT)
  // =========================================================================
  it('Scenario 05: rejects receipt with same idempotency key but altered payload with 409 IDEMPOTENCY_CONFLICT', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);
    const idempotencyKey = randomUUID();

    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 2 }],
        occurredAt: new Date().toISOString(),
        reason: 'Original receipt payload',
      },
    });

    // Conflict call: same key, different quantity
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': idempotencyKey,
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 4 }],
        occurredAt: new Date().toISOString(),
        reason: 'Altered receipt payload',
      },
    });

    expect(conflictRes.statusCode).toBe(409);
    const err = JSON.parse(conflictRes.payload);
    expect(err.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // =========================================================================
  // SCENARIO 06: Reject receipt with decreasing cumulative received counter (422 VALIDATION_FAILED)
  // =========================================================================
  it('Scenario 06: rejects receipt with decreasing cumulative received counter with 422 VALIDATION_FAILED (DECREASING_COUNTER)', async () => {
    const fixture = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 3,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 2 }], // Decreasing: 3 -> 2
        occurredAt: new Date().toISOString(),
        reason: 'Attempting negative adjustment via receipt',
      },
    });

    expect(res.statusCode).toBe(422);
    const err = JSON.parse(res.payload);
    expect(err.error.code).toBe('VALIDATION_FAILED');
    expect(err.error.details[0].code).toBe('DECREASING_COUNTER');
  });

  // =========================================================================
  // SCENARIO 07: Reject receipt exceeding requested quantity minus waived (422 VALIDATION_FAILED)
  // =========================================================================
  it('Scenario 07: rejects receipt where received quantity exceeds requested minus waived with 422 VALIDATION_FAILED (EXCEEDS_REQUESTED_QUANTITY)', async () => {
    // Requested = 5, waived = 2 -> Max allowable received = 3
    const fixture = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 1,
      waivedQty: 2,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 4 }], // 4 > 5 - 2 = 3
        occurredAt: new Date().toISOString(),
        reason: 'Exceeding remaining requested quota',
      },
    });

    expect(res.statusCode).toBe(422);
    const err = JSON.parse(res.payload);
    expect(err.error.code).toBe('VALIDATION_FAILED');
    expect(err.error.details[0].code).toBe('EXCEEDS_REQUESTED_QUANTITY');
  });

  // =========================================================================
  // SCENARIO 08: Reject receipt attempted on return in illegal states (409 INVALID_TRANSITION)
  // =========================================================================
  it('Scenario 08: rejects receipt attempted on return in illegal states (requested, approved, closed, rejected) with 409 INVALID_TRANSITION', async () => {
    const { token, cookie } = await fetchCsrfToken();

    for (const illegalStatus of [
      'requested',
      'approved',
      'closed',
      'rejected',
    ] as const) {
      const fixture = seedDeliveredReturnFixture(illegalStatus, {
        requestedQty: 5,
      });
      const currentETag = returnsService.computeReturnETag(
        fixture.returnRecord,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
        headers: {
          origin,
          cookie,
          'x-csrf-token': token,
          'x-staff-id': staffInventoryManage.staffId,
          'if-match': currentETag,
          'idempotency-key': randomUUID(),
          'content-type': 'application/json',
        },
        payload: {
          items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 2 }],
          occurredAt: new Date().toISOString(),
          reason: `Receipt on illegal state ${illegalStatus}`,
        },
      });

      expect(res.statusCode).toBe(409);
      const err = JSON.parse(res.payload);
      expect(err.error.code).toBe('INVALID_TRANSITION');
    }
  });

  // =========================================================================
  // SCENARIO 09: Reject receipt with duplicate returnItemId in request (422 DUPLICATE_ITEMS)
  // =========================================================================
  it('Scenario 09: rejects receipt with duplicate returnItemId in request payload with 422 VALIDATION_FAILED (DUPLICATE_ITEMS)', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [
          { returnItemId: fixture.returnItemId, receivedQuantity: 1 },
          { returnItemId: fixture.returnItemId, receivedQuantity: 2 },
        ],
        occurredAt: new Date().toISOString(),
        reason: 'Duplicate items in single request',
      },
    });

    expect(res.statusCode).toBe(422);
    const err = JSON.parse(res.payload);
    expect(err.error.code).toBe('VALIDATION_FAILED');
    expect(err.error.details[0].code).toBe('DUPLICATE_ITEMS');
  });

  // =========================================================================
  // SCENARIO 10: Reject receipt with future timestamp exceeding clock skew (422 FUTURE_TIMESTAMP)
  // =========================================================================
  it('Scenario 10: rejects receipt with future timestamp (> 5 min future skew) with 422 VALIDATION_FAILED (FUTURE_TIMESTAMP)', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);
    const futureTime = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // +10 minutes

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 1 }],
        occurredAt: futureTime,
        reason: 'Future timestamp test',
      },
    });

    expect(res.statusCode).toBe(422);
    const err = JSON.parse(res.payload);
    expect(err.error.code).toBe('VALIDATION_FAILED');
    expect(err.error.details[0].code).toBe('FUTURE_TIMESTAMP');
  });

  // =========================================================================
  // SCENARIO 11: Reject receipt and finalize-receipt with stale ETag (412 PRECONDITION_FAILED)
  // =========================================================================
  it('Scenario 11: rejects receipt and finalize-receipt with invalid or mismatched If-Match ETag with 412 PRECONDITION_FAILED', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const { token, cookie } = await fetchCsrfToken();

    // 1. Receipt with stale ETag
    const resReceipt = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': '"stale-etag-value"',
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 1 }],
        occurredAt: new Date().toISOString(),
        reason: 'Stale ETag test',
      },
    });

    expect(resReceipt.statusCode).toBe(412);
    expect(JSON.parse(resReceipt.payload).error.code).toBe('EDIT_CONFLICT');

    // 2. Finalize-receipt with stale ETag
    const fixtureReceived = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 2,
    });
    const resFinalize = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixtureReceived.returnId}/finalize-receipt`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': '"stale-etag-value"',
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [
          { returnItemId: fixtureReceived.returnItemId, waivedQuantity: 1 },
        ],
        reason: 'Stale ETag finalize test',
      },
    });

    expect(resFinalize.statusCode).toBe(412);
    expect(JSON.parse(resFinalize.payload).error.code).toBe('EDIT_CONFLICT');
  });

  // =========================================================================
  // SCENARIO 12: Successfully finalize receipt (waiver) in received state with zero stock effect
  // =========================================================================
  it('Scenario 12: successfully finalizes receipt (waiver) in received state with zero stock effect', async () => {
    const fixture = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 3,
      waivedQty: 0,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/finalize-receipt`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, waivedQuantity: 2 }],
        reason: 'Parcel lost in transit confirmed by courier manifest note',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.status).toBe('received');
    expect(body.data.items[0].receivedQuantity).toBe(3);
    expect(body.data.items[0].waivedQuantity).toBe(2);

    // ZERO stock movements created
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(0);

    // Balance remains untouched
    const balance = returnsService.getMemoryBalance(fixture.variantId);
    expect(balance?.quarantine_quantity).toBe(0);
  });

  // =========================================================================
  // SCENARIO 13: Reject finalize-receipt attempted in non-received states (409 INVALID_TRANSITION)
  // =========================================================================
  it('Scenario 13: rejects finalize-receipt attempted in non-received state (in_transit, requested, etc.) with 409 INVALID_TRANSITION', async () => {
    const { token, cookie } = await fetchCsrfToken();

    for (const nonReceivedStatus of [
      'requested',
      'approved',
      'in_transit',
      'closed',
      'rejected',
    ] as const) {
      const fixture = seedDeliveredReturnFixture(nonReceivedStatus, {
        requestedQty: 5,
      });
      const currentETag = returnsService.computeReturnETag(
        fixture.returnRecord,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/returns/${fixture.returnId}/finalize-receipt`,
        headers: {
          origin,
          cookie,
          'x-csrf-token': token,
          'x-staff-id': staffOrdersManage.staffId,
          'if-match': currentETag,
          'idempotency-key': randomUUID(),
          'content-type': 'application/json',
        },
        payload: {
          items: [{ returnItemId: fixture.returnItemId, waivedQuantity: 1 }],
          reason: `Waiver on non-received state ${nonReceivedStatus}`,
        },
      });

      expect(res.statusCode).toBe(409);
      const err = JSON.parse(res.payload);
      expect(err.error.code).toBe('INVALID_TRANSITION');
    }
  });

  // =========================================================================
  // SCENARIO 14: Reject finalize-receipt with decreasing counter or exceeding requested (422)
  // =========================================================================
  it('Scenario 14: rejects finalize-receipt with decreasing waiver counter or exceeding requested quantity with 422 VALIDATION_FAILED', async () => {
    const fixture = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 3,
      waivedQty: 1,
    });
    const { token, cookie } = await fetchCsrfToken();
    const currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    // 1. Decreasing waiver: 1 -> 0
    const decRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/finalize-receipt`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, waivedQuantity: 0 }],
        reason: 'Attempting decreasing waiver counter',
      },
    });

    expect(decRes.statusCode).toBe(422);
    expect(JSON.parse(decRes.payload).error.details[0].code).toBe(
      'DECREASING_COUNTER',
    );

    // 2. Exceeding requested: received (3) + waived (3) = 6 > requested (5)
    const excRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/finalize-receipt`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, waivedQuantity: 3 }],
        reason: 'Exceeding requested quantity with waiver',
      },
    });

    expect(excRes.statusCode).toBe(422);
    expect(JSON.parse(excRes.payload).error.details[0].code).toBe(
      'EXCEEDS_REQUESTED_QUANTITY',
    );
  });

  // =========================================================================
  // SCENARIO 15: Enforce strict RBAC permissions (inventory.manage vs orders.manage)
  // =========================================================================
  it('Scenario 15: enforces strict RBAC permissions (inventory.manage for receipts, orders.manage for finalize-receipt)', async () => {
    const fixtureInTransit = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const fixtureReceived = seedDeliveredReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 2,
    });
    const { token, cookie } = await fetchCsrfToken();

    // 1. Staff without inventory.manage (staffOrdersManage) calls receipts -> 403 FORBIDDEN
    const resReceiptForbidden = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixtureInTransit.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOrdersManage.staffId, // Lacks inventory.manage
        'if-match': returnsService.computeReturnETag(
          fixtureInTransit.returnRecord,
        ),
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [
          { returnItemId: fixtureInTransit.returnItemId, receivedQuantity: 1 },
        ],
        occurredAt: new Date().toISOString(),
        reason: 'RBAC receipt test',
      },
    });
    expect(resReceiptForbidden.statusCode).toBe(403);

    // 2. Staff without orders.manage (staffInventoryManage) calls finalize-receipt -> 403 FORBIDDEN
    const resFinalizeForbidden = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixtureReceived.returnId}/finalize-receipt`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId, // Lacks orders.manage
        'if-match': returnsService.computeReturnETag(
          fixtureReceived.returnRecord,
        ),
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [
          { returnItemId: fixtureReceived.returnItemId, waivedQuantity: 1 },
        ],
        reason: 'RBAC finalize test',
      },
    });
    expect(resFinalizeForbidden.statusCode).toBe(403);
  });

  // =========================================================================
  // SCENARIO 16: Partial multi-item isolation (unlisted items remain untouched)
  // =========================================================================
  it('Scenario 16: leaves unlisted items untouched during partial receipt and partial waiver', async () => {
    const fixture = seedDeliveredReturnFixture('in_transit', {
      requestedQty: 5,
    });
    const itemBId = randomUUID();
    const itemBRecord: ReturnItemRecord = {
      id: itemBId,
      return_id: fixture.returnId,
      order_item_id: fixture.orderItemId,
      shipment_item_id: fixture.shipmentItemId,
      requested_quantity: 4,
      received_quantity: 0,
      sellable_quantity: 0,
      damaged_quantity: 0,
      waived_quantity: 0,
      disposition: 'pending',
      inspected_at: null,
      created_at: new Date(),
    };
    returnsService.seedMemoryReturn(fixture.returnRecord, [
      fixture.returnItemRecord,
      itemBRecord,
    ]);

    const { token, cookie } = await fetchCsrfToken();
    let currentETag = returnsService.computeReturnETag(fixture.returnRecord);

    // 1. Partial receipt on Item A only (2 units)
    const receiptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/receipts`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: fixture.returnItemId, receivedQuantity: 2 }],
        occurredAt: new Date().toISOString(),
        reason: 'Receiving Item A only',
      },
    });

    expect(receiptRes.statusCode).toBe(200);
    const receiptBody = JSON.parse(receiptRes.payload);
    const itemAAfterReceipt = receiptBody.data.items.find(
      (i: any) => i.id === fixture.returnItemId,
    );
    const itemBAfterReceipt = receiptBody.data.items.find(
      (i: any) => i.id === itemBId,
    );

    expect(itemAAfterReceipt.receivedQuantity).toBe(2);
    expect(itemBAfterReceipt.receivedQuantity).toBe(0); // Unlisted Item B untouched!

    currentETag = receiptRes.headers['etag'] as string;

    // 2. Partial waiver on Item B only (1 unit)
    const finalizeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/finalize-receipt`,
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': currentETag,
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: {
        items: [{ returnItemId: itemBId, waivedQuantity: 1 }],
        reason: 'Waiving partial Item B',
      },
    });

    expect(finalizeRes.statusCode).toBe(200);
    const finalizeBody = JSON.parse(finalizeRes.payload);
    const itemAAfterWaiver = finalizeBody.data.items.find(
      (i: any) => i.id === fixture.returnItemId,
    );
    const itemBAfterWaiver = finalizeBody.data.items.find(
      (i: any) => i.id === itemBId,
    );

    expect(itemAAfterWaiver.waivedQuantity).toBe(0); // Unlisted Item A untouched!
    expect(itemBAfterWaiver.waivedQuantity).toBe(1);
  });
});
