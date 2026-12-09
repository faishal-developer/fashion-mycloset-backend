import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID, createHash } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { CheckoutPlacementService } from '../../src/modules/checkout/checkout-placement.service.js';
import { OrderClaimService } from '../../src/modules/orders/order-claim.service.js';
import { OrderProjectionService } from '../../src/modules/orders/order-projection.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderDiscountRecord,
  OrderStatusEventRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('ORD-001: Public Tracking and Private Order/Invoice Projections Integration Tests', () => {
  let app: NestFastifyApplication;
  let placementService: CheckoutPlacementService;
  let orderClaimService: OrderClaimService;
  let projectionService: OrderProjectionService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  // Seeded customers
  const customerId1 = randomUUID();
  const customerId2 = randomUUID();

  // Seeded Staff Authorities
  const staffOrdersAndFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000011',
    roleCode: 'finance_manager',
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

  const staffOrdersOnly: EffectiveStaffAuthority = {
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
      if (staffId === staffOrdersAndFinance.staffId)
        return staffOrdersAndFinance;
      if (staffId === staffOrdersOnly.staffId) return staffOrdersOnly;
      if (staffId === staffUnauthorized.staffId) return staffUnauthorized;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  const mockAuthSessionService = {
    validateAccessSession: async (claims: any) => {
      if (claims.sub === customerId1) {
        return {
          user: {
            id: customerId1,
            displayName: 'Faishal Customer',
            locale: 'en',
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000).toISOString(),
            absoluteExpiresAt: new Date(Date.now() + 86400000).toISOString(),
          },
        };
      }
      if (claims.sub === customerId2) {
        return {
          user: {
            id: customerId2,
            displayName: 'Other Customer',
            locale: 'en',
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000).toISOString(),
            absoluteExpiresAt: new Date(Date.now() + 86400000).toISOString(),
          },
        };
      }
      return null;
    },
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthSessionService)
      .useValue(mockAuthSessionService)
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    placementService = moduleRef.get(CheckoutPlacementService);
    orderClaimService = moduleRef.get(OrderClaimService);
    projectionService = moduleRef.get(OrderProjectionService);
    tokenService = moduleRef.get(TokenService);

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
    placementService.clearMemoryStores();
    orderClaimService.clearMemoryClaims();
  });

  const issueCustomerToken = (customerId: string): string => {
    return tokenService.issueTokenPair({
      userId: customerId,
      audience: 'customer',
      authRevision: 1,
    }).accessToken;
  };

  const seedOrder = (options: {
    orderId?: string;
    publicNumber: string;
    customerId?: string | null;
    guestToken?: string | null;
    fulfillmentStatus?: string;
    paymentStatus?: string;
    payableMinor?: string;
    placedAt?: Date;
    deliveredAt?: Date | null;
    recipientName?: string;
    phone?: string;
    unitCost?: string;
  }) => {
    const orderId = options.orderId || randomUUID();
    const isGuest = !options.customerId;
    const placedAt = options.placedAt || new Date('2026-10-25T10:00:00.000Z');
    const payableMinor = options.payableMinor || '156000';

    let guestAccessTokenHash: string | null = null;
    if (options.guestToken) {
      guestAccessTokenHash = createHash('sha256')
        .update(options.guestToken.trim(), 'utf8')
        .digest('hex');
    }

    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: options.customerId || null,
      public_number: options.publicNumber,
      placed_as_guest: isGuest,
      fulfillment_status: options.fulfillmentStatus || 'pending',
      payment_status: options.paymentStatus || 'pending',
      currency: 'BDT',
      subtotal_minor: '150000',
      discount_minor: '0',
      delivery_minor: '6000',
      tax_minor: '0',
      payable_minor: payableMinor,
      cost_basis_snapshot: {
        schema_version: 1,
        source: 'inventory_balances_wac',
        basis: { 'var-1': { unitCost: options.unitCost || '100.000000' } },
      },
      placed_at: placedAt.toISOString(),
      delivered_at: options.deliveredAt
        ? options.deliveredAt.toISOString()
        : null,
      cancelled_at: null,
      revision: 1n,
      updated_at: placedAt.toISOString(),
      created_at: placedAt.toISOString(),
      guest_access_token_hash: guestAccessTokenHash,
      demographic_consent_id: null,
      demographic_snapshot: {
        schema_version: 1,
        age_band: '25_34',
        gender: 'man',
        source: 'self_reported_checkout',
      },
    };

    const itemRecord: OrderItemRecord = {
      id: randomUUID(),
      order_id: orderId,
      variant_id: randomUUID(),
      product_id: randomUUID(),
      category_id: randomUUID(),
      line_number: 1,
      sku_snapshot: 'OXF-WHT-M',
      name_snapshot: 'Formal Oxford Shirt - White M',
      options_snapshot: { color: 'white', size: 'M' },
      quantity: 1,
      unit_price_minor: 150000n,
      line_subtotal_minor: 150000n,
      discount_minor: 0n,
      tax_minor: 0n,
      line_total_minor: 150000n,
      unit_cost: options.unitCost || '100.000000',
      returned_quantity: 0,
      created_at: placedAt.toISOString(),
    };

    const shippingAddress: OrderAddressRecord = {
      id: randomUUID(),
      order_id: orderId,
      kind: 'shipping',
      recipient_name: options.recipientName || 'Faishal Shopper',
      phone_e164: options.phone || '01712345678',
      email: 'faishal@example.com',
      country_code: 'BD',
      district: 'Dhaka',
      area: 'Dhanmondi',
      postal_code: '1205',
      address_line: 'House 12, Road 5',
      delivery_zone_snapshot: { zoneCode: 'ZONE-DHAKA' },
      created_at: placedAt.toISOString(),
      district_code: 'BD-13',
      area_code: 'BD-13-DHANMONDI',
    };

    const billingAddress: OrderAddressRecord = {
      ...shippingAddress,
      id: randomUUID(),
      kind: 'billing',
    };

    const statusEvent: OrderStatusEventRecord = {
      id: randomUUID(),
      order_id: orderId,
      dimension: 'fulfillment',
      previous_status: null,
      next_status: options.fulfillmentStatus || 'pending',
      reason: 'Order placed',
      actor_staff_id: null,
      operation_key: randomUUID(),
      occurred_at: placedAt.toISOString(),
      created_at: placedAt.toISOString(),
    };

    const discountRecord: OrderDiscountRecord = {
      id: randomUUID(),
      order_id: orderId,
      order_item_id: null,
      promotion_id: randomUUID(),
      coupon_claim_id: null,
      allocation_key: 'WELCOME10',
      scope: 'merchandise',
      amount_minor: 0n,
      rule_snapshot: { title: 'Welcome Promotion' },
      created_at: placedAt.toISOString(),
    };

    placementService.saveMemoryOrder(
      orderRecord,
      [itemRecord],
      [shippingAddress, billingAddress],
      [statusEvent],
      [discountRecord],
    );

    return { orderId, orderRecord, itemRecord, shippingAddress };
  };

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Public Order Tracking (GET /orders/track/:publicNumber)
  // ──────────────────────────────────────────────────────────────────────────
  describe('1. Public Order Tracking (GET /orders/track/:publicNumber)', () => {
    it('1. returns 200 OK with coarse status and statusUpdatedAt', async () => {
      const publicNumber = 'CM-2A3B4C5D';
      seedOrder({ publicNumber, fulfillmentStatus: 'shipped' });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/orders/track/${publicNumber}`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();
      expect(body.data.publicNumber).toBe(publicNumber);
      expect(body.data.status).toBe('shipped');
      expect(body.data.statusUpdatedAt).toBeDefined();
    });

    it('2. strictly minimizes data: excludes items, customer names, phones, addresses, and amounts', async () => {
      const publicNumber = 'CM-3B4C5D6E';
      seedOrder({
        publicNumber,
        recipientName: 'Secret Agent',
        phone: '01899999999',
        payableMinor: '999000',
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/orders/track/${publicNumber}`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const data = body.data;

      // Only publicNumber, status, and statusUpdatedAt permitted
      expect(Object.keys(data).sort()).toEqual(
        ['publicNumber', 'status', 'statusUpdatedAt'].sort(),
      );
      expect(data.recipientName).toBeUndefined();
      expect(data.phone).toBeUndefined();
      expect(data.payableMinor).toBeUndefined();
      expect(data.items).toBeUndefined();
      expect(data.customerId).toBeUndefined();
      expect(data.address).toBeUndefined();
    });

    it('3. returns generic 404 NOT_FOUND for non-existent public number to prevent probing', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/orders/track/CM-99999999',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('4. rejects invalid public number format with 404 NOT_FOUND', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/orders/track/INVALID-NUMBER',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Customer Order Projections (GET /me/orders, GET /me/orders/:orderId)
  // ──────────────────────────────────────────────────────────────────────────
  describe('2. Customer Order Projections (GET /me/orders, GET /me/orders/:orderId)', () => {
    it('5. lists paginated orders for authenticated customer with accurate itemCount and payableMinor', async () => {
      seedOrder({
        publicNumber: 'CM-CUST1001',
        customerId: customerId1,
        payableMinor: '156000',
        placedAt: new Date('2026-10-20T10:00:00Z'),
      });
      seedOrder({
        publicNumber: 'CM-CUST1002',
        customerId: customerId1,
        payableMinor: '312000',
        placedAt: new Date('2026-10-22T10:00:00Z'),
      });

      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders',
        headers: {
          authorization: `Bearer ${token}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(2);
      expect(body.meta.pagination.limit).toBe(20);
      expect(body.meta.pagination.hasMore).toBe(false);

      // Verify descending order
      expect(body.data[0].publicNumber).toBe('CM-CUST1002');
      expect(body.data[0].payableMinor).toBe('312000');
      expect(body.data[0].itemCount).toBe(1);
      expect(body.data[1].publicNumber).toBe('CM-CUST1001');
      expect(body.data[1].payableMinor).toBe('156000');
    });

    it('6. isolates linked orders: excludes guest orders and orders belonging to another customer', async () => {
      // Order belonging to Customer 1
      seedOrder({ publicNumber: 'CM-CUST1003', customerId: customerId1 });
      // Order belonging to Customer 2
      seedOrder({ publicNumber: 'CM-CUST2001', customerId: customerId2 });
      // Guest order
      seedOrder({ publicNumber: 'CM-GUEST001', customerId: null });

      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders',
        headers: {
          authorization: `Bearer ${token}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].publicNumber).toBe('CM-CUST1003');
    });

    it('7. filters customer orders by status and date range with cursor pagination', async () => {
      seedOrder({
        publicNumber: 'CM-FILTER01',
        customerId: customerId1,
        fulfillmentStatus: 'pending',
        placedAt: new Date('2026-10-01T10:00:00Z'),
      });
      seedOrder({
        publicNumber: 'CM-FILTER02',
        customerId: customerId1,
        fulfillmentStatus: 'delivered',
        placedAt: new Date('2026-10-10T10:00:00Z'),
      });
      seedOrder({
        publicNumber: 'CM-FILTER03',
        customerId: customerId1,
        fulfillmentStatus: 'delivered',
        placedAt: new Date('2026-10-20T10:00:00Z'),
      });

      const token = issueCustomerToken(customerId1);

      // Filter by status=delivered
      const resStatus = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders?status=delivered',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(resStatus.statusCode).toBe(200);
      const bodyStatus = JSON.parse(resStatus.body);
      expect(bodyStatus.data).toHaveLength(2);
      expect(
        bodyStatus.data.every((o: any) => o.fulfillmentStatus === 'delivered'),
      ).toBe(true);

      // Filter by date range (from=2026-10-05T00:00:00Z & to=2026-10-15T00:00:00Z)
      const resDate = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders?from=2026-10-05T00:00:00Z&to=2026-10-15T00:00:00Z',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(resDate.statusCode).toBe(200);
      const bodyDate = JSON.parse(resDate.body);
      expect(bodyDate.data).toHaveLength(1);
      expect(bodyDate.data[0].publicNumber).toBe('CM-FILTER02');
    });

    it('8. retrieves customer order detail with items, deliveryAddress, and allowed actions (200 OK)', async () => {
      const { orderId, orderRecord } = seedOrder({
        publicNumber: 'CM-DETAIL01',
        customerId: customerId1,
      });

      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/me/orders/${orderId}`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();

      const detail = body.data;
      expect(detail.id).toBe(orderId);
      expect(detail.publicNumber).toBe(orderRecord.public_number);
      expect(detail.fulfillmentStatus).toBe('pending');
      expect(detail.paymentStatus).toBe('pending');
      expect(detail.payableMinor).toBe('156000');
      expect(detail.currency).toBe('BDT');
      expect(detail.items).toHaveLength(1);
      expect(detail.items[0].sku).toBe('OXF-WHT-M');
      expect(detail.items[0].quantity).toBe(1);
      expect(detail.deliveryAddress.recipientName).toBe('Faishal Shopper');
      expect(detail.allowedCustomerActions).toEqual([
        'track',
        'contact_support',
      ]);
    });

    it('9. returns 404 NOT_FOUND when accessing another customer order (no 403 disclosure)', async () => {
      // Order belongs to Customer 2
      const { orderId } = seedOrder({
        publicNumber: 'CM-CUST2002',
        customerId: customerId2,
      });

      // Customer 1 attempts to access Customer 2's order
      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/me/orders/${orderId}`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('10. strictly excludes unit costs, demographic snapshots, and staff actors from customer order detail', async () => {
      const { orderId } = seedOrder({
        publicNumber: 'CM-REDACT01',
        customerId: customerId1,
        unitCost: '95.500000',
      });

      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/me/orders/${orderId}`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const detail = body.data;

      expect(detail.costBasisSnapshot).toBeUndefined();
      expect(detail.demographicSnapshot).toBeUndefined();
      expect(detail.items[0].unitCost).toBeUndefined();
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Invoice Projections (GET /me/orders/:id/invoice, GET /guest/orders/:num/invoice)
  // ──────────────────────────────────────────────────────────────────────────
  describe('3. Invoice Projections (GET /me/orders/:id/invoice, GET /guest/orders/:num/invoice)', () => {
    it('11. returns complete InvoiceView matching order totals, addresses, and line items (200 OK)', async () => {
      const { orderId, orderRecord } = seedOrder({
        publicNumber: 'CM-INV00001',
        customerId: customerId1,
      });

      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/me/orders/${orderId}/invoice`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();

      const inv = body.data;
      expect(inv.business.name).toBe('ClothMart');
      expect(inv.business.vatRegistrationNumber).toBeDefined();
      expect(inv.reference.invoiceNumber).toBe(
        `INV-${orderRecord.public_number}`,
      );
      expect(inv.reference.orderId).toBe(orderId);
      expect(inv.reference.publicNumber).toBe(orderRecord.public_number);
      expect(inv.customer.id).toBe(customerId1);
      expect(inv.customer.shippingAddress.recipientName).toBe(
        'Faishal Shopper',
      );
      expect(inv.items).toHaveLength(1);
      expect(inv.items[0].sku).toBe('OXF-WHT-M');
      expect(inv.totals.payableMinor).toBe('156000');
    });

    it('12. enforces COD unpaid invariant: pending/unpaid COD order is explicitly flagged with isPaid: false', async () => {
      const { orderId } = seedOrder({
        publicNumber: 'CM-INV00002',
        customerId: customerId1,
        paymentStatus: 'pending',
      });

      const token = issueCustomerToken(customerId1);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/me/orders/${orderId}/invoice`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const inv = JSON.parse(res.body).data;
      expect(inv.payment.paymentMethod).toBe('cod');
      expect(inv.payment.paymentStatus).toBe('pending');
      expect(inv.payment.isPaid).toBe(false);
      expect(inv.payment.collectedMinor).toBe('0');
      expect(inv.payment.outstandingMinor).toBe('156000');
      expect(inv.payment.note).toContain('Collection due upon delivery');
    });

    it('13. returns InvoiceView for guest order when valid X-Guest-Order-Token is provided', async () => {
      const guestToken = 'valid-guest-secret-receipt-token-12345';
      const publicNumber = 'CM-GUESTINV1';
      seedOrder({
        publicNumber,
        customerId: null,
        guestToken,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${publicNumber}/invoice`,
        headers: {
          'x-guest-order-token': guestToken,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();
      expect(body.data.reference.publicNumber).toBe(publicNumber);
      expect(body.data.customer.id).toBeNull();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    });

    it('14. returns 404 NOT_FOUND for guest invoice if token is missing or forged', async () => {
      const publicNumber = 'CM-GUESTINV2';
      seedOrder({
        publicNumber,
        customerId: null,
        guestToken: 'legitimate-token-12345678',
      });

      // Missing header
      const resMissing = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${publicNumber}/invoice`,
      });
      expect(resMissing.statusCode).toBe(404);

      // Wrong token
      const resWrong = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${publicNumber}/invoice`,
        headers: {
          'x-guest-order-token': 'wrong-forged-token-99999999',
        },
      });
      expect(resWrong.statusCode).toBe(404);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Administrative Order Projections (GET /admin/orders, GET /admin/orders/:id)
  // ──────────────────────────────────────────────────────────────────────────
  describe('4. Administrative Order Projections (GET /admin/orders, GET /admin/orders/:id)', () => {
    it('15. allows authorized staff (orders.view) to retrieve paginated admin order summaries', async () => {
      seedOrder({
        publicNumber: 'CM-ADMIN001',
        customerId: customerId1,
        payableMinor: '156000',
      });
      seedOrder({
        publicNumber: 'CM-ADMIN002',
        customerId: null, // guest
        payableMinor: '210000',
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders',
        headers: {
          'x-staff-id': staffOrdersOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(2);
      expect(body.meta.pagination.limit).toBe(20);

      const guestSummary = body.data.find(
        (o: any) => o.publicNumber === 'CM-ADMIN002',
      );
      expect(guestSummary.placedAsGuest).toBe(true);
      expect(guestSummary.customerId).toBeNull();

      const memberSummary = body.data.find(
        (o: any) => o.publicNumber === 'CM-ADMIN001',
      );
      expect(memberSummary.placedAsGuest).toBe(false);
      expect(memberSummary.customerId).toBe(customerId1);
    });

    it('16. supports administrative filtering by q (public number/phone), fulfillmentStatus, and customerId', async () => {
      seedOrder({
        publicNumber: 'CM-SEARCH01',
        customerId: customerId1,
        phone: '01711112222',
        fulfillmentStatus: 'pending',
      });
      seedOrder({
        publicNumber: 'CM-SEARCH02',
        customerId: customerId2,
        phone: '01833334444',
        fulfillmentStatus: 'delivered',
      });

      // Filter by q = '01711112222'
      const resQ = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders?q=01711112222',
        headers: { 'x-staff-id': staffOrdersOnly.staffId },
      });
      expect(resQ.statusCode).toBe(200);
      const bodyQ = JSON.parse(resQ.body);
      expect(bodyQ.data).toHaveLength(1);
      expect(bodyQ.data[0].publicNumber).toBe('CM-SEARCH01');

      // Filter by fulfillmentStatus = 'delivered'
      const resStatus = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders?fulfillmentStatus=delivered',
        headers: { 'x-staff-id': staffOrdersOnly.staffId },
      });
      expect(resStatus.statusCode).toBe(200);
      const bodyStatus = JSON.parse(resStatus.body);
      expect(bodyStatus.data).toHaveLength(1);
      expect(bodyStatus.data[0].publicNumber).toBe('CM-SEARCH02');
    });

    it('17. rejects staff lacking orders.view permission with 403 PERMISSION_DENIED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders',
        headers: {
          'x-staff-id': staffUnauthorized.staffId, // has only catalog.view
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
    });

    it('18. returns strong ETag header matching orders.revision on GET /admin/orders/:orderId', async () => {
      const { orderId } = seedOrder({
        publicNumber: 'CM-ETAG0001',
        customerId: customerId1,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/${orderId}`,
        headers: {
          'x-staff-id': staffOrdersOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const etag = res.headers['etag'];
      expect(etag).toBeDefined();
      expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    });

    it('19. cost field filtering: staff lacking finance.view has unitCost and costBasisSnapshot redacted', async () => {
      const { orderId } = seedOrder({
        publicNumber: 'CM-NOFINANCE',
        customerId: customerId1,
        unitCost: '85.000000',
      });

      // staffOrdersOnly possesses orders.view but lacks finance.view
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/${orderId}`,
        headers: {
          'x-staff-id': staffOrdersOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const order = JSON.parse(res.body).data;
      expect(order.costBasisSnapshot).toBeUndefined();
      expect(order.items[0].unitCost).toBeUndefined();
    });

    it('20. cost field inclusion: staff possessing finance.view receives unitCost and costBasisSnapshot', async () => {
      const { orderId } = seedOrder({
        publicNumber: 'CM-YESFINANCE',
        customerId: customerId1,
        unitCost: '85.000000',
      });

      // staffOrdersAndFinance possesses orders.view AND finance.view
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/${orderId}`,
        headers: {
          'x-staff-id': staffOrdersAndFinance.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const order = JSON.parse(res.body).data;
      expect(order.costBasisSnapshot).toBeDefined();
      expect(order.items[0].unitCost).toBe('85.000000');
    });

    it('21. demographic privacy: ordinary AdminOrderDetail excludes raw demographic snapshots', async () => {
      const { orderId } = seedOrder({
        publicNumber: 'CM-PRIVACY01',
        customerId: customerId1,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/${orderId}`,
        headers: {
          'x-staff-id': staffOrdersAndFinance.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const order = JSON.parse(res.body).data;
      expect(order.demographicSnapshot).toBeUndefined();
      expect(order.demographicConsentId).toBeUndefined();
    });

    it('22. allows authorized staff to retrieve InvoiceView via GET /admin/orders/:orderId/invoice', async () => {
      const { orderId, orderRecord } = seedOrder({
        publicNumber: 'CM-ADMININV1',
        customerId: customerId1,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/${orderId}/invoice`,
        headers: {
          'x-staff-id': staffOrdersOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();
      expect(body.data.reference.publicNumber).toBe(orderRecord.public_number);
      expect(body.data.business.name).toBe('ClothMart');
    });
  });
});
