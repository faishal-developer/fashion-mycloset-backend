import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { ReviewsService } from '../../src/modules/engagement/reviews.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('ENG-005: Verified Website/Phone Reviews, Consent and Moderation History', () => {
  let app: NestFastifyApplication;
  let reviewsService: ReviewsService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  // Customer A
  const userIdA = '00000000-0000-4000-8000-000000000101';
  const customerProfileA = '00000000-0000-4000-8000-000000000111';

  // Customer B
  const userIdB = '00000000-0000-4000-8000-000000000201';
  const customerProfileB = '00000000-0000-4000-8000-000000000211';

  // Products
  const productId1 = '00000000-0000-4000-8000-000000000301';
  const productSlug1 = 'panjabi-classic-blue';
  const productId2 = '00000000-0000-4000-8000-000000000302';
  const productSlug2 = 'silk-kurta-gold';

  // Order Items
  const orderItemIdA1 = '00000000-0000-4000-8000-000000000401'; // delivered, Customer A, product 1
  const orderItemIdA2 = '00000000-0000-4000-8000-000000000402'; // pending/shipped, Customer A, product 1
  const orderItemIdB1 = '00000000-0000-4000-8000-000000000403'; // delivered, Customer B, product 1
  const orderItemIdPhone = '00000000-0000-4000-8000-000000000404'; // delivered, product 2

  // Staff authorities
  const staffPublisher: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000801',
    userId: '00000000-0000-4000-8000-000000000811',
    roleCode: 'support_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'engagement.view',
      'engagement.create',
      'engagement.edit',
      'engagement.publish',
    ]),
    hasPermission: (code: string) =>
      [
        'engagement.view',
        'engagement.create',
        'engagement.edit',
        'engagement.publish',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'engagement.view',
          'engagement.create',
          'engagement.edit',
          'engagement.publish',
        ].includes(c),
      ),
  };

  const staffEditor: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000802',
    userId: '00000000-0000-4000-8000-000000000812',
    roleCode: 'support_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'engagement.view',
      'engagement.create',
      'engagement.edit',
    ]),
    hasPermission: (code: string) =>
      ['engagement.view', 'engagement.create', 'engagement.edit'].includes(
        code,
      ),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['engagement.view', 'engagement.create', 'engagement.edit'].includes(c),
      ),
  };

  const staffViewer: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000803',
    userId: '00000000-0000-4000-8000-000000000813',
    roleCode: 'support_viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['engagement.view']),
    hasPermission: (code: string) => ['engagement.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['engagement.view'].includes(c)),
  };

  const staffNoEngagement: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000804',
    userId: '00000000-0000-4000-8000-000000000814',
    roleCode: 'orders_agent',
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
      if (staffId === staffPublisher.staffId) return staffPublisher;
      if (staffId === staffEditor.staffId) return staffEditor;
      if (staffId === staffViewer.staffId) return staffViewer;
      if (staffId === staffNoEngagement.staffId) return staffNoEngagement;
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Unknown test staffId: ${staffId}`,
      });
    },
  };

  const mockAuthSessionService = {
    validateAccessSession: async (claims: any) => {
      if (claims.sub === userIdA) {
        return {
          user: {
            id: userIdA,
            displayName: 'Alice Customer',
            locale: 'en',
            email: 'alice@clothmart.internal',
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000),
            absoluteExpiresAt: new Date(Date.now() + 86400000),
          },
        };
      }
      if (claims.sub === userIdB) {
        return {
          user: {
            id: userIdB,
            displayName: 'Bob Customer',
            locale: 'en',
            email: 'bob@clothmart.internal',
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000),
            absoluteExpiresAt: new Date(Date.now() + 86400000),
          },
        };
      }

      const staffUserMap: Record<string, string> = {
        [staffPublisher.userId]: staffPublisher.staffId,
        [staffEditor.userId]: staffEditor.staffId,
        [staffViewer.userId]: staffViewer.staffId,
        [staffNoEngagement.userId]: staffNoEngagement.staffId,
      };

      if (staffUserMap[claims.sub]) {
        return {
          user: {
            id: claims.sub,
            displayName: 'Staff User',
            locale: 'en',
            email: 'staff@clothmart.internal',
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000),
            absoluteExpiresAt: new Date(Date.now() + 86400000),
          },
          staff: {
            id: staffUserMap[claims.sub],
          },
        };
      }

      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Unauthorized',
      });
    },
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthSessionService)
      .useValue(mockAuthSessionService)
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    reviewsService = moduleRef.get(ReviewsService);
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
    reviewsService.clearMemoryStore();

    // Seed products
    reviewsService.seedProduct(
      productId1,
      productSlug1,
      'Panjabi Classic Blue',
    );
    reviewsService.seedProduct(productId2, productSlug2, 'Silk Kurta Gold');

    // Seed delivered & undelivered order items
    reviewsService.seedDeliveredOrderItem(
      orderItemIdA1,
      productId1,
      customerProfileA,
      userIdA,
      'delivered',
    );
    reviewsService.seedDeliveredOrderItem(
      orderItemIdA2,
      productId1,
      customerProfileA,
      userIdA,
      'shipped',
    );
    reviewsService.seedDeliveredOrderItem(
      orderItemIdB1,
      productId1,
      customerProfileB,
      userIdB,
      'delivered',
    );
    reviewsService.seedDeliveredOrderItem(
      orderItemIdPhone,
      productId2,
      customerProfileB,
      userIdB,
      'delivered',
    );
  });

  async function getCsrfToken(
    audience: 'customer' | 'staff' = 'customer',
  ): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  }

  function getCustomerToken(userId: string): string {
    const pair = tokenService.issueTokenPair({
      userId,
      audience: 'customer',
      sessionId: randomUUID(),
      authRevision: 1,
      permissionRevision: 1,
    });
    return pair.accessToken;
  }

  function getStaffToken(authority: EffectiveStaffAuthority): string {
    const pair = tokenService.issueTokenPair({
      userId: authority.userId,
      audience: 'staff',
      sessionId: randomUUID(),
      authRevision: 1,
      permissionRevision: authority.permissionRevision,
      staffId: authority.staffId,
    });
    return pair.accessToken;
  }

  // ---------------------------------------------------------------------------
  // 1. Customer Website Review Submission
  // ---------------------------------------------------------------------------

  it('1. POST /api/v1/reviews accepts valid review for delivered order item and returns 201 Created with Location', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'The fabric and fit are truly fantastic! Highly recommended.',
        publicationConsent: {
          policyVersion: '2026.1',
          granted: true,
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.productId).toBe(productId1);
    expect(body.orderItemId).toBe(orderItemIdA1);
    expect(body.rating).toBe(5);
    expect(body.displayName).toBe('Alice C.');
    expect(body.channel).toBe('website');
    expect(body.verifiedPurchase).toBe(true);
    expect(body.status).toBe('pending');
    expect(res.headers.location).toBe(`/api/v1/reviews/${body.id}`);
  });

  // ---------------------------------------------------------------------------
  // 2. Delivered Order Gate
  // ---------------------------------------------------------------------------

  it('2. POST /api/v1/reviews rejects review submission for non-delivered order line with 422 VALIDATION_FAILED', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA2, // status: shipped, not delivered
        rating: 4,
        displayName: 'Alice C.',
        body: 'I have not received it yet, but excited to wear it soon.',
        publicationConsent: {
          policyVersion: '2026.1',
          granted: true,
        },
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });

  // ---------------------------------------------------------------------------
  // 3. Cross-Product Mismatch
  // ---------------------------------------------------------------------------

  it('3. POST /api/v1/reviews rejects review where order item product does not match productId with 422', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        productId: productId2, // Mismatch: orderItemIdA1 was for productId1
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'Great quality clothing, loved the feel and touch.',
        publicationConsent: {
          policyVersion: '2026.1',
          granted: true,
        },
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });

  // ---------------------------------------------------------------------------
  // 4. Account Isolation on Review Submission
  // ---------------------------------------------------------------------------

  it('4. POST /api/v1/reviews rejects attempting to review another customer’s order item with 403 PERMISSION_DENIED', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdB1, // Belongs to Customer B
        rating: 5,
        displayName: 'Alice C.',
        body: 'Writing review for an item purchased by someone else.',
        publicationConsent: {
          policyVersion: '2026.1',
          granted: true,
        },
      },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.PERMISSION_DENIED,
    );
  });

  // ---------------------------------------------------------------------------
  // 5. Unique Order Item Review Constraint
  // ---------------------------------------------------------------------------

  it('5. POST /api/v1/reviews rejects duplicate review submission for the same order item with 409 CONFLICT', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const payload = {
      productId: productId1,
      orderItemId: orderItemIdA1,
      rating: 5,
      displayName: 'Alice C.',
      body: 'Initial review for this delivered order line.',
      publicationConsent: {
        policyVersion: '2026.1',
        granted: true,
      },
    };

    // First review
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload,
    });
    expect(res1.statusCode).toBe(201);

    // Duplicate attempt
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload,
    });
    expect(res2.statusCode).toBe(409);
    const body2 = JSON.parse(res2.body);
    expect(body2.error?.code ?? body2.code).toBe(DOMAIN_ERROR_CODES.CONFLICT);
  });

  // ---------------------------------------------------------------------------
  // 6. Publication Consent Requirement
  // ---------------------------------------------------------------------------

  it('6. POST /api/v1/reviews requires publicationConsent.granted: true and rejects false with 422', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'Review without granting consent to publish.',
        publicationConsent: {
          policyVersion: '2026.1',
          granted: false, // Rejected!
        },
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });

  // ---------------------------------------------------------------------------
  // 7. Customer Review List
  // ---------------------------------------------------------------------------

  it('7. GET /api/v1/me/reviews returns customer’s own reviews with moderation status and excludes other customers’ reviews', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);
    const tokenB = getCustomerToken(userIdB);

    // Customer A submits
    await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'Alice review for item A1.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });

    // Customer B submits
    await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenB}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdB1,
        rating: 4,
        displayName: 'Bob B.',
        body: 'Bob review for item B1.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });

    // Customer A lists own reviews
    const resA = await app.inject({
      method: 'GET',
      url: '/api/v1/me/reviews',
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });
    expect(resA.statusCode).toBe(200);
    const bodyA = JSON.parse(resA.body);
    expect(bodyA.data).toHaveLength(1);
    expect(bodyA.data[0].orderItemId).toBe(orderItemIdA1);
    expect(bodyA.data[0].status).toBe('pending');
  });

  // ---------------------------------------------------------------------------
  // 8. Customer Consent Withdrawal
  // ---------------------------------------------------------------------------

  it('8. POST /api/v1/reviews/:id/withdraw transitions review to withdrawn and clears publishedAt', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);

    const submitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'Review to be withdrawn by customer.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });
    const reviewId = JSON.parse(submitRes.body).id;

    // Withdraw
    const withdrawRes = await app.inject({
      method: 'POST',
      url: `/api/v1/reviews/${reviewId}/withdraw`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { reason: 'No longer wish to display review' },
    });
    expect(withdrawRes.statusCode).toBe(200);
    const withdrawBody = JSON.parse(withdrawRes.body);
    expect(withdrawBody.status).toBe('withdrawn');
    expect(withdrawBody.publishedAt).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 9. Withdrawal Public Invalidation
  // ---------------------------------------------------------------------------

  it('9. Withdrawn review is excluded from public catalog reviews browse', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffPublisher);

    // 1. Submit review
    const submitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'Review that will be published then withdrawn.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });
    const reviewId = JSON.parse(submitRes.body).id;

    // 2. Fetch detail for ETag
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const etag = detailRes.headers.etag;

    // 3. Publish it
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reviews/${reviewId}/moderate`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': etag,
      },
      payload: { status: 'published', reason: 'Approved customer review' },
    });

    // Check public list includes it
    const pubRes1 = await app.inject({
      method: 'GET',
      url: `/api/v1/catalog/products/${productSlug1}/reviews`,
      headers: { origin },
    });
    const pubBody1 = JSON.parse(pubRes1.body);
    expect(pubBody1.items).toHaveLength(1);

    // 4. Withdraw review by customer
    await app.inject({
      method: 'POST',
      url: `/api/v1/reviews/${reviewId}/withdraw`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { reason: 'Customer withdrew consent' },
    });

    // Check public list excludes it
    const pubRes2 = await app.inject({
      method: 'GET',
      url: `/api/v1/catalog/products/${productSlug1}/reviews`,
      headers: { origin },
    });
    const pubBody2 = JSON.parse(pubRes2.body);
    expect(pubBody2.items).toHaveLength(0);
    expect(pubBody2.meta.aggregate.totalCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // 10. Storefront Public Reviews Browse & Caching
  // ---------------------------------------------------------------------------

  it('10. GET /api/v1/catalog/products/:slug/reviews returns C60 cache header, rating aggregates, and omits PII', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffPublisher);

    // Submit and publish
    const submitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 4,
        displayName: 'Alice Public',
        body: 'Very pleasant fabric and quality stitching.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });
    const reviewId = JSON.parse(submitRes.body).id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });

    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reviews/${reviewId}/moderate`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': detailRes.headers.etag,
      },
      payload: { status: 'published', reason: 'Approved' },
    });

    // Public request
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/catalog/products/${productSlug1}/reviews`,
      headers: { origin },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe(
      'public, max-age=60, s-maxage=60',
    );
    const body = JSON.parse(res.body);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].displayName).toBe('Alice Public');
    expect(body.items[0].rating).toBe(4);
    expect(body.items[0].verifiedPurchase).toBe(true);
    expect(body.items[0].channel).toBe('website');

    // Strictly omits private fields
    expect(body.items[0].customerId).toBeUndefined();
    expect(body.items[0].orderItemId).toBeUndefined();
    expect(body.items[0].userId).toBeUndefined();
    expect(body.items[0].contact).toBeUndefined();

    // Aggregates
    expect(body.meta.aggregate.totalCount).toBe(1);
    expect(body.meta.aggregate.averageRating).toBe(4);
    expect(body.meta.aggregate.ratingDistribution['4']).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // 11. Staff Phone Review Creation with Delivered Purchase Proof
  // ---------------------------------------------------------------------------

  it('11. POST /api/v1/admin/reviews records phone review with delivered order line and sets verifiedPurchase: true', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        orderItemId: orderItemIdPhone, // delivered purchase
        customerId: customerProfileB,
        rating: 5,
        displayName: 'Mr. Khan (Phone)',
        body: 'Customer called stating the silk kurta was magnificent.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary:
            'Explicit verbal consent obtained on recorded line at 14:32',
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.channel).toBe('phone');
    expect(body.verifiedPurchase).toBe(true);
    expect(body.status).toBe('pending');
    expect(res.headers.location).toBe(`/api/v1/admin/reviews/${body.id}`);
  });

  // ---------------------------------------------------------------------------
  // 12. Staff Phone Review Creation Without Purchase Proof
  // ---------------------------------------------------------------------------

  it('12. POST /api/v1/admin/reviews without order item sets honest verifiedPurchase: false label', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        // No orderItemId supplied
        rating: 4,
        displayName: 'Guest Caller',
        body: 'Customer called complimenting store service and fabric sample.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary:
            'Oral permission to post feedback without linked order',
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.channel).toBe('phone');
    expect(body.verifiedPurchase).toBe(false); // Honest label!
    expect(body.status).toBe('pending');
  });

  // ---------------------------------------------------------------------------
  // 13. Anti-Fabrication Guard for Staff Phone Review
  // ---------------------------------------------------------------------------

  it('13. POST /api/v1/admin/reviews rejects fabricated/non-delivered order line with 422 VALIDATION_FAILED', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        orderItemId: randomUUID(), // Fabricated non-existent order item
        rating: 5,
        displayName: 'Fraud Attempt',
        body: 'Attempting to create verified review with fabricated order item.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Fabricated proof',
        },
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });

  // ---------------------------------------------------------------------------
  // 14. Admin Review List & Filtering
  // ---------------------------------------------------------------------------

  it('14. GET /api/v1/admin/reviews filters triage stream by status, productId, and channel', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffPublisher);

    // 1. Website review (productId1, channel website)
    await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'First review on website channel.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });

    // 2. Phone review (productId2, channel phone)
    await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        orderItemId: orderItemIdPhone,
        rating: 4,
        displayName: 'Phone Caller',
        body: 'Second review on phone channel.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Phone call log #4298',
        },
      },
    });

    // Filter by channel: phone
    const resPhone = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reviews?channel=phone',
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    expect(resPhone.statusCode).toBe(200);
    const bodyPhone = JSON.parse(resPhone.body);
    expect(bodyPhone.data).toHaveLength(1);
    expect(bodyPhone.data[0].channel).toBe('phone');

    // Filter by productId: productId1
    const resProd1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews?productId=${productId1}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    expect(resProd1.statusCode).toBe(200);
    const bodyProd1 = JSON.parse(resProd1.body);
    expect(bodyProd1.data).toHaveLength(1);
    expect(bodyProd1.data[0].productId).toBe(productId1);
  });

  // ---------------------------------------------------------------------------
  // 15. Admin Review Detail & ETag
  // ---------------------------------------------------------------------------

  it('15. GET /api/v1/admin/reviews/:id returns consent summary, complete revision history, and canonical ETag', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        orderItemId: orderItemIdPhone,
        rating: 5,
        displayName: 'Detail Test',
        body: 'Testing full administrative detail view.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Phone call log #4298',
        },
      },
    });
    const reviewId = JSON.parse(createRes.body).id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });

    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.headers.etag).toBeDefined();
    const body = JSON.parse(detailRes.body);
    expect(body.id).toBe(reviewId);
    expect(body.consentSummary).toBeDefined();
    expect(body.consentSummary.purpose).toBe('review_publication');
    expect(body.revisions).toHaveLength(1);
    expect(body.revisions[0].revision).toBe(1);
    expect(body.revisions[0].reason).toBe('Initial phone review collection');
  });

  // ---------------------------------------------------------------------------
  // 16. HTTP 304 Not Modified Caching
  // ---------------------------------------------------------------------------

  it('16. GET /api/v1/admin/reviews/:id returns 304 Not Modified when If-None-Match matches current ETag', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        rating: 5,
        displayName: '304 Test',
        body: 'Testing 304 caching behavior on detail.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Verification consent',
        },
      },
    });
    const reviewId = JSON.parse(createRes.body).id;

    const detailRes1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const etag = detailRes1.headers.etag;

    const detailRes2 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: {
        origin,
        authorization: `Bearer ${tokenStaff}`,
        'if-none-match': etag,
      },
    });
    expect(detailRes2.statusCode).toBe(304);
  });

  // ---------------------------------------------------------------------------
  // 17. Optimistic Concurrency Control (If-Match)
  // ---------------------------------------------------------------------------

  it('17. PATCH and POST /moderate enforce If-Match precondition (428) and edit conflict detection (412)', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        rating: 4,
        displayName: 'Concurrency Test',
        body: 'Testing If-Match headers on update and moderation.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Oral verification',
        },
      },
    });
    const reviewId = JSON.parse(createRes.body).id;

    // 1. Missing If-Match -> 428 Precondition Required
    const missingRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { displayName: 'Updated Name', reason: 'Corrected typo' },
    });
    expect(missingRes.statusCode).toBe(428);

    // 2. Stale / Mismatched If-Match -> 412 Edit Conflict
    const staleRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': '"stale-etag-value"',
      },
      payload: { displayName: 'Updated Name', reason: 'Corrected typo' },
    });
    expect(staleRes.statusCode).toBe(412);
  });

  // ---------------------------------------------------------------------------
  // 18. Editorial Revision Retention & Material Edit Status Reset
  // ---------------------------------------------------------------------------

  it('18. PATCH /api/v1/admin/reviews/:id resets published review to pending on material edit and appends revision', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    // 1. Create and publish review
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        orderItemId: orderItemIdPhone,
        rating: 5,
        displayName: 'Customer Phone',
        body: 'Initial approved body of review.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Phone consent',
        },
      },
    });
    const reviewId = JSON.parse(createRes.body).id;

    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const etag1 = detail1.headers.etag;

    // Publish
    const modRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reviews/${reviewId}/moderate`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': etag1,
      },
      payload: { status: 'published', reason: 'Initial publishing approval' },
    });
    expect(modRes.statusCode).toBe(200);
    const etag2 = modRes.headers.etag;

    // 2. Material edit: rating changed from 5 to 4
    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': etag2,
      },
      payload: {
        rating: 4,
        reason: 'Customer phoned asking to adjust rating to 4 stars',
      },
    });

    expect(editRes.statusCode).toBe(200);
    const editBody = JSON.parse(editRes.body);
    expect(editBody.rating).toBe(4);
    expect(editBody.status).toBe('pending'); // Reset to pending for re-approval!
    expect(editBody.publishedAt).toBeNull();
    expect(editBody.revisions).toHaveLength(3); // Initial -> Published -> Edited
    expect(editBody.revisions[2].revision).toBe(3);
    expect(editBody.revisions[2].reason).toBe(
      'Customer phoned asking to adjust rating to 4 stars',
    );
  });

  // ---------------------------------------------------------------------------
  // 19. Moderation Approval Workflow
  // ---------------------------------------------------------------------------

  it('19. POST /api/v1/admin/reviews/:id/moderate publishes pending review, sets publishedAt and appends revision', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenStaff = getStaffToken(staffPublisher);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: {
        productId: productId2,
        orderItemId: orderItemIdPhone,
        rating: 5,
        displayName: 'Moderation Flow',
        body: 'Pending review waiting for approval.',
        publicationConsent: {
          policyVersion: '2026.1',
          method: 'phone',
          granted: true,
          recordedAt: new Date().toISOString(),
          evidenceSummary: 'Phone consent recorded',
        },
      },
    });
    const reviewId = JSON.parse(createRes.body).id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const etag = detailRes.headers.etag;

    // Publish
    const modRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reviews/${reviewId}/moderate`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': etag,
      },
      payload: {
        status: 'published',
        reason: 'Review meets community standards',
      },
    });

    expect(modRes.statusCode).toBe(200);
    const modBody = JSON.parse(modRes.body);
    expect(modBody.status).toBe('published');
    expect(modBody.publishedAt).toBeDefined();
    expect(modBody.revisions).toHaveLength(2);
    expect(modBody.revisions[1].status).toBe('published');
    expect(modBody.revisions[1].reason).toBe(
      'Review meets community standards',
    );
  });

  // ---------------------------------------------------------------------------
  // 20. Moderation Consent Gate
  // ---------------------------------------------------------------------------

  it('20. Moderation attempt to publish a review whose consent was withdrawn fails with 422 VALIDATION_FAILED', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffPublisher);

    // 1. Submit review
    const submitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/reviews',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: {
        productId: productId1,
        orderItemId: orderItemIdA1,
        rating: 5,
        displayName: 'Alice C.',
        body: 'Review which will have consent withdrawn before publishing.',
        publicationConsent: { policyVersion: '2026.1', granted: true },
      },
    });
    const reviewId = JSON.parse(submitRes.body).id;

    // 2. Customer withdraws consent
    await app.inject({
      method: 'POST',
      url: `/api/v1/reviews/${reviewId}/withdraw`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { reason: 'Decided not to publish' },
    });

    // 3. Staff gets latest ETag
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reviews/${reviewId}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const etag = detailRes.headers.etag;

    // 4. Staff attempts to force publish withdrawn review -> fails with 422!
    const forcePublishRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/reviews/${reviewId}/moderate`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
        'if-match': etag,
      },
      payload: { status: 'published', reason: 'Staff forced publication' },
    });

    expect(forcePublishRes.statusCode).toBe(422);
    const forceBody = JSON.parse(forcePublishRes.body);
    expect(forceBody.error?.code ?? forceBody.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });
});
