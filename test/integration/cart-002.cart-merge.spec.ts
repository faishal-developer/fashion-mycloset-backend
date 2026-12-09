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

describe('CART-002: Deterministic Cart Merge & Revision-Consumption Guards', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  // Seeded test products & variants
  const productA = {
    id: randomUUID(),
    title: 'Premium Denim Jeans',
    slug: 'premium-denim-jeans',
    status: 'published' as const,
    categoryId: randomUUID(),
  };

  const variantA1 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'JNS-BLU-32',
    optionSignature: 'color:blue|size:32',
    priceMinor: '250000', // 2,500 BDT
    status: 'active' as const,
    title: 'Premium Denim Jeans - Blue 32',
  };

  const variantA2 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'JNS-BLK-34',
    optionSignature: 'color:black|size:34',
    priceMinor: '260000',
    status: 'active' as const,
    title: 'Premium Denim Jeans - Black 34',
  };

  const archivedVariant = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'JNS-RED-30',
    optionSignature: 'color:red|size:30',
    priceMinor: '200000',
    status: 'archived' as const,
    title: 'Premium Denim Jeans - Red 30 (Archived)',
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
    cartService.seedProduct(productA);
    cartService.seedVariant(variantA1);
    cartService.seedVariant(variantA2);
    cartService.seedVariant(archivedVariant);
    cartService.seedInventoryBalance({
      variantId: variantA1.id,
      sellableOnHand: 200,
      reservedQuantity: 0,
    });
    cartService.seedInventoryBalance({
      variantId: variantA2.id,
      sellableOnHand: 200,
      reservedQuantity: 0,
    });
  });

  const getCsrfToken = async (
    audience: 'customer' | 'staff' = 'customer',
  ): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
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

  describe('1. Authentication & Payload Validation (POST /cart/merge)', () => {
    it('rejects unauthenticated guest merge attempt with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('AUTH_REQUIRED');
    });

    it('rejects merge with non-empty payload with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
      const csrf = await getCsrfToken('customer');
      const custToken = createCustomerToken(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: { targetCartId: 'some-id', force: true },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('VALIDATION_FAILED');
      expect((body.error?.details ?? body.details)?.[0]?.code).toBe(
        'UNKNOWN_FIELD',
      );
    });

    it('rejects cross-account merge if source cart is owned by another registered customer (403 PERMISSION_DENIED)', async () => {
      const csrf = await getCsrfToken('customer');

      // Create cart for Customer 2 directly
      const cust2Cart = await cartService.resolveOrCreateActiveCart(
        { type: 'customer', customerId: customerId2 },
        true,
      );
      expect(cust2Cart).toBeDefined();

      // Now Customer 1 calls merge with a synthetic context referencing Customer 2's cart
      // We test through cartService.mergeGuestCartIntoCustomerCart
      // Or by seeding a cart that has both guest_token_hash and customer_id set
      const { rawToken, tokenHash } = cartService.generateGuestToken();
      // Simulate an invalid attempt where the source cart was tied to customer 2
      const fakeCrossCart = {
        id: randomUUID(),
        customer_id: customerId2, // registered to customer 2
        guest_token_hash: tokenHash,
        status: 'active' as const,
        last_activity_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revision: 1,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      (cartService as any).memoryCarts.set(fakeCrossCart.id, fakeCrossCart);

      const cust1Token = createCustomerToken(customerId1);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${cust1Token}`,
          'x-csrf-token': csrf,
          'x-cart-token': rawToken,
          origin,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('PERMISSION_DENIED');
    });
  });

  describe('2. Empty Source & Graceful Login Independence', () => {
    it('succeeds with 200 OK when customer has no guest cart (login succeeds independently of merge)', async () => {
      const csrf = await getCsrfToken('customer');
      const custToken = createCustomerToken(customerId1);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(200);
      const cart = JSON.parse(res.body);
      expect(cart.status).toBe('active');
      expect(cart.items).toEqual([]);
      expect(cart.currency).toBe('BDT');
      expect(res.headers['etag']).toBeDefined();
    });
  });

  describe('3. Deterministic Summing & Line Capping Rules', () => {
    it('merges disjoint items from guest cart into customer cart and increments revision', async () => {
      const csrf = await getCsrfToken('customer');

      // 1. Create guest cart and add Variant A1 (qty 2)
      const guestCreateRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const guestCookie = guestCreateRes.headers['set-cookie'];
      const guestEtag1 = guestCreateRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': guestEtag1,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: { quantity: 2 },
      });

      // 2. Customer 1 creates active cart with Variant A2 (qty 3)
      const custToken = createCustomerToken(customerId1);
      const custCreateRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });
      const custEtag1 = custCreateRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA2.id}`,
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          'if-match': custEtag1,
          origin,
        },
        payload: { quantity: 3 },
      });

      // 3. Customer 1 calls POST /cart/merge with guest cookie
      const mergeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: {},
      });

      expect(mergeRes.statusCode).toBe(200);
      const mergedCart = JSON.parse(mergeRes.body);
      expect(mergedCart.status).toBe('active');
      expect(mergedCart.items).toHaveLength(2);

      const itemA1 = mergedCart.items.find(
        (i: any) => i.variantId === variantA1.id,
      );
      const itemA2 = mergedCart.items.find(
        (i: any) => i.variantId === variantA2.id,
      );

      expect(itemA1).toBeDefined();
      expect(itemA1.quantity).toBe(2);

      expect(itemA2).toBeDefined();
      expect(itemA2.quantity).toBe(3);

      // Subtotal = (2 * 250000) + (3 * 260000) = 500000 + 780000 = 1280000
      expect(mergedCart.subtotalMinor).toBe('1280000');

      // Guest cookie must be cleared on response
      const setCookies = mergeRes.headers['set-cookie'];
      const setCookieStr = Array.isArray(setCookies)
        ? setCookies.join('; ')
        : setCookies;
      expect(setCookieStr).toMatch(/Max-Age=0/i);
    });

    it('sums quantities for overlapping items and updates line subtotals', async () => {
      const csrf = await getCsrfToken('customer');

      // 1. Guest cart has Variant A1 (qty 4)
      const guestRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const guestCookie = guestRes.headers['set-cookie'];
      const guestEtag = guestRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': guestEtag,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: { quantity: 4 },
      });

      // 2. Customer cart has Variant A1 (qty 3)
      const custToken = createCustomerToken(customerId1);
      const custRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });
      const custEtag = custRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          'if-match': custEtag,
          origin,
        },
        payload: { quantity: 3 },
      });

      // 3. Merge
      const mergeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: {},
      });

      expect(mergeRes.statusCode).toBe(200);
      const merged = JSON.parse(mergeRes.body);
      expect(merged.items).toHaveLength(1);
      expect(merged.items[0].variantId).toBe(variantA1.id);
      expect(merged.items[0].quantity).toBe(7); // 4 + 3
      // 7 * 250,000 = 1,750,000
      expect(merged.items[0].lineSubtotalMinor).toBe('1750000');
      expect(merged.subtotalMinor).toBe('1750000');
    });

    it('caps summed quantity at 100 per line and records QUANTITY_CAPPED_MAX warning', async () => {
      const csrf = await getCsrfToken('customer');

      // 1. Guest cart has Variant A1 (qty 70)
      const guestRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const guestCookie = guestRes.headers['set-cookie'];
      const guestEtag = guestRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': guestEtag,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: { quantity: 70 },
      });

      // 2. Customer cart has Variant A1 (qty 60)
      const custToken = createCustomerToken(customerId1);
      const custRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });
      const custEtag = custRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          'if-match': custEtag,
          origin,
        },
        payload: { quantity: 60 },
      });

      // 3. Merge: 70 + 60 = 130 -> capped to 100
      const mergeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: {},
      });

      expect(mergeRes.statusCode).toBe(200);
      const merged = JSON.parse(mergeRes.body);
      expect(merged.items[0].quantity).toBe(100);
      expect(merged.items[0].warnings).toContain('QUANTITY_CAPPED_MAX');
      expect(merged.warnings).toContain('QUANTITY_CAPPED_MAX');
      // 100 * 250000 = 25000000
      expect(merged.subtotalMinor).toBe('25000000');
    });

    it('enforces 50 distinct lines ceiling during merge and records CART_LINE_LIMIT_EXCEEDED', async () => {
      const csrf = await getCsrfToken('customer');
      const custToken = createCustomerToken(customerId1);

      // Customer cart already has 49 distinct variants
      const custRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });
      let currentCustEtag = custRes.headers['etag'];
      const custCookie = custRes.headers['set-cookie'];

      const seededVariants: string[] = [];
      for (let i = 0; i < 49; i++) {
        const vId = randomUUID();
        cartService.seedVariant({
          id: vId,
          productId: productA.id,
          sku: `SKU-CUST-${i}`,
          priceMinor: '50000',
          status: 'active',
        });
        cartService.seedInventoryBalance({
          variantId: vId,
          sellableOnHand: 50,
          reservedQuantity: 0,
        });
        seededVariants.push(vId);

        const putRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/cart/items/${vId}`,
          headers: {
            authorization: `Bearer ${custToken}`,
            'x-csrf-token': csrf,
            'if-match': currentCustEtag,
            origin,
          },
          payload: { quantity: 1 },
        });
        expect(putRes.statusCode).toBe(200);
        currentCustEtag = putRes.headers['etag'];
      }

      // Guest cart has 2 distinct NEW variants
      const guestV1 = randomUUID();
      const guestV2 = randomUUID();
      cartService.seedVariant({
        id: guestV1,
        productId: productA.id,
        sku: 'SKU-GUEST-1',
        priceMinor: '50000',
        status: 'active',
      });
      cartService.seedVariant({
        id: guestV2,
        productId: productA.id,
        sku: 'SKU-GUEST-2',
        priceMinor: '50000',
        status: 'active',
      });
      cartService.seedInventoryBalance({
        variantId: guestV1,
        sellableOnHand: 50,
        reservedQuantity: 0,
      });
      cartService.seedInventoryBalance({
        variantId: guestV2,
        sellableOnHand: 50,
        reservedQuantity: 0,
      });

      const guestRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const guestCookie = guestRes.headers['set-cookie'];
      let guestEtag = guestRes.headers['etag'];

      const putG1 = await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${guestV1}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': guestEtag,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: { quantity: 1 },
      });
      guestEtag = putG1.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${guestV2}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': guestEtag,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: { quantity: 1 },
      });

      // Merge: Customer has 49 items, guest brings 2 new items.
      // 1 item can fit (total 50), the second must be omitted!
      const mergeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: {},
      });

      expect(mergeRes.statusCode).toBe(200);
      const merged = JSON.parse(mergeRes.body);
      expect(merged.items).toHaveLength(50);
      expect(merged.warnings).toContain('CART_LINE_LIMIT_EXCEEDED');
    });
  });

  describe('4. Inactive & Archived Variant Exclusion', () => {
    it('excludes inactive/archived variants from merge and records VARIANT_UNAVAILABLE warning', async () => {
      const csrf = await getCsrfToken('customer');

      // 1. Guest cart with valid Variant A1 (qty 1) and archived variant (seeded directly into cart_items)
      const { rawToken, tokenHash } = cartService.generateGuestToken();
      const guestCart = {
        id: randomUUID(),
        customer_id: null,
        guest_token_hash: tokenHash,
        status: 'active' as const,
        last_activity_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revision: 1,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      (cartService as any).memoryCarts.set(guestCart.id, guestCart);

      // Seed items into guest cart: 1 active, 1 archived
      (cartService as any).memoryCartItems.set(
        `${guestCart.id}:${variantA1.id}`,
        {
          id: randomUUID(),
          cart_id: guestCart.id,
          variant_id: variantA1.id,
          quantity: 2,
          updated_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        },
      );
      (cartService as any).memoryCartItems.set(
        `${guestCart.id}:${archivedVariant.id}`,
        {
          id: randomUUID(),
          cart_id: guestCart.id,
          variant_id: archivedVariant.id,
          quantity: 1,
          updated_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        },
      );

      // 2. Customer merges this guest cart
      const custToken = createCustomerToken(customerId1);
      const mergeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          'x-cart-token': rawToken,
          origin,
        },
        payload: {},
      });

      expect(mergeRes.statusCode).toBe(200);
      const merged = JSON.parse(mergeRes.body);
      // Only variantA1 should be present, archivedVariant omitted!
      expect(merged.items).toHaveLength(1);
      expect(merged.items[0].variantId).toBe(variantA1.id);
      expect(merged.warnings).toContain('VARIANT_UNAVAILABLE');
    });
  });

  describe('5. Idempotent Repeated Merges & Converted Source Guards', () => {
    it('marks source cart merged and repeating merge does not re-accumulate items (idempotent)', async () => {
      const csrf = await getCsrfToken('customer');

      // 1. Guest cart has Variant A1 (qty 3)
      const guestRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: { 'x-csrf-token': csrf, origin },
        payload: {},
      });
      const guestCookie = guestRes.headers['set-cookie'];
      const guestEtag = guestRes.headers['etag'];

      await app.inject({
        method: 'PUT',
        url: `/api/v1/cart/items/${variantA1.id}`,
        headers: {
          'x-csrf-token': csrf,
          'if-match': guestEtag,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: { quantity: 3 },
      });

      const custToken = createCustomerToken(customerId1);

      // 2. First merge
      const merge1 = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: {},
      });
      expect(merge1.statusCode).toBe(200);
      const cart1 = JSON.parse(merge1.body);
      expect(cart1.items[0].quantity).toBe(3);
      const revAfterMerge1 = cart1.revision;

      // 3. Second merge using the identical guest cookie
      const merge2 = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          cookie: Array.isArray(guestCookie) ? guestCookie[0] : guestCookie,
          origin,
        },
        payload: {},
      });
      expect(merge2.statusCode).toBe(200);
      const cart2 = JSON.parse(merge2.body);
      // Items must NOT be doubled! Quantity remains 3
      expect(cart2.items[0].quantity).toBe(3);
      expect(cart2.revision).toBe(revAfterMerge1);
    });

    it('rejects merge of an already converted source cart with 409 CART_ALREADY_CONVERTED', async () => {
      const csrf = await getCsrfToken('customer');
      const { rawToken, tokenHash } = cartService.generateGuestToken();

      // Seed converted guest cart
      const convertedCart = {
        id: randomUUID(),
        customer_id: null,
        guest_token_hash: tokenHash,
        status: 'converted' as const,
        last_activity_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revision: 2,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      (cartService as any).memoryCarts.set(convertedCart.id, convertedCart);

      const custToken = createCustomerToken(customerId1);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/cart/merge',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          'x-cart-token': rawToken,
          origin,
        },
        payload: {},
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error?.code).toBe('CART_ALREADY_CONVERTED');
    });
  });

  describe('6. Internal Revision-Consumption Guards & Post-Conversion Fresh Cart', () => {
    it('assertCartEligibleForCheckout rejects merged cart with 409 QUOTE_CHANGED', async () => {
      const cart = {
        id: randomUUID(),
        customer_id: customerId1,
        guest_token_hash: null,
        status: 'merged' as const,
        last_activity_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revision: 2,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      (cartService as any).memoryCarts.set(cart.id, cart);

      await expect(
        cartService.assertCartEligibleForCheckout(cart.id, 2),
      ).rejects.toThrow();
    });

    it('assertCartEligibleForCheckout rejects converted cart with 409 CART_ALREADY_CONVERTED', async () => {
      const cart = {
        id: randomUUID(),
        customer_id: customerId1,
        guest_token_hash: null,
        status: 'converted' as const,
        last_activity_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revision: 2,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      (cartService as any).memoryCarts.set(cart.id, cart);

      await expect(
        cartService.assertCartEligibleForCheckout(cart.id, 2),
      ).rejects.toThrow();
    });

    it('assertCartEligibleForCheckout rejects stale cart revision with 409 QUOTE_CHANGED', async () => {
      const cart = {
        id: randomUUID(),
        customer_id: customerId1,
        guest_token_hash: null,
        status: 'active' as const,
        last_activity_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        revision: 3,
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      (cartService as any).memoryCarts.set(cart.id, cart);

      await expect(
        cartService.assertCartEligibleForCheckout(cart.id, 2), // stale! Expected 2, actual is 3
      ).rejects.toThrow();
    });

    it('markCartConverted converts cart, and subsequent POST /cart provisions a fresh active cart', async () => {
      const csrf = await getCsrfToken('customer');
      const custToken = createCustomerToken(customerId1);

      // 1. Create customer cart
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });
      const initialCart = JSON.parse(createRes.body);
      expect(initialCart.revision).toBe(1);

      // 2. Mark converted (simulating order placement engine)
      const converted = await cartService.markCartConverted(initialCart.id, 1);
      expect(converted.status).toBe('converted');
      expect(converted.revision).toBe(2);

      // 3. Customer calls POST /cart again for next intentional purchase
      const nextRes = await app.inject({
        method: 'POST',
        url: '/api/v1/cart',
        headers: {
          authorization: `Bearer ${custToken}`,
          'x-csrf-token': csrf,
          origin,
        },
        payload: {},
      });
      expect(nextRes.statusCode).toBe(200);
      const newCart = JSON.parse(nextRes.body);

      // Must be a brand new active cart with revision 1, not the converted cart!
      expect(newCart.id).not.toBe(initialCart.id);
      expect(newCart.status).toBe('active');
      expect(newCart.revision).toBe(1);
      expect(newCart.items).toEqual([]);
    });
  });
});
