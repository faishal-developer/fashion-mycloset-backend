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
import { DeliveryService } from '../../src/modules/fulfillment/delivery.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { CART_CONSTANTS } from '../../src/modules/checkout/cart.constants.js';

describe('CHK-001: Immutable Authoritative Quotes and Owner-Bound Reads', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let quoteService: CheckoutQuoteService;
  let deliveryService: DeliveryService;
  let pricingService: PricingService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  // Seeded test products & variants
  const productA = {
    id: randomUUID(),
    title: 'Oxford Cotton Shirt',
    slug: 'oxford-cotton-shirt',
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
    title: 'Oxford Cotton Shirt - White M',
  };

  const variantA2 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'OXF-BLU-L',
    optionSignature: 'color:blue|size:l',
    priceMinor: '160000', // 1,600 BDT
    status: 'active' as const,
    title: 'Oxford Cotton Shirt - Blue L',
  };

  // Mock customers
  const customerId1 = randomUUID();
  const customerId2 = randomUUID();

  const mockAuthSessionService = {
    validateAccessSession: async (claims: any) => {
      if (claims.sub === customerId1) {
        return {
          user: {
            id: customerId1,
            displayName: 'Test Customer 1',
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
            displayName: 'Test Customer 2',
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
      .compile();

    cartService = moduleRef.get(CartService);
    quoteService = moduleRef.get(CheckoutQuoteService);
    deliveryService = moduleRef.get(DeliveryService);
    pricingService = moduleRef.get(PricingService);
    tokenService = moduleRef.get(TokenService);

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    cartService.resetMemoryStore();
    quoteService.resetMemoryStore();
    deliveryService.resetMemoryStore();
    pricingService.resetMemoryStore();

    // Seed products & variants
    cartService.seedProduct(productA);
    cartService.seedVariant(variantA1);
    cartService.seedVariant(variantA2);
    cartService.seedInventoryBalance({
      variantId: variantA1.id,
      sellableOnHand: 50,
      reservedQuantity: 0,
    });
    cartService.seedInventoryBalance({
      variantId: variantA2.id,
      sellableOnHand: 50,
      reservedQuantity: 0,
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
    deliveryService.seedMemoryVariant(variantA2.id, {
      weightGrams: 300,
      priceMinor: 160000,
    });
  });

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=customer',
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

  const createGuestCartWithItem = async (): Promise<{
    guestCookie: string;
    cartRevision: number;
  }> => {
    const csrf = await getCsrfToken();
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
      payload: { quantity: 2 },
    });
    expect(putRes.statusCode).toBe(200);
    const cartBody = JSON.parse(putRes.body);
    return {
      guestCookie,
      cartRevision: cartBody.revision,
    };
  };

  const createCustomerCartWithItem = async (
    customerId: string,
  ): Promise<{ token: string; cartRevision: number }> => {
    const token = issueCustomerToken(customerId);
    const csrf = await getCsrfToken();

    const initRes = await app.inject({
      method: 'POST',
      url: '/api/v1/cart',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${token}`,
      },
      payload: {},
    });
    const etag = initRes.headers['etag'] as string;

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/cart/items/${variantA1.id}`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${token}`,
        'if-match': etag,
      },
      payload: { quantity: 1 },
    });
    expect(putRes.statusCode).toBe(200);
    const cartBody = JSON.parse(putRes.body);
    return {
      token,
      cartRevision: cartBody.revision,
    };
  };

  describe('1. Idempotency-Key & Header Validation', () => {
    it('rejects quote creation without Idempotency-Key header with 422 VALIDATION_FAILED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      const details = body.error?.details ?? body.details;
      expect(details[0].field).toBe('idempotency-key');
      expect(details[0].code).toBe('REQUIRED_FIELD');
    });

    it('rejects quote creation with malformed non-UUID Idempotency-Key with 422 VALIDATION_FAILED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': 'not-a-valid-uuid-key',
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      const details = body.error?.details ?? body.details;
      expect(details[0].field).toBe('idempotency-key');
      expect(details[0].code).toBe('INVALID_UUID');
    });
  });

  describe('2. Payload & Input Contract Validation', () => {
    it('rejects unknown root fields with 422 VALIDATION_FAILED and UNKNOWN_FIELD detail', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          unapprovedExtraField: 'malicious-data',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      const details = body.error?.details ?? body.details;
      expect(details[0].code).toBe('UNKNOWN_FIELD');
      expect(details[0].field).toBe('unapprovedExtraField');
    });

    it('strictly rejects non-cod payment methods with 422 PAYMENT_METHOD_UNSUPPORTED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'bkash', // only 'cod' permitted
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      const details = body.error?.details ?? body.details;
      expect(details[0].code).toBe('PAYMENT_METHOD_UNSUPPORTED');
    });

    it('rejects non-BD countryCode with 422 INVALID_COUNTRY', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision,
          shippingAddress: {
            ...validShippingAddress,
            countryCode: 'US',
          },
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      const details = body.error?.details ?? body.details;
      expect(details[0].code).toBe('INVALID_COUNTRY');
    });

    it('rejects invalid Bangladesh phone number with 422 INVALID_PHONE', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision,
          shippingAddress: {
            ...validShippingAddress,
            phone: '123456', // Invalid BD phone
          },
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      const details = body.error?.details ?? body.details;
      expect(details[0].code).toBe('INVALID_PHONE');
    });

    it('rejects guest submitting couponCode with 403 CUSTOMER_REQUIRED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          couponCode: 'WELCOME10',
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('CUSTOMER_REQUIRED');
    });
  });

  describe('3. Cart Eligibility & Revision Consumption Guards', () => {
    it('rejects quote creation on empty cart with 422 CART_EMPTY', async () => {
      const csrf = await getCsrfToken();
      // Initialize an empty cart without adding items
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

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision: 1,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      const details = body.error?.details ?? body.details;
      expect(details[0].code).toBe('CART_EMPTY');
    });

    it('rejects stale cartRevision with 409 QUOTE_CHANGED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      // Submit stale revision (e.g. cartRevision - 1)
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision: cartRevision + 1, // Stale/mismatched revision
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('QUOTE_CHANGED');
    });

    it('rejects converted cart with 409 CART_ALREADY_CONVERTED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      // Resolve cart and mark converted in CartService
      const ctx = await cartService.resolveCallerContext({
        headers: { cookie: guestCookie },
      } as any);
      const cart = await cartService.resolveOrCreateActiveCart(ctx, false);
      expect(cart).toBeDefined();
      await cartService.markCartConverted(cart!.id, cart!.revision);

      // Now attempt quote
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('CART_ALREADY_CONVERTED');
    });
  });

  describe('4. Authoritative Calculation, Totals & Zero Stock Reservation', () => {
    it('creates immutable quote with authoritative pricing, delivery, and fingerprint without stock reservation', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();
      const key = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': key,
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);

      expect(body.checkoutId).toBeDefined();
      expect(body.quoteFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(body.status).toBe('quoted');
      expect(body.currency).toBe('BDT');
      expect(body.paymentMethod).toBe('cod');
      expect(body.cartRevision).toBe(String(cartRevision));

      // Items: 2 * 1,500 BDT = 3,000 BDT = 300,000 minor
      expect(body.items).toHaveLength(1);
      expect(body.items[0].variantId).toBe(variantA1.id);
      expect(body.items[0].quantity).toBe(2);
      expect(body.items[0].unitPriceMinor).toBe('150000');
      expect(body.items[0].lineSubtotalMinor).toBe('300000');

      // Totals
      expect(body.totals.subtotalMinor).toBe('300000');
      expect(body.totals.discountMinor).toBe('0');
      expect(body.totals.deliveryMinor).toBe('6000'); // 60 BDT delivery
      expect(body.totals.taxMinor).toBe('0');
      expect(body.totals.payableMinor).toBe('306000'); // 300000 + 6000 = 306000 minor

      // ZERO RESERVATION RULE: inventory balance is untouched
      const balance = cartService.getMemoryBalance(variantA1.id);
      expect(balance?.sellableOnHand).toBe(50);
      expect(balance?.reservedQuantity).toBe(0);
    });

    it('member with valid coupon receives calculated discount without consuming coupon claim', async () => {
      const { token, cartRevision } =
        await createCustomerCartWithItem(customerId1);
      const csrf = await getCsrfToken();
      const key = randomUUID();

      // Seed coupon & promotion into PricingService
      const promoId = randomUUID();
      const couponId = randomUUID();

      pricingService.seedMemoryCustomer(customerId1, 'active');
      pricingService.seedMemoryPromotion({
        id: promoId,
        name: 'VIP Member Discount',
        description: '20% off for VIP members',
        trigger_type: 'coupon',
        benefit_type: 'percentage',
        percentage: 20,
        target_scope: 'all',
        min_subtotal_minor: '0',
        status: 'active',
        priority: 1,
        stacking_mode: 'exclusive',
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: new Date(Date.now() + 86400000).toISOString(),
        published_version: 1,
        rule_version: 1,
        currency: 'BDT',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });
      pricingService.seedMemoryCoupon({
        id: couponId,
        promotion_id: promoId,
        campaign_id: null,
        code_normalized: 'VIPMEMBER20',
        max_redemptions: 100,
        per_customer_limit: 1,
        customer_scope: 'all_customers',
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
          'idempotency-key': key,
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
          couponCode: 'VIPMEMBER20',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);

      // Subtotal: 1 * 150000 = 150000 minor
      // 20% discount of 150000 = 30000 minor
      // Delivery: 6000 minor
      // Payable: 150000 - 30000 + 6000 = 126000 minor
      expect(body.totals.subtotalMinor).toBe('150000');
      expect(body.totals.discountMinor).toBe('30000');
      expect(body.totals.deliveryMinor).toBe('6000');
      expect(body.totals.payableMinor).toBe('126000');

      expect(body.discounts).toHaveLength(1);
      expect(body.discounts[0].code).toBe('VIPMEMBER20');
      expect(body.discounts[0].amountMinor).toBe('30000');
      expect(body.discounts[0].kind).toBe('coupon');

      // ZERO COUPON CLAIM RULE: No coupon claim was recorded in PricingService
      const claimsCount = (pricingService as any).memoryCouponClaims?.size ?? 0;
      expect(claimsCount).toBe(0);
    });
  });

  describe('5. Idempotency Protocol & Replay Resolution (ADR-007)', () => {
    it('replays identical quote with same key and returns existing snapshot', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();
      const idempotencyKey = randomUUID();

      const payload = {
        cartRevision,
        shippingAddress: validShippingAddress,
        deliveryMethodCode,
        paymentMethod: 'cod' as const,
      };

      // 1. Initial creation
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': idempotencyKey,
        },
        payload,
      });

      expect(res1.statusCode).toBe(201);
      const quote1 = JSON.parse(res1.body);

      // 2. Exact replay
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': idempotencyKey,
        },
        payload,
      });

      expect(res2.statusCode).toBe(200);
      const quote2 = JSON.parse(res2.body);

      expect(quote2.checkoutId).toBe(quote1.checkoutId);
      expect(quote2.quoteFingerprint).toBe(quote1.quoteFingerprint);
      expect(quote2.totals.payableMinor).toBe(quote1.totals.payableMinor);
    });

    it('rejects same Idempotency-Key with modified payload with 409 IDEMPOTENCY_CONFLICT', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();
      const idempotencyKey = randomUUID();

      // Initial quote
      await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      // Altered quote payload (different addressLine)
      const resConflict = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          cartRevision,
          shippingAddress: {
            ...validShippingAddress,
            addressLine: 'Different Street, Apt 9B',
          },
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(resConflict.statusCode).toBe(409);
      const body = JSON.parse(resConflict.body);
      expect(body.error?.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('rejects cross-shopper Idempotency-Key replay with 404 NOT_FOUND (no existence disclosure)', async () => {
      const shopper1 = await createGuestCartWithItem();
      const shopper2 = await createGuestCartWithItem();
      const csrf = await getCsrfToken();
      const sharedKey = randomUUID();

      // Shopper 1 requests quote
      await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: shopper1.guestCookie,
          'idempotency-key': sharedKey,
        },
        payload: {
          cartRevision: shopper1.cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      // Shopper 2 requests quote with Shopper 1's Idempotency-Key
      const resCross = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: shopper2.guestCookie,
          'idempotency-key': sharedKey,
        },
        payload: {
          cartRevision: shopper2.cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      // Must return 404 NOT_FOUND to prevent existence leakage across shoppers
      expect(resCross.statusCode).toBe(404);
      const body = JSON.parse(resCross.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  describe('6. Owner-Bound Private Reads (GET /checkout/quotes/:checkoutId)', () => {
    it('owning guest can read their quote via GET /checkout/quotes/:checkoutId', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();
      const key = randomUUID();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': key,
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      const quote = JSON.parse(createRes.body);
      const checkoutId = quote.checkoutId;

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/checkout/quotes/${checkoutId}`,
        headers: {
          origin,
          cookie: guestCookie,
        },
      });

      expect(getRes.statusCode).toBe(200);
      const readQuote = JSON.parse(getRes.body);
      expect(readQuote.checkoutId).toBe(checkoutId);
      expect(readQuote.quoteFingerprint).toBe(quote.quoteFingerprint);
      expect(readQuote.totals.payableMinor).toBe(quote.totals.payableMinor);
    });

    it('cross-shopper access returns 404 NOT_FOUND (no existence disclosure)', async () => {
      const shopper1 = await createGuestCartWithItem();
      const shopper2 = await createGuestCartWithItem();
      const csrf = await getCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: shopper1.guestCookie,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision: shopper1.cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      const quote = JSON.parse(createRes.body);
      const checkoutId = quote.checkoutId;

      // Shopper 2 attempts to read Shopper 1's checkout quote
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/checkout/quotes/${checkoutId}`,
        headers: {
          origin,
          cookie: shopper2.guestCookie,
        },
      });

      expect(getRes.statusCode).toBe(404);
      const body = JSON.parse(getRes.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('expired quote (> 10 minutes) returns 410 QUOTE_EXPIRED', async () => {
      const { guestCookie, cartRevision } = await createGuestCartWithItem();
      const csrf = await getCsrfToken();
      const key = randomUUID();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          cookie: guestCookie,
          'idempotency-key': key,
        },
        payload: {
          cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      const quote = JSON.parse(createRes.body);
      const checkoutId = quote.checkoutId;

      // Manually seed expired record into quoteService
      const ctx = await cartService.resolveCallerContext({
        headers: { cookie: guestCookie },
      } as any);

      quoteService.seedMemoryAttempt({
        id: checkoutId,
        cart_id: randomUUID(),
        conversion_session_id: null,
        conversion_context: { schema_version: 1, state: 'untracked' },
        customer_id: null,
        guest_subject_hash: ctx.guestTokenHash ?? null,
        idempotency_key: key,
        request_hash: 'dummy-hash',
        quoted_total_minor: quote.totals.payableMinor,
        quote_snapshot: quote,
        currency: 'BDT',
        status: 'quoted',
        expires_at: new Date(Date.now() - 1000).toISOString(), // Expired 1 second ago
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        initiated_by_staff_id: null,
      });

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/checkout/quotes/${checkoutId}`,
        headers: {
          origin,
          cookie: guestCookie,
        },
      });

      expect(getRes.statusCode).toBe(410);
      const body = JSON.parse(getRes.body);
      expect(body.error?.code).toBe('QUOTE_EXPIRED');
    });
  });
});
