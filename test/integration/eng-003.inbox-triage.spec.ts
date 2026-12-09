import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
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

describe('ENG-003: Owner Inbox Triage and Editable Support Availability Integration Tests', () => {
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

  const customerIdC = randomUUID();
  const userIdC = randomUUID();
  const customerProfileIdC = `cp-${userIdC}`;

  // Staff Authorities
  const staffFull: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000701',
    userId: '00000000-0000-4000-8000-000000000711',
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
    staffId: '00000000-0000-4000-8000-000000000704',
    userId: '00000000-0000-4000-8000-000000000714',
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
    staffId: '00000000-0000-4000-8000-000000000702',
    userId: '00000000-0000-4000-8000-000000000712',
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
    staffId: '00000000-0000-4000-8000-000000000705',
    userId: '00000000-0000-4000-8000-000000000715',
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
    staffId: '00000000-0000-4000-8000-000000000706',
    userId: '00000000-0000-4000-8000-000000000716',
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
    staffId: '00000000-0000-4000-8000-000000000703',
    userId: '00000000-0000-4000-8000-000000000713',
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
            displayName: 'Alice Member',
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
            displayName: 'Bob Member',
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
            displayName: 'Charlie Member',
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
      displayName: 'Alice Member',
      email: 'alice@clothmart.internal',
    });
    engagementService.seedCustomerProfile({
      id: customerProfileIdB,
      userId: userIdB,
      displayName: 'Bob Member',
      email: 'bob@clothmart.internal',
    });
    engagementService.seedCustomerProfile({
      id: customerProfileIdC,
      userId: userIdC,
      displayName: 'Charlie Member',
      email: 'charlie@clothmart.internal',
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
      staffId: staffViewOnly.staffId,
      userId: staffViewOnly.userId,
      displayName: 'Viewer Val',
      roleCode: 'support_viewer',
      staffStatus: 'active',
      userStatus: 'active',
      permissions: ['engagement.view'],
    });
    engagementService.seedStaffProfile({
      staffId: staffDisabled.staffId,
      userId: staffDisabled.userId,
      displayName: 'Disabled Dan',
      roleCode: 'support_agent',
      staffStatus: 'disabled',
      userStatus: 'active',
      permissions: ['engagement.view', 'engagement.edit'],
    });
    engagementService.seedStaffProfile({
      staffId: staffUserDisabled.staffId,
      userId: staffUserDisabled.userId,
      displayName: 'Disabled User Dave',
      roleCode: 'support_agent',
      staffStatus: 'active',
      userStatus: 'disabled',
      permissions: ['engagement.view', 'engagement.edit'],
    });
    engagementService.seedStaffProfile({
      staffId: staffNoEngagement.staffId,
      userId: staffNoEngagement.userId,
      displayName: 'Warehouse Will',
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

  async function getCustomerToken(userId: string): Promise<string> {
    return tokenService.issueTokenPair({
      userId,
      sessionId: randomUUID(),
      audience: 'customer',
      authRevision: 1,
    }).accessToken;
  }

  // 1. Default Unassigned Owner Queue Listing
  it('1. GET /admin/conversations lists conversations in owner queue sorted by lastMessageAt desc', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const customerTokenA = await getCustomerToken(userIdA);
    const customerTokenB = await getCustomerToken(userIdB);

    // Create Conv 1 from Alice
    const conv1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenA}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'First query from Alice',
        },
      },
    });
    expect(conv1Res.statusCode).toBe(201);
    const conv1 = JSON.parse(conv1Res.body).conversation;

    // Small delay to ensure timestamp separation
    await new Promise((r) => setTimeout(r, 10));

    // Create Conv 2 from Bob
    const conv2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenB}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Second query from Bob',
        },
      },
    });
    expect(conv2Res.statusCode).toBe(201);
    const conv2 = JSON.parse(conv2Res.body).conversation;

    // Staff fetches inbox
    const inboxRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations',
      headers: {
        origin,
        'x-staff-id': staffFull.staffId,
      },
    });
    expect(inboxRes.statusCode).toBe(200);
    const inbox = JSON.parse(inboxRes.body);

    expect(inbox.data).toHaveLength(2);
    // Conv 2 is newer, should be first
    expect(inbox.data[0].id).toBe(conv2.id);
    expect(inbox.data[1].id).toBe(conv1.id);
    expect(inbox.data[0].assignedStaffId).toBeNull();
    expect(inbox.data[1].assignedStaffId).toBeNull();
  });

  // 2. Status Filtering
  it('2. filters conversations by status (e.g. closed vs open)', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Status filter test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    // Get detail with ETag
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag = detailRes.headers['etag'] as string;

    // Close conversation
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { status: 'closed' },
    });
    expect(patchRes.statusCode).toBe(200);

    // Filter status=closed -> returns 1 item
    const closedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations?status=closed',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(closedRes.statusCode).toBe(200);
    const closedList = JSON.parse(closedRes.body);
    expect(closedList.data).toHaveLength(1);
    expect(closedList.data[0].id).toBe(convId);
    expect(closedList.data[0].status).toBe('closed');

    // Filter status=waiting_customer -> returns 0 items
    const openRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations?status=waiting_customer',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(openRes.statusCode).toBe(200);
    const openList = JSON.parse(openRes.body);
    expect(openList.data).toHaveLength(0);
  });

  // 3. Unread-Only Filtering
  it('3. filters conversations by unreadOnly=true returning only unread items', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerTokenA = await getCustomerToken(userIdA);
    const customerTokenB = await getCustomerToken(userIdB);

    // Conv 1 - Alice (will remain unread)
    const conv1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenA}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Unread message from Alice',
        },
      },
    });
    const conv1Id = JSON.parse(conv1Res.body).conversation.id;

    // Conv 2 - Bob (will be marked read)
    const conv2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenB}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Read message from Bob',
        },
      },
    });
    const conv2Body = JSON.parse(conv2Res.body);
    const conv2Id = conv2Body.conversation.id;

    // Fetch messages of Conv 2 to get the message id
    const msgsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${conv2Id}/messages`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const msgId = JSON.parse(msgsRes.body).data[0].id;

    // Staff marks Conv 2 message as read
    const readRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conv2Id}/read`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: { throughMessageId: msgId },
    });
    expect(readRes.statusCode).toBe(204);

    // Query unreadOnly=true
    const unreadRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations?unreadOnly=true',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(unreadRes.statusCode).toBe(200);
    const unreadList = JSON.parse(unreadRes.body);

    expect(unreadList.data).toHaveLength(1);
    expect(unreadList.data[0].id).toBe(conv1Id);
    expect(unreadList.data[0].unreadCount).toBeGreaterThan(0);
  });

  // 4. Staff Assignment Filtering
  it('4. filters conversations by assignedStaffId (<uuid> and unassigned)', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerTokenA = await getCustomerToken(userIdA);
    const customerTokenB = await getCustomerToken(userIdB);

    // Conv 1 - Alice (will be assigned to staffAssignee)
    const conv1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenA}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Assignee filter conv 1',
        },
      },
    });
    const conv1Id = JSON.parse(conv1Res.body).conversation.id;

    // Conv 2 - Bob (remains unassigned)
    const conv2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenB}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Assignee filter conv 2',
        },
      },
    });
    const conv2Id = JSON.parse(conv2Res.body).conversation.id;

    // Get ETag for Conv 1
    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${conv1Id}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag1 = detail1.headers['etag'] as string;

    // Assign Conv 1 to staffAssignee
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${conv1Id}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag1,
      },
      payload: { assignedStaffId: staffAssignee.staffId },
    });

    // Query assignedStaffId=${staffAssignee.staffId}
    const filterAssignedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations?assignedStaffId=${staffAssignee.staffId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(filterAssignedRes.statusCode).toBe(200);
    const assignedList = JSON.parse(filterAssignedRes.body);
    expect(assignedList.data).toHaveLength(1);
    expect(assignedList.data[0].id).toBe(conv1Id);
    expect(assignedList.data[0].assignedStaffId).toBe(staffAssignee.staffId);

    // Query assignedStaffId=unassigned
    const filterUnassignedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations?assignedStaffId=unassigned',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(filterUnassignedRes.statusCode).toBe(200);
    const unassignedList = JSON.parse(filterUnassignedRes.body);
    expect(unassignedList.data).toHaveLength(1);
    expect(unassignedList.data[0].id).toBe(conv2Id);
    expect(unassignedList.data[0].assignedStaffId).toBeNull();
  });

  // 5. Keyset Cursor Pagination
  it('5. paginates conversations via keyset cursor with limit enforcement', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const customerTokenA = await getCustomerToken(userIdA);
    const customerTokenB = await getCustomerToken(userIdB);
    const customerTokenC = await getCustomerToken(userIdC);

    // Create 3 conversations sequentially
    const conv1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenA}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Conversation 1',
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    const conv2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenB}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Conversation 2',
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    const conv3 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerTokenC}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Conversation 3',
        },
      },
    });

    const c1Id = JSON.parse(conv1.body).conversation.id;
    const c2Id = JSON.parse(conv2.body).conversation.id;
    const c3Id = JSON.parse(conv3.body).conversation.id;

    // Page 1: limit=2
    const page1Res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations?limit=2',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = JSON.parse(page1Res.body);

    expect(page1.data).toHaveLength(2);
    expect(page1.data[0].id).toBe(c3Id);
    expect(page1.data[1].id).toBe(c2Id);
    expect(page1.meta.hasMore).toBe(true);
    expect(page1.meta.nextCursor).toBeDefined();

    // Page 2: limit=2 & cursor=page1.meta.nextCursor
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations?limit=2&cursor=${encodeURIComponent(page1.meta.nextCursor)}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = JSON.parse(page2Res.body);

    expect(page2.data).toHaveLength(1);
    expect(page2.data[0].id).toBe(c1Id);
    expect(page2.meta.hasMore).toBe(false);
  });

  // 6. Composite Projection Verification (unreadCount & lastMessagePreview <= 160)
  it('6. returns accurate unreadCount and lastMessagePreview truncated to <= 160 characters', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    // Initial message
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Hello',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    // Send a 200-character long message
    const longBody = 'A'.repeat(200);
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: longBody,
      },
    });

    const inboxRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(inboxRes.statusCode).toBe(200);
    const inbox = JSON.parse(inboxRes.body);

    const target = inbox.data.find((c: any) => c.id === convId);
    expect(target).toBeDefined();
    expect(target.unreadCount).toBe(2);
    expect(target.lastMessagePreview).toHaveLength(160);
    expect(target.lastMessagePreview).toBe('A'.repeat(160));
  });

  // 7. Staff Permission Guard (engagement.view required)
  it('7. rejects staff without engagement.view with 403 PERMISSION_DENIED', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations',
      headers: {
        origin,
        'x-staff-id': staffNoEngagement.staffId,
      },
    });
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('PERMISSION_DENIED');
  });

  // 8. Conversation Detail Retrieval with ETag
  it('8. GET /admin/conversations/:id returns 200 with AdminConversationView and strong ETag', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Detail retrieval test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(detailRes.statusCode).toBe(200);
    const view = JSON.parse(detailRes.body);

    expect(view.id).toBe(convId);
    expect(view.status).toBe('open');
    expect(view.customerDisplayName).toBe('Alice Member');
    expect(detailRes.headers['etag']).toBeDefined();
    expect(typeof detailRes.headers['etag']).toBe('string');
  });

  // 9. Concurrency Caching (304 Not Modified)
  it('9. GET /admin/conversations/:id returns 304 when If-None-Match matches current ETag', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Cache 304 test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag = detailRes.headers['etag'] as string;

    const cachedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-staff-id': staffFull.staffId,
        'if-none-match': etag,
      },
    });
    expect(cachedRes.statusCode).toBe(304);
    expect(cachedRes.body).toBe('');
  });

  // 10. Detail Not Found
  it('10. GET /admin/conversations/:id returns 404 NOT_FOUND for unknown ID', async () => {
    const unknownId = '00000000-0000-4000-8000-999999999999';
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${unknownId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('NOT_FOUND');
  });

  // 11. Status Patch
  it('11. PATCH /admin/conversations/:id updates status and produces new ETag', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Status patch test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag1 = detail1.headers['etag'] as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag1,
      },
      payload: { status: 'waiting_customer' },
    });
    expect(patchRes.statusCode).toBe(200);
    const updated = JSON.parse(patchRes.body);
    expect(updated.status).toBe('waiting_customer');

    const etag2 = patchRes.headers['etag'] as string;
    expect(etag2).toBeDefined();
    expect(etag2).not.toBe(etag1);
  });

  // 12. Staff Assignment
  it('12. PATCH /admin/conversations/:id assigns active staff with engagement permission', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Staff assignment test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag1 = detail1.headers['etag'] as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag1,
      },
      payload: { assignedStaffId: staffAssignee.staffId },
    });
    expect(patchRes.statusCode).toBe(200);
    const updated = JSON.parse(patchRes.body);
    expect(updated.assignedStaffId).toBe(staffAssignee.staffId);
    expect(updated.assignedStaffDisplayName).toBe('Agent Bob');
  });

  // 13. Staff Unassignment
  it('13. PATCH /admin/conversations/:id with assignedStaffId: null returns item to unassigned owner queue', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Unassign staff test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    // Initial assignment
    const detail1 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag1 = detail1.headers['etag'] as string;

    const assignRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag1,
      },
      payload: { assignedStaffId: staffAssignee.staffId },
    });
    const etag2 = assignRes.headers['etag'] as string;

    // Unassign by passing null
    const unassignRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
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

    // Verify it appears in unassigned queue
    const queueRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations?assignedStaffId=unassigned',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const queue = JSON.parse(queueRes.body);
    expect(queue.data.some((c: any) => c.id === convId)).toBe(true);
  });

  // 14. Missing If-Match Precondition
  it('14. PATCH /admin/conversations/:id without If-Match returns 428 PRECONDITION_REQUIRED', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Precondition required test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: { status: 'closed' },
    });
    expect(patchRes.statusCode).toBe(428);
    const body = JSON.parse(patchRes.body);
    expect(body.error?.code ?? body.code).toBe('PRECONDITION_REQUIRED');
  });

  // 15. Stale ETag Conflict
  it('15. PATCH /admin/conversations/:id with mismatched If-Match returns 412 EDIT_CONFLICT', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Edit conflict test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': '"stale-etag-hash-12345"',
      },
      payload: { status: 'closed' },
    });
    expect(patchRes.statusCode).toBe(412);
    const body = JSON.parse(patchRes.body);
    expect(body.error?.code ?? body.code).toBe('EDIT_CONFLICT');
  });

  // 16. Rejection of Disabled Staff Assignment
  it('16. rejects assigning staff whose staffStatus is disabled with 422 VALIDATION_FAILED', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Disabled staff assign test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag = detailRes.headers['etag'] as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { assignedStaffId: staffDisabled.staffId },
    });
    expect(patchRes.statusCode).toBe(422);
    const body = JSON.parse(patchRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
  });

  // 17. Rejection of Disabled User Staff Assignment
  it('17. rejects assigning staff whose user account is disabled with 422 VALIDATION_FAILED', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Disabled user staff assign test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag = detailRes.headers['etag'] as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { assignedStaffId: staffUserDisabled.staffId },
    });
    expect(patchRes.statusCode).toBe(422);
    const body = JSON.parse(patchRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
  });

  // 18. Rejection of Unauthorized Staff Assignment
  it('18. rejects assigning staff lacking engagement permissions with 422 VALIDATION_FAILED', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Unauthorized staff assign test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag = detailRes.headers['etag'] as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
        'if-match': etag,
      },
      payload: { assignedStaffId: staffNoEngagement.staffId },
    });
    expect(patchRes.statusCode).toBe(422);
    const body = JSON.parse(patchRes.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
  });

  // 19. Permission Guard on PATCH (engagement.edit required)
  it('19. rejects staff without engagement.edit with 403 PERMISSION_DENIED on PATCH', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Guard patch test',
        },
      },
    });
    const convId = JSON.parse(convRes.body).conversation.id;

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const etag = detailRes.headers['etag'] as string;

    // staffViewOnly lacks engagement.edit
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/conversations/${convId}`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffViewOnly.staffId,
        'if-match': etag,
      },
      payload: { status: 'closed' },
    });
    expect(patchRes.statusCode).toBe(403);
    const body = JSON.parse(patchRes.body);
    expect(body.error?.code ?? body.code).toBe('PERMISSION_DENIED');
  });

  // 20. Canned Replies Endpoint
  it('20. GET /admin/conversations/canned-replies returns published canned replies from CFG-001 without sending messages', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations/canned-replies',
      headers: {
        origin,
        'x-staff-id': staffFull.staffId,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    expect(body.data).toBeDefined();
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThanOrEqual(1);

    // Verify template structure
    const greeting = body.data.find((r: any) => r.id === 'greeting');
    expect(greeting).toBeDefined();
    expect(greeting.title).toBe('Welcome Greeting');
    expect(greeting.content.en).toBe('Hello! How may we assist you today?');
    expect(greeting.content.bn).toBe(
      'আসসালামু আলাইকুম, কীভাবে আপনাকে সহায়তা করতে পারি?',
    );

    // Verify that retrieving canned replies does not create or alter any conversations or messages
    const inboxRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/conversations',
      headers: { origin, 'x-staff-id': staffFull.staffId },
    });
    const inbox = JSON.parse(inboxRes.body);
    expect(inbox.data).toHaveLength(0);
  });
});
