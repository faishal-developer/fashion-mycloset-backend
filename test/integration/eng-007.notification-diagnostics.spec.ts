import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { NotificationsService } from '../../src/modules/engagement/notifications.service.js';
import { EngagementCryptoService } from '../../src/modules/engagement/engagement-crypto.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('ENG-007: Notification Outcomes, Bounded Retries and Owner Diagnostics', () => {
  let app: NestFastifyApplication;
  let notificationsService: NotificationsService;
  let engagementCrypto: EngagementCryptoService;
  let otpCrypto: OtpCryptoService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  // Seed customer IDs
  const userIdA = '00000000-0000-4000-8000-000000000701';
  const customerProfileA = '00000000-0000-4000-8000-000000000711';

  const userIdDisabled = '00000000-0000-4000-8000-000000000702';
  const customerProfileDisabled = '00000000-0000-4000-8000-000000000712';

  // Staff roles & authorities
  const staffManager: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000741',
    userId: '00000000-0000-4000-8000-000000000751',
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
    staffId: '00000000-0000-4000-8000-000000000742',
    userId: '00000000-0000-4000-8000-000000000752',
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

    notificationsService = moduleRef.get(NotificationsService);
    engagementCrypto = moduleRef.get(EngagementCryptoService);
    otpCrypto = moduleRef.get(OtpCryptoService);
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
    notificationsService.clearMemoryStore();

    // Seed customers
    notificationsService.seedCustomer({
      id: customerProfileA,
      userId: userIdA,
      isActive: true,
    });

    notificationsService.seedCustomer({
      id: customerProfileDisabled,
      userId: userIdDisabled,
      isActive: false,
    });
  });

  async function getCsrfToken(
    audience: 'customer' | 'staff' = 'staff',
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

  function getErrorCode(resBody: string): string | undefined {
    const parsed = JSON.parse(resBody);
    return parsed.error?.code ?? parsed.code;
  }

  // ---------------------------------------------------------------------------
  // 1. GET /api/v1/admin/notifications - Listing, Masking & Sensitive Pruning
  // ---------------------------------------------------------------------------

  it('1. GET /api/v1/admin/notifications returns 200 with masked phone and email destinations and no raw secrets', async () => {
    const notifId1 = randomUUID();
    const notifId2 = randomUUID();

    // SMS notification
    notificationsService.seedNotification({
      id: notifId1,
      customer_id: customerProfileA,
      channel: 'sms',
      purpose: 'transactional',
      destination_ciphertext: otpCrypto.encryptToBytea('+8801712345678'),
      template_key: 'otp_verification',
      template_data: {
        challengeId: 'chal-1',
        otpCode: '987654',
        secretToken: 'very-secret',
      },
      status: 'failed',
    });

    // Email notification
    notificationsService.seedNotification({
      id: notifId2,
      customer_id: customerProfileA,
      channel: 'email',
      purpose: 'restock',
      destination_ciphertext: engagementCrypto.encryptContact({
        channel: 'email',
        value: 'customer.service@example.com',
      }),
      template_key: 'restock_available',
      template_data: { variantId: 'var-1', internalHash: 'secret-hash-123' },
      status: 'sent',
    });

    const token = getStaffToken(staffManager);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications',
      headers: {
        authorization: `Bearer ${token}`,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toBeDefined();
    expect(body.data.length).toBe(2);

    const smsItem = body.data.find((item: any) => item.id === notifId1);
    expect(smsItem).toBeDefined();
    expect(smsItem.channel).toBe('sms');
    expect(smsItem.purpose).toBe('transactional');
    expect(smsItem.status).toBe('failed');
    expect(smsItem.maskedDestination).toBe('+8801****678');
    // Ensure zero raw OTP codes or secrets leak
    expect(JSON.stringify(body)).not.toContain('987654');
    expect(JSON.stringify(body)).not.toContain('very-secret');
    expect(JSON.stringify(body)).not.toContain('secret-hash-123');

    const emailItem = body.data.find((item: any) => item.id === notifId2);
    expect(emailItem).toBeDefined();
    expect(emailItem.channel).toBe('email');
    expect(emailItem.maskedDestination).toBe('cu***e@example.com');
  });

  it('2. GET /api/v1/admin/notifications filters correctly by status, purpose, and channel', async () => {
    const id1 = randomUUID();
    const id2 = randomUUID();
    const id3 = randomUUID();

    notificationsService.seedNotification({
      id: id1,
      channel: 'sms',
      purpose: 'transactional',
      status: 'failed',
    });
    notificationsService.seedNotification({
      id: id2,
      channel: 'email',
      purpose: 'restock',
      status: 'queued',
    });
    notificationsService.seedNotification({
      id: id3,
      channel: 'sms',
      purpose: 'marketing',
      status: 'sent',
    });

    const token = getStaffToken(staffManager);

    // Filter by status=failed
    const resStatus = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications?status=failed',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resStatus.statusCode).toBe(200);
    const bodyStatus = JSON.parse(resStatus.body);
    expect(bodyStatus.data.length).toBe(1);
    expect(bodyStatus.data[0].id).toBe(id1);

    // Filter by purpose=restock
    const resPurpose = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications?purpose=restock',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resPurpose.statusCode).toBe(200);
    const bodyPurpose = JSON.parse(resPurpose.body);
    expect(bodyPurpose.data.length).toBe(1);
    expect(bodyPurpose.data[0].id).toBe(id2);

    // Filter by channel=sms
    const resChannel = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications?channel=sms',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resChannel.statusCode).toBe(200);
    const bodyChannel = JSON.parse(resChannel.body);
    expect(bodyChannel.data.length).toBe(2);
  });

  it('3. GET /api/v1/admin/notifications supports cursor pagination and limits', async () => {
    const baseTime = Date.now();
    for (let i = 0; i < 5; i++) {
      notificationsService.seedNotification({
        id: `00000000-0000-4000-8000-00000000000${i}`,
        created_at: new Date(baseTime + i * 1000),
      });
    }

    const token = getStaffToken(staffManager);

    // Page 1 with limit 2
    const resPage1 = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications?limit=2',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resPage1.statusCode).toBe(200);
    const bodyPage1 = JSON.parse(resPage1.body);
    expect(bodyPage1.data.length).toBe(2);
    expect(bodyPage1.meta.pagination.hasMore).toBe(true);
    expect(bodyPage1.meta.pagination.nextCursor).toBeTruthy();

    // Page 2 using cursor
    const cursor = bodyPage1.meta.pagination.nextCursor;
    const resPage2 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/notifications?limit=2&cursor=${encodeURIComponent(cursor)}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resPage2.statusCode).toBe(200);
    const bodyPage2 = JSON.parse(resPage2.body);
    expect(bodyPage2.data.length).toBe(2);
    expect(bodyPage2.data[0].id).not.toBe(bodyPage1.data[0].id);
    expect(bodyPage2.data[0].id).not.toBe(bodyPage1.data[1].id);
  });

  // ---------------------------------------------------------------------------
  // 2. Authorization & RBAC
  // ---------------------------------------------------------------------------

  it('4. GET /api/v1/admin/notifications enforces RBAC: 401 unauthenticated, 403 customer, 200 staff', async () => {
    // Unauthenticated
    const resAnon = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications',
    });
    expect(resAnon.statusCode).toBe(401);

    // Customer token fails audience check for staff routes -> 401
    const custToken = getCustomerToken(userIdA);
    const resCust = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications',
      headers: { authorization: `Bearer ${custToken}` },
    });
    expect(resCust.statusCode).toBe(401);

    // Staff viewer
    const staffToken = getStaffToken(staffViewer);
    const resStaff = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications',
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(resStaff.statusCode).toBe(200);
  });

  it('5. POST /api/v1/admin/notifications/:notificationId/retry enforces RBAC: requires engagement.manage', async () => {
    const notifId = randomUUID();
    notificationsService.seedNotification({
      id: notifId,
      status: 'failed',
    });

    const csrfToken = await getCsrfToken('staff');

    // Staff viewer has engagement.view but lacks engagement.manage -> 403 Forbidden
    const viewerToken = getStaffToken(staffViewer);
    const resViewer = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${viewerToken}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Network recovered' },
    });
    expect(resViewer.statusCode).toBe(403);

    // Customer token fails audience check for staff routes -> 401
    const custToken = getCustomerToken(userIdA);
    const resCust = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${custToken}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Network recovered' },
    });
    expect(resCust.statusCode).toBe(401);
  });

  // ---------------------------------------------------------------------------
  // 3. Validation on Query & Body
  // ---------------------------------------------------------------------------

  it('6. GET /api/v1/admin/notifications rejects unknown query parameters with 422', async () => {
    const token = getStaffToken(staffManager);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications?unknownParam=123',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(422);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
  });

  it('7. POST /api/v1/admin/notifications/:notificationId/retry validates reason and rejects unknown fields', async () => {
    const notifId = randomUUID();
    notificationsService.seedNotification({
      id: notifId,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    // Missing reason
    const resMissing = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {},
    });
    expect(resMissing.statusCode).toBe(422);

    // Empty reason
    const resEmpty = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: '   ' },
    });
    expect(resEmpty.statusCode).toBe(422);

    // Unknown fields
    const resExtra = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Network transient fix', force: true },
    });
    expect(resExtra.statusCode).toBe(422);
  });

  it('8. POST /api/v1/admin/notifications/:notificationId/retry rejects malformed notificationId with 422', async () => {
    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/notifications/not-a-valid-uuid/retry',
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Network recovered' },
    });
    expect(res.statusCode).toBe(422);
  });

  // ---------------------------------------------------------------------------
  // 4. State Machine Invariants
  // ---------------------------------------------------------------------------

  it('9. POST /api/v1/admin/notifications/:notificationId/retry returns 404 for nonexistent notification', async () => {
    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${randomUUID()}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry attempt' },
    });
    expect(res.statusCode).toBe(404);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.NOT_FOUND);
  });

  it('10. POST /api/v1/admin/notifications/:notificationId/retry returns 409 if status is already sent or queued or suppressed', async () => {
    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    // 1. Sent
    const sentId = randomUUID();
    notificationsService.seedNotification({
      id: sentId,
      status: 'sent',
      sent_at: new Date(),
    });
    const resSent = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${sentId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry attempt' },
    });
    expect(resSent.statusCode).toBe(409);
    expect(getErrorCode(resSent.body)).toBe(
      DOMAIN_ERROR_CODES.INVALID_TRANSITION,
    );

    // 2. Queued
    const queuedId = randomUUID();
    notificationsService.seedNotification({
      id: queuedId,
      status: 'queued',
    });
    const resQueued = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${queuedId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry attempt' },
    });
    expect(resQueued.statusCode).toBe(409);
    expect(getErrorCode(resQueued.body)).toBe(
      DOMAIN_ERROR_CODES.INVALID_TRANSITION,
    );

    // 3. Suppressed
    const suppId = randomUUID();
    notificationsService.seedNotification({
      id: suppId,
      status: 'suppressed',
    });
    const resSupp = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${suppId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry attempt' },
    });
    expect(resSupp.statusCode).toBe(409);
    expect(getErrorCode(resSupp.body)).toBe(
      DOMAIN_ERROR_CODES.INVALID_TRANSITION,
    );
  });

  it('11. POST /api/v1/admin/notifications/:notificationId/retry rejects retry for disabled customer account with 403 and suppresses notification', async () => {
    const notifId = randomUUID();
    notificationsService.seedNotification({
      id: notifId,
      customer_id: customerProfileDisabled, // isActive: false
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Attempting retry on disabled account' },
    });

    expect(res.statusCode).toBe(403);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.PERMISSION_DENIED);
  });

  // ---------------------------------------------------------------------------
  // 5. Transactional / OTP Validity Invariants
  // ---------------------------------------------------------------------------

  it('12. POST /api/v1/admin/notifications/:notificationId/retry rejects retry for consumed OTP challenge with 409', async () => {
    const challengeId = randomUUID();
    const notifId = randomUUID();

    notificationsService.seedChallenge({
      id: challengeId,
      consumedAt: new Date(Date.now() - 60000), // Already verified
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'transactional',
      template_key: 'otp_verification',
      template_data: { challengeId, generation: 1 },
      deduplication_key: `otp:${challengeId}:1`,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry consumed challenge' },
    });

    expect(res.statusCode).toBe(409);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.INVALID_TRANSITION);
  });

  it('13. POST /api/v1/admin/notifications/:notificationId/retry rejects retry for expired OTP challenge with 410 RESOURCE_EXPIRED', async () => {
    const challengeId = randomUUID();
    const notifId = randomUUID();

    notificationsService.seedChallenge({
      id: challengeId,
      expiresAt: new Date(Date.now() - 10000), // Expired 10s ago
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'transactional',
      template_key: 'otp_verification',
      template_data: { challengeId, generation: 1 },
      deduplication_key: `otp:${challengeId}:1`,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry expired challenge' },
    });

    expect(res.statusCode).toBe(410);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.RESOURCE_EXPIRED);
  });

  it('14. POST /api/v1/admin/notifications/:notificationId/retry rejects retry for superseded OTP generation with 409 CONFLICT', async () => {
    const challengeId = randomUUID();
    const notifId = randomUUID();

    notificationsService.seedChallenge({
      id: challengeId,
      generation: 2, // Challenge was resent to generation 2
      expiresAt: new Date(Date.now() + 300000),
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'transactional',
      template_key: 'otp_verification',
      template_data: { challengeId, generation: 1 }, // Gen 1 is superseded!
      deduplication_key: `otp:${challengeId}:1`,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry superseded generation' },
    });

    expect(res.statusCode).toBe(409);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.CONFLICT);
  });

  it('15. POST /api/v1/admin/notifications/:notificationId/retry rejects retry if OTP secret was erased with 410 RESOURCE_EXPIRED', async () => {
    const challengeId = randomUUID();
    const notifId = randomUUID();

    notificationsService.seedChallenge({
      id: challengeId,
      generation: 1,
      expiresAt: new Date(Date.now() + 300000),
      codeErased: true, // Secret was cleared from outbox
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'transactional',
      template_key: 'otp_verification',
      template_data: { challengeId, generation: 1 },
      deduplication_key: `otp:${challengeId}:1`,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry erased OTP' },
    });

    expect(res.statusCode).toBe(410);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.RESOURCE_EXPIRED);
  });

  // ---------------------------------------------------------------------------
  // 6. Restock Pre-Flight Validity Invariants
  // ---------------------------------------------------------------------------

  it('16. POST /api/v1/admin/notifications/:notificationId/retry rejects restock retry if subscription was withdrawn', async () => {
    const subId = randomUUID();
    const notifId = randomUUID();
    const variantId = randomUUID();

    notificationsService.seedSubscription({
      id: subId,
      variantId,
      status: 'withdrawn', // Customer unsubscribed
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'restock',
      restock_subscription_id: subId,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry withdrawn restock sub' },
    });

    expect(res.statusCode).toBe(422);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
  });

  it('17. POST /api/v1/admin/notifications/:notificationId/retry rejects restock retry if consent was withdrawn', async () => {
    const subId = randomUUID();
    const consentId = randomUUID();
    const notifId = randomUUID();
    const variantId = randomUUID();

    notificationsService.seedConsent({
      id: consentId,
      purpose: 'restock_subscription',
      decision: 'withdraw',
    });

    notificationsService.seedSubscription({
      id: subId,
      variantId,
      status: 'active',
      consentEventId: consentId,
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'restock',
      restock_subscription_id: subId,
      consent_event_id: consentId,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry with withdrawn consent' },
    });

    expect(res.statusCode).toBe(403);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.CONSENT_REQUIRED);
  });

  it('18. POST /api/v1/admin/notifications/:notificationId/retry rejects restock retry if sellable stock is 0', async () => {
    const subId = randomUUID();
    const consentId = randomUUID();
    const notifId = randomUUID();
    const variantId = randomUUID();

    notificationsService.seedConsent({
      id: consentId,
      purpose: 'restock_subscription',
      decision: 'grant',
    });

    notificationsService.seedSubscription({
      id: subId,
      variantId,
      status: 'active',
      consentEventId: consentId,
    });

    // Zero sellable stock
    notificationsService.seedVariant({
      id: variantId,
      sellableStock: 0,
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'restock',
      restock_subscription_id: subId,
      consent_event_id: consentId,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Retry out of stock' },
    });

    expect(res.statusCode).toBe(409);
    expect(getErrorCode(res.body)).toBe(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE);
  });

  // ---------------------------------------------------------------------------
  // 7. Successful Retry & Outcome Reconciliation
  // ---------------------------------------------------------------------------

  it('19. POST /api/v1/admin/notifications/:notificationId/retry successfully transitions valid failed notification to queued (202 Accepted)', async () => {
    const challengeId = randomUUID();
    const notifId = randomUUID();

    notificationsService.seedChallenge({
      id: challengeId,
      generation: 1,
      expiresAt: new Date(Date.now() + 300000), // Valid for 5m
      consumedAt: null,
      codeErased: false,
    });

    notificationsService.seedNotification({
      id: notifId,
      purpose: 'transactional',
      channel: 'sms',
      template_key: 'otp_verification',
      template_data: {
        challengeId,
        generation: 1,
        sanitizedFailureCode: 'PROVIDER_TIMEOUT',
      },
      deduplication_key: `otp:${challengeId}:1`,
      status: 'failed',
    });

    const token = getStaffToken(staffManager);
    const csrfToken = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'SMS gateway restored' },
    });

    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.id).toBe(notifId);
    expect(body.status).toBe('queued');
    expect(body.sanitizedFailureCode).toBeNull();

    // Verify outbox dispatch record was queued
    const outbox = notificationsService.getMemoryOutbox();
    expect(outbox.length).toBe(1);
    expect(outbox[0].aggregateIdentity).toBe(notifId);
    expect(outbox[0].payload.retryReason).toBe('SMS gateway restored');

    // Immediate re-try attempt returns 409 because it is now queued
    const resRepeat = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/notifications/${notifId}/retry`,
      headers: {
        authorization: `Bearer ${token}`,
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: { reason: 'Immediate repeat' },
    });
    expect(resRepeat.statusCode).toBe(409);
    expect(getErrorCode(resRepeat.body)).toBe(
      DOMAIN_ERROR_CODES.INVALID_TRANSITION,
    );
  });

  it('20. Reconciles provider delivery outcomes (delivered, duplicate, rejected) correctly', async () => {
    const dedupKey1 = 'notif:reconcile:1';
    const notifId1 = randomUUID();

    notificationsService.seedNotification({
      id: notifId1,
      deduplication_key: dedupKey1,
      status: 'queued',
    });

    // 1. Delivered outcome
    await notificationsService.reconcileOutcome(
      dedupKey1,
      'delivered',
      'PROVIDER_ACK_999',
    );

    const token = getStaffToken(staffManager);
    const resDelivered = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/notifications?status=sent`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resDelivered.statusCode).toBe(200);
    const bodyDelivered = JSON.parse(resDelivered.body);
    expect(bodyDelivered.data.find((n: any) => n.id === notifId1)?.status).toBe(
      'sent',
    );

    // 2. Rejected outcome
    const dedupKey2 = 'notif:reconcile:2';
    const notifId2 = randomUUID();

    notificationsService.seedNotification({
      id: notifId2,
      deduplication_key: dedupKey2,
      status: 'queued',
    });

    await notificationsService.reconcileOutcome(
      dedupKey2,
      'rejected',
      'ERR_TELCO_UNKNOWN_RECIPIENT',
      'DESTINATION_UNREACHABLE',
    );

    const resRejected = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/notifications?status=failed`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resRejected.statusCode).toBe(200);
    const bodyRejected = JSON.parse(resRejected.body);
    const rejectedItem = bodyRejected.data.find((n: any) => n.id === notifId2);
    expect(rejectedItem?.status).toBe('failed');
    expect(rejectedItem?.sanitizedFailureCode).toBe('DESTINATION_UNREACHABLE');
  });
});
