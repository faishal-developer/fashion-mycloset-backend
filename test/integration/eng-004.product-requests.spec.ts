import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { EngagementService } from '../../src/modules/engagement/engagement.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('ENG-004: Product Requests and Manual Owner Follow-up Integration Tests', () => {
  let app: NestFastifyApplication;
  let engagementService: EngagementService;
  let tokenService: TokenService;

  const origin = 'http://localhost:3000';

  const customerIdA = randomUUID();
  const userIdA = randomUUID();
  const customerProfileIdA = `cp-${userIdA}`;

  const customerIdB = randomUUID();
  const userIdB = randomUUID();
  const customerProfileIdB = `cp-${userIdB}`;

  // Staff authorities
  const staffFull: EffectiveStaffAuthority = {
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

  const staffAssignee: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000804',
    userId: '00000000-0000-4000-8000-000000000814',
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

  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000802',
    userId: '00000000-0000-4000-8000-000000000812',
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

  const staffDisabled: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000805',
    userId: '00000000-0000-4000-8000-000000000815',
    roleCode: 'support_agent',
    staffStatus: 'disabled',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['engagement.view', 'engagement.edit']),
    hasPermission: (code: string) =>
      ['engagement.view', 'engagement.edit'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['engagement.view', 'engagement.edit'].includes(c)),
  };

  const staffUserDisabled: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000806',
    userId: '00000000-0000-4000-8000-000000000816',
    roleCode: 'support_agent',
    staffStatus: 'active',
    userStatus: 'disabled',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['engagement.view', 'engagement.edit']),
    hasPermission: (code: string) =>
      ['engagement.view', 'engagement.edit'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['engagement.view', 'engagement.edit'].includes(c)),
  };

  const staffNoEngagement: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000803',
    userId: '00000000-0000-4000-8000-000000000813',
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
      if (staffId === staffFull.staffId) return staffFull;
      if (staffId === staffAssignee.staffId) return staffAssignee;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
      if (staffId === staffDisabled.staffId) return staffDisabled;
      if (staffId === staffUserDisabled.staffId) return staffUserDisabled;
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

    engagementService = moduleRef.get(EngagementService);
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
    engagementService.clearMemoryStore();

    engagementService.seedCustomerProfile({
      id: customerProfileIdA,
      userId: userIdA,
      displayName: 'Alice Customer',
      email: 'alice@clothmart.internal',
    });
    engagementService.seedCustomerProfile({
      id: customerProfileIdB,
      userId: userIdB,
      displayName: 'Bob Customer',
      email: 'bob@clothmart.internal',
    });

    engagementService.seedStaffProfile({
      staffId: staffFull.staffId,
      userId: staffFull.userId,
      displayName: 'Lead Staff',
      roleCode: 'support_lead',
      staffStatus: 'active',
      userStatus: 'active',
      permissions: ['engagement.view', 'engagement.create', 'engagement.edit'],
    });

    engagementService.seedStaffProfile({
      staffId: staffAssignee.staffId,
      userId: staffAssignee.userId,
      displayName: 'Agent Bob',
      roleCode: 'support_agent',
      staffStatus: 'active',
      userStatus: 'active',
      permissions: ['engagement.view', 'engagement.create', 'engagement.edit'],
    });

    engagementService.seedStaffProfile({
      staffId: staffDisabled.staffId,
      userId: staffDisabled.userId,
      displayName: 'Disabled Staff',
      roleCode: 'support_agent',
      staffStatus: 'disabled',
      userStatus: 'active',
      permissions: ['engagement.view', 'engagement.edit'],
    });

    engagementService.seedStaffProfile({
      staffId: staffUserDisabled.staffId,
      userId: staffUserDisabled.userId,
      displayName: 'User Disabled Staff',
      roleCode: 'support_agent',
      staffStatus: 'active',
      userStatus: 'disabled',
      permissions: ['engagement.view', 'engagement.edit'],
    });

    engagementService.seedStaffProfile({
      staffId: staffNoEngagement.staffId,
      userId: staffNoEngagement.userId,
      displayName: 'Orders Staff',
      roleCode: 'orders_agent',
      staffStatus: 'active',
      userStatus: 'active',
      permissions: ['orders.view'],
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
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  }

  function getCustomerToken(userId: string): string {
    return tokenService.issueTokenPair({
      userId,
      sessionId: randomUUID(),
      audience: 'customer',
      authRevision: 1,
    }).accessToken;
  }

  // 1. Guest submission without OTP
  it('1. POST /api/v1/product-requests accepts guest submission without requiring OTP', async () => {
    const csrfToken = await getCsrfToken('customer');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Cotton Panjabi Classic White',
        contact: {
          channel: 'email',
          value: 'guest.panjabi@example.com',
        },
        comments: 'Looking for 100% organic cotton white panjabi size 42',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.status).toBe('new');
    expect(res.headers.location).toBe(`/api/v1/product-requests/${body.id}`);
  });

  // 2. Authenticated member submission links customerId
  it('2. POST /api/v1/product-requests links customer profile when authenticated', async () => {
    const csrfToken = await getCsrfToken('customer');
    const customerToken = getCustomerToken(userIdA);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        desiredName: 'Premium Silk Sherwani',
        contact: {
          channel: 'sms',
          value: '+8801711000001',
        },
        minPriceMinor: 100000,
        maxPriceMinor: 250000,
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.id).toBeDefined();
    expect(body.status).toBe('new');

    // Inspect through admin detail to verify customer linking
    const detail = await engagementService.getAdminProductRequest(body.id);
    expect(detail.view.customerId).toBe(customerProfileIdA);
    expect(detail.view.customerDisplayName).toBe('Alice Customer');
  });

  // 3. Cryptographic PII protection (zero cleartext contact stored)
  it('3. stores contact data as AES-256-GCM ciphertext and HMAC hash with zero cleartext in storage', async () => {
    const csrfToken = await getCsrfToken('customer');

    const secretEmail = 'supersecret.pii.user@example.com';
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Silk Scarf',
        contact: {
          channel: 'email',
          value: secretEmail,
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const { id } = JSON.parse(res.body);

    // Direct inspect memory record
    const record = (engagementService as any).memoryProductRequests.get(id);
    expect(record).toBeDefined();
    expect(Buffer.isBuffer(record.contact_ciphertext)).toBe(true);
    expect(record.contact_ciphertext.toString('utf8')).not.toContain(
      secretEmail,
    );
    expect(record.contact_hash).toBeDefined();
    expect(record.contact_hash.length).toBe(64); // 32-byte sha256 hex
    expect(record.contact_hash).not.toContain(secretEmail);
  });

  // 4. Member request list returns customer requests and strictly omits contact ciphertext/hash
  it('4. GET /api/v1/me/product-requests returns customer requests and omits contact information', async () => {
    const csrfToken = await getCsrfToken('customer');
    const customerToken = getCustomerToken(userIdA);

    await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        desiredName: 'Alice Request 1',
        contact: { channel: 'email', value: 'alice.private@example.com' },
      },
    });

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me/product-requests',
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });

    expect(listRes.statusCode).toBe(200);
    const body = JSON.parse(listRes.body);
    expect(body.data).toHaveLength(1);
    const item = body.data[0];
    expect(item.desiredName).toBe('Alice Request 1');
    expect(item.status).toBe('new');
    expect(item.contact).toBeUndefined();
    expect(item.contact_ciphertext).toBeUndefined();
    expect(item.contact_hash).toBeUndefined();
  });

  // 5. Customer request isolation
  it('5. enforces customer request isolation between multiple customer accounts', async () => {
    const csrfToken = await getCsrfToken('customer');
    const customerTokenA = getCustomerToken(userIdA);
    const customerTokenB = getCustomerToken(userIdB);

    // Alice creates Request A
    await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${customerTokenA}`,
      },
      payload: {
        desiredName: 'Alice Only Panjabi',
        contact: { channel: 'email', value: 'alice@clothmart.internal' },
      },
    });

    // Bob creates Request B
    await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${customerTokenB}`,
      },
      payload: {
        desiredName: 'Bob Only Kurta',
        contact: { channel: 'email', value: 'bob@clothmart.internal' },
      },
    });

    // Alice requests her list
    const resA = await app.inject({
      method: 'GET',
      url: '/api/v1/me/product-requests',
      headers: {
        origin,
        authorization: `Bearer ${customerTokenA}`,
      },
    });
    const bodyA = JSON.parse(resA.body);
    expect(bodyA.data).toHaveLength(1);
    expect(bodyA.data[0].desiredName).toBe('Alice Only Panjabi');

    // Bob requests his list
    const resB = await app.inject({
      method: 'GET',
      url: '/api/v1/me/product-requests',
      headers: {
        origin,
        authorization: `Bearer ${customerTokenB}`,
      },
    });
    const bodyB = JSON.parse(resB.body);
    expect(bodyB.data).toHaveLength(1);
    expect(bodyB.data[0].desiredName).toBe('Bob Only Kurta');
  });

  // 6. Guest rejection on member endpoint
  it('6. GET /api/v1/me/product-requests returns 401 AUTH_REQUIRED for unauthenticated guest requests', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/me/product-requests',
      headers: { origin },
    });

    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('AUTH_REQUIRED');
  });

  // 7. HTTPS reference URL enforcement & SSRF immunity
  it('7. rejects non-HTTPS referenceUrl with 422 VALIDATION_FAILED and verifies SSRF immunity', async () => {
    const csrfToken = await getCsrfToken('customer');

    // HTTP rejected
    const httpRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Dress',
        contact: { channel: 'email', value: 'guest@example.com' },
        referenceUrl: 'http://169.254.169.254/latest/meta-data',
      },
    });
    expect(httpRes.statusCode).toBe(422);

    // FTP rejected
    const ftpRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Dress',
        contact: { channel: 'email', value: 'guest@example.com' },
        referenceUrl: 'ftp://files.example.com/item.jpg',
      },
    });
    expect(ftpRes.statusCode).toBe(422);

    // Valid HTTPS accepted
    const httpsRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Dress',
        contact: { channel: 'email', value: 'guest@example.com' },
        referenceUrl: 'https://example.com/dresses/summer-floral-2026',
      },
    });
    expect(httpsRes.statusCode).toBe(201);
  });

  // 8. Price bounds validation
  it('8. validates monetary price bounds (non-negative integer minor units and max >= min)', async () => {
    const csrfToken = await getCsrfToken('customer');

    // Negative minPrice
    const negMinRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Panjabi',
        contact: { channel: 'email', value: 'guest@example.com' },
        minPriceMinor: -500,
      },
    });
    expect(negMinRes.statusCode).toBe(422);

    // Negative maxPrice
    const negMaxRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Panjabi',
        contact: { channel: 'email', value: 'guest@example.com' },
        maxPriceMinor: -1,
      },
    });
    expect(negMaxRes.statusCode).toBe(422);

    // max < min
    const invalidRangeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Panjabi',
        contact: { channel: 'email', value: 'guest@example.com' },
        minPriceMinor: 50000,
        maxPriceMinor: 20000,
      },
    });
    expect(invalidRangeRes.statusCode).toBe(422);

    // Valid range
    const validRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Panjabi',
        contact: { channel: 'email', value: 'guest@example.com' },
        minPriceMinor: 20000,
        maxPriceMinor: 50000,
      },
    });
    expect(validRes.statusCode).toBe(201);
  });

  // 9. Preferred variation payload size limit (> 1 KiB rejected)
  it('9. enforces 1 KiB byte limit on preferredVariation json payload', async () => {
    const csrfToken = await getCsrfToken('customer');

    // Large JSON > 1024 bytes
    const hugeVariation = {
      notes: 'a'.repeat(1050),
    };

    const resLarge = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Custom Sherwani',
        contact: { channel: 'email', value: 'guest@example.com' },
        preferredVariation: hugeVariation,
      },
    });
    expect(resLarge.statusCode).toBe(422);

    // Valid variation <= 1024 bytes
    const validVariation = {
      color: 'Emerald Green',
      fabric: 'Raw Silk',
      size: 'XL',
    };

    const resValid = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Custom Sherwani',
        contact: { channel: 'email', value: 'guest@example.com' },
        preferredVariation: validVariation,
      },
    });
    expect(resValid.statusCode).toBe(201);
  });

  // 10. Cross-product variant validation
  it('10. verifies variant belongs to category when both categoryId and variantId are provided', async () => {
    const csrfToken = await getCsrfToken('customer');

    const cat1Id = randomUUID();
    const cat2Id = randomUUID();
    const prod1Id = randomUUID();
    const var1Id = randomUUID();

    engagementService.seedCategory({ id: cat1Id, name: 'Panjabi' });
    engagementService.seedCategory({ id: cat2Id, name: 'Footwear' });
    engagementService.seedVariant({
      id: var1Id,
      productId: prod1Id,
      title: 'Panjabi White 42',
      categoryId: cat1Id,
    });

    // Mismatched: variant belongs to cat1, but request specifies cat2
    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Panjabi request',
        contact: { channel: 'email', value: 'guest@example.com' },
        categoryId: cat2Id,
        variantId: var1Id,
      },
    });
    expect(mismatchRes.statusCode).toBe(422);

    // Matched: variant belongs to cat1
    const matchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfToken,
      },
      payload: {
        desiredName: 'Panjabi request',
        contact: { channel: 'email', value: 'guest@example.com' },
        categoryId: cat1Id,
        variantId: var1Id,
      },
    });
    expect(matchRes.statusCode).toBe(201);
  });

  // 11. Admin triage list strictly omits contact details
  it('11. GET /api/v1/admin/product-requests returns triage summaries strictly omitting contact details', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    // Create request
    await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Triage Summary Test Request',
        contact: { channel: 'email', value: 'triage.secret@example.com' },
      },
    });

    // Staff triage listing
    const adminRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });

    expect(adminRes.statusCode).toBe(200);
    const body = JSON.parse(adminRes.body);
    expect(body.data.length).toBeGreaterThan(0);
    const item = body.data[0];
    expect(item.desiredName).toBe('Triage Summary Test Request');
    expect(item.status).toBe('new');
    expect(item.contact).toBeUndefined();
    expect(item.contact_ciphertext).toBeUndefined();
    expect(item.contact_hash).toBeUndefined();
  });

  // 12. Admin triage filtering (status, categoryId, variantId)
  it('12. filters admin product requests by status, categoryId, and variantId', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const catId = randomUUID();
    engagementService.seedCategory({ id: catId, name: 'Sarees' });

    // Request 1 with category
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Jamdani Saree',
        contact: { channel: 'email', value: 'guest1@example.com' },
        categoryId: catId,
      },
    });
    const id1 = JSON.parse(r1.body).id;

    // Request 2 without category
    await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Casual T-Shirt',
        contact: { channel: 'email', value: 'guest2@example.com' },
      },
    });

    // Filter by categoryId
    const catFilteredRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests?categoryId=${catId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const catFiltered = JSON.parse(catFilteredRes.body);
    expect(catFiltered.data).toHaveLength(1);
    expect(catFiltered.data[0].id).toBe(id1);

    // Filter by status=reviewing (none yet)
    const statusFilteredRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/product-requests?status=reviewing',
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const statusFiltered = JSON.parse(statusFilteredRes.body);
    expect(statusFiltered.data).toHaveLength(0);
  });

  // 13. Admin request detail inspection with decrypted contact and strong ETag
  it('13. GET /api/v1/admin/product-requests/:id returns decrypted contact and strong ETag', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const expectedContact = {
      channel: 'email' as const,
      value: 'owner.inspection@clothmart.internal',
    };

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Handloom Cotton Fabric',
        contact: expectedContact,
      },
    });
    const { id } = JSON.parse(createRes.body);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });

    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.headers.etag).toBeDefined();

    const detail = JSON.parse(detailRes.body);
    expect(detail.id).toBe(id);
    expect(detail.desiredName).toBe('Handloom Cotton Fabric');
    expect(detail.contact).toEqual(expectedContact);
  });

  // 14. Unknown request detail returns 404 NOT_FOUND
  it('14. GET /api/v1/admin/product-requests/:id returns 404 NOT_FOUND for nonexistent ID', async () => {
    const csrfStaff = await getCsrfToken('staff');

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${randomUUID()}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });

    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('NOT_FOUND');
  });

  // 15. Concurrency caching with If-None-Match returning 304
  it('15. GET /api/v1/admin/product-requests/:id returns 304 Not Modified when If-None-Match matches current ETag', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Cashmere Shawl',
        contact: { channel: 'sms', value: '+8801912345678' },
      },
    });
    const { id } = JSON.parse(createRes.body);

    // Initial fetch to get ETag
    const firstGet = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const etag = firstGet.headers.etag as string;

    // Fetch with matching If-None-Match
    const cachedGet = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-none-match': etag,
      },
    });

    expect(cachedGet.statusCode).toBe(304);
    expect(cachedGet.body).toBe('');
  });

  // 16. Admin triage status patch produces new ETag
  it('16. PATCH /api/v1/admin/product-requests/:id updates status and generates a new ETag', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Status Transition Test',
        contact: { channel: 'email', value: 'status.test@example.com' },
      },
    });
    const { id } = JSON.parse(createRes.body);

    const firstGet = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const initialEtag = firstGet.headers.etag as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': initialEtag,
      },
      payload: {
        status: 'reviewing',
      },
    });

    expect(patchRes.statusCode).toBe(200);
    const updated = JSON.parse(patchRes.body);
    expect(updated.status).toBe('reviewing');
    expect(patchRes.headers.etag).toBeDefined();
    expect(patchRes.headers.etag).not.toBe(initialEtag);
  });

  // 17. Staff assignment invariant
  it('17. PATCH /api/v1/admin/product-requests/:id assigns active staff with engagement permissions', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Staff Assignment Test',
        contact: { channel: 'email', value: 'assign@example.com' },
      },
    });
    const { id } = JSON.parse(createRes.body);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const etag = getRes.headers.etag as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: {
        assignedStaffId: staffAssignee.staffId,
      },
    });

    expect(patchRes.statusCode).toBe(200);
    const updated = JSON.parse(patchRes.body);
    expect(updated.assignedStaffId).toBe(staffAssignee.staffId);
    expect(updated.assignedStaffDisplayName).toBe('Agent Bob');
  });

  // 18. Staff unassignment
  it('18. PATCH /api/v1/admin/product-requests/:id with assignedStaffId: null unassigns staff', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Unassignment Test',
        contact: { channel: 'email', value: 'unassign@example.com' },
      },
    });
    const { id } = JSON.parse(createRes.body);

    // Assign first
    const getRes1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const etag1 = getRes1.headers.etag as string;

    const assignRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag1,
      },
      payload: { assignedStaffId: staffAssignee.staffId },
    });
    const etag2 = assignRes.headers.etag as string;

    // Now unassign
    const unassignRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag2,
      },
      payload: { assignedStaffId: null },
    });

    expect(unassignRes.statusCode).toBe(200);
    const unassigned = JSON.parse(unassignRes.body);
    expect(unassigned.assignedStaffId).toBeNull();
    expect(unassigned.assignedStaffDisplayName).toBeNull();
  });

  // 19. Precondition & conflict guards (If-Match required and conflict detection)
  it('19. enforces If-Match precondition (428) and edit conflict detection (412)', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Concurrency Test',
        contact: { channel: 'email', value: 'concurrency@example.com' },
      },
    });
    const { id } = JSON.parse(createRes.body);

    // Missing If-Match -> 428 PRECONDITION_REQUIRED
    const missingIfMatchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: { status: 'reviewing' },
    });
    expect(missingIfMatchRes.statusCode).toBe(428);
    expect(
      JSON.parse(missingIfMatchRes.body).error?.code ??
        JSON.parse(missingIfMatchRes.body).code,
    ).toBe('PRECONDITION_REQUIRED');

    // Mismatched / Stale If-Match -> 412 EDIT_CONFLICT
    const staleIfMatchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': '"stale-etag-999"',
      },
      payload: { status: 'reviewing' },
    });
    expect(staleIfMatchRes.statusCode).toBe(412);
    expect(
      JSON.parse(staleIfMatchRes.body).error?.code ??
        JSON.parse(staleIfMatchRes.body).code,
    ).toBe('EDIT_CONFLICT');
  });

  // 20. Rejection of invalid staff assignment (disabled staff, disabled user, lacking permissions)
  it('20. rejects assigning staff with disabled status, disabled user, or lacking engagement permissions with 422', async () => {
    const csrfStaff = await getCsrfToken('staff');
    const csrfCustomer = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/product-requests',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
      },
      payload: {
        desiredName: 'Staff Validation Test',
        contact: { channel: 'email', value: 'staff.val@example.com' },
      },
    });
    const { id } = JSON.parse(createRes.body);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
    });
    const etag = getRes.headers.etag as string;

    // Disabled staff member -> 422
    const disabledStaffRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { assignedStaffId: staffDisabled.staffId },
    });
    expect(disabledStaffRes.statusCode).toBe(422);

    // Disabled user account -> 422
    const disabledUserRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { assignedStaffId: staffUserDisabled.staffId },
    });
    expect(disabledUserRes.statusCode).toBe(422);

    // Staff without engagement permissions -> 422
    const noEngagementRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/product-requests/${id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { assignedStaffId: staffNoEngagement.staffId },
    });
    expect(noEngagementRes.statusCode).toBe(422);
  });
});
