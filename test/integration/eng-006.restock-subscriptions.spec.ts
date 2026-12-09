import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { RestockSubscriptionsService } from '../../src/modules/engagement/restock-subscriptions.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('ENG-006: Consented Restock Subscriptions and Cycle Deduplication', () => {
  let app: NestFastifyApplication;
  let restockService: RestockSubscriptionsService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  // Seed customer profiles & users
  const userIdA = '00000000-0000-4000-8000-000000000601';
  const customerProfileA = '00000000-0000-4000-8000-000000000611';

  const userIdB = '00000000-0000-4000-8000-000000000602';
  const customerProfileB = '00000000-0000-4000-8000-000000000612';

  // Customer C without verified phone (only email)
  const userIdC = '00000000-0000-4000-8000-000000000603';
  const customerProfileC = '00000000-0000-4000-8000-000000000613';

  // Seed variants
  const productId1 = '00000000-0000-4000-8000-000000000621';
  const variantId1 = '00000000-0000-4000-8000-000000000631';

  const productId2 = '00000000-0000-4000-8000-000000000622';
  const variantId2 = '00000000-0000-4000-8000-000000000632';

  // Staff roles & authorities
  const staffManager: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000641',
    userId: '00000000-0000-4000-8000-000000000651',
    roleCode: 'support_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['engagement.view', 'engagement.manage']),
    hasPermission: (code: string) =>
      ['engagement.view', 'engagement.manage'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['engagement.view', 'engagement.manage'].includes(c)),
  };

  const staffViewer: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000642',
    userId: '00000000-0000-4000-8000-000000000652',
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

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffManager.staffId) return staffManager;
      if (staffId === staffViewer.staffId) return staffViewer;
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
      if (claims.sub === userIdC) {
        return {
          user: {
            id: userIdC,
            displayName: 'Charlie Customer',
            locale: 'en',
            email: 'charlie@clothmart.internal',
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000),
            absoluteExpiresAt: new Date(Date.now() + 86400000),
          },
        };
      }
      if (claims.staff_id) {
        return {
          user: {
            id: claims.sub,
            displayName: 'Staff User',
            locale: 'en',
            email: 'staff@clothmart.internal',
          },
          staff: {
            id: claims.staff_id,
          },
          session: {
            id: randomUUID(),
            accessExpiresAt: new Date(Date.now() + 600000),
            absoluteExpiresAt: new Date(Date.now() + 86400000),
          },
        };
      }
      throw new Error('Unauthorized');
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

    restockService = moduleRef.get(RestockSubscriptionsService);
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
    restockService.clearMemoryStore();

    // Seed customer verified contacts
    restockService.seedCustomerContact({
      customerProfileId: customerProfileA,
      userId: userIdA,
      email: 'alice@clothmart.internal',
      phone: '+8801711000001',
    });

    restockService.seedCustomerContact({
      customerProfileId: customerProfileB,
      userId: userIdB,
      email: 'bob@clothmart.internal',
      phone: '+8801711000002',
    });

    restockService.seedCustomerContact({
      customerProfileId: customerProfileC,
      userId: userIdC,
      email: 'charlie@clothmart.internal',
      // No phone seeded for Customer C
    });

    // Seed variants
    restockService.seedVariant({
      id: variantId1,
      productId: productId1,
      title: 'Panjabi Classic White - Size 42',
      availableQuantity: 5,
      stockCycle: 'cycle-001',
    });

    restockService.seedVariant({
      id: variantId2,
      productId: productId2,
      title: 'Silk Sherwani Navy - Size 44',
      availableQuantity: 0, // Out of stock
      stockCycle: 'cycle-001',
    });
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
    return tokenService.issueTokenPair({
      userId,
      audience: 'customer',
      sessionId: randomUUID(),
      authRevision: 1,
    }).accessToken;
  }

  function getStaffToken(authority: EffectiveStaffAuthority): string {
    return tokenService.issueTokenPair({
      userId: authority.userId,
      audience: 'staff',
      sessionId: randomUUID(),
      authRevision: 1,
      staffId: authority.staffId,
      permissionRevision: authority.permissionRevision,
    }).accessToken;
  }

  // ---------------------------------------------------------------------------
  // 1. Customer Subscriptions (PUT /me/restock-subscriptions/:variantId)
  // ---------------------------------------------------------------------------

  it('1. PUT /api/v1/me/restock-subscriptions/:variantId subscribes customer with email channel and returns 200 with active subscription', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        channel: 'email',
        policyVersion: '2026.1',
        consent: true,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.variantId).toBe(variantId1);
    expect(body.channel).toBe('email');
    expect(body.status).toBe('active');
    expect(body.createdAt).toBeDefined();
  });

  it('2. PUT /api/v1/me/restock-subscriptions/:variantId subscribes customer with sms channel and returns 200', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        channel: 'sms',
        policyVersion: '2026.1',
        consent: true,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.variantId).toBe(variantId1);
    expect(body.channel).toBe('sms');
    expect(body.status).toBe('active');
  });

  it('3. PUT /api/v1/me/restock-subscriptions/:variantId rejects subscription when consent is false or omitted with 422 VALIDATION_FAILED', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    // Explicit consent: false
    const resFalse = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        channel: 'email',
        policyVersion: '2026.1',
        consent: false,
      },
    });
    expect(resFalse.statusCode).toBe(422);

    // Omitted consent
    const resOmitted = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        channel: 'email',
        policyVersion: '2026.1',
      },
    });
    expect(resOmitted.statusCode).toBe(422);
  });

  it('4. PUT /api/v1/me/restock-subscriptions/:variantId rejects subscription when customer lacks verified contact for channel with 422', async () => {
    const csrfToken = await getCsrfToken('customer');
    // Customer C has no verified phone number
    const token = getCustomerToken(userIdC);

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        channel: 'sms',
        policyVersion: '2026.1',
        consent: true,
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });

  it('5. PUT /api/v1/me/restock-subscriptions/:variantId rejects non-existent variantId with 404 NOT_FOUND', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);
    const missingVariantId = randomUUID();

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${missingVariantId}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: {
        channel: 'email',
        policyVersion: '2026.1',
        consent: true,
      },
    });

    expect(res.statusCode).toBe(404);
  });

  it('6. PUT /api/v1/me/restock-subscriptions/:variantId re-activates previously withdrawn subscription without duplicate rows', async () => {
    const csrfToken = await getCsrfToken('customer');
    const token = getCustomerToken(userIdA);

    // Initial subscribe
    const sub1 = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });
    const sub1Id = JSON.parse(sub1.body).id;

    // Unsubscribe
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
    });
    expect(delRes.statusCode).toBe(204);

    // Re-subscribe
    const sub2 = await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${token}`,
      },
      payload: { channel: 'email', policyVersion: '2026.2', consent: true },
    });
    expect(sub2.statusCode).toBe(200);
    const sub2Body = JSON.parse(sub2.body);
    expect(sub2Body.id).toBe(sub1Id); // Re-uses same subscription ID
    expect(sub2Body.status).toBe('active');
  });

  // ---------------------------------------------------------------------------
  // 2. Customer Listing & Isolation (GET /me/restock-subscriptions)
  // ---------------------------------------------------------------------------

  it('7. GET /api/v1/me/restock-subscriptions returns customer’s own subscriptions with cursor pagination', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);

    // Subscribe to variant1 and variant2
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId2}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { channel: 'sms', policyVersion: '2026.1', consent: true },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/me/restock-subscriptions?limit=1',
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.meta.pagination.hasMore).toBe(true);
    expect(body.meta.pagination.nextCursor).toBeDefined();

    // Fetch page 2
    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/me/restock-subscriptions?limit=1&cursor=${body.meta.pagination.nextCursor}`,
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });
    expect(res2.statusCode).toBe(200);
    const body2 = JSON.parse(res2.body);
    expect(body2.data).toHaveLength(1);
    expect(body2.data[0].id).not.toBe(body.data[0].id);
  });

  it('8. GET /api/v1/me/restock-subscriptions strictly excludes other customers’ subscriptions', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);
    const tokenB = getCustomerToken(userIdB);

    // Customer A subscribes to variant 1
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    // Customer B lists own subscriptions -> should be empty
    const resB = await app.inject({
      method: 'GET',
      url: '/api/v1/me/restock-subscriptions',
      headers: { origin, authorization: `Bearer ${tokenB}` },
    });
    expect(resB.statusCode).toBe(200);
    const bodyB = JSON.parse(resB.body);
    expect(bodyB.data).toHaveLength(0);
  });

  it('9. GET /api/v1/me/restock-subscriptions strictly omits contact ciphertext and raw contact values', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);

    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/me/restock-subscriptions',
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });

    const item = JSON.parse(res.body).data[0];
    expect(item.id).toBeDefined();
    expect(item.variantId).toBe(variantId1);
    expect(item.channel).toBe('email');
    expect(item.contact).toBeUndefined();
    expect(item.contact_ciphertext).toBeUndefined();
    expect(item.contact_hash).toBeUndefined();
    expect(item.ciphertext).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // 3. Customer Unsubscribe & Withdrawal (DELETE /me/restock-subscriptions/:variantId)
  // ---------------------------------------------------------------------------

  it('10. DELETE /api/v1/me/restock-subscriptions/:variantId transitions status to withdrawn and returns 204 No Content', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);

    // Subscribe
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    // Unsubscribe
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
    });
    expect(res.statusCode).toBe(204);

    // Verify subscription status is now withdrawn
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me/restock-subscriptions',
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });
    const sub = JSON.parse(listRes.body).data[0];
    expect(sub.status).toBe('withdrawn');
  });

  it('11. DELETE /api/v1/me/restock-subscriptions/:variantId is idempotent (repeated call returns 204)', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);

    const res1 = await app.inject({
      method: 'DELETE',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
    });
    expect(res1.statusCode).toBe(204);

    const res2 = await app.inject({
      method: 'DELETE',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
    });
    expect(res2.statusCode).toBe(204);
  });

  // ---------------------------------------------------------------------------
  // 4. Admin Subscriptions List (GET /admin/restock-subscriptions)
  // ---------------------------------------------------------------------------

  it('12. GET /api/v1/admin/restock-subscriptions requires S:engagement.view and returns triage stream', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffViewer);

    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/restock-subscriptions',
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data[0].variantId).toBe(variantId1);
    expect(body.data[0].status).toBe('active');
  });

  it('13. GET /api/v1/admin/restock-subscriptions filters stream by variantId and status', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenA = getCustomerToken(userIdA);
    const tokenB = getCustomerToken(userIdB);
    const tokenStaff = getStaffToken(staffViewer);

    // Customer A subscribes to variant 1
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenA}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    // Customer B subscribes to variant 2 then withdraws
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId2}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenB}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/me/restock-subscriptions/${variantId2}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenB}`,
      },
    });

    // Filter by variantId1
    const resVariant1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/restock-subscriptions?variantId=${variantId1}`,
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const body1 = JSON.parse(resVariant1.body);
    expect(body1.data).toHaveLength(1);
    expect(body1.data[0].variantId).toBe(variantId1);

    // Filter by status=withdrawn
    const resWithdrawn = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/restock-subscriptions?status=withdrawn',
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });
    const bodyWithdrawn = JSON.parse(resWithdrawn.body);
    expect(bodyWithdrawn.data).toHaveLength(1);
    expect(bodyWithdrawn.data[0].variantId).toBe(variantId2);
    expect(bodyWithdrawn.data[0].status).toBe('withdrawn');
  });

  it('14. GET /api/v1/admin/restock-subscriptions returns consent summary while strictly omitting contact ciphertext', async () => {
    const csrfToken = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffViewer);

    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/restock-subscriptions',
      headers: { origin, authorization: `Bearer ${tokenStaff}` },
    });

    const item = JSON.parse(res.body).data[0];
    expect(item.consentSummary).toBeDefined();
    expect(item.consentSummary.purpose).toBe('restock_notification');
    expect(item.consentSummary.policyVersion).toBe('2026.1');
    expect(item.contact_ciphertext).toBeUndefined();
    expect(item.contact_hash).toBeUndefined();
    expect(item.contact).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // 5. Admin Restock Notification & Cycle Deduplication
  // ---------------------------------------------------------------------------

  it('15. POST /api/v1/admin/restock-subscriptions/:variantId/notify queues restock notifications and returns 202 NotificationOperation', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');
    const tokenCustomerA = getCustomerToken(userIdA);
    const tokenCustomerB = getCustomerToken(userIdB);
    const tokenStaff = getStaffToken(staffManager);

    // Two active subscribers for variant 1
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomerA}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomerB}`,
      },
      payload: { channel: 'sms', policyVersion: '2026.1', consent: true },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'Stock shipment arrived from factory' },
    });

    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.operationId).toBeDefined();
    expect(body.queuedCount).toBe(2);
    expect(body.suppressedCount).toBe(0);
    expect(body.statusUrl).toContain('/api/v1/admin/notifications');
  });

  it('16. POST /api/v1/admin/restock-subscriptions/:variantId/notify rejects notify attempt when available stock is 0 with 422 VALIDATION_FAILED', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffManager);

    // Subscribe to variant 2 (which has availableQuantity: 0)
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId2}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId2}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'Accidental notify on out-of-stock item' },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.VALIDATION_FAILED,
    );
  });

  it('17. POST /api/v1/admin/restock-subscriptions/:variantId/notify deduplicates repeated clicks in the same cycle (queuedCount: 0, suppressedCount: N)', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffManager);

    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    // 1st click -> 1 queued
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'First restock notification' },
    });
    expect(res1.statusCode).toBe(202);
    expect(JSON.parse(res1.body).queuedCount).toBe(1);

    // 2nd click immediately after (same cycle) -> 0 queued, 1 suppressed!
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'Accidental repeated click' },
    });
    expect(res2.statusCode).toBe(202);
    const body2 = JSON.parse(res2.body);
    expect(body2.queuedCount).toBe(0);
    expect(body2.suppressedCount).toBe(1);
  });

  it('18. POST /api/v1/admin/restock-subscriptions/:variantId/notify suppresses subscribers whose consent was withdrawn prior to dispatch', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffManager);

    // 1. Subscribe
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    // 2. Unsubscribe / withdraw
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
    });

    // 3. Admin attempts notify -> suppressed
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'Restock notification' },
    });

    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.queuedCount).toBe(0);
  });

  it('19. new stock transition initiates new cycle allowing subsequent notifications', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');
    const tokenCustomer = getCustomerToken(userIdA);
    const tokenStaff = getStaffToken(staffManager);

    // Initial subscribe
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.1', consent: true },
    });

    // First cycle notify
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'Cycle 1 arrival' },
    });

    // Variant sells out and gets re-subscribed by customer
    await app.inject({
      method: 'PUT',
      url: `/api/v1/me/restock-subscriptions/${variantId1}`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenCustomer}`,
      },
      payload: { channel: 'email', policyVersion: '2026.2', consent: true },
    });

    // Receive new stock shipment -> updates stockCycle to 'cycle-002'
    restockService.updateVariantStock(variantId1, 10, 'cycle-002');

    // Notify for cycle 2
    const resCycle2 = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenStaff}`,
      },
      payload: { reason: 'Cycle 2 arrival' },
    });

    expect(resCycle2.statusCode).toBe(202);
    expect(JSON.parse(resCycle2.body).queuedCount).toBe(1);
  });

  it('20. enforces staff permission S:engagement.manage on notify and rejects unauthorized staff with 403', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const tokenViewer = getStaffToken(staffViewer); // Only has engagement.view, lacks engagement.manage

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/restock-subscriptions/${variantId1}/notify`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        authorization: `Bearer ${tokenViewer}`,
      },
      payload: { reason: 'Unauthorized trigger attempt' },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe(
      DOMAIN_ERROR_CODES.PERMISSION_DENIED,
    );
  });
});
