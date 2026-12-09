import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { createHash, randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { CartService } from '../../src/modules/checkout/cart.service.js';
import { CheckoutQuoteService } from '../../src/modules/checkout/checkout-quote.service.js';
import { CheckoutPlacementService } from '../../src/modules/checkout/checkout-placement.service.js';
import { DeliveryService } from '../../src/modules/fulfillment/delivery.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';

describe('CHK-002: Atomic COD Order Placement and Last-Unit Correctness', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let quoteService: CheckoutQuoteService;
  let placementService: CheckoutPlacementService;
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

  const variantA2 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'OXF-BLU-L',
    optionSignature: 'color:blue|size:l',
    priceMinor: '180000', // 1,800 BDT
    status: 'active' as const,
    title: 'Formal Oxford Shirt - Blue L',
  };

  // Mock customer IDs
  const customerId1 = randomUUID();
  const customerId2 = randomUUID();

  const mockAuthSessionService = {
    validateAccessSession: async (claims: any) => {
      if (claims.sub === customerId1) {
        return {
          user: {
            id: customerId1,
            displayName: 'Faishal Shopper',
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
            displayName: 'Second Shopper',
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
    placementService = moduleRef.get(CheckoutPlacementService);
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
    placementService.clearMemoryStores();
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
      weightedAverageCost: '100.000000',
    });
    cartService.seedInventoryBalance({
      variantId: variantA2.id,
      sellableOnHand: 50,
      reservedQuantity: 0,
      weightedAverageCost: '120.000000',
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
      priceMinor: 180000,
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

  const createGuestCartAndQuote = async (
    variantId = variantA1.id,
    quantity = 1,
  ) => {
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
      url: `/api/v1/cart/items/${variantId}`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        cookie: guestCookie,
        'if-match': etag,
      },
      payload: { quantity },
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

    return { guestCookie, cartRevision: cart.revision, quote, csrf };
  };

  const createCustomerCartAndQuote = async (
    customerId: string,
    variantId = variantA1.id,
    quantity = 1,
  ) => {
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
      url: `/api/v1/cart/items/${variantId}`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${token}`,
        'if-match': etag,
      },
      payload: { quantity },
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
        authorization: `Bearer ${token}`,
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

    return { token, cartRevision: cart.revision, quote, csrf };
  };

  describe('1. Guest COD Order Placement & Capability Receipt', () => {
    it('places guest order with valid receiptToken capability and hashed storage', async () => {
      const { guestCookie, quote, csrf } = await createGuestCartAndQuote();
      const idempotencyKey = randomUUID();

      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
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
      expect(order.checkoutId).toBe(quote.checkoutId);
      expect(order.fulfillmentStatus).toBe('pending');
      expect(order.paymentStatus).toBe('pending');
      expect(order.paymentMethod).toBe('cod');
      expect(order.currency).toBe('BDT');
      expect(order.payableMinor).toBe(quote.totals.payableMinor);
      expect(typeof order.receiptToken).toBe('string');
      expect(order.receiptToken.length).toBeGreaterThan(16);

      // Verify in-memory persistence
      const savedOrder = placementService.getMemoryOrder(order.orderId);
      expect(savedOrder).toBeDefined();
      expect(savedOrder!.placed_as_guest).toBe(true);
      expect(savedOrder!.customer_id).toBeNull();

      // Verify guest receipt token is stored as SHA-256 hash, not plaintext
      const expectedHash = createHash('sha256')
        .update(order.receiptToken)
        .digest('hex');
      expect(savedOrder!.guest_access_token_hash).toBe(expectedHash);

      // Verify stock reservation updated
      const bal = cartService.getMemoryBalance(variantA1.id);
      expect(bal?.reservedQuantity).toBe(1);

      // Verify order items saved
      const items = placementService.getMemoryOrderItems(order.orderId);
      expect(items).toHaveLength(1);
      expect(items[0].variant_id).toBe(variantA1.id);
      expect(items[0].quantity).toBe(1);
      expect(items[0].line_subtotal_minor).toBe('150000');

      // Verify status events
      const statusEvents = placementService.getMemoryOrderStatusEvents(
        order.orderId,
      );
      expect(statusEvents).toHaveLength(2);
      expect(statusEvents.map((e) => e.dimension)).toContain('fulfillment');
      expect(statusEvents.map((e) => e.dimension)).toContain('payment');
    });
  });

  describe('2. Registered Customer COD Order Placement', () => {
    it('places customer order with receiptToken: null and associates customer_id', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);
      const idempotencyKey = randomUUID();

      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(placeRes.statusCode).toBe(201);
      const body = JSON.parse(placeRes.body);
      const order = body.data;

      expect(order.receiptToken).toBeNull();
      expect(order.publicNumber).toMatch(/^CM-[2-9A-HJ-NP-Z]{8}$/);

      const savedOrder = placementService.getMemoryOrder(order.orderId);
      expect(savedOrder).toBeDefined();
      expect(savedOrder!.placed_as_guest).toBe(false);
      expect(savedOrder!.customer_id).toBe(customerId1);
      expect(savedOrder!.guest_access_token_hash).toBeNull();
    });
  });

  describe('3. Concurrency & Last-Unit Race Condition', () => {
    it('ensures exactly one checkout wins the last unit of stock and the other fails with 409 STOCK_UNAVAILABLE', async () => {
      // Seed variant with exactly 1 unit of available stock
      cartService.seedInventoryBalance({
        variantId: variantA1.id,
        sellableOnHand: 1,
        reservedQuantity: 0,
        weightedAverageCost: '100.000000',
      });

      // Both Customer 1 and Customer 2 create carts and quotes for 1 unit
      const res1 = await createCustomerCartAndQuote(
        customerId1,
        variantA1.id,
        1,
      );
      const res2 = await createCustomerCartAndQuote(
        customerId2,
        variantA1.id,
        1,
      );

      // Both attempt to place concurrently
      const [place1, place2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/checkout/quotes/${res1.quote.checkoutId}/place`,
          headers: {
            origin,
            'x-csrf-token': res1.csrf,
            'idempotency-key': randomUUID(),
            authorization: `Bearer ${res1.token}`,
          },
          payload: {
            quoteFingerprint: res1.quote.quoteFingerprint,
            acceptedTermsVersion: '2026-10-v1',
          },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/checkout/quotes/${res2.quote.checkoutId}/place`,
          headers: {
            origin,
            'x-csrf-token': res2.csrf,
            'idempotency-key': randomUUID(),
            authorization: `Bearer ${res2.token}`,
          },
          payload: {
            quoteFingerprint: res2.quote.quoteFingerprint,
            acceptedTermsVersion: '2026-10-v1',
          },
        }),
      ]);

      const statuses = [place1.statusCode, place2.statusCode].sort();
      expect(statuses).toEqual([201, 409]);

      const failedRes = place1.statusCode === 409 ? place1 : place2;
      const failedBody = JSON.parse(failedRes.body);
      expect(failedBody.error?.code).toBe('STOCK_UNAVAILABLE');

      // Verify stock was never oversold
      const bal = cartService.getMemoryBalance(variantA1.id);
      expect(bal?.reservedQuantity).toBe(1);
    });
  });

  describe('4. Cart Revision Consumption & Prevention of Double Placement', () => {
    it('consumes source cart revision on placement; subsequent checkout fails with 409 CART_ALREADY_CONVERTED', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      // Place order
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });
      expect(placeRes.statusCode).toBe(201);

      // Attempt to generate a second quote from the consumed cart
      const secondQuoteRes = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          cartRevision: quote.cartRevision,
          shippingAddress: validShippingAddress,
          deliveryMethodCode,
          paymentMethod: 'cod',
        },
      });

      expect(secondQuoteRes.statusCode).toBe(409);
      const body = JSON.parse(secondQuoteRes.body);
      expect(body.error?.code).toBe('CART_ALREADY_CONVERTED');
    });
  });

  describe('5. Idempotency & Replay Protocol (ADR-007)', () => {
    it('returns saved order with 201 Created and Idempotency-Replayed: true on identical replay', async () => {
      const { guestCookie, quote, csrf } = await createGuestCartAndQuote();
      const idempotencyKey = randomUUID();
      const payload = {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      };

      // Initial placement
      const placeRes1 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
        },
        payload,
      });
      expect(placeRes1.statusCode).toBe(201);
      expect(placeRes1.headers['idempotency-replayed']).toBeUndefined();
      const order1 = JSON.parse(placeRes1.body).data;

      // Replay identical placement with same key
      const placeRes2 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
        },
        payload,
      });

      expect(placeRes2.statusCode).toBe(201);
      expect(placeRes2.headers['idempotency-replayed']).toBe('true');
      const order2 = JSON.parse(placeRes2.body).data;

      expect(order2.orderId).toBe(order1.orderId);
      expect(order2.publicNumber).toBe(order1.publicNumber);
      expect(order2.receiptToken).toBe(order1.receiptToken);

      // Verify no duplicate stock reservations
      const bal = cartService.getMemoryBalance(variantA1.id);
      expect(bal?.reservedQuantity).toBe(1);
    });

    it('successfully replays saved order even after quote expires_at has passed', async () => {
      const { guestCookie, quote, csrf } = await createGuestCartAndQuote();
      const idempotencyKey = randomUUID();
      const payload = {
        quoteFingerprint: quote.quoteFingerprint,
        acceptedTermsVersion: '2026-10-v1',
      };

      const placeRes1 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
        },
        payload,
      });
      expect(placeRes1.statusCode).toBe(201);

      // Manually set quote expiry to past
      const memAttempt = quoteService.getMemoryCheckoutAttemptById(
        quote.checkoutId,
      );
      if (memAttempt) {
        memAttempt.expires_at = new Date(Date.now() - 3600000).toISOString();
      }

      // Replay should still succeed because saved order exists
      const placeRes2 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
        },
        payload,
      });

      expect(placeRes2.statusCode).toBe(201);
      expect(placeRes2.headers['idempotency-replayed']).toBe('true');
    });

    it('rejects replay with modified payload with 409 IDEMPOTENCY_CONFLICT', async () => {
      const { guestCookie, quote, csrf } = await createGuestCartAndQuote();
      const idempotencyKey = randomUUID();

      // First place
      const placeRes1 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });
      expect(placeRes1.statusCode).toBe(201);

      // Replay with altered acceptedTermsVersion
      const placeRes2 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: guestCookie,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v2-altered',
        },
      });

      expect(placeRes2.statusCode).toBe(409);
      const body = JSON.parse(placeRes2.body);
      expect(body.error?.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('rejects cross-shopper quote placement with 404 NOT_FOUND (no existence disclosure)', async () => {
      const res1 = await createCustomerCartAndQuote(customerId1);
      const token2 = issueCustomerToken(customerId2);

      // Customer 2 attempts to place Customer 1's quote
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${res1.quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': res1.csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token2}`,
        },
        payload: {
          quoteFingerprint: res1.quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(placeRes.statusCode).toBe(404);
      const body = JSON.parse(placeRes.body);
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  describe('6. Quote Validation & Fingerprint Matching', () => {
    it('rejects placement with mismatched quoteFingerprint with 409 QUOTE_CHANGED', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);
      const forgedFingerprint = 'sha256:' + 'a'.repeat(64);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: forgedFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('QUOTE_CHANGED');
    });

    it('rejects unplaced placement when quote expires_at has passed with 410 QUOTE_EXPIRED', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      // Simulate quote expiry
      const memAttempt = quoteService.getMemoryCheckoutAttemptById(
        quote.checkoutId,
      );
      if (memAttempt) {
        memAttempt.expires_at = new Date(Date.now() - 1000).toISOString();
      }

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(res.statusCode).toBe(410);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('QUOTE_EXPIRED');
    });
  });

  describe('7. Coupon Redemption & Guest Rejection', () => {
    it('rejects guest quote placement containing a coupon with 403 CUSTOMER_REQUIRED', async () => {
      const { guestCookie, quote, csrf } = await createGuestCartAndQuote();

      // Manually add coupon discount to simulate guest coupon submission attempt
      const memAttempt = quoteService.getMemoryCheckoutAttemptById(
        quote.checkoutId,
      );
      if (memAttempt) {
        memAttempt.quote_snapshot.discounts = [
          {
            title: 'Member Coupon 10%',
            kind: 'coupon',
            amountMinor: '15000',
            code: 'MEMBER10',
          },
        ];
      }

      const res = await app.inject({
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

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('CUSTOMER_REQUIRED');
    });

    it('redeems member coupon for customer and saves order_discounts record', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      // Seed coupon & claim for this customer
      const couponId = randomUUID();
      const claimId = randomUUID();
      pricingService.seedMemoryCoupon({
        id: couponId,
        code: 'SAVE20',
        name: 'Save 20%',
        promotion_id: randomUUID(),
        customer_scope: 'all',
        per_customer_limit: 1,
        max_redemptions: 100,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: new Date(Date.now() + 3600000).toISOString(),
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      pricingService.seedMemoryCouponClaim({
        id: claimId,
        coupon_id: couponId,
        customer_id: customerId1,
        checkout_id: quote.checkoutId,
        order_id: null,
        status: 'reserved',
        expires_at: new Date(Date.now() + 600000).toISOString(),
        redeemed_at: null,
        released_at: null,
        created_at: new Date().toISOString(),
      });

      // Update quote snapshot to include this coupon discount
      const memAttempt = quoteService.getMemoryCheckoutAttemptById(
        quote.checkoutId,
      );
      if (memAttempt) {
        memAttempt.quote_snapshot.discounts = [
          {
            title: 'Save 20%',
            kind: 'coupon',
            amountMinor: '30000',
            code: 'SAVE20',
          },
        ];
      }

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      const orderId = body.data.orderId;

      // Verify coupon claim transitioned to redeemed
      const claim = pricingService.getMemoryCouponClaimByCheckout(
        quote.checkoutId,
      );
      expect(claim?.status).toBe('redeemed');
      expect(claim?.order_id).toBe(orderId);

      // Verify order_discounts persisted
      const discounts = placementService.getMemoryOrderDiscounts(orderId);
      expect(discounts).toHaveLength(1);
      expect(discounts[0].coupon_claim_id).toBe(claimId);
      expect(discounts[0].amount_minor).toBe('30000');
    });
  });

  describe('8. Optional Demographics & Marketing Consent', () => {
    it('persists demographics snapshot and consent event when valid demographics are provided', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
          demographics: {
            ageBand: '25_34',
            gender: 'woman',
            consent: {
              decision: 'grant',
              policyVersion: 'terms-2026-v1',
            },
          },
          marketingConsent: {
            decision: 'grant',
            policyVersion: 'marketing-v1',
          },
        },
      });

      expect(res.statusCode).toBe(201);
      const orderId = JSON.parse(res.body).data.orderId;

      const order = placementService.getMemoryOrder(orderId);
      expect(order).toBeDefined();
      expect(order!.demographic_consent_id).toBeDefined();
      expect(order!.demographic_snapshot).toEqual({
        schema_version: 1,
        age_band: '25_34',
        gender: 'woman',
        source: 'self_reported_checkout',
      });

      // Verify consent events recorded
      const consentEvents = placementService.getMemoryConsentEvents();
      expect(
        consentEvents.some((c) => c.purpose === 'order_demographics'),
      ).toBe(true);
      expect(consentEvents.some((c) => c.purpose === 'marketing')).toBe(true);
    });

    it('defaults demographic_snapshot to unknown and demographic_consent_id to null when omitted', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
        },
      });

      expect(res.statusCode).toBe(201);
      const orderId = JSON.parse(res.body).data.orderId;

      const order = placementService.getMemoryOrder(orderId);
      expect(order).toBeDefined();
      expect(order!.demographic_consent_id).toBeNull();
      expect(order!.demographic_snapshot).toEqual({
        schema_version: 1,
        age_band: 'unknown',
        gender: 'unknown',
        source: 'not_provided',
      });
    });

    it('rejects demographics with invalid non-grant consent with 422 VALIDATION_FAILED', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
          demographics: {
            ageBand: '25_34',
            gender: 'woman',
            consent: {
              decision: 'withdraw', // must be 'grant'
              policyVersion: 'v1',
            },
          },
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
    });

    it('rejects unknown fields in payload with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
      const { token, quote, csrf } =
        await createCustomerCartAndQuote(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${quote.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          authorization: `Bearer ${token}`,
        },
        payload: {
          quoteFingerprint: quote.quoteFingerprint,
          acceptedTermsVersion: '2026-10-v1',
          unapprovedField: 'injected_value',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      const details = body.error?.details ?? body.details;
      expect(details[0].code).toBe('UNKNOWN_FIELD');
    });
  });
});
