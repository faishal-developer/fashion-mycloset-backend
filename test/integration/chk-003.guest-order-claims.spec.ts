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
import { OrderClaimService } from '../../src/modules/orders/order-claim.service.js';
import { DeliveryService } from '../../src/modules/fulfillment/delivery.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('CHK-003: Guest Receipt Replay, Private Claims and Support Proof', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let quoteService: CheckoutQuoteService;
  let placementService: CheckoutPlacementService;
  let orderClaimService: OrderClaimService;
  let deliveryService: DeliveryService;
  let pricingService: PricingService;
  let tokenService: TokenService;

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

  // Test customers
  const customerId1 = randomUUID();
  const customerId2 = randomUUID();
  const customerId3 = randomUUID();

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
      if (claims.sub === customerId2) {
        return {
          user: { id: customerId2, displayName: 'Customer Two', locale: 'en' },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000).toISOString(),
            absoluteExpiresAt: new Date(Date.now() + 86400000).toISOString(),
          },
        };
      }
      if (claims.sub === customerId3) {
        return {
          user: {
            id: customerId3,
            displayName: 'Customer Three',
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

  // Staff Authorities
  const staffSupportAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000011',
    roleCode: 'support_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['customers.view', 'customers.manage']),
    hasPermission: (code: string) =>
      ['customers.view', 'customers.manage'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['customers.view', 'customers.manage'].includes(c)),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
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
      if (staffId === staffSupportAdmin.staffId) return staffSupportAdmin;
      if (staffId === staffUnauthorized.staffId) return staffUnauthorized;
      throw new Error(`Unknown test staffId: ${staffId}`);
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
    orderClaimService = moduleRef.get(OrderClaimService);
    deliveryService = moduleRef.get(DeliveryService);
    pricingService = moduleRef.get(PricingService);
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
    cartService.resetMemoryStore();
    quoteService.resetMemoryStore();
    placementService.clearMemoryStores();
    orderClaimService.clearMemoryClaims();
    deliveryService.resetMemoryStore();
    pricingService.resetMemoryStore();

    // Seed products & variants
    cartService.seedProduct(productA);
    cartService.seedVariant(variantA1);
    cartService.seedInventoryBalance({
      variantId: variantA1.id,
      sellableOnHand: 50,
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
  });

  const getCsrfToken = async (audience = 'customer'): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  };

  const issueCustomerToken = (customerId: string): string => {
    return tokenService.issueTokenPair({
      userId: customerId,
      audience: 'customer',
      authRevision: 1,
    }).accessToken;
  };

  const createAndPlaceGuestOrder = async () => {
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

    const placeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'idempotency-key': randomUUID(),
        cookie: guestCookie,
      },
      payload: {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      },
    });
    expect(placeRes.statusCode).toBe(201);
    const placedOrder = JSON.parse(placeRes.body).data;

    return {
      placedOrder,
      quote,
      guestCookie,
      csrf,
    };
  };

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Customer Self-Claim (POST /me/order-claims)
  // ──────────────────────────────────────────────────────────────────────────
  describe('1. Customer Self-Claim (POST /me/order-claims)', () => {
    it('claims guest order with valid receiptToken proof, links customer, and persists claim', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });

      expect(claimRes.statusCode).toBe(200);
      const body = JSON.parse(claimRes.body);
      expect(body.data).toBeDefined();

      const detail = body.data;
      expect(detail.id).toBe(placedOrder.orderId);
      expect(detail.publicNumber).toBe(placedOrder.publicNumber);
      expect(detail.fulfillmentStatus).toBe('pending');
      expect(detail.paymentStatus).toBe('pending');
      expect(detail.payableMinor).toBe('156000');
      expect(detail.currency).toBe('BDT');
      expect(detail.itemCount).toBe(1);
      expect(detail.items).toHaveLength(1);
      expect(detail.items[0].sku).toBe('OXF-WHT-M');
      expect(detail.items[0].quantity).toBe(1);
      expect(detail.deliveryAddress.recipientName).toBe('Faishal Shopper');
      expect(detail.allowedCustomerActions).toEqual([
        'track',
        'contact_support',
      ]);

      // In-memory verification: order updated & claim recorded
      const memoryOrder = placementService.getMemoryOrder(placedOrder.orderId)!;
      expect(memoryOrder.customer_id).toBe(customerId1);
      expect(memoryOrder.guest_access_token_hash).toBeNull();

      const claimRecord = orderClaimService.getMemoryClaim(placedOrder.orderId);
      expect(claimRecord).toBeDefined();
      expect(claimRecord?.customer_id).toBe(customerId1);
      expect(claimRecord?.order_id).toBe(placedOrder.orderId);
    });

    it('rejects claim when receipt token is incorrect or forged (returns 404 NOT_FOUND)', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: 'forged-token-that-is-long-enough-12345678',
        },
      });

      expect(claimRes.statusCode).toBe(404);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('NOT_FOUND');

      // Verify order remains guest-owned
      const memoryOrder = placementService.getMemoryOrder(placedOrder.orderId)!;
      expect(memoryOrder.customer_id).toBeNull();
      expect(memoryOrder.guest_access_token_hash).not.toBeNull();
      expect(
        orderClaimService.getMemoryClaim(placedOrder.orderId),
      ).toBeUndefined();
    });

    it('rejects claim for non-existent public number with 404 NOT_FOUND', async () => {
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: 'CM-XXXXXXXX',
          receiptToken: 'valid-length-token-123456789012345678',
        },
      });

      expect(claimRes.statusCode).toBe(404);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('rejects reassignment if order already belongs to another registered customer with 409 RESOURCE_IN_USE', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token1 = issueCustomerToken(customerId1);
      const token2 = issueCustomerToken(customerId2);
      const csrf = await getCsrfToken('customer');

      // 1. Customer 1 successfully claims order
      const claim1Res = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token1}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });
      expect(claim1Res.statusCode).toBe(200);

      // 2. Customer 2 attempts to claim already assigned order
      const claim2Res = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token2}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });

      expect(claim2Res.statusCode).toBe(409);
      const body = JSON.parse(claim2Res.body);
      expect(body.error?.code).toBe('RESOURCE_IN_USE');

      // Ownership remains Customer 1
      const memoryOrder = placementService.getMemoryOrder(placedOrder.orderId)!;
      expect(memoryOrder.customer_id).toBe(customerId1);
    });

    it('re-claiming by the SAME customer returns idempotent 200 OK without errors', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token1 = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      // First claim
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token1}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });
      expect(res1.statusCode).toBe(200);

      // Second idempotent claim
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token1}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });
      expect(res2.statusCode).toBe(200);
      const body2 = JSON.parse(res2.body);
      expect(body2.data.id).toBe(placedOrder.orderId);
      expect(body2.data.publicNumber).toBe(placedOrder.publicNumber);
    });

    it('handles concurrent claim race between two customers: exactly one succeeds (200) and one gets 409', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token1 = issueCustomerToken(customerId1);
      const token2 = issueCustomerToken(customerId2);
      const csrf = await getCsrfToken('customer');

      const [res1, res2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/v1/me/order-claims',
          headers: {
            origin,
            'x-csrf-token': csrf,
            authorization: `Bearer ${token1}`,
          },
          payload: {
            publicNumber: placedOrder.publicNumber,
            receiptToken: placedOrder.receiptToken,
          },
        }),
        app.inject({
          method: 'POST',
          url: '/api/v1/me/order-claims',
          headers: {
            origin,
            'x-csrf-token': csrf,
            authorization: `Bearer ${token2}`,
          },
          payload: {
            publicNumber: placedOrder.publicNumber,
            receiptToken: placedOrder.receiptToken,
          },
        }),
      ]);

      const statusCodes = [res1.statusCode, res2.statusCode].sort(
        (a, b) => a - b,
      );
      expect(statusCodes).toEqual([200, 409]);

      // Exactly one claim recorded
      const claimRecord = orderClaimService.getMemoryClaim(placedOrder.orderId);
      expect(claimRecord).toBeDefined();
    });

    it('rejects unknown payload fields with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
          customerId: customerId1, // Client trying to inject customerId
        },
      });

      expect(claimRes.statusCode).toBe(422);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)[0].code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('validates publicNumber format and receiptToken length bounds', async () => {
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      // Invalid publicNumber format
      const resBadNumber = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: 'INVALID-NUMBER-123',
          receiptToken: 'valid-length-token-123456789012345678',
        },
      });
      expect(resBadNumber.statusCode).toBe(422);

      // Too short receiptToken (< 16 characters)
      const resShortToken = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: 'CM-23456789',
          receiptToken: 'short-token',
        },
      });
      expect(resShortToken.statusCode).toBe(422);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Capability Revocation & Guest Access Cutoff
  // ──────────────────────────────────────────────────────────────────────────
  describe('2. Capability Revocation & Guest Access Cutoff', () => {
    it('permanently cuts off private guest order reads after customer claim', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      // 1. Before claim: guest reads order using X-Guest-Order-Token
      const beforeClaimRes = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${placedOrder.publicNumber}`,
        headers: {
          origin,
          'x-guest-order-token': placedOrder.receiptToken,
        },
      });
      expect(beforeClaimRes.statusCode).toBe(200);

      // 2. Customer claims order
      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });
      expect(claimRes.statusCode).toBe(200);

      // 3. After claim: repeating guest read returns 404 NOT_FOUND
      const afterClaimRes = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${placedOrder.publicNumber}`,
        headers: {
          origin,
          'x-guest-order-token': placedOrder.receiptToken,
        },
      });
      expect(afterClaimRes.statusCode).toBe(404);
      const body = JSON.parse(afterClaimRes.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('permanently cuts off submitted quote reads for old guest context after claim', async () => {
      const { placedOrder, quote, guestCookie } =
        await createAndPlaceGuestOrder();
      const token = issueCustomerToken(customerId1);
      const csrf = await getCsrfToken('customer');

      // 1. Before claim: guest can read submitted quote
      const readBeforeRes = await app.inject({
        method: 'GET',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}`,
        headers: {
          origin,
          cookie: guestCookie,
        },
      });
      expect(readBeforeRes.statusCode).toBe(200);

      // 2. Customer claims order
      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });
      expect(claimRes.statusCode).toBe(200);

      // 3. After claim: old guest reading quote returns 404 NOT_FOUND
      const readAfterRes = await app.inject({
        method: 'GET',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}`,
        headers: {
          origin,
          cookie: guestCookie,
        },
      });
      expect(readAfterRes.statusCode).toBe(404);
    });

    it('permanently cuts off quote replays for old guest context after claim', async () => {
      const { placedOrder, quote, guestCookie, csrf } =
        await createAndPlaceGuestOrder();
      const token = issueCustomerToken(customerId1);

      // 1. Customer claims order
      const claimRes = await app.inject({
        method: 'POST',
        url: '/api/v1/me/order-claims',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
        },
        payload: {
          publicNumber: placedOrder.publicNumber,
          receiptToken: placedOrder.receiptToken,
        },
      });
      expect(claimRes.statusCode).toBe(200);

      // 2. Old guest attempting to replay place on claimed quote returns 404 NOT_FOUND
      const replayRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: guestCookie,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });
      expect(replayRes.statusCode).toBe(404);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Private Guest Order Proof Helper (GET /guest/orders/:publicNumber)
  // ──────────────────────────────────────────────────────────────────────────
  describe('3. Private Guest Order Proof Helper (GET /guest/orders/:publicNumber)', () => {
    it('returns sanitized order details with Cache-Control: no-store and Referrer-Policy: no-referrer', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${placedOrder.publicNumber}`,
        headers: {
          origin,
          'x-guest-order-token': placedOrder.receiptToken,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');

      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();

      const detail = body.data;
      expect(detail.id).toBe(placedOrder.orderId);
      expect(detail.publicNumber).toBe(placedOrder.publicNumber);
      expect(detail.payableMinor).toBe('156000');
      expect(detail.items).toHaveLength(1);
      expect(detail.deliveryAddress.phone).toBe('01712345678');

      // Invariants: sensitive cost basis, internal demographic snapshot, staff actors must NOT be leaked
      expect((detail as any).costBasisSnapshot).toBeUndefined();
      expect((detail as any).base_cost_minor).toBeUndefined();
      expect((detail as any).weightedAverageCost).toBeUndefined();
      expect((detail as any).demographicSnapshot).toBeUndefined();
      expect((detail as any).internalNotes).toBeUndefined();
      expect((detail as any).staffActor).toBeUndefined();
    });

    it('returns 404 NOT_FOUND when X-Guest-Order-Token header is missing', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${placedOrder.publicNumber}`,
        headers: { origin },
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('returns 404 NOT_FOUND when X-Guest-Order-Token header is invalid', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/guest/orders/${placedOrder.publicNumber}`,
        headers: {
          origin,
          'x-guest-order-token': 'wrong-token-not-matching-receipt-hash',
        },
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Support-Assisted Order Claim (POST /admin/customers/:customerId/order-claims)
  // ──────────────────────────────────────────────────────────────────────────
  describe('4. Support-Assisted Order Claim (POST /admin/customers/:customerId/order-claims)', () => {
    it('allows authorized staff to claim guest order on customer behalf with audit review', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const csrf = await getCsrfToken('staff');

      const claimRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Customer lost phone access and cannot claim via SMS receipt',
          evidenceSummary: 'Customer verified NID in person at Gulshan branch',
        },
      });

      expect(claimRes.statusCode).toBe(200);
      const body = JSON.parse(claimRes.body);
      expect(body.data).toBeDefined();
      expect(body.data.id).toBe(placedOrder.orderId);
      expect(body.data.publicNumber).toBe(placedOrder.publicNumber);

      // In-memory verification
      const memoryOrder = placementService.getMemoryOrder(placedOrder.orderId)!;
      expect(memoryOrder.customer_id).toBe(customerId1);
      expect(memoryOrder.guest_access_token_hash).toBeNull();

      const claimRecord = orderClaimService.getMemoryClaim(placedOrder.orderId);
      expect(claimRecord).toBeDefined();
      expect(claimRecord?.customer_id).toBe(customerId1);
    });

    it('rejects staff lacking customers.manage permission with 403 PERMISSION_DENIED', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const csrf = await getCsrfToken('staff');

      const claimRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffUnauthorized.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Unauthorized support claim attempt',
          evidenceSummary: 'None provided',
        },
      });

      expect(claimRes.statusCode).toBe(403);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
    });

    it('rejects unauthenticated staff caller with 401 AUTH_REQUIRED', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const csrf = await getCsrfToken('staff');

      const claimRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Missing credentials attempt',
          evidenceSummary: 'None',
        },
      });

      expect(claimRes.statusCode).toBe(401);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('AUTH_REQUIRED');
    });

    it('rejects support claim reassignment when order already belongs to another customer with 409 RESOURCE_IN_USE', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const csrf = await getCsrfToken('staff');

      // 1. Staff assigns order to Customer 1
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Initial assignment to customer 1',
          evidenceSummary: 'Verified via support call',
        },
      });
      expect(res1.statusCode).toBe(200);

      // 2. Staff attempts to reassign the same order to Customer 2
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId2}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Reassign attempt to customer 2',
          evidenceSummary: 'Customer 2 disputed ownership',
        },
      });
      expect(res2.statusCode).toBe(409);
      const body2 = JSON.parse(res2.body);
      expect(body2.error?.code).toBe('RESOURCE_IN_USE');

      // 3. Staff re-claiming for the SAME customer (Customer 1) returns idempotent 200 OK
      const res3 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Re-claiming for same customer 1',
          evidenceSummary: 'Verified same customer',
        },
      });
      expect(res3.statusCode).toBe(200);
    });

    it('rejects evidenceSummary exceeding 1000 characters with 422 VALIDATION_FAILED', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const csrf = await getCsrfToken('staff');

      const tooLongEvidence = 'x'.repeat(1001);

      const claimRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Test evidence length limits',
          evidenceSummary: tooLongEvidence,
        },
      });

      expect(claimRes.statusCode).toBe(422);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)[0].code).toBe(
        'MAX_LENGTH_EXCEEDED',
      );
    });

    it('rejects unknown fields in support claim payload with 422 VALIDATION_FAILED', async () => {
      const { placedOrder } = await createAndPlaceGuestOrder();
      const csrf = await getCsrfToken('staff');

      const claimRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: placedOrder.orderId,
          method: 'support_review',
          reason: 'Valid reason',
          evidenceSummary: 'Valid evidence summary',
          rawToken: 'dangerous-token-copy', // Unknown field
        },
      });

      expect(claimRes.statusCode).toBe(422);
      const body = JSON.parse(claimRes.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)[0].code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('validates orderId UUID format and method enum', async () => {
      const csrf = await getCsrfToken('staff');

      // Invalid UUID
      const resBadId = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: 'not-a-uuid',
          method: 'support_review',
          reason: 'Valid reason',
          evidenceSummary: 'Valid evidence',
        },
      });
      expect(resBadId.statusCode).toBe(422);

      // Invalid method enum
      const resBadMethod = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/customers/${customerId1}/order-claims`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffSupportAdmin.staffId,
        },
        payload: {
          orderId: randomUUID(),
          method: 'automatic', // Invalid enum value
          reason: 'Valid reason',
          evidenceSummary: 'Valid evidence',
        },
      });
      expect(resBadMethod.statusCode).toBe(422);
    });
  });
});
