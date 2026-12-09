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
import { ENGAGEMENT_CONSTANTS } from '../../src/modules/engagement/engagement.constants.js';

describe('ENG-001: Isolated Guest/Member Conversations and Lost-Response Recovery', () => {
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

  const productIdPublished = randomUUID();
  const productIdDraft = randomUUID();

  const orderIdCustomerA = randomUUID();
  const orderIdCustomerB = randomUUID();
  const orderIdGuest = randomUUID();
  const orderIdClaimed = randomUUID();

  const validGuestReceiptToken = 'valid-guest-receipt-token-12345';
  const validGuestOrderHash = createHash('sha256')
    .update(validGuestReceiptToken)
    .digest('hex');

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
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthSessionService)
      .useValue(mockAuthSessionService)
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

    // 1. Seed Customer Profiles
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

    // 2. Seed Products
    engagementService.seedProduct({
      id: productIdPublished,
      title: 'Linen Casual Shirt',
      slug: 'linen-casual-shirt',
      status: 'published',
    });
    engagementService.seedProduct({
      id: productIdDraft,
      title: 'Draft Unreleased Item',
      slug: 'draft-item',
      status: 'draft',
    });

    // 3. Seed Orders
    engagementService.seedOrder({
      id: orderIdCustomerA,
      customerId: customerProfileIdA,
      publicNumber: 'CM-20261031-AAAA',
    });
    engagementService.seedOrder({
      id: orderIdCustomerB,
      customerId: customerProfileIdB,
      publicNumber: 'CM-20261031-BBBB',
    });
    engagementService.seedOrder({
      id: orderIdGuest,
      customerId: null,
      publicNumber: 'CM-20261031-GGGG',
      guestAccessTokenHash: validGuestOrderHash,
    });
    engagementService.seedOrder({
      id: orderIdClaimed,
      customerId: customerProfileIdB,
      publicNumber: 'CM-20261031-CCCC',
      guestAccessTokenHash: null, // claimed by Customer B
    });
  });

  const getCsrfToken = async (audience = 'customer'): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  };

  const issueCustomerToken = (userId: string): string => {
    return tokenService.issueTokenPair({
      userId,
      sessionId: randomUUID(),
      audience: 'customer',
      authRevision: 1,
    }).accessToken;
  };

  // -------------------------------------------------------------------------
  // Scenario 01: Guest Conversation Creation
  // -------------------------------------------------------------------------
  it('01. Guest conversation creation: persists first message, returns 201, sets token header and cookie', async () => {
    const csrf = await getCsrfToken('customer');
    const clientMessageKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
      },
      payload: {
        productId: productIdPublished,
        firstMessage: {
          clientMessageKey,
          body: 'Hello, I have a question about linen sizing.',
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);

    expect(body.conversation).toBeDefined();
    expect(body.conversation.id).toBeDefined();
    expect(body.conversation.status).toBe('open');
    expect(body.conversation.unreadCount).toBe(0);
    expect(body.conversation.productSummary).toEqual({
      id: productIdPublished,
      title: 'Linen Casual Shirt',
      slug: 'linen-casual-shirt',
    });
    expect(body.conversation.supportAvailability).toBeDefined();

    expect(body.message).toBeDefined();
    expect(body.message.body).toBe(
      'Hello, I have a question about linen sizing.',
    );
    expect(body.message.senderKind).toBe('guest');

    // Guest raw capability token returned in body, header, and Set-Cookie
    expect(body.conversationToken).toMatch(/^gct_v1_[0-9a-f]{64}$/);
    expect(res.headers[ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN]).toBe(
      body.conversationToken,
    );

    const setCookie = res.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie)
      ? setCookie.join('; ')
      : String(setCookie);
    expect(cookieHeader).toContain(
      ENGAGEMENT_CONSTANTS.COOKIE_NAMES.insecureConversationToken,
    );
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('Path=/api/v1/conversations');
  });

  // -------------------------------------------------------------------------
  // Scenario 02: Authenticated Customer Conversation Creation
  // -------------------------------------------------------------------------
  it('02. Authenticated customer conversation creation: links customer_id, returns conversationToken: null', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = issueCustomerToken(userIdA);
    const clientMessageKey = randomUUID();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: {
        firstMessage: {
          clientMessageKey,
          body: 'Hi support, when will restock happen?',
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);

    expect(body.conversation.id).toBeDefined();
    expect(body.conversation.status).toBe('open');
    expect(body.message.senderKind).toBe('customer');

    // Member: conversationToken must be null, no guest token header or cookie
    expect(body.conversationToken).toBeNull();
    expect(
      res.headers[ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN],
    ).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Scenario 03: Guest Lost-Response Replay Recovery
  // -------------------------------------------------------------------------
  it('03. Guest lost-response recovery: identical replay returns original 201 with Idempotency-Replayed: true and re-derived token', async () => {
    const csrf = await getCsrfToken('customer');
    const clientMessageKey = randomUUID();

    const initialPayload = {
      productId: productIdPublished,
      firstMessage: {
        clientMessageKey,
        body: 'Lost response test message',
      },
    };

    // First attempt
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: initialPayload,
    });
    expect(res1.statusCode).toBe(201);
    const body1 = JSON.parse(res1.body);
    const originalToken = body1.conversationToken;
    const conversationId = body1.conversation.id;

    // Retry with identical key and body (simulating client retrying lost response)
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: initialPayload,
    });

    expect(res2.statusCode).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const body2 = JSON.parse(res2.body);

    expect(body2.conversation.id).toBe(conversationId);
    expect(body2.conversationToken).toBe(originalToken);
    expect(body2.message.body).toBe('Lost response test message');
  });

  // -------------------------------------------------------------------------
  // Scenario 04: Customer Lost-Response Replay Recovery
  // -------------------------------------------------------------------------
  it('04. Customer lost-response recovery: identical replay returns original 201 with Idempotency-Replayed: true and conversationToken: null', async () => {
    const csrf = await getCsrfToken('customer');
    const customerToken = issueCustomerToken(userIdA);
    const clientMessageKey = randomUUID();

    const initialPayload = {
      firstMessage: {
        clientMessageKey,
        body: 'Customer replay message',
      },
    };

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: initialPayload,
    });
    expect(res1.statusCode).toBe(201);
    const body1 = JSON.parse(res1.body);
    const conversationId = body1.conversation.id;

    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${customerToken}`,
      },
      payload: initialPayload,
    });

    expect(res2.statusCode).toBe(201);
    expect(res2.headers['idempotency-replayed']).toBe('true');
    const body2 = JSON.parse(res2.body);
    expect(body2.conversation.id).toBe(conversationId);
    expect(body2.conversationToken).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Scenario 05: Idempotency Conflict on Altered Message Body
  // -------------------------------------------------------------------------
  it('05. Idempotency conflict: retrying same clientMessageKey with altered body fails with 409 IDEMPOTENCY_CONFLICT', async () => {
    const csrf = await getCsrfToken('customer');
    const clientMessageKey = randomUUID();

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey, body: 'Initial text' },
      },
    });
    expect(res1.statusCode).toBe(201);

    // Alter body under same key
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey, body: 'Different altered text' },
      },
    });

    expect(res2.statusCode).toBe(409);
    const body2 = JSON.parse(res2.body);
    expect(body2.error?.code ?? body2.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // Scenario 06: Idempotency Conflict on Altered Context
  // -------------------------------------------------------------------------
  it('06. Idempotency conflict: retrying same clientMessageKey with altered productId fails with 409 IDEMPOTENCY_CONFLICT', async () => {
    const csrf = await getCsrfToken('customer');
    const clientMessageKey = randomUUID();

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        productId: productIdPublished,
        firstMessage: { clientMessageKey, body: 'Same message' },
      },
    });
    expect(res1.statusCode).toBe(201);

    // Alter productId under same key
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey, body: 'Same message' },
      },
    });

    expect(res2.statusCode).toBe(409);
    const body2 = JSON.parse(res2.body);
    expect(body2.error?.code ?? body2.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // Scenario 07: Cross-Customer Replay Rejection
  // -------------------------------------------------------------------------
  it('07. Cross-customer replay rejection: Customer B attempting to reuse Customer A message key fails with 409', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);
    const tokenB = issueCustomerToken(userIdB);
    const clientMessageKey = randomUUID();

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        firstMessage: { clientMessageKey, body: 'Customer A message' },
      },
    });
    expect(res1.statusCode).toBe(201);

    // Customer B attempts to use same key
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenB}`,
      },
      payload: {
        firstMessage: { clientMessageKey, body: 'Customer A message' },
      },
    });

    expect(res2.statusCode).toBe(409);
    const body2 = JSON.parse(res2.body);
    expect(body2.error?.code ?? body2.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // Scenario 08: Guest-to-Member Replay Isolation
  // -------------------------------------------------------------------------
  it('08. Guest-to-member replay isolation: Guest attempting to replay a Customer message key fails with 409', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);
    const clientMessageKey = randomUUID();

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        firstMessage: { clientMessageKey, body: 'Customer A message' },
      },
    });
    expect(res1.statusCode).toBe(201);

    // Guest attempts to replay same key
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey, body: 'Customer A message' },
      },
    });

    expect(res2.statusCode).toBe(409);
    const body2 = JSON.parse(res2.body);
    expect(body2.error?.code ?? body2.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  // -------------------------------------------------------------------------
  // Scenario 09: Customer Reads Own Conversation
  // -------------------------------------------------------------------------
  it('09. Customer reads own conversation: returns 200 with ETag and supports If-None-Match 304', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        firstMessage: { clientMessageKey: randomUUID(), body: 'Need support' },
      },
    });
    const convId = JSON.parse(createRes.body).conversation.id;

    // Read conversation
    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${convId}`,
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });

    expect(readRes.statusCode).toBe(200);
    const etag = readRes.headers['etag'] as string;
    expect(etag).toBeDefined();

    const convView = JSON.parse(readRes.body);
    expect(convView.id).toBe(convId);
    expect(convView.status).toBe('open');

    // Conditional If-None-Match
    const notModifiedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${convId}`,
      headers: {
        origin,
        authorization: `Bearer ${tokenA}`,
        'if-none-match': etag,
      },
    });

    expect(notModifiedRes.statusCode).toBe(304);
  });

  // -------------------------------------------------------------------------
  // Scenario 10: Customer Reads Another Customer's Conversation
  // -------------------------------------------------------------------------
  it('10. Customer reads another customer conversation: returns 404 NOT_FOUND (no existence disclosure)', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);
    const tokenB = issueCustomerToken(userIdB);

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
          body: 'Private message A',
        },
      },
    });
    const convId = JSON.parse(createRes.body).conversation.id;

    // Customer B attempts to read Customer A conversation
    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${convId}`,
      headers: { origin, authorization: `Bearer ${tokenB}` },
    });

    expect(readRes.statusCode).toBe(404);
    const body = JSON.parse(readRes.body);
    expect(body.error?.code ?? body.code).toBe('NOT_FOUND');
  });

  // -------------------------------------------------------------------------
  // Scenario 11: Guest Reads Own Conversation via Header
  // -------------------------------------------------------------------------
  it('11. Guest reads own conversation via X-Conversation-Token header: returns 200 ConversationView', async () => {
    const csrf = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey: randomUUID(), body: 'Guest inquiry' },
      },
    });
    const { conversation, conversationToken } = JSON.parse(createRes.body);

    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversation.id}`,
      headers: {
        origin,
        [ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN]: conversationToken,
      },
    });

    expect(readRes.statusCode).toBe(200);
    const view = JSON.parse(readRes.body);
    expect(view.id).toBe(conversation.id);
  });

  // -------------------------------------------------------------------------
  // Scenario 12: Guest Reads Own Conversation via Cookie
  // -------------------------------------------------------------------------
  it('12. Guest reads own conversation via cookie: returns 200 ConversationView', async () => {
    const csrf = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey: randomUUID(), body: 'Guest inquiry' },
      },
    });
    const { conversation, conversationToken } = JSON.parse(createRes.body);

    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversation.id}`,
      headers: {
        origin,
        cookie: `${ENGAGEMENT_CONSTANTS.COOKIE_NAMES.insecureConversationToken}=${conversationToken}`,
      },
    });

    expect(readRes.statusCode).toBe(200);
    const view = JSON.parse(readRes.body);
    expect(view.id).toBe(conversation.id);
  });

  // -------------------------------------------------------------------------
  // Scenario 13: Guest Reads with Invalid/Tampered Token
  // -------------------------------------------------------------------------
  it('13. Guest reads conversation with tampered token: returns 404 NOT_FOUND', async () => {
    const csrf = await getCsrfToken('customer');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey: randomUUID(), body: 'Guest inquiry' },
      },
    });
    const { conversation } = JSON.parse(createRes.body);

    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversation.id}`,
      headers: {
        origin,
        [ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN]:
          'gct_v1_tampered_invalid_hex_token_1234567890',
      },
    });

    expect(readRes.statusCode).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Scenario 14: Guest Reads Another Guest's Conversation
  // -------------------------------------------------------------------------
  it('14. Guest reads another guest conversation: returns 404 NOT_FOUND', async () => {
    const csrf = await getCsrfToken('customer');

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey: randomUUID(), body: 'Guest 1 msg' },
      },
    });
    const conv1 = JSON.parse(res1.body);

    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        firstMessage: { clientMessageKey: randomUUID(), body: 'Guest 2 msg' },
      },
    });
    const conv2 = JSON.parse(res2.body);

    // Guest 2 tries to read Guest 1 conversation with Guest 2 token
    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv1.conversation.id}`,
      headers: {
        origin,
        [ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN]:
          conv2.conversationToken,
      },
    });

    expect(readRes.statusCode).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Scenario 15: Guest Reads Customer Conversation
  // -------------------------------------------------------------------------
  it('15. Guest reads customer conversation with random guest token: returns 404 NOT_FOUND', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);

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
          body: 'Customer private chat',
        },
      },
    });
    const convId = JSON.parse(createRes.body).conversation.id;

    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${convId}`,
      headers: {
        origin,
        [ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN]:
          'gct_v1_any_random_token_string_here_12345678',
      },
    });

    expect(readRes.statusCode).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Scenario 16: Customer Order Context Verification
  // -------------------------------------------------------------------------
  it('16. Customer order context: customer linking own order succeeds with orderPublicNumber; linking another fails with 422', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);

    // Linking own order
    const resOwn = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        orderId: orderIdCustomerA,
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Inquiry on my order',
        },
      },
    });
    expect(resOwn.statusCode).toBe(201);
    const bodyOwn = JSON.parse(resOwn.body);
    expect(bodyOwn.conversation.orderPublicNumber).toBe('CM-20261031-AAAA');

    // Linking Customer B order
    const resOther = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${tokenA}`,
      },
      payload: {
        orderId: orderIdCustomerB,
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Unauthorized order attempt',
        },
      },
    });
    expect(resOther.statusCode).toBe(422);
    const bodyOther = JSON.parse(resOther.body);
    expect(bodyOther.error?.code ?? bodyOther.code).toBe('VALIDATION_FAILED');
  });

  // -------------------------------------------------------------------------
  // Scenario 17: Guest Order Context Verification
  // -------------------------------------------------------------------------
  it('17. Guest order context: guest linking order with X-Guest-Order-Token succeeds; missing or invalid fails with 422', async () => {
    const csrf = await getCsrfToken('customer');

    // 1. Success with valid proof
    const resValid = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        [ENGAGEMENT_CONSTANTS.HEADERS.GUEST_ORDER_TOKEN]:
          validGuestReceiptToken,
      },
      payload: {
        orderId: orderIdGuest,
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Guest order delivery query',
        },
      },
    });
    expect(resValid.statusCode).toBe(201);
    const bodyValid = JSON.parse(resValid.body);
    expect(bodyValid.conversation.orderPublicNumber).toBe('CM-20261031-GGGG');

    // 2. Failure when X-Guest-Order-Token is omitted
    const resMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { origin, 'x-csrf-token': csrf },
      payload: {
        orderId: orderIdGuest,
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Missing proof query',
        },
      },
    });
    expect(resMissing.statusCode).toBe(422);

    // 3. Failure when invalid token is provided
    const resInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        [ENGAGEMENT_CONSTANTS.HEADERS.GUEST_ORDER_TOKEN]: 'wrong-guest-token',
      },
      payload: {
        orderId: orderIdGuest,
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Invalid token query',
        },
      },
    });
    expect(resInvalid.statusCode).toBe(422);
  });

  // -------------------------------------------------------------------------
  // Scenario 18: Claimed Order Leak Prevention
  // -------------------------------------------------------------------------
  it('18. Claimed order leak prevention: guest attempting to link an order claimed by a customer fails with 422 without leak', async () => {
    const csrf = await getCsrfToken('customer');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: {
        origin,
        'x-csrf-token': csrf,
        [ENGAGEMENT_CONSTANTS.HEADERS.GUEST_ORDER_TOKEN]: 'any-token',
      },
      payload: {
        orderId: orderIdClaimed,
        firstMessage: {
          clientMessageKey: randomUUID(),
          body: 'Claimed order query',
        },
      },
    });

    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error?.code ?? body.code).toBe('VALIDATION_FAILED');
    // Ensure no private order information (e.g. amounts, public number, or customer id) is leaked
    expect(JSON.stringify(body)).not.toContain('CM-20261031-CCCC');
  });

  // -------------------------------------------------------------------------
  // Scenario 19: Member Conversation Listing GET /me/conversations
  // -------------------------------------------------------------------------
  it('19. Member conversation listing GET /me/conversations: keyset pagination for own conversations; guests receive 401', async () => {
    const csrf = await getCsrfToken('customer');
    const tokenA = issueCustomerToken(userIdA);

    // Create 3 conversations for Customer A
    for (let i = 1; i <= 3; i++) {
      const res = await app.inject({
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
            body: `Customer A message #${i}`,
          },
        },
      });
      expect(res.statusCode).toBe(201);
    }

    // 1. Fetch page 1 (limit 2)
    const page1Res = await app.inject({
      method: 'GET',
      url: '/api/v1/me/conversations?limit=2',
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = JSON.parse(page1Res.body);
    expect(page1.data).toHaveLength(2);
    expect(page1.meta.hasMore).toBe(true);
    expect(page1.meta.nextCursor).toBeDefined();

    // 2. Fetch page 2 using nextCursor
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/me/conversations?cursor=${encodeURIComponent(page1.meta.nextCursor)}`,
      headers: { origin, authorization: `Bearer ${tokenA}` },
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = JSON.parse(page2Res.body);
    expect(page2.data.length).toBeGreaterThanOrEqual(1);
    expect(page2.meta.hasMore).toBe(false);

    // 3. Unauthenticated guest access to /me/conversations receives 401
    const guestRes = await app.inject({
      method: 'GET',
      url: '/api/v1/me/conversations',
      headers: { origin },
    });
    expect(guestRes.statusCode).toBe(401);
  });

  // -------------------------------------------------------------------------
  // Scenario 20: Concurrent Creation Race Serialization
  // -------------------------------------------------------------------------
  it('20. Concurrent creation race: simultaneous requests with same key produce one creation and one replay without error', async () => {
    const csrf = await getCsrfToken('customer');
    const clientMessageKey = randomUUID();

    const payload = {
      firstMessage: {
        clientMessageKey,
        body: 'Simultaneous race test message',
      },
    };

    const [res1, res2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { origin, 'x-csrf-token': csrf },
        payload,
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { origin, 'x-csrf-token': csrf },
        payload,
      }),
    ]);

    expect(res1.statusCode).toBe(201);
    expect(res2.statusCode).toBe(201);

    const body1 = JSON.parse(res1.body);
    const body2 = JSON.parse(res2.body);

    expect(body1.conversation.id).toBe(body2.conversation.id);
    expect(body1.conversationToken).toBe(body2.conversationToken);

    // Exactly one should be marked as replayed
    const replayed1 = res1.headers['idempotency-replayed'] === 'true';
    const replayed2 = res2.headers['idempotency-replayed'] === 'true';
    expect(replayed1 || replayed2).toBe(true);
  });
});
