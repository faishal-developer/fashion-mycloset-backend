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
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { TrackingService } from '../../src/modules/analytics/tracking.service.js';
import { AttributionService } from '../../src/modules/analytics/attribution.service.js';
import { PrivacyConsentService } from '../../src/modules/privacy/privacy-consent.service.js';
import type { CallerCartContext } from '../../src/modules/checkout/cart.types.js';

describe('ANL-002: Last-Touch Attribution & Authoritative Converting-Session Linkage (Integration)', () => {
  let app: NestFastifyApplication;
  let cartService: CartService;
  let quoteService: CheckoutQuoteService;
  let placementService: CheckoutPlacementService;
  let adminQuoteService: AdminOrderQuoteService;
  let deliveryService: DeliveryService;
  let pricingService: PricingService;
  let tokenService: TokenService;
  let trackingService: TrackingService;
  let attributionService: AttributionService;
  let privacyService: PrivacyConsentService;

  const origin = 'http://localhost:3000';

  // Seeded test products & variants
  const productA = {
    id: randomUUID(),
    title: 'Heritage Silk Panjabi',
    slug: 'heritage-silk-panjabi',
    status: 'published' as const,
    categoryId: randomUUID(),
  };

  const variantA1 = {
    id: randomUUID(),
    productId: productA.id,
    sku: 'PAN-SLK-40',
    optionSignature: 'color:cream|size:40',
    priceMinor: '250000', // 2,500 BDT
    status: 'active' as const,
    title: 'Heritage Silk Panjabi - Cream 40',
  };

  const customerId1 = randomUUID();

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
      return null;
    },
  };

  const zoneId = randomUUID();
  const deliveryMethodCode = 'standard';

  const validShippingAddress = {
    recipientName: 'Faishal Customer',
    phone: '01712345678',
    countryCode: 'BD' as const,
    district: 'Dhaka',
    area: 'Dhanmondi',
    addressLine: 'Road 5, House 12',
    districtCode: 'BD-13',
    areaCode: 'BD-13-DHANMONDI',
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthSessionService)
      .useValue(mockAuthSessionService)
      .compile();

    cartService = moduleRef.get(CartService);
    quoteService = moduleRef.get(CheckoutQuoteService);
    placementService = moduleRef.get(CheckoutPlacementService);
    adminQuoteService = moduleRef.get(AdminOrderQuoteService);
    deliveryService = moduleRef.get(DeliveryService);
    pricingService = moduleRef.get(PricingService);
    tokenService = moduleRef.get(TokenService);
    trackingService = moduleRef.get(TrackingService);
    attributionService = moduleRef.get(AttributionService);
    privacyService = moduleRef.get(PrivacyConsentService);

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
    trackingService.clearMemoryStore();
    attributionService.clearMemoryStore();

    // Seed products & variants
    cartService.seedProduct(productA);
    cartService.seedVariant(variantA1);
    cartService.seedInventoryBalance({
      variantId: variantA1.id,
      sellableOnHand: 100,
      reservedQuantity: 0,
      weightedAverageCost: '150.000000',
    });

    const nowIso = new Date().toISOString();
    // Seed delivery zone & rate
    deliveryService.seedMemoryZone({
      id: zoneId,
      code: 'ZONE-DHAKA',
      name: 'Dhaka Metropolitan Zone',
      country_code: 'BD',
      area_rules: { districtCodes: ['BD-13'], areaCodes: ['BD-13-DHANMONDI'] },
      active: true,
      created_at: nowIso,
      updated_at: nowIso,
    });

    deliveryService.seedMemoryRate({
      id: randomUUID(),
      zone_id: zoneId,
      method_code: deliveryMethodCode,
      base_minor: 6000,
      per_kg_minor: 0,
      cod_fee_minor: 0,
      weight_tier_enabled: false,
      active: true,
      created_at: nowIso,
      updated_at: nowIso,
    });

    deliveryService.seedMemoryVariant(variantA1.id, {
      weightGrams: 300,
      priceMinor: 150000,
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

  const createGuestCartAndQuote = async () => {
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
    return {
      checkoutId: quote.checkoutId ?? quote.data?.checkoutId,
      fingerprint: quote.quoteFingerprint ?? quote.data?.quoteFingerprint,
      guestCookie,
    };
  };

  // Helper to establish tracking session with consent
  const establishActiveTrackingSession = async (campaignCode?: string) => {
    // Grant analytics consent via privacy service
    const subject = {
      type: 'guest' as const,
      anonymousSubjectHash: randomUUID(),
    };
    privacyService.hasConsent = async () => true;

    const sessionRes = await trackingService.establishTrackingSession(
      {
        landingPath: '/products/panjabi',
        deviceClass: 'desktop',
        campaignCode,
      },
      subject,
    );

    return {
      session: sessionRes.session!,
      trackingCookieToken: sessionRes.trackingCookieToken!,
    };
  };

  // ---------------------------------------------------------------------------
  // 1. Authoritative Converting-Session Linkage & Last-Touch Attribution
  // ---------------------------------------------------------------------------
  describe('Authoritative Converting-Session Linkage & Last-Touch Attribution', () => {
    it('binds conversion_session_id and records campaign touch attribution snapshot on order placement', async () => {
      const { session, trackingCookieToken } =
        await establishActiveTrackingSession('FB_EID_CAMPAIGN_2026');
      const { checkoutId, fingerprint, guestCookie } =
        await createGuestCartAndQuote();

      const csrf = await getCsrfToken();
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: `${guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });

      expect(placeRes.statusCode).toBe(201);
      const placed = JSON.parse(placeRes.body).data;
      expect(placed.orderId).toBeDefined();

      // 1. Verify checkout_attempts conversion linkage
      const attempt = quoteService.getMemoryCheckoutAttemptById(checkoutId);
      expect(attempt).toBeDefined();
      expect(attempt!.conversion_session_id).toBe(session.id);
      expect(attempt!.conversion_context).toEqual({
        schema_version: 1,
        state: 'tracked',
        consent_policy_version: '2026-10-20',
      });

      // 2. Verify order_attributions record
      const attribution = await attributionService.getAttributionByOrderId(
        placed.orderId,
      );
      expect(attribution).toBeDefined();
      expect(attribution!.order_id).toBe(placed.orderId);
      expect(attribution!.model).toBe('last_touch');
      expect(attribution!.attribution_window_days).toBe(30);
      expect(attribution!.definition_version).toBe(1);
      expect(attribution!.touch_snapshot.source).toBe('FB_EID_CAMPAIGN_2026');
      expect(attribution!.touch_snapshot.campaign_code).toBe(
        'FB_EID_CAMPAIGN_2026',
      );
      expect(attribution!.touch_snapshot.medium).toBe('referral');
      expect(attribution!.touch_snapshot.touch_id).toBeDefined();
    });

    it('records honest direct attribution snapshot when order is placed without tracking cookie', async () => {
      const { checkoutId, fingerprint, guestCookie } =
        await createGuestCartAndQuote();

      const csrf = await getCsrfToken();
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: guestCookie, // NO tracking cookie
        },
        payload: {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });

      expect(placeRes.statusCode).toBe(201);
      const placed = JSON.parse(placeRes.body).data;

      // 1. Checkout attempt stays untracked
      const attempt = quoteService.getMemoryCheckoutAttemptById(checkoutId);
      expect(attempt!.conversion_session_id).toBeNull();
      expect(attempt!.conversion_context).toEqual({
        schema_version: 1,
        state: 'untracked',
      });

      // 2. Order attribution records honest direct touch
      const attribution = await attributionService.getAttributionByOrderId(
        placed.orderId,
      );
      expect(attribution).toBeDefined();
      expect(attribution!.model).toBe('last_touch');
      expect(attribution!.campaign_id).toBeNull();
      expect(attribution!.touch_snapshot.source).toBe('direct');
      expect(attribution!.touch_snapshot.medium).toBe('none');
      expect(attribution!.touch_snapshot.touch_id).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Distinct Converting-Session Counting (Two Orders, Same Session)
  // ---------------------------------------------------------------------------
  describe('Distinct Converting-Session Accounting', () => {
    it('counts one distinct converting session when two orders are placed from the same tracking session', async () => {
      const { session, trackingCookieToken } =
        await establishActiveTrackingSession('GOOGLE_SEARCH_ADS');

      // Order 1
      const q1 = await createGuestCartAndQuote();
      const csrf = await getCsrfToken();
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${q1.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: `${q1.guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: q1.fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });
      expect(res1.statusCode).toBe(201);

      // Order 2 (same session)
      const q2 = await createGuestCartAndQuote();
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${q2.checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: `${q2.guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: q2.fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });
      expect(res2.statusCode).toBe(201);

      // Verify both attempts point to the exact same conversion_session_id
      const attempt1 = quoteService.getMemoryCheckoutAttemptById(q1.checkoutId);
      const attempt2 = quoteService.getMemoryCheckoutAttemptById(q2.checkoutId);
      expect(attempt1!.conversion_session_id).toBe(session.id);
      expect(attempt2!.conversion_session_id).toBe(session.id);

      // Verify conversion metrics distinct session count
      const metrics = await attributionService.getConversionMetrics();
      expect(metrics.totalOrders).toBe(2);
      expect(metrics.distinctConvertingSessions).toBe(1);
      expect(metrics.lastTouchBreakdown['GOOGLE_SEARCH_ADS']).toBe(2);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Staff Checkout Never Uses Shopper Session
  // ---------------------------------------------------------------------------
  describe('Staff Checkout Boundary', () => {
    it('enforces untracked conversion context for staff checkout even if tracking cookie is supplied', async () => {
      const { trackingCookieToken } =
        await establishActiveTrackingSession('INFLUENCER_CODE');
      const { checkoutId, fingerprint, guestCookie } =
        await createGuestCartAndQuote();

      // Artificially mark checkout as initiated by staff (phone order / admin proxy)
      const attempt = quoteService.getMemoryCheckoutAttemptById(checkoutId)!;
      const staffId = randomUUID();
      attempt.initiated_by_staff_id = staffId;

      // 1. Customer route rejects staff-initiated quote with 404 (isolation invariant)
      const csrf = await getCsrfToken();
      const placeResCustomer = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: `${guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });
      expect(placeResCustomer.statusCode).toBe(404);

      // 2. Staff places order via admin quote service
      const staffAuthority = {
        userId: staffId,
        staffId,
        roleCode: 'support_agent',
        hasPermission: (_perm: string) => true,
      } as any;

      const { placedOrder } = await adminQuoteService.placeAdminOrder(
        staffAuthority,
        checkoutId,
        randomUUID(),
        {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      );
      expect(placedOrder.orderId).toBeDefined();

      // Staff order MUST remain strictly untracked
      expect(attempt.conversion_session_id).toBeNull();
      expect(attempt.conversion_context).toEqual({
        schema_version: 1,
        state: 'untracked',
      });

      // Attribution records direct
      const attribution = await attributionService.getAttributionByOrderId(
        placedOrder.orderId,
      );
      expect(attribution!.touch_snapshot.source).toBe('direct');
      expect(attribution!.touch_snapshot.campaign_code).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Idempotent Replay Never Rebinds
  // ---------------------------------------------------------------------------
  describe('Idempotent Replay Invariant', () => {
    it('returns existing order on replay and never rebinds attribution or changes conversion session', async () => {
      const { session, trackingCookieToken } =
        await establishActiveTrackingSession('INSTAGRAM_BIO');
      const { checkoutId, fingerprint, guestCookie } =
        await createGuestCartAndQuote();

      const csrf = await getCsrfToken();
      const idempotencyKey = randomUUID();

      // First call
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: `${guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });
      expect(res1.statusCode).toBe(201);
      const order1 = JSON.parse(res1.body).data;

      const attribution1 = await attributionService.getAttributionByOrderId(
        order1.orderId,
      );
      expect(attribution1).toBeDefined();

      // Second call (replay with same idempotency key)
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': idempotencyKey,
          cookie: `${guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });
      expect(res2.statusCode).toBe(201);
      expect(res2.headers['idempotency-replayed']).toBe('true');
      const order2 = JSON.parse(res2.body).data;
      expect(order2.orderId).toBe(order1.orderId);

      // Attribution count must remain exactly 1 and untouched
      const attribution2 = await attributionService.getAttributionByOrderId(
        order2.orderId,
      );
      expect(attribution2!.id).toBe(attribution1!.id);
      expect(attributionService.getMemoryAttributions().length).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Attribution Snapshot Durability Over Raw Tracking Expiry
  // ---------------------------------------------------------------------------
  describe('Snapshot Durability Over Raw Tracking Expiry', () => {
    it('preserves order_attributions touch_snapshot even when raw touches and sessions expire', async () => {
      const { session, trackingCookieToken } =
        await establishActiveTrackingSession('TIKTOK_VIRAL');
      const { checkoutId, fingerprint, guestCookie } =
        await createGuestCartAndQuote();

      const csrf = await getCsrfToken();
      const placeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/checkout/quotes/${checkoutId}/place`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          cookie: `${guestCookie}; cm_tracking=${trackingCookieToken}`,
        },
        payload: {
          quoteFingerprint: fingerprint,
          acceptedTermsVersion: '2026-10-20',
        },
      });
      expect(placeRes.statusCode).toBe(201);
      const placed = JSON.parse(placeRes.body).data;

      // Simulate 30-day raw tracking cleanup: purge raw tracking touches & sessions
      trackingService.clearMemoryStore();

      // The durable order_attributions record MUST remain fully intact
      const attribution = await attributionService.getAttributionByOrderId(
        placed.orderId,
      );
      expect(attribution).toBeDefined();
      expect(attribution!.order_id).toBe(placed.orderId);
      expect(attribution!.touch_snapshot.source).toBe('TIKTOK_VIRAL');
      expect(attribution!.touch_snapshot.campaign_code).toBe('TIKTOK_VIRAL');
      expect(attribution!.touch_snapshot.medium).toBe('referral');
    });
  });
});
