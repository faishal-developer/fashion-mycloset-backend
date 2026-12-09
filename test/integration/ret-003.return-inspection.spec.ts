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

describe('RET-003: Cumulative Return Inspection and Source-Cost Valuation Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let returnsService: ReturnsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // Has inventory.manage & inventory.view, orders.view, finance.view
  const staffInventoryManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000401',
    userId: '00000000-0000-4000-8000-000000000411',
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
    staffId: '00000000-0000-4000-8000-000000000402',
    userId: '00000000-0000-4000-8000-000000000412',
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

  // View only staff
  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000403',
    userId: '00000000-0000-4000-8000-000000000413',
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

  function seedReceivedReturnFixture(
    status: ReturnRecord['status'] = 'received',
    options?: {
      requestedQty?: number;
      receivedQty?: number;
      waivedQty?: number;
      sellableQty?: number;
      damagedQty?: number;
      frozenUnitCost?: string;
      initialSellableOnHand?: number;
      initialWac?: string;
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
    const receivedQty = options?.receivedQty ?? 5;
    const waivedQty = options?.waivedQty ?? 0;
    const sellableQty = options?.sellableQty ?? 0;
    const damagedQty = options?.damagedQty ?? 0;
    const frozenCost = options?.frozenUnitCost ?? '150.000000';
    const initSellableOnHand = options?.initialSellableOnHand ?? 10;
    const initWac = options?.initialWac ?? '100.000000';

    const now = new Date();

    // 1. Seed Order
    const orderRecord: OrderRecord = {
      id: orderId,
      order_number: 'ORD-RET3-001',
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

    // 2. Seed Delivered Shipment with frozen unit_cost
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      tracking_number: 'TRK-RET3-001',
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
      handled_by_staff_id: staffInventoryManage.staffId,
      replacement_order_id: null,
      kind: 'return',
      status,
      reason: 'Customer requested return of items',
      received_at:
        status === 'received' ? new Date(now.getTime() - 3600000) : null,
      updated_at: now,
      created_at: now,
    };

    let disposition: ReturnItemRecord['disposition'] = 'pending';
    if (sellableQty > 0 && damagedQty > 0) {
      disposition = 'mixed';
    } else if (sellableQty > 0) {
      disposition = 'sellable';
    } else if (damagedQty > 0) {
      disposition = 'damaged';
    } else if (receivedQty > 0) {
      disposition = 'quarantine';
    }

    const returnItemRecord: ReturnItemRecord = {
      id: returnItemId,
      return_id: returnId,
      order_item_id: orderItemId,
      shipment_item_id: shipmentItemId,
      requested_quantity: requestedQty,
      received_quantity: receivedQty,
      sellable_quantity: sellableQty,
      damaged_quantity: damagedQty,
      waived_quantity: waivedQty,
      disposition,
      inspected_at: sellableQty > 0 || damagedQty > 0 ? now : null,
      created_at: now,
    };

    returnsService.seedMemoryReturn(returnRecord, [returnItemRecord]);

    // Initial balance: quarantine_quantity holds received units not yet inspected
    const quarantineQty = Math.max(0, receivedQty - (sellableQty + damagedQty));
    returnsService.seedMemoryBalance(
      variantId,
      initSellableOnHand,
      quarantineQty,
      damagedQty,
      initWac,
    );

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
  // Scenario 01: Partial Inspection in received state
  // =========================================================================
  it('Scenario 01: partial inspection in received state updates counters, decrements quarantine, recomputes WAC, and remains in received state', async () => {
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 5,
      sellableQty: 0,
      damagedQty: 0,
      frozenUnitCost: '150.000000',
      initialSellableOnHand: 10,
      initialWac: '100.000000',
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    // Inspect: 2 sellable, 1 damaged (total 3 inspected, leaving 2 in quarantine)
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 2,
            damagedQuantity: 1,
          },
        ],
        reason:
          'Partial inspection of return parcel: 2 pristine, 1 torn fabric',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // Status remains received because 3/5 inspected
    expect(body.data.status).toBe('received');
    expect(res.headers.etag).toBeDefined();
    expect(res.headers.etag).not.toBe(initialETag);

    const item = body.data.items[0];
    expect(item.sellableQuantity).toBe(2);
    expect(item.damagedQuantity).toBe(1);
    expect(item.disposition).toBe('mixed');
    expect(item.inspectedAt).not.toBeNull();

    // Verify Inventory Balance & Moving WAC
    // oldSellable = 10, oldWac = 100.000000
    // newSellableUnits = 2, unitCost = 150.000000
    // Total value = 10 * 100 + 2 * 150 = 1300
    // New WAC = 1300 / 12 = 108.333333
    const balance = returnsService.getMemoryBalance(fixture.variantId);
    expect(balance).toBeDefined();
    expect(balance!.sellable_on_hand).toBe(12);
    expect(balance!.damaged_quantity).toBe(1);
    expect(balance!.quarantine_quantity).toBe(2); // 5 - 3 = 2
    expect(balance!.weighted_average_cost).toBe('108.333333');

    // Verify Stock Movement
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(1);
    const m = movements[0];
    expect(m.kind).toBe('inspection');
    expect(m.sellable_delta).toBe(2);
    expect(m.damaged_delta).toBe(1);
    expect(m.quarantine_delta).toBe(-3);
    expect(m.sellable_delta + m.damaged_delta + m.quarantine_delta).toBe(0); // Conservation
    expect(m.unit_cost).toBe('150.000000');
  });

  // =========================================================================
  // Scenario 02: Cumulative Full Inspection transitions to inspected
  // =========================================================================
  it('Scenario 02: cumulative second inspection inspects all remaining units, transitioning return status to inspected', async () => {
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 5,
      sellableQty: 2,
      damagedQty: 1,
      frozenUnitCost: '150.000000',
      initialSellableOnHand: 12,
      initialWac: '108.333333',
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    // Remaining 2 units inspected: 2 more sellable -> cumulative 4 sellable, 1 damaged (total 5/5)
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 4,
            damagedQuantity: 1,
          },
        ],
        reason: 'Finalized inspection of remaining 2 units',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // Full inspection completed: status transitions to 'inspected'
    expect(body.data.status).toBe('inspected');

    const item = body.data.items[0];
    expect(item.sellableQuantity).toBe(4);
    expect(item.damagedQuantity).toBe(1);
    expect(item.disposition).toBe('mixed');

    // Balance verification
    const balance = returnsService.getMemoryBalance(fixture.variantId);
    expect(balance!.quarantine_quantity).toBe(0);
    expect(balance!.sellable_on_hand).toBe(14);
    expect(balance!.damaged_quantity).toBe(1);
  });

  // =========================================================================
  // Scenario 03: Full Inspection with Prior Waivers transitions to inspected
  // =========================================================================
  it('Scenario 03: full inspection transitions to inspected when missing units were previously waived (received + waived == requested)', async () => {
    // 5 requested: 3 received, 2 waived
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 3,
      waivedQty: 2,
      sellableQty: 0,
      damagedQty: 0,
      frozenUnitCost: '200.000000',
      initialSellableOnHand: 5,
      initialWac: '200.000000',
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    // Inspect all 3 received units as sellable
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 3,
            damagedQuantity: 0,
          },
        ],
        reason: 'Inspect all 3 received units (2 units were waived)',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // (3 received + 2 waived == 5 requested) AND (3 sellable + 0 damaged == 3 received)
    // Both conditions met -> transitions to inspected!
    expect(body.data.status).toBe('inspected');
    expect(body.data.items[0].disposition).toBe('sellable');
    expect(body.data.items[0].sellableQuantity).toBe(3);
    expect(body.data.items[0].waivedQuantity).toBe(2);
  });

  // =========================================================================
  // Scenario 04: Inspection with unreceived units cannot transition to inspected
  // =========================================================================
  it('Scenario 04: status remains received if all received units are inspected but unreceived units remain without waivers', async () => {
    // 5 requested: 3 received, 0 waived (2 units still in transit or missing)
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 3,
      waivedQty: 0,
      sellableQty: 0,
      damagedQty: 0,
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    // Inspect all 3 received units
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 3,
            damagedQuantity: 0,
          },
        ],
        reason: 'Inspected parcel 1 of 2 (3 items)',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // Even though 3/3 received units are inspected, 2 units are still unreceived and unwaived!
    expect(body.data.status).toBe('received');
  });

  // =========================================================================
  // Scenario 05: Valid no-op under new key
  // =========================================================================
  it('Scenario 05: zero delta under fresh idempotency key produces valid no-op with same ETag and no new movements', async () => {
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 5,
      sellableQty: 2,
      damagedQty: 1,
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    // Resubmit identical sellable and damaged quantities under a fresh key
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 2,
            damagedQuantity: 1,
          },
        ],
        reason: 'Repeat command with identical counts',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBe(initialETag);

    // Zero stock movements should have been added
    const movements = returnsService.getMemoryMovements(fixture.variantId);
    expect(movements).toHaveLength(0);
  });

  // =========================================================================
  // Scenario 06: ADR-007 Idempotency Replay
  // =========================================================================
  it('Scenario 06: identical idempotency key and payload returns cached response with Idempotency-Replayed: true', async () => {
    const fixture = seedReceivedReturnFixture('received');
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);
    const key = randomUUID();

    const payload = {
      items: [
        {
          returnItemId: fixture.returnItemId,
          sellableQuantity: 3,
          damagedQuantity: 0,
        },
      ],
      reason: 'Inspection batch 1',
    };

    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': key,
      },
      payload,
    });
    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.headers['idempotency-replayed']).toBeUndefined();

    // Replay call
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': key,
      },
      payload,
    });

    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.headers['idempotency-replayed']).toBe('true');
    expect(JSON.parse(replayRes.body)).toEqual(JSON.parse(firstRes.body));
  });

  // =========================================================================
  // Scenario 07: ADR-007 Idempotency Conflict
  // =========================================================================
  it('Scenario 07: reusing idempotency key with different payload is rejected with 409 IDEMPOTENCY_CONFLICT', async () => {
    const fixture = seedReceivedReturnFixture('received');
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);
    const key = randomUUID();

    // First request
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': key,
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 2,
            damagedQuantity: 0,
          },
        ],
        reason: 'Inspection 1',
      },
    });

    // Conflict request with same key but different quantities
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': key,
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 3,
            damagedQuantity: 0,
          },
        ],
        reason: 'Different payload',
      },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // =========================================================================
  // Scenario 08: Decreasing Sellable Quantity rejected
  // =========================================================================
  it('Scenario 08: decreasing sellable quantity counter is rejected with 422 DECREASING_COUNTER', async () => {
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 5,
      sellableQty: 3,
      damagedQty: 0,
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 2, // Decrease from 3 to 2
            damagedQuantity: 0,
          },
        ],
        reason: 'Attempted counter decrease',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('DECREASING_COUNTER');
  });

  // =========================================================================
  // Scenario 09: Decreasing Damaged Quantity rejected
  // =========================================================================
  it('Scenario 09: decreasing damaged quantity counter is rejected with 422 DECREASING_COUNTER', async () => {
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 5,
      sellableQty: 0,
      damagedQty: 2,
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 0,
            damagedQuantity: 1, // Decrease from 2 to 1
          },
        ],
        reason: 'Attempted damaged decrease',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('DECREASING_COUNTER');
  });

  // =========================================================================
  // Scenario 10: Inspected total exceeding received quantity rejected
  // =========================================================================
  it('Scenario 10: sellable + damaged exceeding received quantity is rejected with 422 EXCEEDS_RECEIVED_QUANTITY', async () => {
    const fixture = seedReceivedReturnFixture('received', {
      requestedQty: 5,
      receivedQty: 3, // only 3 received
      sellableQty: 0,
      damagedQty: 0,
    });

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 2,
            damagedQuantity: 2, // 2 + 2 = 4 > 3
          },
        ],
        reason: 'Attempted over-inspection',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('EXCEEDS_RECEIVED_QUANTITY');
  });

  // =========================================================================
  // Scenario 11: Attempting inspection in invalid statuses rejected
  // =========================================================================
  it.each([
    'requested',
    'approved',
    'in_transit',
    'closed',
    'rejected',
  ] as const)(
    'Scenario 11: attempting inspection on return in status %s is rejected with 409 INVALID_TRANSITION',
    async (status) => {
      const fixture = seedReceivedReturnFixture(status);
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const initialETag = returnsService.computeReturnETag(
        fixture.returnRecord,
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffInventoryManage.staffId,
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [
            {
              returnItemId: fixture.returnItemId,
              sellableQuantity: 1,
              damagedQuantity: 0,
            },
          ],
          reason: 'Inspection on invalid state',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('INVALID_TRANSITION');
    },
  );

  // =========================================================================
  // Scenario 12: Duplicate return items in payload rejected
  // =========================================================================
  it('Scenario 12: duplicate return items in inspection request are rejected with 422 DUPLICATE_ITEMS', async () => {
    const fixture = seedReceivedReturnFixture('received');
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
          {
            returnItemId: fixture.returnItemId, // duplicate
            sellableQuantity: 2,
            damagedQuantity: 0,
          },
        ],
        reason: 'Duplicate items in payload',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('DUPLICATE_ITEMS');
  });

  // =========================================================================
  // Scenario 13: Unknown return item ID rejected
  // =========================================================================
  it('Scenario 13: unknown returnItemId not belonging to return is rejected with 422 ITEM_NOT_FOUND', async () => {
    const fixture = seedReceivedReturnFixture('received');
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    const alienId = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: alienId,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
        reason: 'Alien item inspection',
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details[0].code).toBe('ITEM_NOT_FOUND');
  });

  // =========================================================================
  // Scenario 14: Concurrency Control (ETag)
  // =========================================================================
  it('Scenario 14: missing If-Match returns 428 PRECONDITION_REQUIRED, stale ETag returns 412 EDIT_CONFLICT', async () => {
    const fixture = seedReceivedReturnFixture('received');
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

    // 1. Missing If-Match
    const missingRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
        reason: 'Missing ETag',
      },
    });
    expect(missingRes.statusCode).toBe(428);
    expect(JSON.parse(missingRes.body).error.code).toBe(
      'PRECONDITION_REQUIRED',
    );

    // 2. Stale ETag
    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': '"00000000-0000-0000-0000-000000000000"',
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: fixture.returnItemId,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
        reason: 'Stale ETag',
      },
    });
    expect(staleRes.statusCode).toBe(412);
    expect(JSON.parse(staleRes.body).error.code).toBe('EDIT_CONFLICT');
  });

  // =========================================================================
  // Scenario 15: RBAC isolation (inventory.manage required)
  // =========================================================================
  it('Scenario 15: staff without inventory.manage is rejected with 403 FORBIDDEN, unauthenticated with 401 UNAUTHORIZED', async () => {
    const fixture = seedReceivedReturnFixture('received');
    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(fixture.returnRecord);

    const payload = {
      items: [
        {
          returnItemId: fixture.returnItemId,
          sellableQuantity: 1,
          damagedQuantity: 0,
        },
      ],
      reason: 'RBAC test',
    };

    // 1. Staff with orders.manage only (lacks inventory.manage)
    const ordersStaffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(ordersStaffRes.statusCode).toBe(403);
    expect(JSON.parse(ordersStaffRes.body).error.code).toBe(
      'PERMISSION_DENIED',
    );

    // 2. Viewer staff
    const viewerRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffViewOnly.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(viewerRes.statusCode).toBe(403);
    expect(JSON.parse(viewerRes.body).error.code).toBe('PERMISSION_DENIED');

    // 3. Unauthenticated request
    const unauthRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${fixture.returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload,
    });
    expect(unauthRes.statusCode).toBe(401);
  });

  // =========================================================================
  // Scenario 16: Multi-item Return with Disparate Dispositions
  // =========================================================================
  it('Scenario 16: multi-item return where item 1 is sellable and item 2 is damaged independently updates balances, computes WAC, and completes transition', async () => {
    const orderId = randomUUID();
    const variant1 = randomUUID();
    const variant2 = randomUUID();
    const orderItemId1 = randomUUID();
    const orderItemId2 = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId1 = randomUUID();
    const shipmentItemId2 = randomUUID();
    const returnId = randomUUID();
    const returnItemId1 = randomUUID();
    const returnItemId2 = randomUUID();

    const now = new Date();

    // 1. Seed Order with 2 items
    const orderRecord: OrderRecord = {
      id: orderId,
      order_number: 'ORD-RET3-MULTI',
      customer_id: randomUUID(),
      guest_email: null,
      order_status: 'completed',
      fulfillment_status: 'delivered',
      currency: 'BDT',
      subtotal_minor: '200000',
      discount_minor: '0',
      shipping_fee_minor: '5000',
      tax_minor: '0',
      total_minor: '205000',
      revision: 1n,
      created_at: now,
      updated_at: now,
    };

    const orderItem1: OrderItemRecord = {
      id: orderItemId1,
      order_id: orderId,
      variant_id: variant1,
      product_id: randomUUID(),
      quantity: 5,
      price_minor: '20000',
      line_subtotal_minor: '100000',
      discount_minor: '0',
      tax_minor: '0',
      total_minor: '100000',
      created_at: now,
    };

    const orderItem2: OrderItemRecord = {
      id: orderItemId2,
      order_id: orderId,
      variant_id: variant2,
      product_id: randomUUID(),
      quantity: 5,
      price_minor: '20000',
      line_subtotal_minor: '100000',
      discount_minor: '0',
      tax_minor: '0',
      total_minor: '100000',
      created_at: now,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItem1, orderItem2]);

    // 2. Seed Delivered Shipment
    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier_id: randomUUID(),
      shipping_account_id: randomUUID(),
      tracking_number: 'TRK-RET3-MULTI',
      status: 'delivered',
      delivery_cost_minor: '5000',
      delivery_cost_posted_at: now,
      created_at: now,
      updated_at: now,
    };

    const shipmentItem1: ShipmentItemRecord = {
      id: shipmentItemId1,
      shipment_id: shipmentId,
      order_item_id: orderItemId1,
      quantity: 5,
      unit_cost: '300.000000',
      merchandise_minor: '100000',
      discount_minor: '0',
      tax_minor: '0',
      delivery_revenue_minor: '2500',
      created_at: now,
      variant_id: variant1,
    };

    const shipmentItem2: ShipmentItemRecord = {
      id: shipmentItemId2,
      shipment_id: shipmentId,
      order_item_id: orderItemId2,
      quantity: 5,
      unit_cost: '400.000000',
      merchandise_minor: '100000',
      discount_minor: '0',
      tax_minor: '0',
      delivery_revenue_minor: '2500',
      created_at: now,
      variant_id: variant2,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [
      shipmentItem1,
      shipmentItem2,
    ]);

    // 3. Seed Return with 2 items in received state
    const returnRecord: ReturnRecord = {
      id: returnId,
      order_id: orderId,
      requested_by_customer_id: orderRecord.customer_id,
      handled_by_staff_id: staffInventoryManage.staffId,
      replacement_order_id: null,
      kind: 'return',
      status: 'received',
      reason: 'Multi-item customer return',
      received_at: new Date(now.getTime() - 3600000),
      updated_at: now,
      created_at: now,
    };

    const returnItem1: ReturnItemRecord = {
      id: returnItemId1,
      return_id: returnId,
      order_item_id: orderItemId1,
      shipment_item_id: shipmentItemId1,
      requested_quantity: 3,
      received_quantity: 3,
      sellable_quantity: 0,
      damaged_quantity: 0,
      waived_quantity: 0,
      disposition: 'quarantine',
      inspected_at: null,
      created_at: now,
    };

    const returnItem2: ReturnItemRecord = {
      id: returnItemId2,
      return_id: returnId,
      order_item_id: orderItemId2,
      shipment_item_id: shipmentItemId2,
      requested_quantity: 2,
      received_quantity: 2,
      sellable_quantity: 0,
      damaged_quantity: 0,
      waived_quantity: 0,
      disposition: 'quarantine',
      inspected_at: null,
      created_at: now,
    };

    returnsService.seedMemoryReturn(returnRecord, [returnItem1, returnItem2]);

    // Initial Balances
    // Variant 1: 10 sellable @ 200, 3 quarantine
    returnsService.seedMemoryBalance(variant1, 10, 3, 0, '200.000000');
    // Variant 2: 5 sellable @ 400, 2 quarantine
    returnsService.seedMemoryBalance(variant2, 5, 2, 0, '400.000000');

    const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();
    const initialETag = returnsService.computeReturnETag(returnRecord);

    // Inspect: Item 1 -> 3 sellable, 0 damaged; Item 2 -> 0 sellable, 2 damaged
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/inspection`,
      headers: {
        origin,
        cookie: sessionCookie,
        'x-csrf-token': csrfToken,
        'x-staff-id': staffInventoryManage.staffId,
        'if-match': initialETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        items: [
          {
            returnItemId: returnItemId1,
            sellableQuantity: 3,
            damagedQuantity: 0,
          },
          {
            returnItemId: returnItemId2,
            sellableQuantity: 0,
            damagedQuantity: 2,
          },
        ],
        reason: 'Full inspection: Item 1 intact, Item 2 damaged beyond repair',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // Both items fully inspected -> return status transitions to inspected
    expect(body.data.status).toBe('inspected');

    const viewItem1 = body.data.items.find((i: any) => i.id === returnItemId1);
    expect(viewItem1.disposition).toBe('sellable');
    expect(viewItem1.sellableQuantity).toBe(3);
    expect(viewItem1.damagedQuantity).toBe(0);

    const viewItem2 = body.data.items.find((i: any) => i.id === returnItemId2);
    expect(viewItem2.disposition).toBe('damaged');
    expect(viewItem2.sellableQuantity).toBe(0);
    expect(viewItem2.damagedQuantity).toBe(2);

    // Check Balances:
    // Variant 1: oldSellable = 10 @ 200, +3 sellable @ 300
    // Total value = 10 * 200 + 3 * 300 = 2000 + 900 = 2900
    // newWac = 2900 / 13 = 223.076923
    const balance1 = returnsService.getMemoryBalance(variant1);
    expect(balance1!.sellable_on_hand).toBe(13);
    expect(balance1!.quarantine_quantity).toBe(0);
    expect(balance1!.damaged_quantity).toBe(0);
    expect(balance1!.weighted_average_cost).toBe('223.076923');

    // Variant 2: damaged only -> sellable remains 5, damaged becomes 2, quarantine becomes 0, WAC remains 400
    const balance2 = returnsService.getMemoryBalance(variant2);
    expect(balance2!.sellable_on_hand).toBe(5);
    expect(balance2!.quarantine_quantity).toBe(0);
    expect(balance2!.damaged_quantity).toBe(2);
    expect(balance2!.weighted_average_cost).toBe('400.000000');
  });
});
