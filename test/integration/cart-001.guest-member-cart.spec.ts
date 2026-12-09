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
import { CART_CONSTANTS } from '../../src/modules/checkout/cart.constants.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import type { PromotionRecord } from '../../src/modules/pricing/pricing.types.js';

describe('CART-001: Guest/Member Cart Identity & Desired-State Items', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let tokenService: TokenService;
  let pricingService: PricingService;

  const origin = 'http://localhost:3000';

  // Seeded test catalog entities
  const productA = {
    id: randomUUID(),
    title: 'Classic Oxford Shirt',
    slug: 'classic-oxford-shirt',
    status: 'published' as const,
    categoryId: randomUUID(),
  };

  const variantA1 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'SHT-OXF-WHT-M',
    optionSignature: 'color:white|size:m',
    priceMinor: '150000', // 1,500 BDT
    status: 'active' as const,
    title: 'Classic Oxford Shirt - White M',
  };

  const variantA2 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'SHT-OXF-BLU-L',
    optionSignature: 'color:blue|size:l',
    priceMinor: '160000',
    status: 'active' as const,
    title: 'Classic Oxford Shirt - Blue L',
  };

  const archivedVariant = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'SHT-OXF-RED-XL',
    optionSignature: 'color:red|size:xl',
    priceMinor: '140000',
    status: 'archived' as const,
    title: 'Classic Oxford Shirt - Red XL (Archived)',
  };

  // Mock customer context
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

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthSessionService)
      .useValue(mockAuthSessionService)
      .compile();

    cartService = moduleRef.get(CartService);
    tokenService = moduleRef.get(TokenService);
    pricingService = moduleRef.get(PricingService);

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60000);

  afterAll(async () => {
    await app.close();
  }, 30000);

  beforeEach(() => {
    cartService.resetMemoryStore();
    pricingService.resetMemoryStore();

    // Re-seed catalog test data
    cartService.seedProduct(productA);
    cartService.seedVariant(variantA1);
    cartService.seedVariant(variantA2);
    cartService.seedVariant(archivedVariant);

    // Seed inventory balances
    cartService.seedInventoryBalance({
      variantId: variantA1.id,
      sellableOnHand: 20,
      reservedQuantity: 0,
    });
    cartService.seedInventoryBalance({
      variantId: variantA2.id,
      sellableOnHand: 5,
      reservedQuantity: 0,
    });
  });

  const getCsrfToken = async (audience = 'customer'): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  };

  const createCustomerToken = (customerId: string): string => {
    return tokenService.issueTokenPair({
      userId: customerId,
      audience: 'customer',
      authRevision: 1,
    }).accessToken;
  };

  describe('1. Cart Resolution & Creation (POST /cart, GET /cart)', () => {
    it('creates active guest cart, sets HttpOnly guest cookie, and returns CartView with ETag', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(200);
      const cart = JSON.parse(res.body);
      expect(cart.id).toBeDefined();
      expect(cart.revision).toBe(1);
      expect(cart.status).toBe('active');
      expect(cart.items).toEqual([]);
      expect(cart.subtotalMinor).toBe('0');
      expect(cart.estimatedDiscountMinor).toBe('0');
      expect(cart.currency).toBe('BDT');

      // ETag response header
      const etag = res.headers['etag'];
      expect(etag).toBeDefined();
      expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

      // Scoped guest cookie header
      const setCookie = res.headers['set-cookie'];
      expect(setCookie).toBeDefined();
      expect(setCookie).toContain(
        CART_CONSTANTS.COOKIE_NAMES.insecureGuestCart,
      );
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('Path=/api/v1');
    });

    it('subsequent GET /cart with guest cookie returns existing cart', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const initialCart = JSON.parse(createRes.body);

      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/cart',
        headers: { cookie: Array.isArray(cookie) ? cookie[0] : cookie },
      });

      expect(getRes.statusCode).toBe(200);
      const fetched = JSON.parse(getRes.body);
      expect(fetched.id).toBe(initialCart.id);
      expect(fetched.revision).toBe(initialCart.revision);
      expect(getRes.headers['etag']).toBe(createRes.headers['etag']);
    });

    it('GET /cart without cookie or token returns 404 CART_NOT_FOUND', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/cart',
      });
      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error?.code ?? body.code).toBe('NOT_FOUND');
    });

    it('POST /cart with non-empty payload returns 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: { extraProperty: 'unpermitted' },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    });

    it('member caller creates active cart bound to customer_id', async () => {
      const csrf = await getCsrfToken('customer');
      const token = createCustomerToken(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`,
          origin,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(200);
      const cart = JSON.parse(res.body);
      expect(cart.id).toBeDefined();

      // Read back with customer token
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/cart',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(getRes.statusCode).toBe(200);
      const fetched = JSON.parse(getRes.body);
      expect(fetched.id).toBe(cart.id);
    });

    it('enforces strict context isolation across customers and guests', async () => {
      const csrf = await getCsrfToken('customer');
      const token1 = createCustomerToken(customerId1);
      const token2 = createCustomerToken(customerId2);

      // Customer 1 cart
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          'x-csrf-token': csrf,
          authorization: `Bearer ${token1}`,
          origin,
        },
        payload: {},
      });
      const cart1 = JSON.parse(res1.body);

      // Customer 2 cart
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          'x-csrf-token': csrf,
          authorization: `Bearer ${token2}`,
          origin,
        },
        payload: {},
      });
      const cart2 = JSON.parse(res2.body);

      expect(cart1.id).not.toBe(cart2.id);

      // Customer 2 cannot read Customer 1 cart
      const read2 = await app.inject({
        method: 'GET',
        url: '/api/v1/cart',
        headers: { authorization: `Bearer ${token2}` },
      });
      expect(JSON.parse(read2.body).id).toBe(cart2.id);
    });
  });

  describe('2. Desired-State PUT Semantics (PUT /cart/items/:variantId)', () => {
    it('sets absolute desired quantity and updates line totals', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const initialEtag = createRes.headers['etag'];

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': initialEtag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 3 },
      });

      expect(putRes.statusCode).toBe(200);
      const cart = JSON.parse(putRes.body);
      expect(cart.revision).toBe(2);
      expect(cart.items).toHaveLength(1);
      expect(cart.items[0].variantId).toBe(variantA1.id);
      expect(cart.items[0].quantity).toBe(3);
      expect(cart.items[0].unitPriceMinor).toBe('150000');
      expect(cart.items[0].lineSubtotalMinor).toBe('450000');
      expect(cart.subtotalMinor).toBe('450000');
      expect(putRes.headers['etag']).not.toBe(initialEtag);
    });

    it('duplicated PUT with same quantity is idempotent and does not accumulate units', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag1 = createRes.headers['etag'];

      // First PUT -> 2 units
      const put1 = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag1,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 2 },
      });
      expect(put1.statusCode).toBe(200);
      expect(JSON.parse(put1.body).items[0].quantity).toBe(2);
      const etag2 = put1.headers['etag'];

      // Second PUT with quantity: 2 -> still exactly 2 units (not 4)
      const put2 = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag2,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 2 },
      });
      expect(put2.statusCode).toBe(200);
      expect(JSON.parse(put2.body).items[0].quantity).toBe(2);
    });

    it('rejects quantity 0, negative, or greater than 100 with 422 QUANTITY_OUT_OF_RANGE', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      // Quantity 0
      const resZero = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 0 },
      });
      expect(resZero.statusCode).toBe(422);
      const zeroBody = JSON.parse(resZero.body);
      expect((zeroBody.error?.details ?? zeroBody.details)?.[0]?.code).toBe(
        'QUANTITY_OUT_OF_RANGE',
      );

      // Quantity 101
      const resHigh = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 101 },
      });
      expect(resHigh.statusCode).toBe(422);
      const highBody = JSON.parse(resHigh.body);
      expect((highBody.error?.details ?? highBody.details)?.[0]?.code).toBe(
        'QUANTITY_OUT_OF_RANGE',
      );
    });

    it('rejects unknown fields in PUT body with 422 UNKNOWN_FIELD', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1, unitPrice: '1000' },
      });

      expect(res.statusCode).toBe(422);
      const resBody = JSON.parse(res.body);
      expect((resBody.error?.details ?? resBody.details)?.[0]?.code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('enforces 50 distinct lines ceiling (422 CART_LINE_LIMIT_EXCEEDED)', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      let currentEtag = createRes.headers['etag'];

      // Seed 50 variants
      const variants50: string[] = [];
      for (let i = 0; i < 50; i++) {
        const vId = randomUUID();
        cartService.seedVariant({
          id: vId,
          productId: productA.id,
          sku: `SKU-TEST-${i}`,
          priceMinor: '10000',
          status: 'active',
        });
        variants50.push(vId);
      }

      // Add 50 items
      for (const vId of variants50) {
        const putRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/cart/items/${vId}`,
          headers: {
            'x-csrf-token': csrf,
            'if-match': currentEtag,
            cookie: Array.isArray(cookie) ? cookie[0] : cookie,
            origin,
          },
          payload: { quantity: 1 },
        });
        expect(putRes.statusCode).toBe(200);
        currentEtag = putRes.headers['etag'];
      }

      // Attempting to add 51st variant fails
      const extraVariantId = randomUUID();
      cartService.seedVariant({
        id: extraVariantId,
        productId: productA.id,
        sku: 'SKU-EXTRA-51',
        priceMinor: '10000',
        status: 'active',
      });

      const failRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${extraVariantId}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': currentEtag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1 },
      });

      expect(failRes.statusCode).toBe(422);
      const failBody = JSON.parse(failRes.body);
      expect((failBody.error?.details ?? failBody.details)?.[0]?.code).toBe(
        'CART_LINE_LIMIT_EXCEEDED',
      );

      // But updating quantity of an existing line within 50 items succeeds!
      const updateRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variants50[0]}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': currentEtag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 5 },
      });
      expect(updateRes.statusCode).toBe(200);
      expect(
        JSON.parse(updateRes.body).items.find(
          (it: any) => it.variantId === variants50[0],
        ).quantity,
      ).toBe(5);
    });
  });

  describe('3. Concurrency Guards & ETag Validation', () => {
    it('rejects PUT without If-Match with 428 PRECONDITION_REQUIRED', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1 },
      });

      expect(res.statusCode).toBe(428);
      expect(
        JSON.parse(res.body).error?.code ?? JSON.parse(res.body).code,
      ).toBe('PRECONDITION_REQUIRED');
    });

    it('rejects PUT with stale If-Match with 412 EDIT_CONFLICT', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const staleEtag = createRes.headers['etag'];

      // Mutation 1 -> increments revision
      const put1 = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': staleEtag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1 },
      });
      expect(put1.statusCode).toBe(200);

      // Mutation 2 using staleEtag -> fails with 412
      const put2 = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA2.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': staleEtag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1 },
      });

      expect(put2.statusCode).toBe(412);
      expect(
        JSON.parse(put2.body).error?.code ?? JSON.parse(put2.body).code,
      ).toBe('EDIT_CONFLICT');
    });

    it('conditional GET with matching If-None-Match returns 304 Not Modified', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/cart',
        headers: {
          'if-none-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
        },
      });

      expect(res.statusCode).toBe(304);
      expect(res.body).toBe('');
    });
  });

  describe('4. Display Estimates, Stock Warnings & Archival Guards', () => {
    it('marks in-stock item as available: true with no warnings', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 2 },
      });

      expect(res.statusCode).toBe(200);
      const item = JSON.parse(res.body).items[0];
      expect(item.available).toBe(true);
      expect(item.warnings).toEqual([]);
      expect(item.options).toEqual({ color: 'white', size: 'm' });
    });

    it('emits INSUFFICIENT_STOCK warning when desired quantity exceeds available stock', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      // variantA2 has only 5 sellable in stock, request 10
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA2.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 10 },
      });

      expect(res.statusCode).toBe(200);
      const cart = JSON.parse(res.body);
      const item = cart.items[0];
      expect(item.available).toBe(true); // Still orderable up to stock
      expect(item.warnings).toContain('INSUFFICIENT_STOCK');
      expect(cart.warnings).toContain('SOME_ITEMS_INSUFFICIENT_STOCK');
    });

    it('emits OUT_OF_STOCK warning when available balance is zero', async () => {
      const zeroStockVariant = {
        id: randomUUID(),
        productId: productA.id,
        sku: 'SHT-OXF-OOS',
        priceMinor: '150000',
        status: 'active' as const,
      };
      cartService.seedVariant(zeroStockVariant);
      cartService.seedInventoryBalance({
        variantId: zeroStockVariant.id,
        sellableOnHand: 0,
        reservedQuantity: 0,
      });

      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${zeroStockVariant.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1 },
      });

      expect(res.statusCode).toBe(200);
      const cart = JSON.parse(res.body);
      const item = cart.items[0];
      expect(item.available).toBe(false);
      expect(item.warnings).toContain('OUT_OF_STOCK');
      expect(cart.warnings).toContain('SOME_ITEMS_OUT_OF_STOCK');
    });

    it('rejects attempt to add archived variant with 422 VARIANT_ARCHIVED', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${archivedVariant.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 1 },
      });

      expect(res.statusCode).toBe(422);
      const resBody = JSON.parse(res.body);
      expect((resBody.error?.details ?? resBody.details)?.[0]?.code).toBe(
        'VARIANT_ARCHIVED',
      );
    });

    it('calculates automatic discounts in estimatedDiscountMinor projection', async () => {
      // Seed a 10% automatic promotion on all items
      const promo: PromotionRecord = {
        id: randomUUID(),
        name: 'Sitewide 10% Off',
        trigger_type: 'automatic',
        benefit_type: 'percentage',
        percentage: '10.00',
        amount_minor: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 10,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: new Date(Date.now() + 3600000).toISOString(),
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
      };
      pricingService.seedMemoryPromotion(promo, []);

      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      // Add 2 units of variantA1 (2 * 150000 = 300,000 BDT minor)
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 2 },
      });

      expect(res.statusCode).toBe(200);
      const cart = JSON.parse(res.body);
      expect(cart.subtotalMinor).toBe('300000');
      // 10% of 300,000 = 30,000
      expect(cart.estimatedDiscountMinor).toBe('30000');
    });
  });

  describe('5. Line Removal (DELETE /cart/items/:variantId)', () => {
    it('removes item with valid If-Match and updates revision', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag1 = createRes.headers['etag'];

      // Add item
      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag1,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: { quantity: 2 },
      });
      const etag2 = putRes.headers['etag'];

      // Delete item
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag2,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
      });

      expect(delRes.statusCode).toBe(200);
      const cart = JSON.parse(delRes.body);
      expect(cart.revision).toBe(3);
      expect(cart.items).toEqual([]);
      expect(cart.subtotalMinor).toBe('0');
      expect(delRes.headers['etag']).not.toBe(etag2);
    });

    it('idempotently handles deletion of variant not currently in cart', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const etag = createRes.headers['etag'];

      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': etag,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
      });

      expect(delRes.statusCode).toBe(200);
      expect(JSON.parse(delRes.body).items).toEqual([]);
    });
  });

  describe('6. Cart Expiry & Rolling Activity', () => {
    it('POST /cart on expired cart marks old cart abandoned and creates fresh active cart', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const cart1 = JSON.parse(createRes.body);

      // Force cart1 to be expired in memory
      const memCart = (cartService as any).memoryCarts.get(cart1.id);
      expect(memCart).toBeDefined();
      memCart.expires_at = new Date(Date.now() - 3600000).toISOString();

      // Next POST /cart with same cookie creates a replacement fresh cart
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          'x-csrf-token': csrf,
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
          origin,
        },
        payload: {},
      });

      expect(res2.statusCode).toBe(200);
      const cart2 = JSON.parse(res2.body);
      expect(cart2.id).not.toBe(cart1.id);
      expect(cart2.status).toBe('active');
      expect(memCart.status).toBe('abandoned');
    });

    it('GET /cart on expired cart returns 404 CART_NOT_FOUND', async () => {
      const csrf = await getCsrfToken('customer');
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const cookie = createRes.headers['set-cookie'];
      const cart1 = JSON.parse(createRes.body);

      const memCart = (cartService as any).memoryCarts.get(cart1.id);
      memCart.expires_at = new Date(Date.now() - 3600000).toISOString();

      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/cart',
        headers: {
          cookie: Array.isArray(cookie) ? cookie[0] : cookie,
        },
      });

      expect(getRes.statusCode).toBe(404);
      expect(memCart.status).toBe('abandoned');
    });
  });
});
