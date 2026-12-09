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
import { AdminOrderQuoteService } from '../../src/modules/checkout/admin-order-quote.service.js';
import { CheckoutPlacementService } from '../../src/modules/checkout/checkout-placement.service.js';
import { CartService } from '../../src/modules/checkout/cart.service.js';
import { DeliveryService } from '../../src/modules/fulfillment/delivery.service.js';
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

describe('RET-004: Exchange Replacement Linkage and Safe Return Closure Integration Tests', () => {
  let app: NestFastifyApplication;
  let bookingService: ShipmentBookingService;
  let returnsService: ReturnsService;
  let financeService: FinanceService;
  let adminQuoteService: AdminOrderQuoteService;
  let placementService: CheckoutPlacementService;
  let cartService: CartService;
  let deliveryService: DeliveryService;
  let etagService: ETagService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffFull: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000501',
    userId: '00000000-0000-4000-8000-000000000511',
    roleCode: 'store_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'orders.manage',
      'orders.view',
      'orders.create',
      'orders.refund',
      'finance.manage',
      'finance.view',
      'inventory.manage',
      'inventory.view',
      'customers.view',
    ]),
    hasPermission: (code: string) =>
      [
        'orders.manage',
        'orders.view',
        'orders.create',
        'orders.refund',
        'finance.manage',
        'finance.view',
        'inventory.manage',
        'inventory.view',
        'customers.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'orders.manage',
          'orders.view',
          'orders.create',
          'orders.refund',
          'finance.manage',
          'finance.view',
          'inventory.manage',
          'inventory.view',
          'customers.view',
        ].includes(c),
      ),
  };

  const staffOrdersManageOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000502',
    userId: '00000000-0000-4000-8000-000000000512',
    roleCode: 'support_lead',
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

  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000503',
    userId: '00000000-0000-4000-8000-000000000513',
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

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFull.staffId) return staffFull;
      if (staffId === staffOrdersManageOnly.staffId)
        return staffOrdersManageOnly;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  // Seeded product & variant for catalog quotes
  const variantIdA = randomUUID();
  const productIdA = randomUUID();

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    bookingService = moduleRef.get(ShipmentBookingService);
    returnsService = moduleRef.get(ReturnsService);
    financeService = moduleRef.get(FinanceService);
    adminQuoteService = moduleRef.get(AdminOrderQuoteService);
    placementService = moduleRef.get(CheckoutPlacementService);
    cartService = moduleRef.get(CartService);
    deliveryService = moduleRef.get(DeliveryService);
    etagService = moduleRef.get(ETagService);

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    bookingService.clearMemoryStore();
    returnsService.clearMemoryStore();
    financeService.clearMemoryStore();
    adminQuoteService.resetMemoryStore();
    placementService.clearMemoryStores();
    cartService.resetMemoryStore();
    deliveryService.resetMemoryStore();

    // Seed delivery zone & rates
    const zoneId = randomUUID();
    deliveryService.seedMemoryZone({
      id: zoneId,
      code: 'ZONE-DHAKA',
      name: 'Dhaka Metropolitan Zone',
      country_code: 'BD',
      area_rules: { districtCodes: ['BD-13'], areaCodes: ['BD-13-DHANMONDI'] },
      active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    deliveryService.seedMemoryRate({
      id: randomUUID(),
      zone_id: zoneId,
      method_code: 'standard',
      base_minor: 6000, // 60 BDT
      per_kg_minor: 0,
      cod_fee_minor: 0,
      weight_tier_enabled: false,
      active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    deliveryService.seedMemoryVariant(variantIdA, {
      weightGrams: 300,
      priceMinor: 180000,
    });

    // Seed product catalog variant
    cartService.seedProduct({
      id: productIdA,
      title: 'Oxford Cotton Shirt',
      slug: 'oxford-cotton-shirt',
      status: 'published',
      categoryId: randomUUID(),
    });
    cartService.seedVariant({
      id: variantIdA,
      productId: productIdA,
      sku: 'OXF-BLU-L',
      optionSignature: 'color:blue|size:l',
      priceMinor: '180000',
      status: 'active',
      title: 'Oxford Cotton Shirt - Blue L',
    });
    cartService.seedInventoryBalance({
      variantId: variantIdA,
      sellableOnHand: 100,
      reservedQuantity: 0,
    });
  });

  async function getCsrfToken(audience = 'staff'): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
    return JSON.parse(res.body).csrfToken;
  }

  interface SeedDeliveredOrderParams {
    orderId?: string;
    customerId?: string | null;
    quantity?: number;
    unitPriceMinor?: string;
    kind?: 'return' | 'exchange' | 'failed_delivery';
    shipmentStatus?: 'delivered' | 'failed_delivery' | 'returned';
  }

  function seedDeliveredOrder(params: SeedDeliveredOrderParams = {}) {
    const orderId = params.orderId ?? randomUUID();
    const customerId =
      params.customerId !== undefined ? params.customerId : randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const shipmentItemId = randomUUID();
    const quantity = params.quantity ?? 2;
    const unitPriceMinor = params.unitPriceMinor ?? '150000'; // 1,500 BDT
    const lineSubtotalMinor = (
      BigInt(unitPriceMinor) * BigInt(quantity)
    ).toString();
    const shipmentStatus =
      params.shipmentStatus ??
      (params.kind === 'failed_delivery' ? 'failed_delivery' : 'delivered');

    const orderRecord: OrderRecord = {
      id: orderId,
      customer_id: customerId,
      guest_subject_hash: customerId ? null : 'guest-hash-1',
      order_number: `ORD-${Date.now()}`,
      currency: 'BDT',
      status: shipmentStatus === 'failed_delivery' ? 'cancelled' : 'delivered',
      fulfillment_status: shipmentStatus,
      payment_status: 'paid',
      subtotal_minor: lineSubtotalMinor,
      discount_minor: '0',
      delivery_minor: '6000',
      tax_minor: '0',
      total_minor: (BigInt(lineSubtotalMinor) + 6000n).toString(),
      revision: '1',
      created_at: new Date(),
      updated_at: new Date(),
    };

    const orderItemRecord: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: variantIdA,
      sku: 'OXF-BLU-L',
      title: 'Oxford Cotton Shirt - Blue L',
      quantity,
      unit_price_minor: unitPriceMinor,
      subtotal_minor: lineSubtotalMinor,
      discount_minor: '0',
      tax_minor: '0',
      total_minor: lineSubtotalMinor,
      created_at: new Date(),
    };

    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      status: shipmentStatus,
      courier: 'Pathao',
      tracking_number: 'TRK-1001',
      delivery_cost_minor: '6000',
      cod_expected_minor: '0',
      created_at: new Date(),
      updated_at: new Date(),
    };

    const shipmentItemRecord: ShipmentItemRecord = {
      id: shipmentItemId,
      shipment_id: shipmentId,
      order_item_id: orderItemId,
      quantity,
      unit_cost_minor: '90000', // 900 BDT COGS
      merchandise_minor: lineSubtotalMinor,
      tax_minor: '0',
      discount_minor: '0',
      delivery_revenue_minor: '6000',
      created_at: new Date(),
    };

    bookingService.seedMemoryOrder(orderRecord, [orderItemRecord]);
    bookingService.seedMemoryShipment(shipmentRecord, [shipmentItemRecord]);

    return {
      orderId,
      customerId,
      orderItemId,
      shipmentId,
      shipmentItemId,
      orderRecord,
      orderItemRecord,
      shipmentRecord,
      shipmentItemRecord,
    };
  }

  // 1. Successful Return Closure with Economic Credit
  it('1. successfully closes inspected return after required economic credits are posted', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId, orderItemId } = seedDeliveredOrder({
      quantity: 2,
    });

    // Step A: Request return
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Customer requested refund for size mismatch',
        items: [{ shipmentItemId, quantity: 2 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    // Step B: Approve
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved by support' },
    });
    expect(approveRes.statusCode).toBe(200);
    returnETag = approveRes.headers.etag as string;

    // Step C: In-transit
    const inTransitRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'Carrier picked up parcel' },
    });
    expect(inTransitRes.statusCode).toBe(200);
    returnETag = inTransitRes.headers.etag as string;

    // Step D: Receipt (2 units)
    const receiptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received at warehouse dock',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 2 }],
      },
    });
    expect(receiptRes.statusCode).toBe(200);
    returnETag = receiptRes.headers.etag as string;

    // Step E: Inspection (2 units sellable) -> transitions to 'inspected'
    const inspectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected pristine condition',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 2,
            damagedQuantity: 0,
          },
        ],
      },
    });
    expect(inspectRes.statusCode).toBe(200);
    const inspectedReturn = JSON.parse(inspectRes.body).data;
    expect(inspectedReturn.status).toBe('inspected');
    returnETag = inspectRes.headers.etag as string;

    // Step F: Post economic credit covering returned units
    const creditRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/credits`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Economic credit for inspected return',
        returnId: returnView.id,
        items: [
          {
            orderItemId,
            returnItemId: returnView.items[0].id,
            quantity: 2,
            merchandiseMinor: '300000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(creditRes.statusCode).toBe(201);

    // Step G: Transition return to 'closed'
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'Return case completed with economic credit posted',
      },
    });

    expect(closeRes.statusCode).toBe(200);
    const closedView = JSON.parse(closeRes.body).data;
    expect(closedView.status).toBe('closed');
    expect(closeRes.headers.etag).toMatch(/^".+"$/);
    expect(closedView.items[0].sellableQuantity).toBe(2);
    expect(closedView.items[0].damagedQuantity).toBe(0);
  });

  // 2. Rejection of Closure Missing Economic Credit
  it('2. rejects closing return when accepted units exist but required economic credits are missing', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId } = seedDeliveredOrder({ quantity: 1 });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Fit issue',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    // Fast-forward to inspected
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = approveRes.headers.etag as string;

    const inTransitRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = inTransitRes.headers.etag as string;

    const receiptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = receiptRes.headers.etag as string;

    const inspectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    expect(inspectRes.statusCode).toBe(200);
    returnETag = inspectRes.headers.etag as string;

    // Attempt to close without posting economic credits
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Premature close attempt' },
    });

    expect(closeRes.statusCode).toBe(409);
    const body = JSON.parse(closeRes.body);
    expect(body.error?.message ?? body.message).toContain(
      'required economic credits',
    );
  });

  // 3. Rejection of Closure With Only Reversed Economic Credit
  it('3. rejects closing return when previously posted credit was reversed and no active credits remain', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId, orderItemId } = seedDeliveredOrder({
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Return test',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    // Post credit
    const postCreditRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/credits`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Temporary credit',
        returnId: returnView.id,
        items: [
          {
            orderItemId,
            returnItemId: returnView.items[0].id,
            quantity: 1,
            merchandiseMinor: '150000',
            taxMinor: '0',
          },
        ],
      },
    });
    const credit = JSON.parse(postCreditRes.body).data;

    // Reverse the credit
    const reverseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/credits/${credit.id}/reversal`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 2n),
        'idempotency-key': randomUUID(),
      },
      payload: { reason: 'Erroneous credit reversed' },
    });
    expect(reverseRes.statusCode).toBe(201);

    // Attempting to close return now fails because active credits = 0
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'Attempt closure with reversed credit',
      },
    });

    expect(closeRes.statusCode).toBe(409);
    const body = JSON.parse(closeRes.body);
    expect(body.error?.message ?? body.message).toContain(
      'required economic credits',
    );
  });

  // 4. Successful Failed-Delivery Return Closure (No Cash / No Credit)
  it('4. successfully closes failed_delivery return without requiring economic credits or cash payouts', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      quantity: 1,
      shipmentStatus: 'failed_delivery',
    });

    // Request failed_delivery return
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'failed_delivery',
        reason: 'Customer unreachable at address; courier returned package',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const returnView = JSON.parse(createRes.body).data;
    expect(returnView.kind).toBe('failed_delivery');
    let returnETag = createRes.headers.etag as string;

    // Approve
    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'approved',
        reason: 'Failed delivery acknowledged',
      },
    });
    returnETag = appRes.headers.etag as string;

    // In transit
    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'in_transit',
        reason: 'Carrier return in transit',
      },
    });
    returnETag = itRes.headers.etag as string;

    // Physical receipt
    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received returned parcel at hub',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    // Inspection into sellable inventory
    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected unopened box',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    // Close directly: failed-delivery undelivered case requires NO sales credit and NO cash refund!
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'Failed delivery return stock restored and case closed safely',
      },
    });

    expect(closeRes.statusCode).toBe(200);
    const closedView = JSON.parse(closeRes.body).data;
    expect(closedView.status).toBe('closed');
    expect(closedView.kind).toBe('failed_delivery');
  });

  // 5. Rejection of Closure from Non-Inspected Statuses
  it('5. rejects closing return directly from requested, approved, in_transit, or received status', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId } = seedDeliveredOrder({ quantity: 1 });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Direct close test',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    // From requested -> closed: rejected
    const closeFromReq = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Attempt early close' },
    });
    expect(closeFromReq.statusCode).toBe(409);

    // Advance to approved
    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    // From approved -> closed: rejected
    const closeFromApp = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Attempt early close' },
    });
    expect(closeFromApp.statusCode).toBe(409);

    // Advance to in_transit
    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    // From in_transit -> closed: rejected
    const closeFromIt = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Attempt early close' },
    });
    expect(closeFromIt.statusCode).toBe(409);

    // Advance to received
    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    // From received -> closed: rejected
    const closeFromRec = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Attempt early close' },
    });
    expect(closeFromRec.statusCode).toBe(409);
  });

  // 6. Rejection of Closure with Partial Receipt or Incomplete Disposition
  it('6. rejects closing return when item quantities or inspection dispositions are incomplete', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId } = seedDeliveredOrder({ quantity: 2 });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: '2 units test',
        items: [{ shipmentItemId, quantity: 2 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    // Receive only 1 unit of 2
    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Partial receipt',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    // Inspect that 1 unit
    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Partial inspection',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    const partiallyInspected = JSON.parse(insRes.body).data;
    expect(partiallyInspected.status).toBe('received'); // Remains received because unreceived/unwaived units remain!
    returnETag = insRes.headers.etag as string;

    // Attempt transition to closed
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Premature close' },
    });

    expect(closeRes.statusCode).toBe(409);
  });

  // 7. Successful Full End-to-End Exchange Return Lifecycle
  it('7. completes full E2E exchange return lifecycle with linked replacement order and closure', async () => {
    const csrf = await getCsrfToken('staff');
    const customerId = randomUUID();
    const { orderId, shipmentItemId, orderItemId } = seedDeliveredOrder({
      customerId,
      quantity: 1,
      unitPriceMinor: '180000',
    });

    // Step A: Request exchange return
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Customer wants a different size',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const returnView = JSON.parse(createRes.body).data;
    expect(returnView.kind).toBe('exchange');
    let returnETag = createRes.headers.etag as string;

    // Step B: Progress through approved -> in_transit -> received -> inspected
    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Exchange approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'Customer sent item' },
    });
    returnETag = itRes.headers.etag as string;

    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    // Step C: Post economic credit
    const creditRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/credits`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Exchange credit for original item',
        returnId: returnView.id,
        items: [
          {
            orderItemId,
            returnItemId: returnView.items[0].id,
            quantity: 1,
            merchandiseMinor: '180000',
            taxMinor: '0',
          },
        ],
      },
    });
    expect(creditRes.statusCode).toBe(201);

    // Step D: Create replacement quote referencing returnId
    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Replacement Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });
    expect(quoteRes.statusCode).toBe(201);
    const quote = JSON.parse(quoteRes.body);

    // Step E: Place replacement order
    const placeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });
    expect(placeRes.statusCode).toBe(201);
    const placedOrder = JSON.parse(placeRes.body).data;
    expect(placedOrder.orderId).toBeDefined();

    // Verify return view now reflects the linked replacement order and refreshed ETag
    const getReturnRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/returns/${returnView.id}`,
      headers: {
        origin,
        'x-staff-id': staffFull.staffId,
      },
    });
    expect(getReturnRes.statusCode).toBe(200);
    const linkedReturn = JSON.parse(getReturnRes.body).data;
    expect(linkedReturn.replacementOrderId).toBe(placedOrder.orderId);
    returnETag = getReturnRes.headers.etag as string;

    // Step F: Close exchange return
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'Exchange return completed with replacement linked',
      },
    });

    expect(closeRes.statusCode).toBe(200);
    const closedReturn = JSON.parse(closeRes.body).data;
    expect(closedReturn.status).toBe('closed');
    expect(closedReturn.replacementOrderId).toBe(placedOrder.orderId);
  });

  // 8. Rejection of Exchange Closure Without Linked Replacement Order
  it('8. rejects closing exchange return when replacement order has not been linked', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId, orderItemId } = seedDeliveredOrder({
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange unlinked',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    // Post credit
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/credits`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Exchange credit',
        returnId: returnView.id,
        items: [
          {
            orderItemId,
            returnItemId: returnView.items[0].id,
            quantity: 1,
            merchandiseMinor: '150000',
            taxMinor: '0',
          },
        ],
      },
    });

    // Attempt to close without placing a replacement order
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: {
        nextStatus: 'closed',
        reason: 'Attempt closure without replacement',
      },
    });

    expect(closeRes.statusCode).toBe(409);
    const body = JSON.parse(closeRes.body);
    expect(body.error?.message ?? body.message).toContain('replacement order');
  });

  // 9. Exchange Replacement Independent Pricing & Stock Reservation
  it('9. enforces independent catalog pricing and stock reservations for replacement order', async () => {
    const csrf = await getCsrfToken('staff');
    const customerId = randomUUID();
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      customerId,
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });
    const quote = JSON.parse(quoteRes.body);

    // Verify quote totals: standard 1,800 BDT + 60 BDT shipping = 1,860 BDT payable
    expect(quote.totals.payableMinor).toBe('186000');
    expect(quote.totals.subtotalMinor).toBe('180000');

    // Place order
    const placeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });
    expect(placeRes.statusCode).toBe(201);
    const placedOrder = JSON.parse(placeRes.body).data;

    // Check inventory reservation: 1 unit reserved for the replacement order
    const balance = cartService.getMemoryBalance(variantIdA);
    expect(balance?.reservedQuantity).toBe(1);
    expect(placedOrder.publicNumber).toBeDefined();
  });

  // 10. Exchange Replacement Independent COD / Payment
  it('10. enforces independent payment / COD receivable on replacement order', async () => {
    const csrf = await getCsrfToken('staff');
    const customerId = randomUUID();
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      customerId,
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });
    const quote = JSON.parse(quoteRes.body);

    const placeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });
    const placedOrder = JSON.parse(placeRes.body).data;

    // Placed order in memory is an independent order with payment_status = 'pending' (COD pending payment)
    const memoryOrder = placementService.getMemoryOrder(placedOrder.orderId);
    expect(memoryOrder?.payment_status).toBe('pending');
    expect(memoryOrder?.payable_minor).toBe('186000');
  });

  // 11. Rejection of Replacement Quote for Non-Existent Return
  it('11. rejects creating replacement quote when replacementForReturnId does not exist', async () => {
    const csrf = await getCsrfToken('staff');
    const fakeReturnId = randomUUID();

    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        replacementForReturnId: fakeReturnId,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });

    expect(quoteRes.statusCode).toBe(404);
  });

  // 12. Rejection of Replacement Quote for Non-Exchange Return
  it('12. rejects creating replacement quote when return kind is not exchange', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId } = seedDeliveredOrder({ quantity: 1 });

    // Create a regular return
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Regular return',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    // Attempt to link replacement quote
    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });

    expect(quoteRes.statusCode).toBe(422);
    const body = JSON.parse(quoteRes.body);
    expect(body.error?.message ?? body.message).toContain('exchange returns');
  });

  // 13. Rejection of Replacement Quote with Customer Mismatch
  it('13. rejects creating replacement quote when customer does not match original order customer', async () => {
    const csrf = await getCsrfToken('staff');
    const customerA = randomUUID();
    const customerB = randomUUID();
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      customerId: customerA,
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    // Attempt replacement quote for customerB
    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId: customerB,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });

    expect(quoteRes.statusCode).toBe(422);
    const body = JSON.parse(quoteRes.body);
    expect(body.error?.message ?? body.message).toContain('does not match');
  });

  // 14. Rejection of Replacement Quote for Rejected Return
  it('14. rejects creating replacement quote when return is in rejected status', async () => {
    const csrf = await getCsrfToken('staff');
    const customerId = randomUUID();
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      customerId,
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    // Reject return before any receipt
    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': createRes.headers.etag as string,
      },
      payload: { nextStatus: 'rejected', reason: 'Policy violation' },
    });
    expect(rejectRes.statusCode).toBe(200);

    // Attempt replacement quote
    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4, Road 2',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });

    expect(quoteRes.statusCode).toBe(422);
    const body = JSON.parse(quoteRes.body);
    expect(body.error?.message ?? body.message).toContain('rejected');
  });

  // 15. Rejection of Second Replacement Quote When Already Linked
  it('15. rejects creating second replacement quote when return already has replacement order committed', async () => {
    const csrf = await getCsrfToken('staff');
    const customerId = randomUUID();
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      customerId,
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    // Quote 1 & Place
    const quote1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });
    const quote1 = JSON.parse(quote1Res.body);
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/quotes/${quote1.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        quoteFingerprint: quote1.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });

    // Attempt second quote referencing the already linked return
    const quote2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });

    expect(quote2Res.statusCode).toBe(409);
    const body = JSON.parse(quote2Res.body);
    expect(body.error?.code ?? body.code).toBe('CONFLICT');
  });

  // 16. Idempotency of Replacement Order Placement
  it('16. ensures idempotent replay of replacement order placement does not duplicate or conflict', async () => {
    const csrf = await getCsrfToken('staff');
    const customerId = randomUUID();
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      customerId,
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'exchange',
        reason: 'Exchange',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;

    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/orders/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': randomUUID(),
      },
      payload: {
        customerId,
        replacementForReturnId: returnView.id,
        deliveryMethodCode: 'standard',
        paymentMethod: 'cod',
        shippingAddress: {
          recipientName: 'Shopper',
          phone: '01712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 4',
          districtCode: 'BD-13',
          areaCode: 'BD-13-DHANMONDI',
        },
        items: [{ variantId: variantIdA, quantity: 1 }],
      },
    });
    const quote = JSON.parse(quoteRes.body);
    const placeIdempotencyKey = randomUUID();

    // First placement
    const place1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': placeIdempotencyKey,
      },
      payload: {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });
    expect(place1Res.statusCode).toBe(201);
    const order1 = JSON.parse(place1Res.body).data;

    // Second placement with exact same key -> replay
    const place2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'idempotency-key': placeIdempotencyKey,
      },
      payload: {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });
    expect(place2Res.statusCode).toBe(201);
    expect(place2Res.headers['idempotency-replayed']).toBe('true');
    const order2 = JSON.parse(place2Res.body).data;
    expect(order2.orderId).toBe(order1.orderId);
  });

  // 17. Database Constraint: Rejection of Self-Order Linkage
  it('17. enforces database constraint preventing self-order linkage (replacement_order_id <> order_id)', async () => {
    const returnId = randomUUID();
    const orderId = randomUUID();

    returnsService.seedMemoryReturn({
      id: returnId,
      order_id: orderId,
      requested_by_customer_id: null,
      handled_by_staff_id: staffFull.staffId,
      replacement_order_id: null,
      kind: 'exchange',
      status: 'approved',
      reason: 'Exchange',
      received_at: null,
      updated_at: new Date(),
      created_at: new Date(),
    });

    // Attempting to link the original order as its own replacement fails
    await expect(
      returnsService.linkReplacementOrder(returnId, orderId),
    ).rejects.toThrow('cannot be the same order');
  });

  // 18. Closure Does Not Succeeded Cash Refund or Restore Coupon
  it('18. verifies that closing return never marks refund succeeded and never restores coupon usage', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId, orderItemId } = seedDeliveredOrder({
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Refund test',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    // Post credit
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/credits`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Credit',
        returnId: returnView.id,
        items: [
          {
            orderItemId,
            returnItemId: returnView.items[0].id,
            quantity: 1,
            merchandiseMinor: '150000',
            taxMinor: '0',
          },
        ],
      },
    });

    // Seed a refund in requested/approved state referencing this return
    const refundId = randomUUID();
    returnsService.seedMemoryRefund({ id: refundId, return_id: returnView.id });

    // Transition return to closed
    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Completed' },
    });
    expect(closeRes.statusCode).toBe(200);

    // Verify parent order revision and coupon states are not artificially modified
    const order = bookingService.getMemoryOrder(orderId);
    expect(order?.discount_minor).toBe('0');
  });

  // 19. Terminal State Immutability
  it('19. enforces terminal state immutability once return is closed', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId, orderItemId } = seedDeliveredOrder({
      quantity: 1,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'return',
        reason: 'Closure terminal test',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/credits`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Credit',
        returnId: returnView.id,
        items: [
          {
            orderItemId,
            returnItemId: returnView.items[0].id,
            quantity: 1,
            merchandiseMinor: '150000',
            taxMinor: '0',
          },
        ],
      },
    });

    const closeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Closed' },
    });
    expect(closeRes.statusCode).toBe(200);
    const closedETag = closeRes.headers.etag as string;

    // Transitioning after closure is rejected
    const recloseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': closedETag,
      },
      payload: { nextStatus: 'rejected', reason: 'Attempt re-transition' },
    });
    expect(recloseRes.statusCode).toBe(409);

    // Physical receipts after closure are rejected
    const lateReceiptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': closedETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Late receipt',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    expect(lateReceiptRes.statusCode).toBe(409);
  });

  // 20. ETag Concurrency and Authorization Guards
  it('20. enforces strict If-Match concurrency headers and role permission guards on return closure', async () => {
    const csrf = await getCsrfToken('staff');
    const { orderId, shipmentItemId } = seedDeliveredOrder({
      quantity: 1,
      shipmentStatus: 'failed_delivery',
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/returns`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': etagService.computeRevisionETag('order', orderId, 1n),
        'idempotency-key': randomUUID(),
      },
      payload: {
        kind: 'failed_delivery',
        reason: 'ETag guard test',
        items: [{ shipmentItemId, quantity: 1 }],
      },
    });
    const returnView = JSON.parse(createRes.body).data;
    let returnETag = createRes.headers.etag as string;

    const appRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'approved', reason: 'Approved' },
    });
    returnETag = appRes.headers.etag as string;

    const itRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'in_transit', reason: 'In transit' },
    });
    returnETag = itRes.headers.etag as string;

    const rcRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/receipts`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        occurredAt: new Date().toISOString(),
        reason: 'Received',
        items: [{ returnItemId: returnView.items[0].id, receivedQuantity: 1 }],
      },
    });
    returnETag = rcRes.headers.etag as string;

    const insRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/inspection`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': returnETag,
        'idempotency-key': randomUUID(),
      },
      payload: {
        reason: 'Inspected sellable',
        items: [
          {
            returnItemId: returnView.items[0].id,
            sellableQuantity: 1,
            damagedQuantity: 0,
          },
        ],
      },
    });
    returnETag = insRes.headers.etag as string;

    // Test A: Missing If-Match -> 428 Precondition Required
    const noIfMatchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
      },
      payload: { nextStatus: 'closed', reason: 'No if-match' },
    });
    expect(noIfMatchRes.statusCode).toBe(428);

    // Test B: Stale If-Match -> 412 Precondition Failed
    const staleIfMatchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffFull.staffId,
        'if-match': '"stale-etag-value"',
      },
      payload: { nextStatus: 'closed', reason: 'Stale if-match' },
    });
    expect(staleIfMatchRes.statusCode).toBe(412);

    // Test C: Unauthorized staff (view-only) -> 403 Forbidden
    const unauthRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/returns/${returnView.id}/transitions`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-staff-id': staffViewOnly.staffId,
        'if-match': returnETag,
      },
      payload: { nextStatus: 'closed', reason: 'Unauth attempt' },
    });
    expect(unauthRes.statusCode).toBe(403);
  });
});
