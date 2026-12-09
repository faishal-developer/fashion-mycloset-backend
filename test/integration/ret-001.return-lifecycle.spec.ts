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

describe('RET-001: Source-Shipment Return Requests & Legal Case Transitions Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let returnsService: ReturnsService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffOrdersManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000201',
    userId: '00000000-0000-4000-8000-000000000211',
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

  const staffOrdersViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000202',
    userId: '00000000-0000-4000-8000-000000000212',
    roleCode: 'viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.view']),
    hasPermission: (code: string) => ['orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.view'].includes(c)),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000203',
    userId: '00000000-0000-4000-8000-000000000213',
    roleCode: 'catalog_editor',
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
      if (staffId === staffOrdersManage.staffId) return staffOrdersManage;
      if (staffId === staffOrdersViewOnly.staffId) return staffOrdersViewOnly;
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

  /**
   * Helper to seed an order and a shipment in memory.
   */
  function seedOrderAndShipment(
    shipmentStatus: ShipmentRecord['status'] = 'delivered',
    quantity = 3,
    customOrderId?: string,
  ): {
    orderId: string;
    orderItemId: string;
    shipmentId: string;
    shipmentItemId: string;
    orderEtag: string;
  } {
    const orderId = customOrderId ?? randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const nowIso = new Date().toISOString();

    const orderRecord: OrderRecord = {
      id: orderId,
      public_number: `ORD-${Date.now().toString().slice(-6)}`,
      customer_id: randomUUID(),
      guest_email: null,
      guest_phone: null,
      source_type: 'cart',
      order_status: 'placed',
      fulfillment_status: 'fulfilled',
      payment_status: 'pending',
      currency: 'BDT',
      subtotal_minor: '30000',
      discount_minor: '0',
      delivery_charge_minor: '120',
      tax_minor: '0',
      payable_minor: '30120',
      paid_minor: '0',
      cancelled_minor: '0',
      total_refunded_minor: '0',
      delivery_address_id: randomUUID(),
      billing_address_id: null,
      notes: null,
      placed_at: nowIso,
      confirmed_at: nowIso,
      packed_at: nowIso,
      shipped_at: nowIso,
      delivered_at: shipmentStatus === 'delivered' ? nowIso : null,
      cancelled_at: null,
      cancel_reason: null,
      revision: 1n,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const orderItemRecord: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: randomUUID(),
      sku_snapshot: 'SKU-SHIRT-001',
      name_snapshot: 'Oxford Cotton Shirt',
      quantity,
      unit_price_minor: '10000',
      discount_minor: '0',
      tax_minor: '0',
      total_minor: (10000 * quantity).toString(),
      dispatched_quantity: quantity,
      delivered_quantity: shipmentStatus === 'delivered' ? quantity : 0,
      cancelled_quantity: 0,
      returned_quantity: 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItemRecord]);

    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier: 'Pathao',
      merchant_account: 'clothmart-primary',
      booking_key: randomUUID(),
      tracking_number: 'TRK-12345',
      status: shipmentStatus,
      delivery_cost_minor: '10000',
      cod_expected_minor: '30120',
      shipped_at: nowIso,
      delivered_at: shipmentStatus === 'delivered' ? nowIso : null,
      delivery_cost_posted_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const shipmentItemRecord: ShipmentItemRecord = {
      id: shipmentItemId,
      shipment_id: shipmentId,
      order_item_id: orderItemId,
      quantity,
      unit_cost: '6000',
      merchandise_minor: (10000 * quantity).toString(),
      discount_minor: '0',
      tax_minor: '0',
      delivery_revenue_minor: '120',
      created_at: nowIso,
    };

    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItemRecord]);

    const orderEtag = etagService.computeRevisionETag('order', orderId, 1n);

    return {
      orderId,
      orderItemId,
      shipmentId,
      shipmentItemId,
      orderEtag,
    };
  }

  // =========================================================================
  // SCENARIO 01: Happy Path - Request return on delivered shipment
  // =========================================================================
  it('Scenario 01: successfully creates return on delivered shipment in requested state', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);
    const key = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Customer requested size exchange or return',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 2 }],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.headers['etag']).toBeDefined();
    const body = JSON.parse(res.body);
    expect(body.data).toBeDefined();
    expect(body.data.orderId).toBe(fixture.orderId);
    expect(body.data.kind).toBe('return');
    expect(body.data.status).toBe('requested');
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].shipmentItemId).toBe(fixture.shipmentItemId);
    expect(body.data.items[0].orderItemId).toBe(fixture.orderItemId);
    expect(body.data.items[0].requestedQuantity).toBe(2);
    expect(body.data.items[0].receivedQuantity).toBe(0);
    expect(body.data.items[0].disposition).toBe('pending');
  });

  // =========================================================================
  // SCENARIO 02: Happy Path - Request failed_delivery return on failed shipment
  // =========================================================================
  it('Scenario 02: successfully creates failed_delivery return on failed_delivery shipment', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('failed_delivery', 2);
    const key = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'failed_delivery',
        reason: 'Parcel returned undelivered by courier',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 2 }],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.data.kind).toBe('failed_delivery');
    expect(body.data.status).toBe('requested');
  });

  // =========================================================================
  // SCENARIO 03: Legal Progression: requested -> approved -> in_transit
  // =========================================================================
  it('Scenario 03: legal transition progression requested -> approved -> in_transit', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);

    // 1. Create return
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Item return requested',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const returnId = JSON.parse(createRes.body).data.id;
    let etag = createRes.headers['etag'] as string;

    // 2. Transition: requested -> approved
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'approved',
        reason: 'Return approved by merchant',
      },
    });
    expect(approveRes.statusCode).toBe(200);
    const approveData = JSON.parse(approveRes.body).data;
    expect(approveData.status).toBe('approved');
    etag = approveRes.headers['etag'] as string;

    // 3. Transition: approved -> in_transit
    const transitRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'in_transit',
        reason: 'Customer handed over package to courier',
      },
    });
    expect(transitRes.statusCode).toBe(200);
    const transitData = JSON.parse(transitRes.body).data;
    expect(transitData.status).toBe('in_transit');
  });

  // =========================================================================
  // SCENARIO 04: Legal Transition: requested -> rejected
  // =========================================================================
  it('Scenario 04: legal transition requested -> rejected', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Wrong item size claim',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    const returnId = JSON.parse(createRes.body).data.id;
    const etag = createRes.headers['etag'] as string;

    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'rejected',
        reason: 'Return request rejected: past 7 days policy window',
      },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(JSON.parse(rejectRes.body).data.status).toBe('rejected');
  });

  // =========================================================================
  // SCENARIO 05: Legal Transition: approved -> rejected before receipt
  // =========================================================================
  it('Scenario 05: legal transition approved -> rejected before any physical receipt', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Customer initiated return',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    const returnId = JSON.parse(createRes.body).data.id;
    let etag = createRes.headers['etag'] as string;

    // Move to approved
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'approved',
        reason: 'Pre-approved',
      },
    });
    etag = approveRes.headers['etag'] as string;

    // Reject from approved
    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'rejected',
        reason: 'Customer cancelled return request',
      },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(JSON.parse(rejectRes.body).data.status).toBe('rejected');
  });

  // =========================================================================
  // SCENARIO 06: Legal Transition: in_transit -> rejected before receipt
  // =========================================================================
  it('Scenario 06: legal transition in_transit -> rejected before any physical receipt', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Return requested',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    const returnId = JSON.parse(createRes.body).data.id;
    let etag = createRes.headers['etag'] as string;

    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    etag = approveRes.headers['etag'] as string;

    const transitRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    etag = transitRes.headers['etag'] as string;

    // Reject from in_transit
    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'rejected',
        reason: 'Customer retracted return while in transit',
      },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(JSON.parse(rejectRes.body).data.status).toBe('rejected');
  });

  // =========================================================================
  // SCENARIO 07: Legal Transition: inspected -> closed when credits satisfied
  // =========================================================================
  it('Scenario 07: legal transition inspected -> closed when credits are posted', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);
    const returnId = randomUUID();
    const returnItemId = randomUUID();
    const now = new Date();

    // Seed return in inspected state with accepted items
    returnsService.seedMemoryReturn(
      {
        id: returnId,
        order_id: fixture.orderId,
        requested_by_customer_id: null,
        handled_by_staff_id: staffOrdersManage.staffId,
        replacement_order_id: null,
        kind: 'return',
        status: 'inspected',
        reason: 'Items inspected',
        received_at: now,
        updated_at: now,
        created_at: now,
      },
      [
        {
          id: returnItemId,
          return_id: returnId,
          order_item_id: fixture.orderItemId,
          shipment_item_id: fixture.shipmentItemId,
          requested_quantity: 2,
          received_quantity: 2,
          sellable_quantity: 2,
          damaged_quantity: 0,
          waived_quantity: 0,
          disposition: 'sellable',
          inspected_at: now,
          created_at: now,
        },
      ],
    );

    // 1. Without posted credit, closing inspected return fails
    let etag = returnsService.computeReturnETag({
      id: returnId,
      order_id: fixture.orderId,
      requested_by_customer_id: null,
      handled_by_staff_id: staffOrdersManage.staffId,
      replacement_order_id: null,
      kind: 'return',
      status: 'inspected',
      reason: 'Items inspected',
      received_at: now,
      updated_at: now,
      created_at: now,
    });

    const failCloseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'Close case without credits',
      },
    });
    expect(failCloseRes.statusCode).toBe(409);
    expect(JSON.parse(failCloseRes.body).error.code).toBe('INVALID_TRANSITION');

    // 2. Seed economic credit for this return
    returnsService.seedMemoryCredit({
      id: randomUUID(),
      return_id: returnId,
    });

    // 3. Now closing succeeds
    const successCloseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'All return items credited and case completed',
      },
    });
    expect(successCloseRes.statusCode).toBe(200);
    expect(JSON.parse(successCloseRes.body).data.status).toBe('closed');
  });

  // =========================================================================
  // SCENARIO 08: Validation - Over-return rejection
  // =========================================================================
  it('Scenario 08: rejects return request when requested quantity exceeds source shipment quantity', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Over return attempt',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 3 }],
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
  });

  // =========================================================================
  // SCENARIO 09: Cumulative Conservation across multiple open returns
  // =========================================================================
  it('Scenario 09: enforces cumulative conservation across multiple active returns and releases on rejection', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 3);

    // 1. First return requests 2 of 3 units -> succeeds
    const ret1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'First claim of 2 units',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 2 }],
      },
    });
    expect(ret1Res.statusCode).toBe(201);
    const return1Id = JSON.parse(ret1Res.body).data.id;
    const return1Etag = ret1Res.headers['etag'] as string;

    // 2. Second return requests 2 units (only 1 remaining) -> fails 422
    const ret2FailRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Second claim of 2 units exceeding capacity',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 2 }],
      },
    });
    expect(ret2FailRes.statusCode).toBe(422);
    expect(JSON.parse(ret2FailRes.body).error.code).toBe('VALIDATION_FAILED');

    // 3. Reject first return -> releases the 2 units capacity
    const reject1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${return1Id}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': return1Etag,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'rejected',
        reason: 'Rejecting first return to release capacity',
      },
    });
    expect(reject1Res.statusCode).toBe(200);

    // 4. Now second return with 2 units succeeds!
    const ret2SuccessRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Second claim after capacity release',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 2 }],
      },
    });
    expect(ret2SuccessRes.statusCode).toBe(201);
  });

  // =========================================================================
  // SCENARIO 10: Validation - Reject mismatched order / shipment item
  // =========================================================================
  it('Scenario 10: rejects return when shipment item belongs to a different order', async () => {
    const csrf = await fetchCsrfToken();
    const fixtureA = seedOrderAndShipment('delivered', 2);
    const fixtureB = seedOrderAndShipment('delivered', 2);

    // Try creating return for Order B using Shipment Item from Order A
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixtureB.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixtureB.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Mismatched order attempt',
        items: [{ shipmentItemId: fixtureA.shipmentItemId, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('VALIDATION_FAILED');
  });

  // =========================================================================
  // SCENARIO 11: Validation - Reject return against undispatched shipment
  // =========================================================================
  it('Scenario 11: rejects return when source shipment is undispatched (booked)', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('booked', 2);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Attempt return on undispatched shipment',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body).error.code).toBe('VALIDATION_FAILED');
  });

  // =========================================================================
  // SCENARIO 12: Validation - Distinct source check for delivered vs failed
  // =========================================================================
  it('Scenario 12: rejects failed_delivery kind for delivered shipment, and return kind for failed shipment', async () => {
    const csrf = await fetchCsrfToken();
    const deliveredFixture = seedOrderAndShipment('delivered', 2);
    const failedFixture = seedOrderAndShipment('failed_delivery', 2);

    // 1. failed_delivery requested for delivered shipment -> 422
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${deliveredFixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': deliveredFixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'failed_delivery',
        reason: 'Attempt failed_delivery on delivered goods',
        items: [
          { shipmentItemId: deliveredFixture.shipmentItemId, quantity: 1 },
        ],
      },
    });
    expect(res1.statusCode).toBe(422);

    // 2. return requested for failed_delivery shipment -> 422
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${failedFixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': failedFixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Attempt customer return on failed delivery goods',
        items: [{ shipmentItemId: failedFixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(res2.statusCode).toBe(422);
  });

  // =========================================================================
  // SCENARIO 13: Concurrency / Precondition (428 and 412)
  // =========================================================================
  it('Scenario 13: missing If-Match returns 428; stale If-Match returns 412 on create and transition', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);

    // 1. Missing If-Match on create -> 428
    const missingCreateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Missing ETag test',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(missingCreateRes.statusCode).toBe(428);
    expect(JSON.parse(missingCreateRes.body).error.code).toBe(
      'PRECONDITION_REQUIRED',
    );

    // 2. Stale If-Match on create -> 412
    const staleCreateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': '"stale-order-etag"',
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Stale ETag test',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(staleCreateRes.statusCode).toBe(412);
    expect(JSON.parse(staleCreateRes.body).error.code).toBe('EDIT_CONFLICT');

    // Create valid return to test transitions
    const validCreateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Transition ETag test',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    const returnId = JSON.parse(validCreateRes.body).data.id;

    // 3. Missing If-Match on transition -> 428
    const missingTransRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: { nextStatus: 'approved', reason: 'Missing ETag' },
    });
    expect(missingTransRes.statusCode).toBe(428);

    // 4. Stale If-Match on transition -> 412
    const staleTransRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': '"stale-return-etag"',
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: { nextStatus: 'approved', reason: 'Stale ETag' },
    });
    expect(staleTransRes.statusCode).toBe(412);
  });

  // =========================================================================
  // SCENARIO 14: Idempotency Replay/Conflict (ADR-007) and RBAC Permissions
  // =========================================================================
  it('Scenario 14: idempotency replay returns saved result; changed input yields 409; missing RBAC yields 403', async () => {
    const csrf = await fetchCsrfToken();
    const fixture = seedOrderAndShipment('delivered', 2);
    const key = randomUUID();

    // 1. Initial valid creation
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Initial return request',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(res1.statusCode).toBe(201);
    const returnId = JSON.parse(res1.body).data.id;

    // 2. Exact same payload with same idempotency key -> replay saved result
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Initial return request',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers['idempotency-replayed']).toBe('true');
    expect(JSON.parse(replayRes.body).data.id).toBe(returnId);

    // 3. Changed payload with same idempotency key -> 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': fixture.orderEtag,
        'idempotency-key': key,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'exchange', // changed
        reason: 'Different reason',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(JSON.parse(conflictRes.body).error.code).toBe(
      'IDEMPOTENCY_CONFLICT',
    );

    // 4. RBAC: staff without orders.manage attempting to create return -> 403
    const unauthCreateRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${fixture.orderId}/returns`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId, // has orders.view, not orders.manage
        'if-match': fixture.orderEtag,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        kind: 'return',
        reason: 'Attempt unauthorized creation',
        items: [{ shipmentItemId: fixture.shipmentItemId, quantity: 1 }],
      },
    });
    expect(unauthCreateRes.statusCode).toBe(403);
    expect(JSON.parse(unauthCreateRes.body).error.code).toBe(
      'PERMISSION_DENIED',
    );

    // 5. RBAC: staff without orders.view attempting to list returns -> 403
    const unauthListRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/returns`,
      headers: {
        'x-staff-id': staffUnauthorized.staffId,
        origin,
      },
    });
    expect(unauthListRes.statusCode).toBe(403);
    expect(JSON.parse(unauthListRes.body).error.code).toBe('PERMISSION_DENIED');

    // 6. RBAC: staff with orders.view listing returns -> 200
    const authListRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/returns`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId,
        origin,
      },
    });
    expect(authListRes.statusCode).toBe(200);
    const listBody = JSON.parse(authListRes.body);
    expect(listBody.items).toBeDefined();
    expect(listBody.pageInfo).toBeDefined();
  });
});
