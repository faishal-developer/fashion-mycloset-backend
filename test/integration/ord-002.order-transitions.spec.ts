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
import { OrderTransitionService } from '../../src/modules/orders/order-transition.service.js';
import { OrderProjectionService } from '../../src/modules/orders/order-projection.service.js';
import { ReservationService } from '../../src/modules/inventory/reservation.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderDiscountRecord,
  OrderStatusEventRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('ORD-002: Confirmation, Packing, Cancellation & Immutable Order History Integration Tests', () => {
  let app: NestFastifyApplication;
  let placementService: CheckoutPlacementService;
  let transitionService: OrderTransitionService;
  let projectionService: OrderProjectionService;
  let reservationService: ReservationService;
  let pricingService: PricingService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  const staffOrdersManage: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000011',
    roleCode: 'admin',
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

  const staffOrdersViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'support_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.view']),
    hasPermission: (code: string) => code === 'orders.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'orders.view'),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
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

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    placementService = app.get(CheckoutPlacementService);
    transitionService = app.get(OrderTransitionService);
    projectionService = app.get(OrderProjectionService);
    reservationService = app.get(ReservationService);
    pricingService = app.get(PricingService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    placementService.clearMemoryStores();
    transitionService.clearMemoryStores();
    reservationService.resetMemoryStore();
    pricingService.resetMemoryStore();
  });

  // Helper to fetch CSRF token
  const fetchCsrfToken = async (): Promise<{
    token: string;
    cookie: string;
  }> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { Origin: origin },
    });
    const body = JSON.parse(res.body);
    const token = body.csrfToken ?? body.token ?? body.data?.csrfToken;
    const rawCookie = res.headers['set-cookie'];
    const cookie = Array.isArray(rawCookie)
      ? rawCookie.join('; ')
      : rawCookie || '';
    return { token, cookie };
  };

  // Helper to seed a standard order with inventory balances & reservations
  const seedOrder = async (options: {
    orderId?: string;
    publicNumber?: string;
    fulfillmentStatus?:
      'pending' | 'confirmed' | 'processing' | 'packed' | 'cancelled';
    revision?: bigint | number | string;
    variantId?: string;
    quantity?: number;
    sellableOnHand?: number;
    reservedQuantity?: number;
    reservationExpired?: boolean;
    hasCoupon?: boolean;
    couponClaimId?: string;
  }): Promise<{
    orderId: string;
    publicNumber: string;
    orderItemId: string;
    variantId: string;
    etag: string;
  }> => {
    const orderId = options.orderId || randomUUID();
    const publicNumber = options.publicNumber || 'CM-23456789';
    const variantId = options.variantId || randomUUID();
    const orderItemId = randomUUID();
    const quantity = options.quantity ?? 2;
    const fulfillmentStatus = options.fulfillmentStatus || 'pending';
    const revision = options.revision ?? 1n;
    const now = new Date();

    // 1. Seed inventory balance
    const sellableOnHand = options.sellableOnHand ?? 10;
    const initialReservedQuantity = options.reservationExpired
      ? (options.reservedQuantity ?? 0)
      : options.reservedQuantity !== undefined
        ? Math.max(0, options.reservedQuantity - quantity)
        : 0;
    reservationService.seedMemoryBalance({
      variantId,
      sellableOnHand,
      reservedQuantity: initialReservedQuantity,
      weightedAverageCost: '150.000000',
    });
    reservationService.seedMemoryOrderItem(
      orderItemId,
      orderId,
      variantId,
      quantity,
    );

    // 2. Seed stock reservation
    const expiresAt = options.reservationExpired
      ? new Date(Date.now() - 3600000) // 1 hour ago
      : fulfillmentStatus === 'pending'
        ? new Date(Date.now() + 86400000) // +24 hours
        : null; // confirmed holds do not time-expire

    if (options.reservationExpired) {
      const expiredReservation = {
        id: randomUUID(),
        order_item_id: orderItemId,
        variant_id: variantId,
        quantity,
        status: 'expired' as const,
        expires_at: expiresAt,
        operation_key: `res:${orderId}:${orderItemId}`,
        released_at: null,
        consumed_at: null,
        updated_at: now,
        created_at: new Date(Date.now() - 90000000),
      };
      (reservationService as any).memoryReservations.set(
        expiredReservation.id,
        expiredReservation,
      );
    } else {
      await reservationService.reserveOrderItems(
        orderId,
        [{ orderItemId, variantId, quantity }],
        expiresAt ?? undefined,
      );
    }

    // 3. Seed Order Record
    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: randomUUID(),
      public_number: publicNumber,
      placed_as_guest: false,
      fulfillment_status: fulfillmentStatus,
      payment_status: 'unpaid',
      currency: 'BDT',
      subtotal_minor: '1000',
      discount_minor: options.hasCoupon ? '100' : '0',
      delivery_minor: '60',
      tax_minor: '0',
      payable_minor: options.hasCoupon ? '960' : '1060',
      cost_basis_snapshot: { totalCostMinor: '300' },
      placed_at: now.toISOString(),
      delivered_at: null,
      cancelled_at:
        fulfillmentStatus === 'cancelled' ? now.toISOString() : null,
      revision: revision.toString(),
      updated_at: now.toISOString(),
      created_at: now.toISOString(),
      guest_access_token_hash: null,
      demographic_consent_id: null,
      demographic_snapshot: {},
    };

    const itemRecord: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      variant_id: variantId,
      product_id: randomUUID(),
      category_id: randomUUID(),
      line_number: 1,
      sku_snapshot: 'COTTON-TEE-BLK-M',
      name_snapshot: 'Classic Cotton Tee',
      options_snapshot: { color: 'Black', size: 'M' },
      quantity,
      unit_price_minor: '500',
      line_subtotal_minor: '1000',
      discount_minor: options.hasCoupon ? '100' : '0',
      tax_minor: '0',
      line_total_minor: options.hasCoupon ? '900' : '1000',
      unit_cost: '150.000000',
      returned_quantity: 0,
      created_at: now.toISOString(),
    };

    const addressRecord: OrderAddressRecord = {
      id: randomUUID(),
      order_id: orderId,
      kind: 'shipping',
      recipient_name: 'Faishal Kabir',
      phone_e164: '+8801700000000',
      email: 'faishal@example.com',
      country_code: 'BD',
      district: 'Dhaka',
      area: 'Dhanmondi',
      postal_code: '1209',
      address_line: 'House 12, Road 5',
      delivery_zone_snapshot: { district: 'Dhaka', code: 'DHAKA-METRO' },
      created_at: now.toISOString(),
      district_code: 'DHK',
      area_code: 'DHN',
    };

    const statusEventRecord: OrderStatusEventRecord = {
      id: randomUUID(),
      order_id: orderId,
      dimension: 'fulfillment',
      previous_status: null,
      next_status: fulfillmentStatus,
      reason: 'Order placed by customer',
      actor_staff_id: null,
      operation_key: `placement:${orderId}`,
      occurred_at: now.toISOString(),
    };

    const discounts: OrderDiscountRecord[] = [];
    if (options.hasCoupon) {
      const claimId = options.couponClaimId || randomUUID();
      discounts.push({
        id: randomUUID(),
        order_id: orderId,
        order_item_id: null,
        promotion_id: randomUUID(),
        coupon_claim_id: claimId,
        allocation_key: 'COUPON10',
        scope: 'merchandise',
        amount_minor: '100',
        rule_snapshot: { title: '10% Off Welcome Coupon' },
        created_at: now.toISOString(),
      });

      pricingService.seedMemoryCouponClaim({
        id: claimId,
        coupon_id: randomUUID(),
        customer_id: orderRecord.customer_id!,
        checkout_id: orderRecord.checkout_id,
        order_id: orderId,
        status: 'redeemed',
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        created_at: now.toISOString(),
      });
    }

    placementService.saveMemoryOrder(
      orderRecord,
      [itemRecord],
      [addressRecord],
      [statusEventRecord],
      discounts,
    );

    const { etag } = await projectionService.getAdminOrderDetail(
      orderId,
      staffOrdersManage,
    );

    return {
      orderId,
      publicNumber,
      orderItemId,
      variantId,
      etag,
    };
  };

  // =========================================================================
  // 5.1 Confirmation Transitions (pending -> confirmed)
  // =========================================================================

  it('1. Happy Path Confirmation: pending -> confirmed clears hold expiry and increments revision', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'pending',
      revision: 1n,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Customer verified COD order via phone call',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('confirmed');
    expect(body.data.revision).toBe('2');
    expect(res.headers['etag']).toBeDefined();
    expect(res.headers['etag']).not.toBe(seed.etag);

    // Verify reservation expires_at is cleared to null
    const reservations = Array.from(
      (reservationService as any).memoryReservations.values(),
    ).filter((r: any) => r.order_item_id === seed.orderItemId);
    expect(reservations.length).toBeGreaterThan(0);
    expect(reservations[0].expires_at).toBeNull();
  });

  it('2. Expired Hold Reacquisition: confirming expired hold reacquires stock when available', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'pending',
      reservationExpired: true,
      sellableOnHand: 10,
      reservedQuantity: 0,
      quantity: 2,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Customer re-verified expired hold',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('confirmed');

    const balance = reservationService.getMemoryBalance(seed.variantId);
    expect(balance?.reserved_quantity).toBe(2);
  });

  it('3. Expired Hold Stock Depleted: confirmation fails with 409 STOCK_UNAVAILABLE when depleted', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'pending',
      reservationExpired: true,
      sellableOnHand: 1, // Only 1 available, but order requires 2
      reservedQuantity: 1,
      quantity: 2,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Attempt confirming expired hold with depleted stock',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('STOCK_UNAVAILABLE');

    const order = placementService.getMemoryOrder(seed.orderId);
    expect(order?.fulfillment_status).toBe('pending');
  });

  // =========================================================================
  // 5.2 Processing & Packing Transitions
  // =========================================================================

  it('4. Confirmed to Processing: confirmed -> processing happy path succeeds', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'confirmed' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'processing',
        reason: 'Sent order to fulfillment picking queue',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('processing');
  });

  it('5. Processing to Packed: processing -> packed happy path succeeds', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'processing' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'packed',
        reason: 'Items picked and boxed at packing station 3',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('packed');
  });

  it('6. Disallowed Skip: illegal jumps reject with 422 VALIDATION_FAILED (ILLEGAL_TRANSITION)', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'packed',
        reason: 'Illegal direct packing attempt',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('ILLEGAL_TRANSITION');
  });

  // =========================================================================
  // 5.3 Cancellation Transitions (pre-dispatch -> cancelled)
  // =========================================================================

  it('7. Cancel Pending Order: releases held stock and coupon claim; sets cancelled_at', async () => {
    const couponClaimId = randomUUID();
    const seed = await seedOrder({
      fulfillmentStatus: 'pending',
      hasCoupon: true,
      couponClaimId,
      sellableOnHand: 10,
      reservedQuantity: 2,
      quantity: 2,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'cancelled',
        reason: 'Customer requested cancellation prior to confirmation',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('cancelled');

    const balance = reservationService.getMemoryBalance(seed.variantId);
    expect(balance?.reserved_quantity).toBe(0);

    const reservation = Array.from(
      (reservationService as any).memoryReservations.values(),
    ).find((r: any) => r.order_item_id === seed.orderItemId);
    expect((reservation as any)?.status).toBe('released');

    const claim = (pricingService as any).memoryCouponClaims.get(couponClaimId);
    expect(claim?.status).toBe('released');
  });

  it('8. Cancel Confirmed Order: pre-dispatch confirmed order cancellation releases stock', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'confirmed',
      sellableOnHand: 10,
      reservedQuantity: 2,
      quantity: 2,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'cancelled',
        reason: 'Out of stock on other requested modifications',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('cancelled');

    const balance = reservationService.getMemoryBalance(seed.variantId);
    expect(balance?.reserved_quantity).toBe(0);
  });

  it('9. Cancel Packed Order: pre-dispatch packed order can be cancelled and releases stock', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'packed',
      sellableOnHand: 10,
      reservedQuantity: 2,
      quantity: 2,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'cancelled',
        reason: 'Cancellation requested before courier pickup',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.fulfillmentStatus).toBe('cancelled');

    const balance = reservationService.getMemoryBalance(seed.variantId);
    expect(balance?.reserved_quantity).toBe(0);
  });

  it('10. Post-Dispatch Cancellation Forbidden: order with dispatched shipment rejects with 409', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'packed' });
    transitionService.markMemoryOrderDispatched(seed.orderId);

    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'cancelled',
        reason: 'Late cancellation after courier departed',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.details[0].code).toBe('CANCEL_DISPATCHED_ORDER_FORBIDDEN');
  });

  it('11. Repeat Cancellation: transitioning an already cancelled order returns 422 ILLEGAL_TRANSITION', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'cancelled' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Re-confirming cancelled order is forbidden',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('ILLEGAL_TRANSITION');
  });

  // =========================================================================
  // 5.4 Concurrency Guards & ETag
  // =========================================================================

  it('12. Missing If-Match Header: returns 428 PRECONDITION_REQUIRED', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Missing ETag transition attempt',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(428);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('PRECONDITION_REQUIRED');
  });

  it('13. Stale If-Match Header: returns 412 EDIT_CONFLICT', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'pending',
      revision: 2n,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const staleETag = '"order:test:1"';

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': staleETag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Stale ETag transition attempt',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(412);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('EDIT_CONFLICT');
  });

  it('14. Valid If-Match Header: succeeds and returns updated ETag matching revision', async () => {
    const seed = await seedOrder({
      fulfillmentStatus: 'pending',
      revision: 1n,
    });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Valid ETag transition',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['etag']).toBeDefined();
    expect(res.headers['etag']).toContain('2');
  });

  // =========================================================================
  // 5.5 Idempotency Replay Protocol
  // =========================================================================

  it('15. Idempotent Replay: repeating transition with same key returns 200 with Idempotency-Replayed header', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();
    const payload = {
      nextStatus: 'confirmed',
      reason: 'Standard customer phone confirmation',
      operationKey: opKey,
    };

    // First execution
    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });
    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.headers['idempotency-replayed']).toBeUndefined();

    // Replay with identical payload and stale initial ETag: must succeed and include Idempotency-Replayed
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag, // Now stale! But ADR-007 idempotency replay resolves first
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload,
    });

    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.headers['idempotency-replayed']).toBe('true');
    const replayBody = JSON.parse(replayRes.body);
    expect(replayBody.data.fulfillmentStatus).toBe('confirmed');
  });

  it('16. Payload Conflict on Idempotency Key: modified transition parameters return 409 IDEMPOTENCY_CONFLICT', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    // First execution: nextStatus = confirmed
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'First call reason',
        operationKey: opKey,
      },
    });

    // Conflicting call with same idempotency key: nextStatus = cancelled
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'cancelled',
        reason: 'Conflicting second call reason',
        operationKey: opKey,
      },
    });

    expect(conflictRes.statusCode).toBe(409);
    const body = JSON.parse(conflictRes.body);
    const err = body.error ?? body;
    expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('17. Operation Key Mismatch: body operationKey differing from header returns 422 VALIDATION_FAILED', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();

    const headerKey = randomUUID();
    const bodyKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': headerKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Mismatching keys',
        operationKey: bodyKey,
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.details[0].code).toBe('OPERATION_KEY_MISMATCH');
  });

  // =========================================================================
  // 5.6 Authorization & Permissions
  // =========================================================================

  it('18. Unauthorized Staff: staff lacking orders.manage receives 403 PERMISSION_DENIED', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Unauthorized attempt',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('PERMISSION_DENIED');
  });

  it('19. Unauthenticated Request: missing staff credentials receives 401 AUTH_REQUIRED', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();
    const opKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'if-match': seed.etag,
        'idempotency-key': opKey,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'No auth credentials',
        operationKey: opKey,
      },
    });

    expect(res.statusCode).toBe(401);
  });

  // =========================================================================
  // 5.7 Immutable Transition History (GET /admin/orders/:orderId/history)
  // =========================================================================

  it('20. History Retrieval: returns immutable chronological status event history', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();

    // Transition pending -> confirmed
    const opKey1 = randomUUID();
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey1,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Phone confirmation done',
        operationKey: opKey1,
      },
    });
    const etag1 = res1.headers['etag'] as string;

    // Transition confirmed -> processing
    const opKey2 = randomUUID();
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag1,
        'idempotency-key': opKey2,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'processing',
        reason: 'Moved to picking station',
        operationKey: opKey2,
      },
    });

    // Query history with orders.view staff token
    const historyRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${seed.orderId}/history`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId,
        origin,
      },
    });

    expect(historyRes.statusCode).toBe(200);
    const body = JSON.parse(historyRes.body);
    expect(body.data).toBeDefined();
    expect(body.data.length).toBe(3); // Placement event + confirmed event + processing event
    expect(body.data[0].nextStatus).toBe('processing');
    expect(body.data[0].reason).toBe('Moved to picking station');
    expect(body.data[1].nextStatus).toBe('confirmed');
    expect(body.data[2].nextStatus).toBe('pending');
  });

  it('21. Non-Existent Order History: querying unknown orderId returns 404 NOT_FOUND', async () => {
    const unknownId = randomUUID();

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${unknownId}/history`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId,
        origin,
      },
    });

    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    const err = body.error ?? body;
    expect(err.code).toBe('NOT_FOUND');
  });

  it('22. History Pagination: multiple transitions paginate accurately with cursor tokens', async () => {
    const seed = await seedOrder({ fulfillmentStatus: 'pending' });
    const csrf = await fetchCsrfToken();

    // 1. pending -> confirmed
    const opKey1 = randomUUID();
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': seed.etag,
        'idempotency-key': opKey1,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'confirmed',
        reason: 'Confirmed 1',
        operationKey: opKey1,
      },
    });
    const etag1 = res1.headers['etag'] as string;

    // 2. confirmed -> processing
    const opKey2 = randomUUID();
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${seed.orderId}/transitions`,
      headers: {
        'x-staff-id': staffOrdersManage.staffId,
        'if-match': etag1,
        'idempotency-key': opKey2,
        'x-csrf-token': csrf.token,
        cookie: csrf.cookie,
        origin,
      },
      payload: {
        nextStatus: 'processing',
        reason: 'Processing 2',
        operationKey: opKey2,
      },
    });

    // Query with limit=1
    const page1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${seed.orderId}/history?limit=1`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId,
        origin,
      },
    });

    expect(page1Res.statusCode).toBe(200);
    const page1Body = JSON.parse(page1Res.body);
    expect(page1Body.data.length).toBe(1);
    expect(page1Body.meta.pagination.hasMore).toBe(true);
    expect(page1Body.meta.pagination.nextCursor).toBeDefined();

    // Query second page using nextCursor
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/orders/${seed.orderId}/history?limit=1&cursor=${encodeURIComponent(page1Body.meta.pagination.nextCursor)}`,
      headers: {
        'x-staff-id': staffOrdersViewOnly.staffId,
        origin,
      },
    });

    expect(page2Res.statusCode).toBe(200);
    const page2Body = JSON.parse(page2Res.body);
    expect(page2Body.data.length).toBe(1);
    expect(page2Body.data[0].id).not.toBe(page1Body.data[0].id);
  });
});
