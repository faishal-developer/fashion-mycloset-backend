import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { createHash, randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { EngagementService } from '../../src/modules/engagement/engagement.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { ENGAGEMENT_CONSTANTS } from '../../src/modules/engagement/engagement.constants.js';

describe('ENG-002: Idempotent Messages, Directional Read Markers, and Cursor Polling', () => {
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
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
      if (staffId === staffNoEngagement.staffId) return staffNoEngagement;
      throw new Error(`Unknown test staffId: ${staffId}`);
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

  // 1. Customer Message Posting
  it('1. allows authenticated customer to send message to own conversation', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    // Create conversation
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Hello, I have a question about my shirt.',
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const convData = JSON.parse(createRes.body);
    const conversationId = convData.conversation.id;

    // Send second message
    const msgKey = randomUUID();
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: msgKey,
        body: 'Follow-up message from Alice.',
      },
    });
    expect(sendRes.statusCode).toBe(201);
    const msg = JSON.parse(sendRes.body);
    expect(msg.conversationId).toBe(conversationId);
    expect(msg.body).toBe('Follow-up message from Alice.');
    expect(msg.senderKind).toBe('customer');
    expect(msg.readAt).toBeNull();
  });

  // 2. Guest Message Posting with Capability Token
  it('2. allows guest with valid capability token to send message to conversation', async () => {
    const csrf = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Guest question regarding sizes.',
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const convData = JSON.parse(createRes.body);
    const conversationId = convData.conversation.id;
    const conversationToken = createRes.headers[
      'x-conversation-token'
    ] as string;
    expect(conversationToken).toBeDefined();

    // Send second guest message using header
    const msgKey = randomUUID();
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-conversation-token': conversationToken,
      },
      payload: {
        clientMessageKey: msgKey,
        body: 'Guest second message.',
      },
    });
    expect(sendRes.statusCode).toBe(201);
    const msg = JSON.parse(sendRes.body);
    expect(msg.conversationId).toBe(conversationId);
    expect(msg.body).toBe('Guest second message.');
    expect(msg.senderKind).toBe('guest');
  });

  // 3. Staff Message Posting with engagement.create
  it('3. allows staff with engagement.create to reply to a conversation', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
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
          body: 'Hello, need help.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Staff replies
    const msgKey = randomUUID();
    const staffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: {
        clientMessageKey: msgKey,
        body: 'Hi Alice, how can I help you today?',
      },
    });
    expect(staffRes.statusCode).toBe(201);
    const msg = JSON.parse(staffRes.body);
    expect(msg.senderKind).toBe('staff');
    expect(msg.body).toBe('Hi Alice, how can I help you today?');
  });

  // 4. Staff Permission Guard (engagement.create required)
  it('4. rejects staff without engagement.create with 403 FORBIDDEN', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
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
          body: 'Question.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Staff with view only attempts to send message
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffViewOnly.staffId,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Unauthorized reply.',
      },
    });
    expect(sendRes.statusCode).toBe(403);
  });

  // 5. Message Body Validation Bounds (1..4000)
  it('5. rejects empty or overly long message bodies with 422 VALIDATION_FAILED', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Hello.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Empty body
    const emptyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: '   ',
      },
    });
    expect(emptyRes.statusCode).toBe(422);

    // Overly long body (4001 chars)
    const longRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'a'.repeat(4001),
      },
    });
    expect(longRes.statusCode).toBe(422);
  });

  // 6. Strict Payload Validation (unknown fields rejected with 422)
  it('6. rejects extraneous payload fields with 422 VALIDATION_FAILED (UNKNOWN_FIELD)', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Hello.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const extraFieldRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Valid body',
        evilField: 'should_fail',
      },
    });
    expect(extraFieldRes.statusCode).toBe(422);
    const body = JSON.parse(extraFieldRes.body);
    expect(body.error?.message ?? body.message).toContain('evilField');
  });

  // 7. Message Persistence Prior to Acknowledgment
  it('7. ensures message is persisted in memory/database store before 201 response', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'First message.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const msgKey = randomUUID();
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: msgKey,
        body: 'Second message.',
      },
    });
    expect(sendRes.statusCode).toBe(201);
    const msg = JSON.parse(sendRes.body);

    const memoryMessages = engagementService.getMemoryMessages(conversationId);
    const found = memoryMessages.find((m) => m.id === msg.id);
    expect(found).toBeDefined();
    expect(found?.body).toBe('Second message.');
  });

  // 8. Conversation Status Transition and last_message_at Update
  it('8. updates conversation last_message_at and transitions status on customer and staff messages', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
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
          body: 'Initial inquiry.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Staff replies -> status should transition to waiting_customer
    const staffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'We are looking into it.',
      },
    });
    expect(staffRes.statusCode).toBe(201);

    const convAfterStaff = await engagementService.getConversation(
      conversationId,
      {
        type: 'customer',
        customerProfileId: customerProfileIdA,
        userId: userIdA,
        displayName: 'Alice Member',
      },
    );
    expect(convAfterStaff.view.status).toBe('waiting_customer');

    // Customer replies -> status should transition to waiting_staff
    const custRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Thank you for checking.',
      },
    });
    expect(custRes.statusCode).toBe(201);

    const convAfterCust = await engagementService.getConversation(
      conversationId,
      {
        type: 'customer',
        customerProfileId: customerProfileIdA,
        userId: userIdA,
        displayName: 'Alice Member',
      },
    );
    expect(convAfterCust.view.status).toBe('waiting_staff');
  });

  // 9. Outbox Event Generation
  it('9. emits transactional outbox event message.created with unique event key', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Initial.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const msgKey = randomUUID();
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: msgKey,
        body: 'Outbox verification message.',
      },
    });
    expect(sendRes.statusCode).toBe(201);

    // Verify outbox entry exists in memory
    const outboxKey = `msg_create:${conversationId}:${msgKey}`;
    const outboxEvent = (engagementService as any).memoryOutbox.get(outboxKey);
    expect(outboxEvent).toBeDefined();
    expect(outboxEvent.event_type).toBe('message.created');
    expect(outboxEvent.payload.clientMessageKey).toBe(msgKey);
  });

  // 10. Idempotent Replay (identical clientMessageKey and body returns 201 with header)
  it('10. replays identical message submission with Idempotency-Replayed: true', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Initial.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const msgKey = randomUUID();
    const payload = { clientMessageKey: msgKey, body: 'Idempotent body' };

    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload,
    });
    expect(firstRes.statusCode).toBe(201);
    expect(firstRes.headers['idempotency-replayed']).toBeUndefined();
    const firstMsg = JSON.parse(firstRes.body);

    // Replay identical submission
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload,
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers['idempotency-replayed']).toBe('true');
    const replayMsg = JSON.parse(replayRes.body);
    expect(replayMsg.id).toBe(firstMsg.id);
  });

  // 11. Idempotency Conflict (different body under same clientMessageKey)
  it('11. rejects differing body under existing clientMessageKey with 409 IDEMPOTENCY_CONFLICT', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Initial.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const msgKey = randomUUID();

    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: { clientMessageKey: msgKey, body: 'Original text' },
    });
    expect(firstRes.statusCode).toBe(201);

    // Resend with different body
    const conflictRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: { clientMessageKey: msgKey, body: 'Different text' },
    });
    expect(conflictRes.statusCode).toBe(409);
    const body = JSON.parse(conflictRes.body);
    expect(body.error?.code ?? body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // 12. Idempotency Conflict (different caller attempting key reuse)
  it('12. rejects different caller attempting to reuse existing clientMessageKey with 409 IDEMPOTENCY_CONFLICT', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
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
          body: 'Initial.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const msgKey = randomUUID();

    const custRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: { clientMessageKey: msgKey, body: 'Customer message' },
    });
    expect(custRes.statusCode).toBe(201);

    // Staff attempts to send message with the customer's clientMessageKey
    const staffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: { clientMessageKey: msgKey, body: 'Customer message' },
    });
    expect(staffRes.statusCode).toBe(409);
    const body = JSON.parse(staffRes.body);
    expect(body.error?.code ?? body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // 13. Storefront Ownership Guard (Customer mismatch -> 404 NOT_FOUND)
  it('13. returns 404 NOT_FOUND when customer attempts to post message to another customer conversation', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = await getCustomerToken(userIdA);
    const tokenB = await getCustomerToken(userIdB);

    // Alice creates conversation
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Alice conversation.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Bob attempts to send message to Alice's conversation
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenB}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Bob intrusion attempt.',
      },
    });
    expect(sendRes.statusCode).toBe(404);
  });

  // 14. Storefront Guest Guard (Missing or invalid guest token -> 404 NOT_FOUND)
  it('14. returns 404 NOT_FOUND when guest attempts to post message with invalid token', async () => {
    const csrf = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Guest question.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Send without token
    const noTokenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Missing token message.',
      },
    });
    expect(noTokenRes.statusCode).toBe(404);

    // Send with invalid token
    const wrongTokenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        'x-conversation-token': 'gct_v1_wrong_fake_token_hash_value',
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Wrong token message.',
      },
    });
    expect(wrongTokenRes.statusCode).toBe(404);
  });

  // 15. Cursor Polling Forward ('after' cursor loads newer messages)
  it('15. polls newer messages forward in time using after cursor', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Message 1.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Initial query
    const listRes1 = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    expect(listRes1.statusCode).toBe(200);
    const page1 = JSON.parse(listRes1.body);
    expect(page1.data.length).toBe(1);
    const afterCursor = page1.meta.nextCursor;
    expect(afterCursor).toBeDefined();

    // Send message 2
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Message 2.',
      },
    });

    // Poll forward with after cursor
    const listRes2 = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages?after=${encodeURIComponent(afterCursor)}`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    expect(listRes2.statusCode).toBe(200);
    const page2 = JSON.parse(listRes2.body);
    expect(page2.data.length).toBe(1);
    expect(page2.data[0].body).toBe('Message 2.');
  });

  // 16. Empty Polling Continuation
  it('16. returns empty array with valid continuation cursor and recommendedPollSeconds: 15 on empty poll', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Message 1.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    const listRes1 = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    const page1 = JSON.parse(listRes1.body);
    const afterCursor = page1.meta.nextCursor;

    // Poll forward immediately without new messages
    const pollRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages?after=${encodeURIComponent(afterCursor)}`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    expect(pollRes.statusCode).toBe(200);
    const pollPage = JSON.parse(pollRes.body);
    expect(pollPage.data).toEqual([]);
    expect(pollPage.meta.nextCursor).toBe(afterCursor);
    expect(pollPage.meta.recommendedPollSeconds).toBe(15);
    expect(pollPage.meta.hasMore).toBe(false);
  });

  // 17. Loading History Backward ('before' cursor)
  it('17. loads older messages backward in time using before cursor', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = await getCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Oldest message 1.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Send 2 more messages
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Message 2.',
      },
    });

    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Newest message 3.',
      },
    });

    // Query with limit 1 to get the newest message and a prevCursor
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages?limit=1`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    expect(listRes.statusCode).toBe(200);
    const page = JSON.parse(listRes.body);
    expect(page.data.length).toBe(1);
    expect(page.data[0].body).toBe('Newest message 3.');
    const prevCursor = page.meta.prevCursor;
    expect(prevCursor).toBeDefined();

    // Fetch older history with before cursor
    const historyRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages?before=${encodeURIComponent(prevCursor)}&limit=10`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    expect(historyRes.statusCode).toBe(200);
    const historyPage = JSON.parse(historyRes.body);
    expect(historyPage.data.length).toBe(2);
    expect(historyPage.data[0].body).toBe('Oldest message 1.');
    expect(historyPage.data[1].body).toBe('Message 2.');
  });

  // 18. Mutually Exclusive Cursors (cannot pass both after and before)
  it('18. rejects request with both after and before cursors with 422 VALIDATION_FAILED', async () => {
    const customerToken = await getCustomerToken(userIdA);
    const conversationId = randomUUID();

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversationId}/messages?after=cursor1&before=cursor2`,
      headers: {
        origin,
        authorization: `Bearer ${customerToken}`,
      },
    });
    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.message ?? body.message).toContain('Mutually exclusive');
  });

  // 19. Directional Read Marker (Customer advances incoming staff messages and never marks own)
  it('19. marks incoming staff messages as read and strictly prevents customer from marking own outgoing messages', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const customerToken = await getCustomerToken(userIdA);

    // Customer creates conversation (Msg 1)
    const createRes = await app.inject({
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
          body: 'Customer message 1.',
        },
      },
    });
    const conversationId = JSON.parse(createRes.body).conversation.id;

    // Staff replies (Msg 2)
    const staffMsgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Staff reply 1.',
      },
    });
    const staffMsg = JSON.parse(staffMsgRes.body);

    // Customer sends Msg 3
    const custMsg3Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        clientMessageKey: randomUUID(),
        body: 'Customer message 3.',
      },
    });
    const custMsg3 = JSON.parse(custMsg3Res.body);

    // Customer advances read marker through Msg 3
    const readRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/read`,
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        throughMessageId: custMsg3.id,
      },
    });
    expect(readRes.statusCode).toBe(204);

    // Inspect messages in memory:
    const msgs = engagementService.getMemoryMessages(conversationId);
    const msg1 = msgs.find((m) => m.body === 'Customer message 1.');
    const msg2 = msgs.find((m) => m.body === 'Staff reply 1.');
    const msg3 = msgs.find((m) => m.body === 'Customer message 3.');

    // Staff reply (incoming to customer) should be marked read!
    expect(msg2?.read_at).not.toBeNull();
    // Customer's own messages MUST NOT be marked read by customer!
    expect(msg1?.read_at).toBeNull();
    expect(msg3?.read_at).toBeNull();
  });

  // 20. Directional Read Marker (Staff advances customer messages, rejects cross-conversation message ID)
  it('20. allows staff to advance read markers on customer messages and rejects throughMessageId from another conversation', async () => {
    const csrfCustomer = await getCsrfToken('customer');
    const csrfStaff = await getCsrfToken('staff');
    const tokenA = await getCustomerToken(userIdA);
    const tokenB = await getCustomerToken(userIdB);

    // Conversation 1 (Alice)
    const conv1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Alice message in conv 1.',
        },
      },
    });
    const conv1Id = JSON.parse(conv1Res.body).conversation.id;
    const msg1Id = JSON.parse(conv1Res.body).message.id;

    // Conversation 2 (Bob)
    const conv2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrfCustomer,
        authorization: `Bearer ${tokenB}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Bob message in conv 2.',
        },
      },
    });
    const conv2Id = JSON.parse(conv2Res.body).conversation.id;

    // Staff attempts to mark read in Conv 2 using message from Conv 1 -> 422 VALIDATION_FAILED
    const crossRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conv2Id}/read`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: {
        throughMessageId: msg1Id,
      },
    });
    expect(crossRes.statusCode).toBe(422);

    // Staff marks read in Conv 1 using msg1Id -> 204
    const validReadRes = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/conversations/${conv1Id}/read`,
      headers: {
        origin,
        'x-csrf-token': csrfStaff,
        'x-staff-id': staffFull.staffId,
      },
      payload: {
        throughMessageId: msg1Id,
      },
    });
    expect(validReadRes.statusCode).toBe(204);

    const msgs = engagementService.getMemoryMessages(conv1Id);
    const aliceMsg = msgs.find((m) => m.id === msg1Id);
    expect(aliceMsg?.read_at).not.toBeNull();
  });
});
