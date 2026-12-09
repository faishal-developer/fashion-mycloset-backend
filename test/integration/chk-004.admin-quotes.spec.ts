import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { CartService } from '../../src/modules/checkout/cart.service.js';
import { CheckoutQuoteService } from '../../src/modules/checkout/checkout-quote.service.js';
import { CheckoutPlacementService } from '../../src/modules/checkout/checkout-placement.service.js';
import { AdminOrderQuoteService } from '../../src/modules/checkout/admin-order-quote.service.js';
import { DeliveryService } from '../../src/modules/fulfillment/delivery.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import { ReturnsService } from '../../src/modules/returns/returns.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('CHK-004: Staff-Owned Manual and Exchange Quotes Integration Tests', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let quoteService: CheckoutQuoteService;
  let placementService: CheckoutPlacementService;
  let adminQuoteService: AdminOrderQuoteService;
  let deliveryService: DeliveryService;
  let pricingService: PricingService;
  let tokenService: TokenService;
  let returnsService: ReturnsService;

  const origin = 'http://localhost:3000';

  // Seeded test products & variants
  const productA = {
    id: randomUUID(),
    title: 'Formal Oxford Shirt',
    slug: 'formal-oxford-shirt',
    status: 'published' as const,
    categoryId: randomUUID(),
  };

  const variantA1 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'OXF-WHT-M',
    optionSignature: 'color:white|size:m',
    priceMinor: '150000', // 1,500 BDT
    status: 'active' as const,
    title: 'Formal Oxford Shirt - White M',
  };

  const variantInactive = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'OXF-WHT-XL',
    optionSignature: 'color:white|size:xl',
    priceMinor: '150000',
    status: 'inactive' as const,
    title: 'Formal Oxford Shirt - White XL (Inactive)',
  };

  // Test customer
  const customerId1 = randomUUID();

  // Dynamic permissions map for testing mid-flight revocations
  const staff1Permissions = new Set(['orders.create', 'customers.view']);

  // Staff Authorities
  const staffOrdersAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000011',
    roleCode: 'support_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: staff1Permissions,
    hasPermission: (code: string) => staff1Permissions.has(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => staff1Permissions.has(c)),
  };

  const staffOrdersOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'sales_rep',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.create']),
    hasPermission: (code: string) => code === 'orders.create',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'orders.create'),
  };

  const staffOther: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
    roleCode: 'sales_rep',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.create', 'customers.view']),
    hasPermission: (code: string) =>
      ['orders.create', 'customers.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['orders.create', 'customers.view'].includes(c)),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000004',
    userId: '00000000-0000-4000-8000-000000000014',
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
      if (staffId === staffOrdersAdmin.staffId) return staffOrdersAdmin;
      if (staffId === staffOrdersOnly.staffId) return staffOrdersOnly;
      if (staffId === staffOther.staffId) return staffOther;
      if (staffId === staffUnauthorized.staffId) return staffUnauthorized;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  const mockAuthSessionService = {
    validateAccessSession: async (claims: any) => {
      if (claims.sub === customerId1) {
        return {
          user: { id: customerId1, displayName: 'Customer One', locale: 'en' },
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

  // Delivery zone & rate
  const zoneId = randomUUID();
  const deliveryMethodCode = 'standard';

  const validShippingAddress = {
    recipientName: 'Faishal Shopper',
    phone: '01712345678',
    countryCode: 'BD' as const,
    district: 'Dhaka',
    area: 'Dhanmondi',
    addressLine: 'House 12, Road 5',
    districtCode: 'BD-13',
    areaCode: 'BD-13-DHANMONDI',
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

    cartService = moduleRef.get(CartService);
    quoteService = moduleRef.get(CheckoutQuoteService);
    placementService = moduleRef.get(CheckoutPlacementService);
    adminQuoteService = moduleRef.get(AdminOrderQuoteService);
    deliveryService = moduleRef.get(DeliveryService);
    pricingService = moduleRef.get(PricingService);
    tokenService = moduleRef.get(TokenService);
    returnsService = moduleRef.get(ReturnsService);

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
    // Restore default permissions
    staff1Permissions.clear();
    staff1Permissions.add('orders.create');
    staff1Permissions.add('customers.view');

    cartService.resetMemoryStore();
    quoteService.resetMemoryStore();
    placementService.clearMemoryStores();
    adminQuoteService.resetMemoryStore();
    deliveryService.resetMemoryStore();
    pricingService.resetMemoryStore();

    // Seed products & variants
    cartService.seedProduct(productA);
    cartService.seedVariant(variantA1);
    cartService.seedVariant(variantInactive);
    cartService.seedInventoryBalance({
      variantId: variantA1.id,
      sellableOnHand: 50,
      reservedQuantity: 0,
      weightedAverageCost: '100.000000',
    });
    cartService.seedInventoryBalance({
      variantId: variantInactive.id,
      sellableOnHand: 10,
      reservedQuantity: 0,
      weightedAverageCost: '100.000000',
    });

    // Seed delivery zone & rate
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
      method_code: deliveryMethodCode,
      base_minor: 6000, // 60 BDT
      per_kg_minor: 0,
      cod_fee_minor: 0,
      weight_tier_enabled: false,
      active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    deliveryService.seedMemoryVariant(variantA1.id, {
      weightGrams: 300,
      priceMinor: 150000,
    });
    deliveryService.seedMemoryVariant(variantInactive.id, {
      weightGrams: 300,
      priceMinor: 150000,
    });
  });

  const getCsrfToken = async (audience = 'staff'): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  };

  const createCustomerQuote = async () => {
    const csrf = await getCsrfToken('customer');
    const initRes = await app.inject({
      method: 'POST',
      url: '/api/v1/cart',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {},
    });
    const setCookie = initRes.headers['set-cookie'];
    const guestCookie = Array.isArray(setCookie)
      ? setCookie[0]
      : (setCookie as string);
    const etag = initRes.headers['etag'] as string;

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/cart/items/${variantA1.id}`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        cookie: guestCookie,
        'if-match': etag,
      },
      payload: { quantity: 1 },
    });
    expect(putRes.statusCode).toBe(200);
    const cart = JSON.parse(putRes.body);

    const quoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkout/quotes',
      headers: {
        origin,
        'x-csrf-token': csrf,
        'idempotency-key': randomUUID(),
        cookie: guestCookie,
      },
      payload: {
        cartRevision: cart.revision,
        shippingAddress: validShippingAddress,
        deliveryMethodCode,
        paymentMethod: 'cod',
      },
    });
    expect(quoteRes.statusCode).toBe(201);
    const quote = JSON.parse(quoteRes.body);
    return { quote, guestCookie };
  };

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Admin Quote Creation (POST /admin/orders/quotes)
  // ──────────────────────────────────────────────────────────────────────────
  describe('1. Admin Quote Creation (POST /admin/orders/quotes)', () => {
    it('1. creates admin quote for guest without customerId (201 Created)', async () => {
      const csrf = await getCsrfToken('staff');
      const idempotencyKey = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 2 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(201);
      const quote = JSON.parse(res.body);
      expect(quote.checkoutId).toBeDefined();
      expect(quote.quoteFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(quote.status).toBe('quoted');
      expect(quote.cartRevision).toBe('0');
      expect(quote.paymentMethod).toBe('cod');
      expect(quote.currency).toBe('BDT');
      expect(quote.totals.subtotalMinor).toBe('300000');
      expect(quote.totals.deliveryMinor).toBe('6000');
      expect(quote.totals.payableMinor).toBe('306000');
      expect(quote.items).toHaveLength(1);
      expect(quote.items[0].variantId).toBe(variantA1.id);
      expect(quote.items[0].quantity).toBe(2);

      // Verify non-impersonation: cart_id is null, initiated_by_staff_id set
      const attempt = quoteService.getMemoryCheckoutAttempt(quote.checkoutId)!;
      expect(attempt.cart_id).toBeNull();
      expect(attempt.initiated_by_staff_id).toBe(staffOrdersAdmin.staffId);
      expect(attempt.customer_id).toBeNull();
      expect(attempt.guest_subject_hash).toBeDefined();
    });

    it('2. creates admin quote with customerId when staff has customers.view (201 Created)', async () => {
      const csrf = await getCsrfToken('staff');
      const idempotencyKey = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          customerId: customerId1,
        },
      });

      expect(res.statusCode).toBe(201);
      const quote = JSON.parse(res.body);
      const attempt = quoteService.getMemoryCheckoutAttempt(quote.checkoutId)!;
      expect(attempt.customer_id).toBe(customerId1);
      expect(attempt.guest_subject_hash).toBeNull();
      expect(attempt.initiated_by_staff_id).toBe(staffOrdersAdmin.staffId);
    });

    it('3. rejects customer linking without customers.view permission with 403 PERMISSION_DENIED', async () => {
      const csrf = await getCsrfToken('staff');
      const idempotencyKey = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersOnly.staffId, // Lacks customers.view
          'idempotency-key': idempotencyKey,
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          customerId: customerId1,
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
      expect(body.error?.message).toContain('customers.view');
    });

    it('4. rejects couponCode in AdminQuoteInput with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          couponCode: 'DISCOUNT20',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)[0].code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('5. rejects cartRevision in AdminQuoteInput with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          cartRevision: '1',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)[0].code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('6. rejects unknown fields in AdminQuoteInput with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          unauthorizedExtraProp: 'malicious',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)[0].code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('7. validates item limits: rejects empty items and > 50 items with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken('staff');

      // Empty items
      const resEmpty = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      expect(resEmpty.statusCode).toBe(422);

      // 51 items
      const excessItems = Array.from({ length: 51 }, () => ({
        variantId: randomUUID(),
        quantity: 1,
      }));
      const resExcess = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: excessItems,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      expect(resExcess.statusCode).toBe(422);
    });

    it('8. rejects inactive or missing variant with 404/422', async () => {
      const csrf = await getCsrfToken('staff');

      // Missing variant
      const resMissing = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: randomUUID(), quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      expect(resMissing.statusCode).toBe(404);

      // Inactive variant
      const resInactive = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantInactive.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      expect(resInactive.statusCode).toBe(422);
    });

    it('17. enforces idempotent quote creation replay and payload conflict detection', async () => {
      const csrf = await getCsrfToken('staff');
      const idempotencyKey = randomUUID();

      const payload = {
        items: [{ variantId: variantA1.id, quantity: 1 }],
        shippingAddress: validShippingAddress,
        deliveryMethodCode,
        paymentMethod: 'cod',
      };

      // First call
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': idempotencyKey,
        },
        payload,
      });
      expect(res1.statusCode).toBe(201);
      const quote1 = JSON.parse(res1.body);

      // Replay with identical payload returns exact same quote
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': idempotencyKey,
        },
        payload,
      });
      expect(res2.statusCode).toBe(201);
      const quote2 = JSON.parse(res2.body);
      expect(quote2.checkoutId).toBe(quote1.checkoutId);
      expect(quote2.quoteFingerprint).toBe(quote1.quoteFingerprint);

      // Conflicting payload with same idempotency key returns 409 IDEMPOTENCY_CONFLICT
      const resConflict = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          ...payload,
          items: [{ variantId: variantA1.id, quantity: 3 }],
        },
      });
      expect(resConflict.statusCode).toBe(409);
      const conflictBody = JSON.parse(resConflict.body);
      expect(conflictBody.error?.code).toBe('IDEMPOTENCY_CONFLICT');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Admin Quote Read & Route Isolation (GET /admin/orders/quotes/:checkoutId)
  // ──────────────────────────────────────────────────────────────────────────
  describe('2. Admin Quote Read & Route Isolation (GET /admin/orders/quotes/:checkoutId)', () => {
    it('9. retrieves pending admin quote for the initiating staff member (200 OK)', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      const readRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}`,
        headers: {
          origin,
          'x-staff-id': staffOrdersAdmin.staffId,
        },
      });

      expect(readRes.statusCode).toBe(200);
      const body = JSON.parse(readRes.body);
      expect(body.checkoutId).toBe(quote.checkoutId);
      expect(body.quoteFingerprint).toBe(quote.quoteFingerprint);
      expect(body.totals.payableMinor).toBe(quote.totals.payableMinor);
    });

    it('10. requires customers.view permission to read admin quote associated with customer (403)', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          customerId: customerId1,
        },
      });
      const quote = JSON.parse(createRes.body);

      // Staff lacks customers.view
      staff1Permissions.delete('customers.view');

      const readRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}`,
        headers: {
          origin,
          'x-staff-id': staffOrdersAdmin.staffId,
        },
      });

      expect(readRes.statusCode).toBe(403);
      const body = JSON.parse(readRes.body);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
      expect(body.error?.message).toContain('customers.view');
    });

    it('11. cross-staff read/place returns 404 NOT_FOUND (no existence disclosure)', async () => {
      const csrf = await getCsrfToken('staff');
      // Created by staffOrdersAdmin
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      // Attempted read by different staff: staffOther
      const readRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}`,
        headers: {
          origin,
          'x-staff-id': staffOther.staffId,
        },
      });
      expect(readRes.statusCode).toBe(404);
      const readBody = JSON.parse(readRes.body);
      expect(readBody.error?.code).toBe('NOT_FOUND');

      // Attempted place by different staff: staffOther
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOther.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });
      expect(placeRes.statusCode).toBe(404);
      const placeBody = JSON.parse(placeRes.body);
      expect(placeBody.error?.code).toBe('NOT_FOUND');
    });

    it('12. customer route GET /checkout/quotes/:id rejects admin quote with 404 NOT_FOUND', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      // Customer route attempts to read admin quote
      const custReadRes = await app.inject({
        method: 'GET',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}`,
        headers: { origin },
      });
      expect(custReadRes.statusCode).toBe(404);
      const custBody = JSON.parse(custReadRes.body);
      expect(custBody.error?.code).toBe('NOT_FOUND');

      // Customer route attempts to place admin quote
      const custPlaceRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': await getCsrfToken('customer'),
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });
      expect(custPlaceRes.statusCode).toBe(404);
    });

    it('13. admin route GET /admin/orders/quotes/:id rejects customer quote with 404 NOT_FOUND', async () => {
      const { quote } = await createCustomerQuote();

      // Admin route attempts to read customer quote
      const adminReadRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}`,
        headers: {
          origin,
          'x-staff-id': staffOrdersAdmin.staffId,
        },
      });

      expect(adminReadRes.statusCode).toBe(404);
      const body = JSON.parse(adminReadRes.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Admin Order Placement (POST /admin/orders/quotes/:checkoutId/place)
  // ──────────────────────────────────────────────────────────────────────────
  describe('3. Admin Order Placement (POST /admin/orders/quotes/:checkoutId/place)', () => {
    it('14. places admin order atomically (201 Created) and reserves stock', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 2 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(placeRes.statusCode).toBe(201);
      const body = JSON.parse(placeRes.body);
      expect(body.data).toBeDefined();

      const order = body.data;
      expect(order.orderId).toBeDefined();
      expect(order.publicNumber).toMatch(/^CM-[2-9A-HJ-NP-Z]{8}$/);
      expect(order.fulfillmentStatus).toBe('pending');
      expect(order.paymentStatus).toBe('pending');
      expect(order.paymentMethod).toBe('cod');
      expect(order.payableMinor).toBe('306000');
      expect(order.currency).toBe('BDT');

      // Verify stock reservation in memory
      const bal = cartService.getMemoryBalance(variantA1.id)!;
      expect(bal.sellableOnHand).toBe(50);
      expect(bal.reservedQuantity).toBe(2);

      // Verify checkout attempt updated to submitted
      const attempt = quoteService.getMemoryCheckoutAttempt(quote.checkoutId)!;
      expect(attempt.status).toBe('submitted');
      expect((attempt.quote_snapshot as any).placement).toBeDefined();
      expect((attempt.quote_snapshot as any).placement.orderId).toBe(
        order.orderId,
      );
    });

    it('15. rejects forbidden fields (demographics, marketingConsent, campaignCode) in AdminPlaceOrderInput with 422', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      // Demographics field injected
      const resDemographics = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
          demographics: { ageBand: '25-34', gender: 'male' },
        },
      });
      expect(resDemographics.statusCode).toBe(422);
      const dBody = JSON.parse(resDemographics.body);
      expect(dBody.error?.code).toBe('VALIDATION_FAILED');
      expect((dBody.error?.details ?? dBody.details)[0].code).toBe(
        'UNKNOWN_FIELD',
      );

      // Marketing consent injected
      const resMarketing = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
          marketingConsent: { emailConsent: true },
        },
      });
      expect(resMarketing.statusCode).toBe(422);

      // Campaign code injected
      const resCampaign = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
          campaignCode: 'SUMMER_DEAL',
        },
      });
      expect(resCampaign.statusCode).toBe(422);
    });

    it('16. enforces mid-retry permission revocation: rejects placement if permissions revoked (403)', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          customerId: customerId1,
        },
      });
      const quote = JSON.parse(createRes.body);

      // Revoke customers.view before placement attempt
      staff1Permissions.delete('customers.view');

      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(placeRes.statusCode).toBe(403);
      const body = JSON.parse(placeRes.body);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
      expect(body.error?.message).toContain('customers.view');
    });

    it('18. enforces placement idempotency replay with Idempotency-Replayed header and payload conflict check', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      const placeKey = randomUUID();
      const placePayload = {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      };

      // First place call -> 201 Created
      const place1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': placeKey,
        },
        payload: placePayload,
      });
      expect(place1.statusCode).toBe(201);
      expect(place1.headers['idempotency-replayed']).toBeUndefined();
      const order1 = JSON.parse(place1.body).data;

      // Replay with identical key + payload -> 201 Created with Idempotency-Replayed: true
      const place2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': placeKey,
        },
        payload: placePayload,
      });
      expect(place2.statusCode).toBe(201);
      expect(place2.headers['idempotency-replayed']).toBe('true');
      const order2 = JSON.parse(place2.body).data;
      expect(order2.orderId).toBe(order1.orderId);
      expect(order2.publicNumber).toBe(order1.publicNumber);

      // Replay with modified payload -> 409 IDEMPOTENCY_CONFLICT
      const placeConflict = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': placeKey,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v2', // altered
        },
      });
      expect(placeConflict.statusCode).toBe(409);
      const conflictBody = JSON.parse(placeConflict.body);
      expect(conflictBody.error?.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('19. rejects placement when sellable stock is depleted with 409 STOCK_UNAVAILABLE', async () => {
      const csrf = await getCsrfToken('staff');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 50 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });
      const quote = JSON.parse(createRes.body);

      // Another order reserves 1 unit, leaving 49 available
      cartService.adjustMemoryBalanceReservedQuantity(variantA1.id, 1);

      // Admin placement attempts to reserve 50 units -> 409 STOCK_UNAVAILABLE
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(placeRes.statusCode).toBe(409);
      const body = JSON.parse(placeRes.body);
      expect(body.error?.code).toBe('STOCK_UNAVAILABLE');
    });

    it('20. links replacement order to return record when replacementForReturnId is provided', async () => {
      const csrf = await getCsrfToken('staff');
      const replacementForReturnId = randomUUID();
      returnsService.seedMemoryReturn({
        id: replacementForReturnId,
        order_id: randomUUID(),
        requested_by_customer_id: null,
        handled_by_staff_id: staffOrdersAdmin.staffId,
        replacement_order_id: null,
        kind: 'exchange',
        status: 'approved',
        reason: 'Exchange sizing',
        received_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      });

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/orders/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          items: [{ variantId: variantA1.id, quantity: 1 }],
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          replacementForReturnId,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const quote = JSON.parse(createRes.body);

      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffOrdersAdmin.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });
      expect(placeRes.statusCode).toBe(201);
      const placedOrder = JSON.parse(placeRes.body).data;

      // Verify replacement link is stored
      const linkedOrderId = adminQuoteService.getReplacementOrderLink(
        replacementForReturnId,
      );
      expect(linkedOrderId).toBe(placedOrder.orderId);
    });
  });
});
