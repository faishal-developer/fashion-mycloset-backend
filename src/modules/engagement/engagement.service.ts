import { Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { DatabaseService } from '../platform/database/database.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  getAuthTokenFromCookies,
  parseCookies,
} from '../platform/http/cookie.util.js';
import { TokenService } from '../identity/token/token.service.js';
import { AuthSessionService } from '../identity/session/auth-session.service.js';
import type { AccessJwtClaims } from '../identity/token/token.types.js';
import { PermissionEvaluatorService } from '../identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import { StorefrontService } from '../experience/storefront/storefront.service.js';
import { ConfigurationService } from '../experience/configuration/configuration.service.js';
import { EngagementCryptoService } from './engagement-crypto.service.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import type {
  AdminConversationListQuery,
  AdminConversationView,
  AdminProductRequestDetailView,
  AdminProductRequestListQuery,
  AdminProductRequestSummaryView,
  CallerEngagementContext,
  CannedReplyView,
  ConversationCreated,
  ConversationInput,
  ConversationListQuery,
  ConversationPatchInput,
  ConversationRow,
  ConversationView,
  CustomerCallerContext,
  GuestCallerContext,
  MessageInput,
  MessagePage,
  MessageQuery,
  MessageRow,
  MessageView,
  ProductRequestInput,
  ProductRequestPatchInput,
  ProductRequestRecord,
  ProductRequestView,
  ProductSummaryView,
  ReadMarkerInput,
  StaffCallerEngagementContext,
  SupportAvailabilityView,
} from './engagement.types.js';

export function deriveGuestConversationToken(
  conversationId: string,
  firstMessageKey: string,
  keyVersion = ENGAGEMENT_CONSTANTS.KEY_VERSION,
): string {
  let secret = process.env.GUEST_CONVERSATION_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security configuration error: GUEST_CONVERSATION_SECRET must be configured in production.',
      );
    }
    secret = ENGAGEMENT_CONSTANTS.DEFAULT_SECRET;
  }
  const payload = `cm:conversation:${keyVersion}:${conversationId}:${firstMessageKey}`;
  const hmac = createHmac('sha256', secret).update(payload).digest('hex');
  return `${ENGAGEMENT_CONSTANTS.TOKEN_PREFIX}${hmac}`;
}

export function hashGuestConversationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface ConversationDetailRecord {
  id: string;
  customer_id: string | null;
  guest_token_hash: string | null;
  product_id: string | null;
  order_id: string | null;
  assigned_staff_id: string | null;
  status: 'open' | 'waiting_customer' | 'waiting_staff' | 'closed';
  last_message_at: Date | null;
  updated_at: Date;
  created_at: Date;
  order_public_number: string | null;
  product_title: string | null;
  product_slug: string | null;
  unread_count?: number | string;
}

interface ExistingConversationMessageRow {
  id: string;
  conversation_id: string;
  sender_user_id: string | null;
  sender_kind: 'customer' | 'guest' | 'staff' | 'system';
  client_message_key: string;
  body: string;
  sent_at: Date;
  read_at: Date | null;
  customer_id: string | null;
  guest_token_hash: string | null;
  product_id: string | null;
  order_id: string | null;
  status: 'open' | 'waiting_customer' | 'waiting_staff' | 'closed';
  last_message_at: Date | null;
  order_public_number: string | null;
  product_title: string | null;
  product_slug: string | null;
}

@Injectable()
export class EngagementService {
  private readonly logger = new Logger(EngagementService.name);

  // In-memory data store for testing / offline execution without live PostgreSQL
  private readonly memoryConversations = new Map<string, ConversationDetailRecord>();
  private readonly memoryMessages = new Map<string, MessageRow>();
  private readonly memoryProducts = new Map<
    string,
    { id: string; title: string; slug?: string; status: string }
  >();
  private readonly memoryOrders = new Map<
    string,
    {
      id: string;
      customerId: string | null;
      publicNumber: string;
      guestAccessTokenHash: string | null;
    }
  >();
  private readonly memoryCustomerProfiles = new Map<
    string,
    {
      id: string;
      userId: string;
      displayName: string;
      email?: string;
      phone?: string;
    }
  >();
  private readonly memoryStaffProfiles = new Map<
    string,
    {
      staffId: string;
      userId: string;
      displayName: string;
      roleCode: string;
      staffStatus: string;
      userStatus: string;
      permissions: Set<string>;
    }
  >();
  private readonly memoryProductRequests = new Map<string, ProductRequestRecord>();
  private readonly memoryCategories = new Map<string, { id: string; name: string }>();
  private readonly memoryVariants = new Map<
    string,
    { id: string; productId: string; title: string; categoryId: string }
  >();
  private readonly memoryOutbox = new Map<string, any>();

  constructor(
    private readonly db: DatabaseService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly tokenService: TokenService,
    private readonly authSessionService: AuthSessionService,
    private readonly storefrontService: StorefrontService,
    private readonly configService: ConfigurationService,
    private readonly permissionEvaluator: PermissionEvaluatorService,
    private readonly cryptoService: EngagementCryptoService,
  ) { }

  /**
   * Resets the in-memory data store for test teardown.
   */
  clearMemoryStore(): void {
    this.memoryConversations.clear();
    this.memoryMessages.clear();
    this.memoryProducts.clear();
    this.memoryOrders.clear();
    this.memoryCustomerProfiles.clear();
    this.memoryStaffProfiles.clear();
    this.memoryProductRequests.clear();
    this.memoryCategories.clear();
    this.memoryVariants.clear();
    this.memoryOutbox.clear();
  }

  /**
   * Seeds staff profile in memory for testing.
   */
  seedStaffProfile(staff: {
    staffId: string;
    userId: string;
    displayName: string;
    roleCode?: string;
    staffStatus?: string;
    userStatus?: string;
    permissions?: string[];
  }): void {
    this.memoryStaffProfiles.set(staff.staffId, {
      staffId: staff.staffId,
      userId: staff.userId,
      displayName: staff.displayName,
      roleCode: staff.roleCode ?? 'store_manager',
      staffStatus: staff.staffStatus ?? 'active',
      userStatus: staff.userStatus ?? 'active',
      permissions: new Set(
        staff.permissions ?? [
          'engagement.view',
          'engagement.create',
          'engagement.edit',
        ],
      ),
    });
  }

  /**
   * Seeds category in memory for testing.
   */
  seedCategory(category: { id: string; name: string }): void {
    this.memoryCategories.set(category.id, { ...category });
  }

  /**
   * Seeds variant in memory for testing.
   */
  seedVariant(variant: {
    id: string;
    productId: string;
    title: string;
    categoryId: string;
  }): void {
    this.memoryVariants.set(variant.id, { ...variant });
  }

  /**
   * Seeds product in memory for testing.
   */
  seedProduct(product: {
    id: string;
    title: string;
    slug?: string;
    status?: string;
  }): void {
    this.memoryProducts.set(product.id, {
      id: product.id,
      title: product.title,
      slug: product.slug,
      status: product.status ?? 'published',
    });
  }

  /**
   * Seeds order in memory for testing.
   */
  seedOrder(order: {
    id: string;
    customerId?: string | null;
    publicNumber: string;
    guestAccessTokenHash?: string | null;
  }): void {
    this.memoryOrders.set(order.id, {
      id: order.id,
      customerId: order.customerId ?? null,
      publicNumber: order.publicNumber,
      guestAccessTokenHash: order.guestAccessTokenHash ?? null,
    });
  }

  /**
   * Seeds customer profile in memory for testing.
   */
  seedCustomerProfile(profile: {
    id: string;
    userId: string;
    displayName: string;
    email?: string;
    phone?: string;
  }): void {
    this.memoryCustomerProfiles.set(profile.userId, {
      id: profile.id,
      userId: profile.userId,
      displayName: profile.displayName,
      email: profile.email,
      phone: profile.phone,
    });
  }

  /**
   * Seeds a message in memory for testing.
   */
  seedMessage(message: MessageRow): void {
    this.memoryMessages.set(message.id, { ...message });
  }

  /**
   * Gets memory messages for a conversation.
   */
  getMemoryMessages(conversationId: string): MessageRow[] {
    const list: MessageRow[] = [];
    for (const msg of this.memoryMessages.values()) {
      if (msg.conversation_id === conversationId) {
        list.push({ ...msg });
      }
    }
    return list;
  }

  /**
   * Seeds conversation in memory for testing.
   */
  seedConversation(
    conv: ConversationDetailRecord,
    messages: MessageRow[] = [],
  ): void {
    this.memoryConversations.set(conv.id, { ...conv });
    for (const msg of messages) {
      this.memoryMessages.set(msg.id, { ...msg });
    }
  }

  /**
   * Resolves caller context (Customer or Guest) from FastifyRequest.
   */
  async resolveCallerContext(
    request: FastifyRequest,
  ): Promise<CallerEngagementContext> {
    const cookieHeader = request.headers.cookie;
    const cookies = parseCookies(cookieHeader);

    // 1. Try customer authentication via cookie or Authorization header
    let customerToken = getAuthTokenFromCookies(cookies, 'customer', 'access');
    if (!customerToken) {
      const authHeader = request.headers.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        customerToken = authHeader.substring(7).trim();
      }
    }

    if (customerToken) {
      try {
        const claims = this.tokenService.verifyToken<AccessJwtClaims>(
          customerToken,
          'customer',
          'access',
        );
        const authContext =
          await this.authSessionService.validateAccessSession(claims);

        if (authContext?.user?.id) {
          if (this.db.isConfigured()) {
            const cpRes = await this.db.query<{ id: string }>(
              `SELECT id FROM customer_profiles WHERE user_id = $1 LIMIT 1;`,
              [authContext.user.id],
            );
            if (cpRes.rows.length > 0 && cpRes.rows[0]) {
              return {
                type: 'customer',
                customerProfileId: cpRes.rows[0].id,
                userId: authContext.user.id,
                displayName: authContext.user.displayName,
                email: authContext.user.email ?? undefined,
                phone: authContext.user.phone ?? undefined,
              } satisfies CustomerCallerContext;
            }
          } else {
            // Memory resolution
            const seeded = this.memoryCustomerProfiles.get(authContext.user.id);
            const customerProfileId = seeded?.id ?? `cp-${authContext.user.id}`;
            return {
              type: 'customer',
              customerProfileId,
              userId: authContext.user.id,
              displayName: seeded?.displayName ?? authContext.user.displayName,
              email: seeded?.email ?? authContext.user.email ?? undefined,
              phone: seeded?.phone ?? authContext.user.phone ?? undefined,
            } satisfies CustomerCallerContext;
          }
        }
      } catch (err) {
        this.logger.debug(
          `Customer token validation failed: ${(err as Error).message}`,
        );
      }
    }

    // 2. Resolve guest context
    const convTokenHeader = request.headers[ENGAGEMENT_CONSTANTS.HEADERS.CONVERSATION_TOKEN];
    const headerToken = typeof convTokenHeader === 'string' ? convTokenHeader.trim() : undefined;
    const rawGuestToken =
      cookies[ENGAGEMENT_CONSTANTS.COOKIE_NAMES.secureConversationToken] ??
      cookies[ENGAGEMENT_CONSTANTS.COOKIE_NAMES.insecureConversationToken] ??
      headerToken;

    let guestTokenHash: string | undefined;
    if (rawGuestToken && rawGuestToken.length >= 16) {
      guestTokenHash = hashGuestConversationToken(rawGuestToken);
    }

    const orderTokenHeader = request.headers[ENGAGEMENT_CONSTANTS.HEADERS.GUEST_ORDER_TOKEN];
    const rawGuestOrderToken =
      typeof orderTokenHeader === 'string' ? orderTokenHeader.trim() : undefined;

    return {
      type: 'guest',
      rawGuestToken,
      guestTokenHash,
      guestOrderToken: rawGuestOrderToken,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    } satisfies GuestCallerContext;
  }

  /**
   * Computes the current support availability in Asia/Dhaka.
   */
  async computeSupportAvailability(): Promise<SupportAvailabilityView> {
    try {
      const pubVersion =
        await this.configService.getPublishedVersion('support_hours');
      const payload = (pubVersion?.payload ?? {}) as Record<string, any>;
      return (this.storefrontService as any).computeDhakaAvailability(
        payload.weeklySchedule ?? [],
        payload.holidays ?? [],
        payload.timezone ?? 'Asia/Dhaka',
      );
    } catch {
      return (this.storefrontService as any).computeDhakaAvailability(
        [],
        [],
        'Asia/Dhaka',
      );
    }
  }

  /**
   * Verifies product context: ensures product exists and is published.
   */
  async verifyProductContext(
    productId?: string,
  ): Promise<ProductSummaryView | null> {
    if (!productId) {
      return null;
    }

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        title: string | null;
        slug: string | null;
      }>(
        `SELECT p.id, pt.title, pt.slug
         FROM products p
         LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
         WHERE p.id = $1 AND p.status = 'published'
         LIMIT 1;`,
        [productId],
      );

      if (res.rows.length === 0 || !res.rows[0]) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Referenced product not found or not published',
        });
      }

      const row = res.rows[0];
      return {
        id: row.id,
        title: row.title ?? '',
        ...(row.slug ? { slug: row.slug } : {}),
      };
    } else {
      const memProd = this.memoryProducts.get(productId);
      if (!memProd || memProd.status !== 'published') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Referenced product not found or not published',
        });
      }
      return {
        id: memProd.id,
        title: memProd.title,
        ...(memProd.slug ? { slug: memProd.slug } : {}),
      };
    }
  }

  /**
   * Verifies private order context:
   * - If Customer: customer must own the order.
   * - If Guest: must provide X-Guest-Order-Token matching guest_access_token_hash.
   *   If claimed by an account or hash mismatch: reject without leaking order data.
   */
  async verifyOrderContext(
    orderId: string | undefined,
    caller: CallerEngagementContext,
  ): Promise<string | null> {
    if (!orderId) {
      return null;
    }

    let order: {
      id: string;
      customer_id: string | null;
      public_number: string;
      guest_access_token_hash: string | null;
    };

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        customer_id: string | null;
        public_number: string;
        guest_access_token_hash: string | null;
      }>(
        `SELECT id, customer_id, public_number, guest_access_token_hash
         FROM orders
         WHERE id = $1
         LIMIT 1;`,
        [orderId],
      );

      if (res.rows.length === 0 || !res.rows[0]) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Referenced order not found',
        });
      }
      order = res.rows[0];
    } else {
      const memOrder = this.memoryOrders.get(orderId);
      if (!memOrder) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Referenced order not found',
        });
      }
      order = {
        id: memOrder.id,
        customer_id: memOrder.customerId,
        public_number: memOrder.publicNumber,
        guest_access_token_hash: memOrder.guestAccessTokenHash,
      };
    }

    if (caller.type === 'customer') {
      if (order.customer_id !== caller.customerProfileId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Referenced order does not belong to authenticated customer',
        });
      }
    } else if (caller.type === 'guest') {
      // Guest caller
      if (!caller.guestOrderToken) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Order proof required: X-Guest-Order-Token must be provided for guest order context',
        });
      }

      const providedHash = createHash('sha256')
        .update(caller.guestOrderToken)
        .digest('hex');

      // If claimed or token doesn't match: reject without leaking details
      if (
        order.customer_id !== null ||
        !order.guest_access_token_hash ||
        order.guest_access_token_hash !== providedHash
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Invalid guest order token for referenced order',
        });
      }
    }

    return order.public_number;
  }

  /**
   * Creates a new conversation or reconciles an idempotent lost-response replay.
   * Conforms to API SPECIFICATION.md § 7.1.
   */
  async createConversation(
    input: ConversationInput,
    caller: CallerEngagementContext,
  ): Promise<{
    created: ConversationCreated;
    isReplay: boolean;
    conversationId: string;
    etag: string;
    rawGuestToken?: string;
  }> {
    const { clientMessageKey, body } = input.firstMessage;

    // 1. Check for existing message with clientMessageKey (idempotent replay detection)
    let existing: ExistingConversationMessageRow | null = null;

    if (this.db.isConfigured()) {
      const existingRes =
        await this.db.query<ExistingConversationMessageRow>(
          `SELECT
             m.id, m.conversation_id, m.sender_user_id, m.sender_kind, m.client_message_key,
             m.body, m.sent_at, m.read_at,
             c.customer_id, c.guest_token_hash, c.product_id, c.order_id, c.status, c.last_message_at,
             o.public_number AS order_public_number,
             pt.title AS product_title, pt.slug AS product_slug
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
           LEFT JOIN orders o ON o.id = c.order_id
           LEFT JOIN product_translations pt ON pt.product_id = c.product_id AND pt.locale = 'en'
           WHERE m.client_message_key = $1
           LIMIT 1;`,
          [clientMessageKey],
        );
      if (existingRes.rows.length > 0 && existingRes.rows[0]) {
        existing = existingRes.rows[0];
      }
    } else {
      // Memory check
      for (const msg of this.memoryMessages.values()) {
        if (msg.client_message_key === clientMessageKey) {
          const conv = this.memoryConversations.get(msg.conversation_id);
          if (conv) {
            existing = {
              id: msg.id,
              conversation_id: msg.conversation_id,
              sender_user_id: msg.sender_user_id,
              sender_kind: msg.sender_kind,
              client_message_key: msg.client_message_key,
              body: msg.body,
              sent_at:
                msg.sent_at instanceof Date
                  ? msg.sent_at
                  : new Date(msg.sent_at),
              read_at: msg.read_at ? new Date(msg.read_at) : null,
              customer_id: conv.customer_id,
              guest_token_hash: conv.guest_token_hash,
              product_id: conv.product_id,
              order_id: conv.order_id,
              status: conv.status,
              last_message_at: conv.last_message_at
                ? new Date(conv.last_message_at)
                : null,
              order_public_number: conv.order_public_number,
              product_title: conv.product_title,
              product_slug: conv.product_slug,
            };
            break;
          }
        }
      }
    }

    if (existing) {
      // Replay validation: verify caller actor identity
      if (existing.customer_id !== null) {
        // Created by a customer
        if (
          caller.type !== 'customer' ||
          caller.customerProfileId !== existing.customer_id
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message:
              'Idempotency conflict: message key already used by another actor',
          });
        }
      } else {
        // Created by a guest
        if (caller.type === 'customer') {
          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message:
              'Idempotency conflict: message key already used in guest context',
          });
        }
      }

      // Replay validation: verify exact payload equality
      const bodyMatches = existing.body === body;
      const productMatches =
        (existing.product_id ?? undefined) === (input.productId ?? undefined);
      const orderMatches =
        (existing.order_id ?? undefined) === (input.orderId ?? undefined);

      if (!bodyMatches || !productMatches || !orderMatches) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'Idempotency conflict: key already used with differing payload or context',
        });
      }

      // Payload and actor match: recover lost response!
      let tokenToReturn: string | null = null;
      let rawGuestToken: string | undefined;

      if (existing.guest_token_hash) {
        // Re-derive guest capability token
        const reDerived = deriveGuestConversationToken(
          existing.conversation_id,
          clientMessageKey,
        );
        const reDerivedHash = hashGuestConversationToken(reDerived);

        if (reDerivedHash === existing.guest_token_hash) {
          tokenToReturn = reDerived;
          rawGuestToken = reDerived;
        }
      }

      const supportAvailability = await this.computeSupportAvailability();

      const productSummary: ProductSummaryView | null = existing.product_id
        ? {
          id: existing.product_id,
          title: existing.product_title ?? '',
          ...(existing.product_slug ? { slug: existing.product_slug } : {}),
        }
        : null;

      const conversationView: ConversationView = {
        id: existing.conversation_id,
        status: existing.status,
        productSummary,
        orderPublicNumber: existing.order_public_number,
        lastMessageAt:
          existing.last_message_at instanceof Date
            ? existing.last_message_at.toISOString()
            : existing.last_message_at
              ? String(existing.last_message_at)
              : null,
        unreadCount: 0,
        supportAvailability,
      };

      const messageView: MessageView = {
        id: existing.id,
        conversationId: existing.conversation_id,
        senderKind: existing.sender_kind,
        body: existing.body,
        sentAt:
          existing.sent_at instanceof Date
            ? existing.sent_at.toISOString()
            : String(existing.sent_at),
        readAt: existing.read_at
          ? new Date(existing.read_at).toISOString()
          : null,
      };

      const etag = this.etagService.computeStateETag(
        'conversation',
        existing.conversation_id,
        {
          status: conversationView.status,
          lastMessageAt: conversationView.lastMessageAt,
          unreadCount: conversationView.unreadCount,
        },
      );

      return {
        created: {
          conversation: conversationView,
          message: messageView,
          conversationToken: tokenToReturn,
        },
        isReplay: true,
        conversationId: existing.conversation_id,
        etag,
        rawGuestToken,
      };
    }

    // 2. Not existing: verify product and order contexts before transaction
    const productSummary = await this.verifyProductContext(input.productId);
    const orderPublicNumber = await this.verifyOrderContext(
      input.orderId,
      caller,
    );

    // 3. Transactional conversation & message creation
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const now = new Date();

    let rawGuestToken: string | undefined;
    let guestTokenHash: string | null = null;
    let customerId: string | null = null;
    let senderUserId: string | null = null;
    let senderKind: 'customer' | 'guest';

    if (caller.type === 'customer') {
      customerId = caller.customerProfileId;
      senderUserId = caller.userId;
      senderKind = 'customer';
    } else {
      rawGuestToken = deriveGuestConversationToken(
        conversationId,
        clientMessageKey,
      );
      guestTokenHash = hashGuestConversationToken(rawGuestToken);
      senderKind = 'guest';
    }

    if (this.db.isConfigured()) {
      const client = await this.db.getClient();
      try {
        await client.query('BEGIN;');

        // Insert conversation
        await client.query(
          `INSERT INTO conversations (
             id, customer_id, guest_token_hash, product_id, order_id, assigned_staff_id,
             status, last_message_at, updated_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $7, $7);`,
          [
            conversationId,
            customerId,
            guestTokenHash,
            input.productId ?? null,
            input.orderId ?? null,
            ENGAGEMENT_CONSTANTS.STATUS.OPEN,
            now,
          ],
        );

        // Insert first message
        await client.query(
          `INSERT INTO messages (
             id, conversation_id, sender_user_id, sender_kind, client_message_key,
             body, sent_at, read_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $7);`,
          [
            messageId,
            conversationId,
            senderUserId,
            senderKind,
            clientMessageKey,
            body,
            now,
          ],
        );

        // Record compact outbox command receipt (no raw capability or whole body)
        const eventKey = `conv_create:${clientMessageKey}`;
        await client.query(
          `INSERT INTO outbox_events (
             id, event_key, topic, aggregate_type, aggregate_identity,
             payload_version, payload, status, attempt_count, available_at,
             fencing_token, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0, $8, 0, $8);`,
          [
            randomUUID(),
            eventKey,
            'conversation.created',
            'conversation',
            conversationId,
            1,
            JSON.stringify({
              conversationId,
              messageId,
              keyVersion: ENGAGEMENT_CONSTANTS.KEY_VERSION,
              _receipt: {
                operation: 'conversation.create',
                resourceId: conversationId,
                capabilityKeyVersion: ENGAGEMENT_CONSTANTS.KEY_VERSION,
                payloadVersion: 1,
              },
            }),
            now,
          ],
        );

        // Record audit event
        await client.query(
          `INSERT INTO audit_events (
             id, actor_user_id, actor_snapshot, action, resource_type, resource_identity,
             correlation_id, occurred_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8);`,
          [
            randomUUID(),
            senderUserId,
            JSON.stringify({
              actorType: caller.type,
              actorId: caller.type === 'customer' ? caller.userId : 'guest',
            }),
            'conversation.created',
            'conversation',
            conversationId,
            clientMessageKey,
            now,
          ],
        );

        await client.query('COMMIT;');
      } catch (err: unknown) {
        await client.query('ROLLBACK;');

        // Handle concurrent race on clientMessageKey (PostgreSQL 23505 unique violation)
        if (
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code: string }).code === '23505'
        ) {
          this.logger.warn(
            `Concurrent conversation creation race detected on key: ${clientMessageKey}. Re-evaluating replay.`,
          );
          return this.createConversation(input, caller);
        }
        throw err;
      } finally {
        client.release();
      }
    } else {
      // Memory persistence
      // Check for concurrent simulation
      const existingMsg = Array.from(this.memoryMessages.values()).find(
        (m) => m.client_message_key === clientMessageKey,
      );
      if (existingMsg) {
        return this.createConversation(input, caller);
      }

      const convRecord: ConversationDetailRecord = {
        id: conversationId,
        customer_id: customerId,
        guest_token_hash: guestTokenHash,
        product_id: input.productId ?? null,
        order_id: input.orderId ?? null,
        assigned_staff_id: null,
        status: ENGAGEMENT_CONSTANTS.STATUS.OPEN,
        last_message_at: now,
        updated_at: now,
        created_at: now,
        order_public_number: orderPublicNumber,
        product_title: productSummary?.title ?? null,
        product_slug: productSummary?.slug ?? null,
      };

      const msgRecord: MessageRow = {
        id: messageId,
        conversation_id: conversationId,
        sender_user_id: senderUserId,
        sender_kind: senderKind,
        client_message_key: clientMessageKey,
        body,
        sent_at: now,
        read_at: null,
        created_at: now,
      };

      this.memoryConversations.set(conversationId, convRecord);
      this.memoryMessages.set(messageId, msgRecord);
      this.memoryOutbox.set(`conv_create:${clientMessageKey}`, {
        conversationId,
        messageId,
      });
    }

    const supportAvailability = await this.computeSupportAvailability();

    const conversationView: ConversationView = {
      id: conversationId,
      status: ENGAGEMENT_CONSTANTS.STATUS.OPEN,
      productSummary,
      orderPublicNumber,
      lastMessageAt: now.toISOString(),
      unreadCount: 0,
      supportAvailability,
    };

    const messageView: MessageView = {
      id: messageId,
      conversationId,
      senderKind,
      body,
      sentAt: now.toISOString(),
      readAt: null,
    };

    const etag = this.etagService.computeStateETag(
      'conversation',
      conversationId,
      {
        status: conversationView.status,
        lastMessageAt: conversationView.lastMessageAt,
        unreadCount: conversationView.unreadCount,
      },
    );

    return {
      created: {
        conversation: conversationView,
        message: messageView,
        conversationToken: rawGuestToken ?? null,
      },
      isReplay: false,
      conversationId,
      etag,
      rawGuestToken,
    };
  }

  /**
   * Retrieves an owned conversation by ID:
   * - If Customer: customer_id must match authenticated profile.
   * - If Guest: guest_token_hash must match provided conversation proof.
   * - Mismatch or not found returns 404 NOT_FOUND (no 403, preventing existence disclosure).
   */
  async getConversation(
    conversationId: string,
    caller: CallerEngagementContext,
  ): Promise<{ view: ConversationView; etag: string }> {
    let conv: ConversationDetailRecord | null = null;
    let unreadCount = 0;

    if (this.db.isConfigured()) {
      const res = await this.db.query<ConversationDetailRecord>(
        `SELECT
           c.id, c.customer_id, c.guest_token_hash, c.product_id, c.order_id, c.assigned_staff_id,
           c.status, c.last_message_at, c.updated_at, c.created_at,
           o.public_number AS order_public_number,
           pt.title AS product_title, pt.slug AS product_slug
         FROM conversations c
         LEFT JOIN orders o ON o.id = c.order_id
         LEFT JOIN product_translations pt ON pt.product_id = c.product_id AND pt.locale = 'en'
         WHERE c.id = $1
         LIMIT 1;`,
        [conversationId],
      );

      if (res.rows.length === 0 || !res.rows[0]) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found',
        });
      }

      conv = res.rows[0];

      // Compute unread incoming messages from staff/system
      const unreadRes = await this.db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM messages
         WHERE conversation_id = $1
           AND sender_kind IN ('staff', 'system')
           AND read_at IS NULL;`,
        [conversationId],
      );
      unreadCount = Number(unreadRes.rows[0]?.count ?? 0);
    } else {
      const memConv = this.memoryConversations.get(conversationId);
      if (!memConv) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found',
        });
      }
      conv = memConv;

      for (const msg of this.memoryMessages.values()) {
        if (
          msg.conversation_id === conversationId &&
          (msg.sender_kind === 'staff' || msg.sender_kind === 'system') &&
          msg.read_at === null
        ) {
          unreadCount++;
        }
      }
    }

    // Authorization check
    if (caller.type === 'customer') {
      if (conv.customer_id !== caller.customerProfileId) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found',
        });
      }
    } else if (caller.type === 'guest') {
      // Guest caller: must present valid capability token matching guest_token_hash
      if (
        !caller.guestTokenHash ||
        conv.guest_token_hash === null ||
        conv.guest_token_hash !== caller.guestTokenHash
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found',
        });
      }
    }

    const supportAvailability = await this.computeSupportAvailability();

    const productSummary: ProductSummaryView | null = conv.product_id
      ? {
        id: conv.product_id,
        title: conv.product_title ?? '',
        ...(conv.product_slug ? { slug: conv.product_slug } : {}),
      }
      : null;

    const lastMessageAt =
      conv.last_message_at instanceof Date
        ? conv.last_message_at.toISOString()
        : conv.last_message_at
          ? String(conv.last_message_at)
          : null;

    const view: ConversationView = {
      id: conv.id,
      status: conv.status,
      productSummary,
      orderPublicNumber: conv.order_public_number,
      lastMessageAt,
      unreadCount,
      supportAvailability,
    };

    const etag = this.etagService.computeStateETag(
      'conversation',
      conv.id,
      {
        status: view.status,
        lastMessageAt: view.lastMessageAt,
        unreadCount: view.unreadCount,
      },
    );

    return { view, etag };
  }

  /**
   * Lists conversations for the authenticated customer using keyset cursor pagination.
   * Conforms to API SPECIFICATION.md § 7.1 (GET /me/conversations).
   */
  async listMemberConversations(
    caller: CallerEngagementContext,
    query: ConversationListQuery,
  ): Promise<Page<ConversationView>> {
    if (caller.type !== 'customer') {
      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Active customer authentication required to list conversations',
      });
    }

    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PAGE_LIMIT,
      max: ENGAGEMENT_CONSTANTS.LIMITS.MAX_PAGE_LIMIT,
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        scope: caller.customerProfileId,
      });
      if (decoded.lastValue !== undefined && decoded.lastId) {
        cursorDate = decoded.lastValue
          ? new Date(String(decoded.lastValue))
          : undefined;
        cursorId = decoded.lastId;
      }
    }

    const supportAvailability = await this.computeSupportAvailability();

    if (this.db.isConfigured()) {
      const queryParams: unknown[] = [caller.customerProfileId];
      let cursorClause = '';

      if (cursorDate && cursorId) {
        queryParams.push(cursorDate, cursorId);
        cursorClause = `
          AND (
            c.last_message_at < $2
            OR (c.last_message_at = $2 AND c.id < $3)
            OR (c.last_message_at IS NULL AND $2 IS NOT NULL)
            OR (c.last_message_at IS NULL AND $2 IS NULL AND c.id < $3)
          )`;
      }

      queryParams.push(limit + 1);
      const limitParamIndex = queryParams.length;

      const res = await this.db.query<ConversationDetailRecord>(
        `SELECT
           c.id, c.customer_id, c.guest_token_hash, c.product_id, c.order_id, c.assigned_staff_id,
           c.status, c.last_message_at, c.updated_at, c.created_at,
           o.public_number AS order_public_number,
           pt.title AS product_title, pt.slug AS product_slug,
           COALESCE(unread.cnt, 0)::int AS unread_count
         FROM conversations c
         LEFT JOIN orders o ON o.id = c.order_id
         LEFT JOIN product_translations pt ON pt.product_id = c.product_id AND pt.locale = 'en'
         LEFT JOIN (
           SELECT conversation_id, COUNT(*) AS cnt
           FROM messages
           WHERE sender_kind IN ('staff', 'system') AND read_at IS NULL
           GROUP BY conversation_id
         ) unread ON unread.conversation_id = c.id
         WHERE c.customer_id = $1
         ${cursorClause}
         ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC
         LIMIT $${limitParamIndex};`,
        queryParams,
      );

      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;

      const data: ConversationView[] = rows.map((r) => {
        const productSummary: ProductSummaryView | null = r.product_id
          ? {
            id: r.product_id,
            title: r.product_title ?? '',
            ...(r.product_slug ? { slug: r.product_slug } : {}),
          }
          : null;

        const lastMessageAt =
          r.last_message_at instanceof Date
            ? r.last_message_at.toISOString()
            : r.last_message_at
              ? String(r.last_message_at)
              : null;

        return {
          id: r.id,
          status: r.status,
          productSummary,
          orderPublicNumber: r.order_public_number,
          lastMessageAt,
          unreadCount: Number(r.unread_count ?? 0),
          supportAvailability,
        };
      });

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.last_message_at instanceof Date
            ? lastRow.last_message_at.toISOString()
            : lastRow.last_message_at
              ? String(lastRow.last_message_at)
              : '';

        nextCursor = this.cursorService.encodeCursor({
          sort: 'last_message_at_desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: caller.customerProfileId,
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    } else {
      // Memory listing
      const userConvs = Array.from(this.memoryConversations.values()).filter(
        (c) => c.customer_id === caller.customerProfileId,
      );

      // Sort by last_message_at DESC NULLS LAST, id DESC
      userConvs.sort((a, b) => {
        const timeA = a.last_message_at
          ? new Date(a.last_message_at).getTime()
          : 0;
        const timeB = b.last_message_at
          ? new Date(b.last_message_at).getTime()
          : 0;
        if (timeB !== timeA) return timeB - timeA;
        return b.id.localeCompare(a.id);
      });

      // Filter by cursor if present
      let filtered = userConvs;
      if (cursorDate && cursorId) {
        const cursorTime = cursorDate.getTime();
        filtered = userConvs.filter((c) => {
          const itemTime = c.last_message_at
            ? new Date(c.last_message_at).getTime()
            : 0;
          if (itemTime < cursorTime) return true;
          if (itemTime === cursorTime && c.id < cursorId!) return true;
          return false;
        });
      }

      const hasMore = filtered.length > limit;
      const rows = hasMore ? filtered.slice(0, limit) : filtered;

      const data: ConversationView[] = rows.map((r) => {
        let unreadCount = 0;
        for (const msg of this.memoryMessages.values()) {
          if (
            msg.conversation_id === r.id &&
            (msg.sender_kind === 'staff' || msg.sender_kind === 'system') &&
            msg.read_at === null
          ) {
            unreadCount++;
          }
        }

        const productSummary: ProductSummaryView | null = r.product_id
          ? {
            id: r.product_id,
            title: r.product_title ?? '',
            ...(r.product_slug ? { slug: r.product_slug } : {}),
          }
          : null;

        const lastMessageAt =
          r.last_message_at instanceof Date
            ? r.last_message_at.toISOString()
            : r.last_message_at
              ? String(r.last_message_at)
              : null;

        return {
          id: r.id,
          status: r.status,
          productSummary,
          orderPublicNumber: r.order_public_number,
          lastMessageAt,
          unreadCount,
          supportAvailability,
        };
      });

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.last_message_at instanceof Date
            ? lastRow.last_message_at.toISOString()
            : lastRow.last_message_at
              ? String(lastRow.last_message_at)
              : '';

        nextCursor = this.cursorService.encodeCursor({
          sort: 'last_message_at_desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: caller.customerProfileId,
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }
  }

  /**
   * Helper: fetches conversation record and enforces caller ownership.
   * Throws 404 NOT_FOUND on nonexistent or mismatched ownership (no existence disclosure).
   */
  async fetchConversationForCaller(
    conversationId: string,
    caller: CallerEngagementContext,
  ): Promise<ConversationDetailRecord> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<ConversationDetailRecord>(
        `SELECT id, customer_id, guest_token_hash, product_id, order_id,
                assigned_staff_id, status, last_message_at, updated_at, created_at
         FROM conversations
         WHERE id = $1`,
        [conversationId],
      );

      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found.',
        });
      }

      const conv = res.rows[0];

      if (caller.type === 'customer') {
        if (conv.customer_id !== caller.customerProfileId) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: 'Conversation not found.',
          });
        }
      } else if (caller.type === 'guest') {
        if (!caller.guestTokenHash || conv.guest_token_hash !== caller.guestTokenHash) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: 'Conversation not found.',
          });
        }
      }

      return conv;
    } else {
      const conv = this.memoryConversations.get(conversationId);
      if (!conv) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found.',
        });
      }

      if (caller.type === 'customer') {
        if (conv.customer_id !== caller.customerProfileId) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: 'Conversation not found.',
          });
        }
      } else if (caller.type === 'guest') {
        if (!caller.guestTokenHash || conv.guest_token_hash !== caller.guestTokenHash) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: 'Conversation not found.',
          });
        }
      }

      return conv;
    }
  }

  /**
   * Sends a message in an existing conversation:
   * - Validates caller ownership/permission
   * - Idempotent replay on identical clientMessageKey + body -> 201 with Idempotency-Replayed: true
   * - Idempotency conflict on different body or different caller -> 409 IDEMPOTENCY_CONFLICT
   * - Atomically persists message before acknowledgment
   * - Updates conversation status and last_message_at
   * - Emits message.created transactional outbox event
   */
  async sendMessage(
    conversationId: string,
    input: MessageInput,
    caller: CallerEngagementContext,
  ): Promise<{ message: MessageView; isReplay: boolean }> {
    const conversation = await this.fetchConversationForCaller(conversationId, caller);

    // 1. Check idempotency for existing clientMessageKey in this conversation
    if (this.db.isConfigured()) {
      const existingRes = await this.db.query<MessageRow>(
        `SELECT id, conversation_id, sender_user_id, sender_kind, client_message_key,
                body, sent_at, read_at, created_at
         FROM messages
         WHERE conversation_id = $1 AND client_message_key = $2`,
        [conversationId, input.clientMessageKey],
      );

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];

        // Conflict: changed body
        if (existing.body !== input.body) {
          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message: 'Message body conflict for clientMessageKey in this conversation.',
          });
        }

        // Conflict: different sender kind or user ID
        if (caller.type === 'customer') {
          if (existing.sender_kind !== 'customer' || existing.sender_user_id !== caller.userId) {
            throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
              message: 'Caller mismatch for existing clientMessageKey.',
            });
          }
        } else if (caller.type === 'guest') {
          if (existing.sender_kind !== 'guest') {
            throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
              message: 'Caller mismatch for existing clientMessageKey.',
            });
          }
        } else if (caller.type === 'staff') {
          if (existing.sender_kind !== 'staff' || existing.sender_user_id !== caller.userId) {
            throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
              message: 'Caller mismatch for existing clientMessageKey.',
            });
          }
        }

        return {
          message: this.mapMessageRowToView(existing),
          isReplay: true,
        };
      }
    } else {
      let existing: MessageRow | undefined;
      for (const m of this.memoryMessages.values()) {
        if (m.conversation_id === conversationId && m.client_message_key === input.clientMessageKey) {
          existing = m;
          break;
        }
      }

      if (existing) {
        if (existing.body !== input.body) {
          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message: 'Message body conflict for clientMessageKey in this conversation.',
          });
        }

        if (caller.type === 'customer') {
          if (existing.sender_kind !== 'customer' || existing.sender_user_id !== caller.userId) {
            throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
              message: 'Caller mismatch for existing clientMessageKey.',
            });
          }
        } else if (caller.type === 'guest') {
          if (existing.sender_kind !== 'guest') {
            throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
              message: 'Caller mismatch for existing clientMessageKey.',
            });
          }
        } else if (caller.type === 'staff') {
          if (existing.sender_kind !== 'staff' || existing.sender_user_id !== caller.userId) {
            throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
              message: 'Caller mismatch for existing clientMessageKey.',
            });
          }
        }

        return {
          message: this.mapMessageRowToView(existing),
          isReplay: true,
        };
      }
    }

    // 2. Prepare new message parameters
    const messageId = randomUUID();
    const sentAt = new Date();
    const senderKind = caller.type === 'customer' ? 'customer' : caller.type === 'guest' ? 'guest' : 'staff';
    const senderUserId = caller.type === 'guest' ? null : caller.userId;
    const newStatus = caller.type === 'staff' ? 'waiting_customer' : 'waiting_staff';
    const outboxEventKey = `msg_create:${conversationId}:${input.clientMessageKey}`;

    if (this.db.isConfigured()) {
      const client = await this.db.getClient();
      try {
        await client.query('BEGIN');

        await client.query(
          `INSERT INTO messages (
             id, conversation_id, sender_user_id, sender_kind, client_message_key,
             body, sent_at, read_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, now())`,
          [messageId, conversationId, senderUserId, senderKind, input.clientMessageKey, input.body, sentAt],
        );

        await client.query(
          `UPDATE conversations
           SET last_message_at = $1, status = $2, updated_at = now()
           WHERE id = $3`,
          [sentAt, newStatus, conversationId],
        );

        await client.query(
          `INSERT INTO outbox_events (
             id, event_key, topic, aggregate_type, aggregate_identity,
             payload_version, payload, status, attempt_count, available_at,
             fencing_token, created_at
           ) VALUES ($1, $2, 'message.created', 'conversation', $3, 1, $4, 'pending', 0, now(), 0, now())`,
          [
            randomUUID(),
            outboxEventKey,
            conversationId,
            JSON.stringify({
              messageId,
              conversationId,
              senderKind,
              clientMessageKey: input.clientMessageKey,
              sentAt: sentAt.toISOString(),
            }),
          ],
        );

        await client.query('COMMIT');
      } catch (err: any) {
        await client.query('ROLLBACK');
        if (err?.code === '23505') {
          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message: 'Concurrent message creation conflict on clientMessageKey.',
          });
        }
        throw err;
      } finally {
        client.release();
      }

      return {
        message: {
          id: messageId,
          conversationId,
          senderKind,
          body: input.body,
          sentAt: sentAt.toISOString(),
          readAt: null,
        },
        isReplay: false,
      };
    } else {
      const messageRow: MessageRow = {
        id: messageId,
        conversation_id: conversationId,
        sender_user_id: senderUserId,
        sender_kind: senderKind,
        client_message_key: input.clientMessageKey,
        body: input.body,
        sent_at: sentAt,
        read_at: null,
        created_at: sentAt,
      };

      this.memoryMessages.set(messageId, messageRow);

      conversation.last_message_at = sentAt;
      conversation.status = newStatus;
      conversation.updated_at = sentAt;
      this.memoryConversations.set(conversationId, conversation);

      this.memoryOutbox.set(outboxEventKey, {
        id: randomUUID(),
        aggregate_type: 'conversation',
        aggregate_id: conversationId,
        event_type: 'message.created',
        event_key: outboxEventKey,
        payload: {
          messageId,
          conversationId,
          senderKind,
          clientMessageKey: input.clientMessageKey,
          sentAt: sentAt.toISOString(),
        },
        created_at: sentAt,
      });

      return {
        message: this.mapMessageRowToView(messageRow),
        isReplay: false,
      };
    }
  }

  /**
   * Lists messages in a conversation with cursor pagination:
   * - Forward polling: 'after' cursor loads newer messages in ascending order
   * - Empty poll returns empty array with valid continuation cursor and 15s poll advice
   * - Backward history: 'before' cursor loads older messages in ascending order
   * - Initial query loads latest 'limit' messages in ascending order
   */
  async listMessages(
    conversationId: string,
    query: MessageQuery,
    caller: CallerEngagementContext,
  ): Promise<MessagePage> {
    await this.fetchConversationForCaller(conversationId, caller);

    const limit = Math.min(
      query.limit ?? ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_MESSAGE_PAGE_LIMIT,
      ENGAGEMENT_CONSTANTS.LIMITS.MAX_MESSAGE_PAGE_LIMIT,
    );

    const serverTime = new Date().toISOString();
    const recommendedPollSeconds = ENGAGEMENT_CONSTANTS.LIMITS.RECOMMENDED_POLL_SECONDS;

    if (this.db.isConfigured()) {
      if (query.after) {
        const decoded = this.cursorService.decodeAndValidateCursor(query.after, {
          sort: 'sent_at_asc',
          scope: conversationId,
        });

        const res = await this.db.query<MessageRow>(
          `SELECT id, conversation_id, sender_user_id, sender_kind, client_message_key,
                  body, sent_at, read_at, created_at
           FROM messages
           WHERE conversation_id = $1
             AND (sent_at > $2::timestamptz OR (sent_at = $2::timestamptz AND id > $3))
           ORDER BY sent_at ASC, id ASC
           LIMIT $4`,
          [conversationId, decoded.lastValue, decoded.lastId, limit + 1],
        );

        if (res.rows.length === 0) {
          return {
            data: [],
            meta: {
              nextCursor: query.after,
              prevCursor: null,
              hasMore: false,
              serverTime,
              recommendedPollSeconds,
            },
          };
        }

        const hasMore = res.rows.length > limit;
        const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
        const lastRow = rows[rows.length - 1];
        const lastDate = lastRow.sent_at instanceof Date ? lastRow.sent_at.toISOString() : String(lastRow.sent_at);

        const nextCursor = this.cursorService.encodeCursor({
          sort: 'sent_at_asc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: conversationId,
        });

        return {
          data: rows.map((r) => this.mapMessageRowToView(r)),
          meta: {
            nextCursor,
            prevCursor: null,
            hasMore,
            serverTime,
            recommendedPollSeconds,
          },
        };
      } else if (query.before) {
        const decoded = this.cursorService.decodeAndValidateCursor(query.before, {
          sort: 'sent_at_asc',
          scope: conversationId,
        });

        const res = await this.db.query<MessageRow>(
          `SELECT id, conversation_id, sender_user_id, sender_kind, client_message_key,
                  body, sent_at, read_at, created_at
           FROM messages
           WHERE conversation_id = $1
             AND (sent_at < $2::timestamptz OR (sent_at = $2::timestamptz AND id < $3))
           ORDER BY sent_at DESC, id DESC
           LIMIT $4`,
          [conversationId, decoded.lastValue, decoded.lastId, limit + 1],
        );

        const hasMore = res.rows.length > limit;
        const rows = (hasMore ? res.rows.slice(0, limit) : res.rows).reverse();

        let prevCursor: string | null = null;
        let nextCursor: string | null = null;

        if (rows.length > 0) {
          const firstRow = rows[0];
          const firstDate = firstRow.sent_at instanceof Date ? firstRow.sent_at.toISOString() : String(firstRow.sent_at);
          if (hasMore) {
            prevCursor = this.cursorService.encodeCursor({
              sort: 'sent_at_asc',
              lastValue: firstDate,
              lastId: firstRow.id,
              scope: conversationId,
            });
          }

          const lastRow = rows[rows.length - 1];
          const lastDate = lastRow.sent_at instanceof Date ? lastRow.sent_at.toISOString() : String(lastRow.sent_at);
          nextCursor = this.cursorService.encodeCursor({
            sort: 'sent_at_asc',
            lastValue: lastDate,
            lastId: lastRow.id,
            scope: conversationId,
          });
        }

        return {
          data: rows.map((r) => this.mapMessageRowToView(r)),
          meta: {
            nextCursor,
            prevCursor,
            hasMore,
            serverTime,
            recommendedPollSeconds,
          },
        };
      } else {
        // Initial load: get latest 'limit' messages, return in chronological order
        const res = await this.db.query<MessageRow>(
          `SELECT id, conversation_id, sender_user_id, sender_kind, client_message_key,
                  body, sent_at, read_at, created_at
           FROM messages
           WHERE conversation_id = $1
           ORDER BY sent_at DESC, id DESC
           LIMIT $2`,
          [conversationId, limit + 1],
        );

        const hasMore = res.rows.length > limit;
        const rows = (hasMore ? res.rows.slice(0, limit) : res.rows).reverse();

        let prevCursor: string | null = null;
        let nextCursor: string | null = null;

        if (rows.length > 0) {
          const firstRow = rows[0];
          const firstDate = firstRow.sent_at instanceof Date ? firstRow.sent_at.toISOString() : String(firstRow.sent_at);
          if (hasMore) {
            prevCursor = this.cursorService.encodeCursor({
              sort: 'sent_at_asc',
              lastValue: firstDate,
              lastId: firstRow.id,
              scope: conversationId,
            });
          }

          const lastRow = rows[rows.length - 1];
          const lastDate = lastRow.sent_at instanceof Date ? lastRow.sent_at.toISOString() : String(lastRow.sent_at);
          nextCursor = this.cursorService.encodeCursor({
            sort: 'sent_at_asc',
            lastValue: lastDate,
            lastId: lastRow.id,
            scope: conversationId,
          });
        }

        return {
          data: rows.map((r) => this.mapMessageRowToView(r)),
          meta: {
            nextCursor,
            prevCursor,
            hasMore,
            serverTime,
            recommendedPollSeconds,
          },
        };
      }
    } else {
      // In-memory mode
      const allMessages = Array.from(this.memoryMessages.values())
        .filter((m) => m.conversation_id === conversationId);

      if (query.after) {
        const decoded = this.cursorService.decodeAndValidateCursor(query.after, {
          sort: 'sent_at_asc',
          scope: conversationId,
        });

        const cursorTime = new Date(decoded.lastValue as string).getTime();
        const filtered = allMessages
          .filter((m) => {
            const mTime = m.sent_at instanceof Date ? m.sent_at.getTime() : new Date(m.sent_at).getTime();
            if (mTime > cursorTime) return true;
            if (mTime === cursorTime && m.id > decoded.lastId) return true;
            return false;
          })
          .sort((a, b) => {
            const timeA = a.sent_at instanceof Date ? a.sent_at.getTime() : new Date(a.sent_at).getTime();
            const timeB = b.sent_at instanceof Date ? b.sent_at.getTime() : new Date(b.sent_at).getTime();
            if (timeA !== timeB) return timeA - timeB;
            return a.id.localeCompare(b.id);
          });

        if (filtered.length === 0) {
          return {
            data: [],
            meta: {
              nextCursor: query.after,
              prevCursor: null,
              hasMore: false,
              serverTime,
              recommendedPollSeconds,
            },
          };
        }

        const hasMore = filtered.length > limit;
        const rows = hasMore ? filtered.slice(0, limit) : filtered;
        const lastRow = rows[rows.length - 1];
        const lastDate = lastRow.sent_at instanceof Date ? lastRow.sent_at.toISOString() : String(lastRow.sent_at);

        const nextCursor = this.cursorService.encodeCursor({
          sort: 'sent_at_asc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: conversationId,
        });

        return {
          data: rows.map((r) => this.mapMessageRowToView(r)),
          meta: {
            nextCursor,
            prevCursor: null,
            hasMore,
            serverTime,
            recommendedPollSeconds,
          },
        };
      } else if (query.before) {
        const decoded = this.cursorService.decodeAndValidateCursor(query.before, {
          sort: 'sent_at_asc',
          scope: conversationId,
        });

        const cursorTime = new Date(decoded.lastValue as string).getTime();
        const filtered = allMessages
          .filter((m) => {
            const mTime = m.sent_at instanceof Date ? m.sent_at.getTime() : new Date(m.sent_at).getTime();
            if (mTime < cursorTime) return true;
            if (mTime === cursorTime && m.id < decoded.lastId) return true;
            return false;
          })
          .sort((a, b) => {
            const timeA = a.sent_at instanceof Date ? a.sent_at.getTime() : new Date(a.sent_at).getTime();
            const timeB = b.sent_at instanceof Date ? b.sent_at.getTime() : new Date(b.sent_at).getTime();
            if (timeA !== timeB) return timeB - timeA;
            return b.id.localeCompare(a.id);
          });

        const hasMore = filtered.length > limit;
        const rows = (hasMore ? filtered.slice(0, limit) : filtered).reverse();

        let prevCursor: string | null = null;
        let nextCursor: string | null = null;

        if (rows.length > 0) {
          const firstRow = rows[0];
          const firstDate = firstRow.sent_at instanceof Date ? firstRow.sent_at.toISOString() : String(firstRow.sent_at);
          if (hasMore) {
            prevCursor = this.cursorService.encodeCursor({
              sort: 'sent_at_asc',
              lastValue: firstDate,
              lastId: firstRow.id,
              scope: conversationId,
            });
          }

          const lastRow = rows[rows.length - 1];
          const lastDate = lastRow.sent_at instanceof Date ? lastRow.sent_at.toISOString() : String(lastRow.sent_at);
          nextCursor = this.cursorService.encodeCursor({
            sort: 'sent_at_asc',
            lastValue: lastDate,
            lastId: lastRow.id,
            scope: conversationId,
          });
        }

        return {
          data: rows.map((r) => this.mapMessageRowToView(r)),
          meta: {
            nextCursor,
            prevCursor,
            hasMore,
            serverTime,
            recommendedPollSeconds,
          },
        };
      } else {
        // Initial load in memory: latest limit messages
        const sortedDesc = allMessages.sort((a, b) => {
          const timeA = a.sent_at instanceof Date ? a.sent_at.getTime() : new Date(a.sent_at).getTime();
          const timeB = b.sent_at instanceof Date ? b.sent_at.getTime() : new Date(b.sent_at).getTime();
          if (timeA !== timeB) return timeB - timeA;
          return b.id.localeCompare(a.id);
        });

        const hasMore = sortedDesc.length > limit;
        const rows = (hasMore ? sortedDesc.slice(0, limit) : sortedDesc).reverse();

        let prevCursor: string | null = null;
        let nextCursor: string | null = null;

        if (rows.length > 0) {
          const firstRow = rows[0];
          const firstDate = firstRow.sent_at instanceof Date ? firstRow.sent_at.toISOString() : String(firstRow.sent_at);
          if (hasMore) {
            prevCursor = this.cursorService.encodeCursor({
              sort: 'sent_at_asc',
              lastValue: firstDate,
              lastId: firstRow.id,
              scope: conversationId,
            });
          }

          const lastRow = rows[rows.length - 1];
          const lastDate = lastRow.sent_at instanceof Date ? lastRow.sent_at.toISOString() : String(lastRow.sent_at);
          nextCursor = this.cursorService.encodeCursor({
            sort: 'sent_at_asc',
            lastValue: lastDate,
            lastId: lastRow.id,
            scope: conversationId,
          });
        }

        return {
          data: rows.map((r) => this.mapMessageRowToView(r)),
          meta: {
            nextCursor,
            prevCursor,
            hasMore,
            serverTime,
            recommendedPollSeconds,
          },
        };
      }
    }
  }

  /**
   * Advances incoming message read markers up to throughMessageId:
   * - Validates throughMessageId belongs to conversationId (422 if not)
   * - Enforces directional isolation:
   *   * Customer/Guest callers only advance incoming 'staff' and 'system' messages
   *   * Staff callers only advance incoming 'customer' and 'guest' messages
   *   * Parties can NEVER mark their own outgoing messages as read
   */
  async advanceReadMarker(
    conversationId: string,
    input: ReadMarkerInput,
    caller: CallerEngagementContext,
  ): Promise<void> {
    await this.fetchConversationForCaller(conversationId, caller);

    // Directional incoming sender kinds
    const incomingSenderKinds =
      caller.type === 'staff' ? ['customer', 'guest'] : ['staff', 'system'];

    if (this.db.isConfigured()) {
      // 1. Verify target message exists in this conversation
      const targetRes = await this.db.query<{ id: string; conversation_id: string; sent_at: Date }>(
        `SELECT id, conversation_id, sent_at FROM messages WHERE id = $1`,
        [input.throughMessageId],
      );

      if (targetRes.rows.length === 0 || targetRes.rows[0].conversation_id !== conversationId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'throughMessageId message not found in this conversation.',
        });
      }

      const target = targetRes.rows[0];

      // 2. Update incoming unread messages up to target message
      await this.db.query(
        `UPDATE messages
         SET read_at = now()
         WHERE conversation_id = $1
           AND sender_kind = ANY($2)
           AND read_at IS NULL
           AND (sent_at < $3 OR (sent_at = $3 AND id <= $4))`,
        [conversationId, incomingSenderKinds, target.sent_at, target.id],
      );
    } else {
      const target = this.memoryMessages.get(input.throughMessageId);
      if (!target || target.conversation_id !== conversationId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'throughMessageId message not found in this conversation.',
        });
      }

      const targetTime = target.sent_at instanceof Date ? target.sent_at.getTime() : new Date(target.sent_at).getTime();
      const now = new Date();

      for (const msg of this.memoryMessages.values()) {
        if (
          msg.conversation_id === conversationId &&
          incomingSenderKinds.includes(msg.sender_kind) &&
          msg.read_at === null
        ) {
          const msgTime = msg.sent_at instanceof Date ? msg.sent_at.getTime() : new Date(msg.sent_at).getTime();
          if (msgTime < targetTime || (msgTime === targetTime && msg.id <= target.id)) {
            msg.read_at = now;
          }
        }
      }
    }
  }

  /**
   * Helper: converts MessageRow to MessageView.
   */
  private mapMessageRowToView(row: MessageRow): MessageView {
    const sentAt =
      row.sent_at instanceof Date
        ? row.sent_at.toISOString()
        : String(row.sent_at);
    const readAt = row.read_at
      ? row.read_at instanceof Date
        ? row.read_at.toISOString()
        : String(row.read_at)
      : null;

    return {
      id: row.id,
      conversationId: row.conversation_id,
      senderKind: row.sender_kind,
      body: row.body,
      sentAt,
      readAt,
    };
  }

  /**
   * Helper: converts raw DB row or memory record to AdminConversationView.
   */
  private mapRowToAdminConversationView(
    r: any,
    supportAvailability: SupportAvailabilityView,
  ): AdminConversationView {
    const isGuest = r.guest_token_hash !== null && (r.customer_id === null || r.customer_id === undefined);
    const productSummary: ProductSummaryView | null = r.product_id
      ? {
        id: r.product_id,
        title: r.product_title ?? '',
        ...(r.product_slug ? { slug: r.product_slug } : {}),
      }
      : null;

    const lastMessageAt =
      r.last_message_at instanceof Date
        ? r.last_message_at.toISOString()
        : r.last_message_at
          ? String(r.last_message_at)
          : null;

    const updatedAt =
      r.updated_at instanceof Date
        ? r.updated_at.toISOString()
        : r.updated_at
          ? String(r.updated_at)
          : new Date().toISOString();

    const createdAt =
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : r.created_at
          ? String(r.created_at)
          : new Date().toISOString();

    return {
      id: r.id,
      status: r.status,
      productSummary,
      orderPublicNumber: r.order_public_number ?? null,
      lastMessageAt,
      unreadCount: Number(r.unread_count ?? 0),
      supportAvailability,
      customerId: r.customer_id ?? null,
      customerDisplayName: isGuest
        ? 'Guest Customer'
        : (r.customer_display_name ?? null),
      customerEmail: isGuest ? null : (r.customer_email ?? null),
      customerPhone: isGuest ? null : (r.customer_phone ?? null),
      assignedStaffId: r.assigned_staff_id ?? null,
      assignedStaffDisplayName: r.assigned_staff_display_name ?? null,
      lastMessagePreview: r.last_message_preview
        ? String(r.last_message_preview).slice(0, 160)
        : null,
      isGuest,
      updatedAt,
      createdAt,
    };
  }

  /**
   * Computes a strong ETag for AdminConversationView.
   */
  computeAdminConversationETag(conv: AdminConversationView): string {
    const state = {
      id: conv.id,
      status: conv.status,
      assignedStaffId: conv.assignedStaffId,
      lastMessageAt: conv.lastMessageAt,
      updatedAt: conv.updatedAt,
      unreadCount: conv.unreadCount,
    };
    return this.etagService.computeStateETag('conversation', conv.id, state);
  }

  /**
   * Admin: fetches single conversation detail with ETag.
   */
  async getAdminConversation(
    conversationId: string,
  ): Promise<{ conversation: AdminConversationView; etag: string }> {
    const supportAvailability = await this.computeSupportAvailability();

    if (this.db.isConfigured()) {
      const res = await this.db.query<any>(
        `SELECT
           c.id, c.customer_id, c.guest_token_hash, c.product_id, c.order_id, c.assigned_staff_id,
           c.status, c.last_message_at, c.updated_at, c.created_at,
           o.public_number AS order_public_number,
           pt.title AS product_title, pt.slug AS product_slug,
           cp.display_name AS customer_display_name,
           u.email_normalized AS customer_email, u.phone_e164 AS customer_phone,
           sp.display_name AS assigned_staff_display_name,
           COALESCE(unread.cnt, 0)::int AS unread_count,
           SUBSTRING(last_msg.body FROM 1 FOR 160) AS last_message_preview
         FROM conversations c
         LEFT JOIN orders o ON o.id = c.order_id
         LEFT JOIN product_translations pt ON pt.product_id = c.product_id AND pt.locale = 'en'
         LEFT JOIN customer_profiles cp ON cp.id = c.customer_id
         LEFT JOIN users u ON u.id = cp.user_id
         LEFT JOIN staff_profiles sp ON sp.id = c.assigned_staff_id
         LEFT JOIN (
           SELECT conversation_id, COUNT(*) AS cnt
           FROM messages
           WHERE sender_kind IN ('customer', 'guest') AND read_at IS NULL
           GROUP BY conversation_id
         ) unread ON unread.conversation_id = c.id
         LEFT JOIN LATERAL (
           SELECT body FROM messages
           WHERE conversation_id = c.id
           ORDER BY sent_at DESC, id DESC
           LIMIT 1
         ) last_msg ON true
         WHERE c.id = $1
         LIMIT 1;`,
        [conversationId],
      );

      if (res.rows.length === 0 || !res.rows[0]) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found',
        });
      }

      const view = this.mapRowToAdminConversationView(res.rows[0], supportAvailability);
      const etag = this.computeAdminConversationETag(view);
      return { conversation: view, etag };
    } else {
      const conv = this.memoryConversations.get(conversationId);
      if (!conv) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Conversation not found',
        });
      }

      const unreadCount = Array.from(this.memoryMessages.values()).filter(
        (m) =>
          m.conversation_id === conversationId &&
          (m.sender_kind === 'customer' || m.sender_kind === 'guest') &&
          m.read_at === null,
      ).length;

      const msgs = Array.from(this.memoryMessages.values())
        .filter((m) => m.conversation_id === conversationId)
        .sort((a, b) => {
          const tA = new Date(a.sent_at).getTime();
          const tB = new Date(b.sent_at).getTime();
          if (tB !== tA) return tB - tA;
          return b.id.localeCompare(a.id);
        });

      const lastMessagePreview = msgs[0] ? msgs[0].body.slice(0, 160) : null;
      const assignedStaff = conv.assigned_staff_id
        ? this.memoryStaffProfiles.get(conv.assigned_staff_id)
        : null;

      let customerProfile: any = null;
      if (conv.customer_id) {
        for (const cp of this.memoryCustomerProfiles.values()) {
          if (cp.id === conv.customer_id) {
            customerProfile = cp;
            break;
          }
        }
      }

      const row = {
        ...conv,
        customer_display_name: customerProfile?.displayName ?? null,
        customer_email: customerProfile?.email ?? null,
        customer_phone: customerProfile?.phone ?? null,
        assigned_staff_display_name: assignedStaff?.displayName ?? null,
        unread_count: unreadCount,
        last_message_preview: lastMessagePreview,
      };

      const view = this.mapRowToAdminConversationView(row, supportAvailability);
      const etag = this.computeAdminConversationETag(view);
      return { conversation: view, etag };
    }
  }

  /**
   * Admin: patches conversation status or assigned staff.
   */
  async patchConversation(
    conversationId: string,
    input: ConversationPatchInput,
    ifMatchHeader: string | undefined,
    caller: StaffCallerEngagementContext,
  ): Promise<{ conversation: AdminConversationView; etag: string }> {
    // 1. Fetch current conversation and verify existence
    const current = await this.getAdminConversation(conversationId);

    // 2. Validate If-Match
    this.etagService.validateIfMatch(ifMatchHeader, current.etag);

    // 3. Validate assignedStaffId if provided
    let newStaffId: string | null | undefined = undefined;
    if (input.assignedStaffId !== undefined) {
      if (input.assignedStaffId === null) {
        newStaffId = null;
      } else {
        try {
          let authority: EffectiveStaffAuthority | undefined;
          if (this.db.isConfigured()) {
            authority = await this.permissionEvaluator.evaluateAuthority(input.assignedStaffId);
          } else {
            const memStaff = this.memoryStaffProfiles.get(input.assignedStaffId);
            if (memStaff) {
              if (memStaff.staffStatus !== 'active' || memStaff.userStatus !== 'active') {
                throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                  message: 'Assigned staff or user account is disabled',
                });
              }
              if (
                !memStaff.permissions.has('engagement.view') &&
                !memStaff.permissions.has('engagement.create') &&
                !memStaff.permissions.has('engagement.edit')
              ) {
                throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                  message: 'Assigned staff does not have engagement permissions',
                });
              }
            } else {
              authority = await this.permissionEvaluator.evaluateAuthority(input.assignedStaffId);
            }
          }

          if (authority) {
            if (authority.staffStatus !== 'active' || authority.userStatus !== 'active') {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: 'Assigned staff or user account is disabled',
              });
            }
            if (
              !authority.hasPermission('engagement.view') &&
              !authority.hasPermission('engagement.create') &&
              !authority.hasPermission('engagement.edit')
            ) {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: 'Assigned staff does not have engagement permissions',
              });
            }
          }
        } catch (err) {
          if (err instanceof DomainException && err.code === DOMAIN_ERROR_CODES.VALIDATION_FAILED) {
            throw err;
          }
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Cannot assign staff: ${(err as Error).message || 'Staff not found or disabled'}`,
          });
        }
        newStaffId = input.assignedStaffId;
      }
    }

    const newStatus = input.status !== undefined ? input.status : current.conversation.status;
    const resolvedStaffId = newStaffId !== undefined ? newStaffId : current.conversation.assignedStaffId;
    const now = new Date();

    if (this.db.isConfigured()) {
      await this.db.query(
        `UPDATE conversations
         SET
           status = $2,
           assigned_staff_id = $3,
           updated_at = $4
         WHERE id = $1;`,
        [conversationId, newStatus, resolvedStaffId, now],
      );

      const outboxEventKey = `conv_update:${conversationId}:${now.getTime()}`;
      await this.db.query(
        `INSERT INTO outbox_events (
           id, event_key, topic, aggregate_type, aggregate_identity,
           payload_version, payload, status, attempt_count, available_at,
           fencing_token, created_at
         ) VALUES ($1, $2, 'conversation.updated', 'conversation', $3, 1, $4, 'pending', 0, $5, 0, $5)
         ON CONFLICT (event_key) DO NOTHING;`,
        [
          randomUUID(),
          outboxEventKey,
          conversationId,
          JSON.stringify({
            conversationId,
            previousStatus: current.conversation.status,
            newStatus,
            previousAssignedStaffId: current.conversation.assignedStaffId,
            newAssignedStaffId: resolvedStaffId,
            updatedByStaffId: caller.staffId,
            updatedAt: now.toISOString(),
          }),
          now,
        ],
      );
    } else {
      const conv = this.memoryConversations.get(conversationId)!;
      conv.status = newStatus;
      conv.assigned_staff_id = resolvedStaffId;
      conv.updated_at = now;
      this.memoryConversations.set(conversationId, conv);

      const outboxEventKey = `conv_update:${conversationId}:${now.getTime()}`;
      this.memoryOutbox.set(outboxEventKey, {
        id: randomUUID(),
        aggregate_type: 'conversation',
        aggregate_id: conversationId,
        event_type: 'conversation.updated',
        event_key: outboxEventKey,
        payload: {
          conversationId,
          previousStatus: current.conversation.status,
          newStatus,
          previousAssignedStaffId: current.conversation.assignedStaffId,
          newAssignedStaffId: resolvedStaffId,
          updatedByStaffId: caller.staffId,
          updatedAt: now.toISOString(),
        },
        created_at: now,
      });
    }

    return await this.getAdminConversation(conversationId);
  }

  /**
   * Admin: lists conversations in the shared owner inbox with composite counts and keyset cursor pagination.
   */
  async listAdminConversations(
    query: AdminConversationListQuery,
    caller: StaffCallerEngagementContext,
  ): Promise<Page<AdminConversationView>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: ENGAGEMENT_CONSTANTS.LIMITS.ADMIN_INBOX_DEFAULT_PAGE_LIMIT,
      max: ENGAGEMENT_CONSTANTS.LIMITS.ADMIN_INBOX_MAX_PAGE_LIMIT,
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'last_message_at:desc,id:desc',
        scope: {
          actorType: 'staff',
          actorId: caller.staffId,
        },
        filters: {
          status: query.status ?? null,
          unreadOnly: query.unreadOnly ?? null,
          assignedStaffId: query.assignedStaffId ?? null,
        },
      });
      if (decoded.lastValue) {
        cursorDate = new Date(String(decoded.lastValue));
      }
      cursorId = decoded.lastId;
    }

    const supportAvailability = await this.computeSupportAvailability();

    if (this.db.isConfigured()) {
      const queryParams: unknown[] = [];
      const whereClauses: string[] = ['1=1'];

      if (query.status) {
        queryParams.push(query.status);
        whereClauses.push(`c.status = $${queryParams.length}`);
      }

      if (query.unreadOnly) {
        whereClauses.push(`COALESCE(unread.cnt, 0) > 0`);
      }

      if (query.assignedStaffId === ENGAGEMENT_CONSTANTS.FILTERS.ASSIGNED_STAFF_UNASSIGNED) {
        whereClauses.push(`c.assigned_staff_id IS NULL`);
      } else if (query.assignedStaffId) {
        queryParams.push(query.assignedStaffId);
        whereClauses.push(`c.assigned_staff_id = $${queryParams.length}`);
      }

      if (cursorDate && cursorId) {
        queryParams.push(cursorDate, cursorId);
        const pDate = queryParams.length - 1;
        const pId = queryParams.length;
        whereClauses.push(`(
          c.last_message_at < $${pDate}
          OR (c.last_message_at = $${pDate} AND c.id < $${pId})
          OR (c.last_message_at IS NULL AND $${pDate} IS NOT NULL)
          OR (c.last_message_at IS NULL AND $${pDate} IS NULL AND c.id < $${pId})
        )`);
      }

      queryParams.push(limit + 1);
      const limitParamIndex = queryParams.length;

      const res = await this.db.query<any>(
        `SELECT
           c.id, c.customer_id, c.guest_token_hash, c.product_id, c.order_id, c.assigned_staff_id,
           c.status, c.last_message_at, c.updated_at, c.created_at,
           o.public_number AS order_public_number,
           pt.title AS product_title, pt.slug AS product_slug,
           cp.display_name AS customer_display_name,
           u.email_normalized AS customer_email, u.phone_e164 AS customer_phone,
           sp.display_name AS assigned_staff_display_name,
           COALESCE(unread.cnt, 0)::int AS unread_count,
           SUBSTRING(last_msg.body FROM 1 FOR 160) AS last_message_preview
         FROM conversations c
         LEFT JOIN orders o ON o.id = c.order_id
         LEFT JOIN product_translations pt ON pt.product_id = c.product_id AND pt.locale = 'en'
         LEFT JOIN customer_profiles cp ON cp.id = c.customer_id
         LEFT JOIN users u ON u.id = cp.user_id
         LEFT JOIN staff_profiles sp ON sp.id = c.assigned_staff_id
         LEFT JOIN (
           SELECT conversation_id, COUNT(*) AS cnt
           FROM messages
           WHERE sender_kind IN ('customer', 'guest') AND read_at IS NULL
           GROUP BY conversation_id
         ) unread ON unread.conversation_id = c.id
         LEFT JOIN LATERAL (
           SELECT body FROM messages
           WHERE conversation_id = c.id
           ORDER BY sent_at DESC, id DESC
           LIMIT 1
         ) last_msg ON true
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC
         LIMIT $${limitParamIndex};`,
        queryParams,
      );

      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;

      const data: AdminConversationView[] = rows.map((r) =>
        this.mapRowToAdminConversationView(r, supportAvailability),
      );

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.last_message_at instanceof Date
            ? lastRow.last_message_at.toISOString()
            : lastRow.last_message_at
              ? String(lastRow.last_message_at)
              : '';

        nextCursor = this.cursorService.encodeCursor({
          sort: 'last_message_at:desc,id:desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: {
            actorType: 'staff',
            actorId: caller.staffId,
          },
          filters: {
            status: query.status ?? null,
            unreadOnly: query.unreadOnly ?? null,
            assignedStaffId: query.assignedStaffId ?? null,
          },
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    } else {
      // In-memory triage query
      let convs = Array.from(this.memoryConversations.values());

      if (query.status) {
        convs = convs.filter((c) => c.status === query.status);
      }

      if (query.unreadOnly) {
        convs = convs.filter((c) => {
          const unread = Array.from(this.memoryMessages.values()).filter(
            (m) =>
              m.conversation_id === c.id &&
              (m.sender_kind === 'customer' || m.sender_kind === 'guest') &&
              m.read_at === null,
          ).length;
          return unread > 0;
        });
      }

      if (query.assignedStaffId === ENGAGEMENT_CONSTANTS.FILTERS.ASSIGNED_STAFF_UNASSIGNED) {
        convs = convs.filter((c) => c.assigned_staff_id === null || c.assigned_staff_id === undefined);
      } else if (query.assignedStaffId) {
        convs = convs.filter((c) => c.assigned_staff_id === query.assignedStaffId);
      }

      // Sort by last_message_at DESC NULLS LAST, id DESC
      convs.sort((a, b) => {
        const timeA = a.last_message_at
          ? new Date(a.last_message_at).getTime()
          : 0;
        const timeB = b.last_message_at
          ? new Date(b.last_message_at).getTime()
          : 0;
        if (timeB !== timeA) return timeB - timeA;
        return b.id.localeCompare(a.id);
      });

      // Keyset cursor filter
      let filtered = convs;
      if (cursorDate && cursorId) {
        const cursorTime = cursorDate.getTime();
        filtered = convs.filter((c) => {
          const itemTime = c.last_message_at
            ? new Date(c.last_message_at).getTime()
            : 0;
          if (itemTime < cursorTime) return true;
          if (itemTime === cursorTime && c.id < cursorId!) return true;
          return false;
        });
      }

      const hasMore = filtered.length > limit;
      const rows = hasMore ? filtered.slice(0, limit) : filtered;

      const data: AdminConversationView[] = rows.map((conv) => {
        const unreadCount = Array.from(this.memoryMessages.values()).filter(
          (m) =>
            m.conversation_id === conv.id &&
            (m.sender_kind === 'customer' || m.sender_kind === 'guest') &&
            m.read_at === null,
        ).length;

        const msgs = Array.from(this.memoryMessages.values())
          .filter((m) => m.conversation_id === conv.id)
          .sort((a, b) => {
            const tA = new Date(a.sent_at).getTime();
            const tB = new Date(b.sent_at).getTime();
            if (tB !== tA) return tB - tA;
            return b.id.localeCompare(a.id);
          });

        const lastMessagePreview = msgs[0] ? msgs[0].body.slice(0, 160) : null;
        const assignedStaff = conv.assigned_staff_id
          ? this.memoryStaffProfiles.get(conv.assigned_staff_id)
          : null;

        let customerProfile: any = null;
        if (conv.customer_id) {
          for (const cp of this.memoryCustomerProfiles.values()) {
            if (cp.id === conv.customer_id) {
              customerProfile = cp;
              break;
            }
          }
        }

        const r = {
          ...conv,
          customer_display_name: customerProfile?.displayName ?? null,
          customer_email: customerProfile?.email ?? null,
          customer_phone: customerProfile?.phone ?? null,
          assigned_staff_display_name: assignedStaff?.displayName ?? null,
          unread_count: unreadCount,
          last_message_preview: lastMessagePreview,
        };

        return this.mapRowToAdminConversationView(r, supportAvailability);
      });

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.last_message_at instanceof Date
            ? lastRow.last_message_at.toISOString()
            : lastRow.last_message_at
              ? String(lastRow.last_message_at)
              : '';

        nextCursor = this.cursorService.encodeCursor({
          sort: 'last_message_at:desc,id:desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: {
            actorType: 'staff',
            actorId: caller.staffId,
          },
          filters: {
            status: query.status ?? null,
            unreadOnly: query.unreadOnly ?? null,
            assignedStaffId: query.assignedStaffId ?? null,
          },
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }
  }

  /**
   * Admin: returns published canned replies list.
   */
  async getCannedReplies(): Promise<CannedReplyView[]> {
    try {
      const pubVersion = await this.configService.getPublishedVersion('canned_replies');
      const payload = (pubVersion?.payload ?? {}) as Record<string, any>;
      const replies = Array.isArray(payload.replies) ? payload.replies : [];
      return replies.map((r: any) => ({
        id: String(r.id),
        title: String(r.title ?? ''),
        content: {
          en: String(r.content?.en ?? ''),
          ...(r.content?.bn ? { bn: String(r.content.bn) } : {}),
        },
        ...(r.category ? { category: String(r.category) } : {}),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Helper: Validates category and variant relations.
   */
  async validateCatalogRelations(
    categoryId?: string | null,
    variantId?: string | null,
  ): Promise<void> {
    if (this.db.isConfigured()) {
      if (categoryId) {
        const catRes = await this.db.query(
          `SELECT id FROM categories WHERE id = $1`,
          [categoryId],
        );
        if (catRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Category does not exist',
          });
        }
      }

      if (variantId) {
        const varRes = await this.db.query(
          `SELECT id, product_id FROM product_variants WHERE id = $1`,
          [variantId],
        );
        if (varRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Product variant does not exist',
          });
        }

        if (categoryId) {
          const matchRes = await this.db.query(
            `SELECT pv.id
             FROM product_variants pv
             JOIN products p ON p.id = pv.product_id
             WHERE pv.id = $1 AND p.category_id = $2`,
            [variantId, categoryId],
          );
          if (matchRes.rows.length === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: 'Variant does not belong to the specified category',
            });
          }
        }
      }
    } else {
      // In-memory validation
      if (categoryId && !this.memoryCategories.has(categoryId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Category does not exist',
        });
      }

      if (variantId) {
        const variant = this.memoryVariants.get(variantId);
        if (!variant) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Product variant does not exist',
          });
        }
        if (categoryId && variant.categoryId !== categoryId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Variant does not belong to the specified category',
          });
        }
      }
    }
  }

  /**
   * Creates a new product request from guest or authenticated customer.
   */
  async createProductRequest(
    input: ProductRequestInput,
    caller: CallerEngagementContext,
  ): Promise<{ id: string; status: 'new' }> {
    await this.validateCatalogRelations(
      input.categoryId ?? undefined,
      input.variantId ?? undefined,
    );

    const contactCiphertext = this.cryptoService.encryptContact(input.contact);
    const contactHash = this.cryptoService.computeContactHash(input.contact);

    const id = randomUUID();
    const customerId =
      caller.type === 'customer' ? caller.customerProfileId : null;
    const now = new Date();

    const minPriceMinor =
      input.minPriceMinor !== null && input.minPriceMinor !== undefined
        ? BigInt(input.minPriceMinor)
        : null;
    const maxPriceMinor =
      input.maxPriceMinor !== null && input.maxPriceMinor !== undefined
        ? BigInt(input.maxPriceMinor)
        : null;

    const preferredVariation = input.preferredVariation ?? {};
    const referenceUrl = input.referenceUrl?.trim() || null;
    const comments = input.comments?.trim() || null;

    if (this.db.isConfigured()) {
      await this.db.query(
        `INSERT INTO product_requests (
           id, customer_id, category_id, variant_id, assigned_staff_id,
           desired_name, preferred_variation, min_price_minor, max_price_minor,
           contact_ciphertext, contact_hash, reference_url, comments,
           status, updated_at, created_at
         ) VALUES (
           $1, $2, $3, $4, NULL,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           'new', $13, $14
         )`,
        [
          id,
          customerId,
          input.categoryId ?? null,
          input.variantId ?? null,
          input.desiredName.trim(),
          JSON.stringify(preferredVariation),
          minPriceMinor ? minPriceMinor.toString() : null,
          maxPriceMinor ? maxPriceMinor.toString() : null,
          contactCiphertext,
          contactHash,
          referenceUrl,
          comments,
          now,
          now,
        ],
      );
    } else {
      this.memoryProductRequests.set(id, {
        id,
        customer_id: customerId,
        category_id: input.categoryId ?? null,
        variant_id: input.variantId ?? null,
        assigned_staff_id: null,
        desired_name: input.desiredName.trim(),
        preferred_variation: preferredVariation,
        min_price_minor: minPriceMinor,
        max_price_minor: maxPriceMinor,
        contact_ciphertext: contactCiphertext,
        contact_hash: contactHash,
        reference_url: referenceUrl,
        comments,
        status: 'new',
        updated_at: now,
        created_at: now,
      });
    }

    return { id, status: 'new' };
  }

  /**
   * Lists product requests for the authenticated customer.
   * Strictly omits contact information.
   */
  async listMemberProductRequests(
    caller: CallerEngagementContext,
    query: ConversationListQuery,
  ): Promise<Page<ProductRequestView>> {
    if (caller.type !== 'customer') {
      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Active customer authentication required to list product requests',
      });
    }

    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PRODUCT_REQUEST_PAGE_LIMIT,
      max: ENGAGEMENT_CONSTANTS.LIMITS.MAX_PRODUCT_REQUEST_PAGE_LIMIT,
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        scope: caller.customerProfileId,
      });
      if (decoded.lastValue !== undefined && decoded.lastId) {
        cursorDate = decoded.lastValue
          ? new Date(String(decoded.lastValue))
          : undefined;
        cursorId = decoded.lastId;
      }
    }

    if (this.db.isConfigured()) {
      const queryParams: unknown[] = [caller.customerProfileId];
      let cursorClause = '';

      if (cursorDate && cursorId) {
        queryParams.push(cursorDate, cursorId);
        cursorClause = `
          AND (
            pr.created_at < $2
            OR (pr.created_at = $2 AND pr.id < $3)
          )`;
      }

      queryParams.push(limit + 1);
      const limitParamIndex = queryParams.length;

      const res = await this.db.query<any>(
        `SELECT
           pr.id, pr.desired_name, pr.category_id, pr.variant_id,
           pr.preferred_variation, pr.min_price_minor, pr.max_price_minor,
           pr.reference_url, pr.comments, pr.status, pr.created_at, pr.updated_at
         FROM product_requests pr
         WHERE pr.customer_id = $1
         ${cursorClause}
         ORDER BY pr.created_at DESC, pr.id DESC
         LIMIT $${limitParamIndex};`,
        queryParams,
      );

      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;

      const data: ProductRequestView[] = rows.map((r) => ({
        id: r.id,
        desiredName: r.desired_name,
        categoryId: r.category_id ?? null,
        variantId: r.variant_id ?? null,
        preferredVariation:
          typeof r.preferred_variation === 'string'
            ? JSON.parse(r.preferred_variation)
            : r.preferred_variation ?? {},
        minPriceMinor: r.min_price_minor !== null ? Number(r.min_price_minor) : null,
        maxPriceMinor: r.max_price_minor !== null ? Number(r.max_price_minor) : null,
        referenceUrl: r.reference_url ?? null,
        comments: r.comments ?? null,
        status: r.status,
        createdAt:
          r.created_at instanceof Date
            ? r.created_at.toISOString()
            : String(r.created_at),
        updatedAt:
          r.updated_at instanceof Date
            ? r.updated_at.toISOString()
            : String(r.updated_at),
      }));

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.created_at instanceof Date
            ? lastRow.created_at.toISOString()
            : String(lastRow.created_at);

        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at_desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: caller.customerProfileId,
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
        },
      } as any;
    } else {
      // In-memory listing
      const userRequests = Array.from(this.memoryProductRequests.values()).filter(
        (r) => r.customer_id === caller.customerProfileId,
      );

      userRequests.sort((a, b) => {
        const timeA = new Date(a.created_at).getTime();
        const timeB = new Date(b.created_at).getTime();
        if (timeB !== timeA) return timeB - timeA;
        return b.id.localeCompare(a.id);
      });

      let filtered = userRequests;
      if (cursorDate && cursorId) {
        const cursorTime = cursorDate.getTime();
        filtered = userRequests.filter((r) => {
          const itemTime = new Date(r.created_at).getTime();
          if (itemTime < cursorTime) return true;
          if (itemTime === cursorTime && r.id < cursorId!) return true;
          return false;
        });
      }

      const hasMore = filtered.length > limit;
      const rows = hasMore ? filtered.slice(0, limit) : filtered;

      const data: ProductRequestView[] = rows.map((r) => ({
        id: r.id,
        desiredName: r.desired_name,
        categoryId: r.category_id,
        variantId: r.variant_id,
        preferredVariation: r.preferred_variation,
        minPriceMinor: r.min_price_minor !== null ? Number(r.min_price_minor) : null,
        maxPriceMinor: r.max_price_minor !== null ? Number(r.max_price_minor) : null,
        referenceUrl: r.reference_url,
        comments: r.comments,
        status: r.status,
        createdAt:
          r.created_at instanceof Date
            ? r.created_at.toISOString()
            : String(r.created_at),
        updatedAt:
          r.updated_at instanceof Date
            ? r.updated_at.toISOString()
            : String(r.updated_at),
      }));

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.created_at instanceof Date
            ? lastRow.created_at.toISOString()
            : String(lastRow.created_at);

        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at_desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: caller.customerProfileId,
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
        },
      } as any;
    }
  }

  /**
   * Computes strong ETag for admin product request detail view.
   */
  computeAdminProductRequestETag(view: AdminProductRequestDetailView): string {
    const state: Record<string, unknown> = {
      status: view.status,
      assignedStaffId: view.assignedStaffId,
      categoryId: view.categoryId,
      variantId: view.variantId,
      updatedAt: view.updatedAt,
    };
    return this.etagService.computeStateETag('product_request', view.id, state);
  }

  /**
   * Admin: Get product request detail with decrypted contact information.
   */
  async getAdminProductRequest(
    requestId: string,
  ): Promise<{ view: AdminProductRequestDetailView; etag: string }> {
    let row: any = null;
    let contactCiphertext: Buffer | null = null;

    if (this.db.isConfigured()) {
      const res = await this.db.query<any>(
        `SELECT
           pr.id, pr.customer_id, pr.category_id, pr.variant_id, pr.assigned_staff_id,
           pr.desired_name, pr.preferred_variation, pr.min_price_minor, pr.max_price_minor,
           pr.contact_ciphertext, pr.reference_url, pr.comments, pr.status,
           pr.created_at, pr.updated_at,
           cp.display_name AS customer_display_name,
           c.name AS category_title,
           pt.title AS variant_title,
           sp.display_name AS assigned_staff_display_name
         FROM product_requests pr
         LEFT JOIN customer_profiles cp ON cp.id = pr.customer_id
         LEFT JOIN categories c ON c.id = pr.category_id
         LEFT JOIN product_variants pv ON pv.id = pr.variant_id
         LEFT JOIN product_translations pt ON pt.product_id = pv.product_id AND pt.locale = 'en'
         LEFT JOIN staff_profiles sp ON sp.id = pr.assigned_staff_id
         WHERE pr.id = $1`,
        [requestId],
      );

      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Product request not found',
        });
      }

      row = res.rows[0];
      contactCiphertext = row.contact_ciphertext;
    } else {
      const memReq = this.memoryProductRequests.get(requestId);
      if (!memReq) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Product request not found',
        });
      }

      let customerProfile: any = null;
      if (memReq.customer_id) {
        for (const cp of this.memoryCustomerProfiles.values()) {
          if (cp.id === memReq.customer_id) {
            customerProfile = cp;
            break;
          }
        }
      }

      const assignedStaff = memReq.assigned_staff_id
        ? this.memoryStaffProfiles.get(memReq.assigned_staff_id)
        : null;

      const category = memReq.category_id
        ? this.memoryCategories.get(memReq.category_id)
        : null;

      const variant = memReq.variant_id
        ? this.memoryVariants.get(memReq.variant_id)
        : null;

      row = {
        ...memReq,
        customer_display_name: customerProfile?.displayName ?? null,
        category_title: category?.name ?? null,
        variant_title: variant?.title ?? null,
        assigned_staff_display_name: assignedStaff?.displayName ?? null,
      };
      contactCiphertext = memReq.contact_ciphertext;
    }

    const decryptedContact = contactCiphertext
      ? this.cryptoService.decryptContact(
        Buffer.isBuffer(contactCiphertext)
          ? contactCiphertext
          : Buffer.from(contactCiphertext),
      )
      : { channel: 'email' as const, value: '' };

    const view: AdminProductRequestDetailView = {
      id: row.id,
      desiredName: row.desired_name,
      customerId: row.customer_id ?? null,
      customerDisplayName: row.customer_display_name ?? null,
      categoryId: row.category_id ?? null,
      categoryTitle: row.category_title ?? null,
      variantId: row.variant_id ?? null,
      variantTitle: row.variant_title ?? null,
      assignedStaffId: row.assigned_staff_id ?? null,
      assignedStaffDisplayName: row.assigned_staff_display_name ?? null,
      preferredVariation:
        typeof row.preferred_variation === 'string'
          ? JSON.parse(row.preferred_variation)
          : row.preferred_variation ?? {},
      minPriceMinor:
        row.min_price_minor !== null && row.min_price_minor !== undefined
          ? Number(row.min_price_minor)
          : null,
      maxPriceMinor:
        row.max_price_minor !== null && row.max_price_minor !== undefined
          ? Number(row.max_price_minor)
          : null,
      referenceUrl: row.reference_url ?? null,
      comments: row.comments ?? null,
      status: row.status,
      contact: decryptedContact,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    };

    const etag = this.computeAdminProductRequestETag(view);
    return { view, etag };
  }

  /**
   * Admin: List product requests stream for staff triage.
   * Strictly omits contact information.
   */
  async listAdminProductRequests(
    query: AdminProductRequestListQuery,
    caller: StaffCallerEngagementContext,
  ): Promise<Page<AdminProductRequestSummaryView>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PRODUCT_REQUEST_PAGE_LIMIT,
      max: ENGAGEMENT_CONSTANTS.LIMITS.MAX_PRODUCT_REQUEST_PAGE_LIMIT,
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        scope: {
          actorType: 'staff',
          actorId: caller.staffId,
        },
      });
      if (decoded.lastValue !== undefined && decoded.lastId) {
        cursorDate = decoded.lastValue
          ? new Date(String(decoded.lastValue))
          : undefined;
        cursorId = decoded.lastId;
      }
    }

    if (this.db.isConfigured()) {
      const queryParams: unknown[] = [];
      const whereClauses: string[] = [];

      if (query.status) {
        queryParams.push(query.status);
        whereClauses.push(`pr.status = $${queryParams.length}`);
      }

      if (query.categoryId) {
        queryParams.push(query.categoryId);
        whereClauses.push(`pr.category_id = $${queryParams.length}`);
      }

      if (query.variantId) {
        queryParams.push(query.variantId);
        whereClauses.push(`pr.variant_id = $${queryParams.length}`);
      }

      if (cursorDate && cursorId) {
        queryParams.push(cursorDate, cursorId);
        whereClauses.push(`(
          pr.created_at < $${queryParams.length - 1}
          OR (pr.created_at = $${queryParams.length - 1} AND pr.id < $${queryParams.length})
        )`);
      }

      queryParams.push(limit + 1);
      const limitParamIndex = queryParams.length;

      const whereSql =
        whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

      const res = await this.db.query<any>(
        `SELECT
           pr.id, pr.customer_id, pr.category_id, pr.variant_id, pr.assigned_staff_id,
           pr.desired_name, pr.preferred_variation, pr.min_price_minor, pr.max_price_minor,
           pr.reference_url, pr.comments, pr.status, pr.created_at, pr.updated_at,
           cp.display_name AS customer_display_name,
           c.name AS category_title,
           pt.title AS variant_title,
           sp.display_name AS assigned_staff_display_name
         FROM product_requests pr
         LEFT JOIN customer_profiles cp ON cp.id = pr.customer_id
         LEFT JOIN categories c ON c.id = pr.category_id
         LEFT JOIN product_variants pv ON pv.id = pr.variant_id
         LEFT JOIN product_translations pt ON pt.product_id = pv.product_id AND pt.locale = 'en'
         LEFT JOIN staff_profiles sp ON sp.id = pr.assigned_staff_id
         ${whereSql}
         ORDER BY pr.created_at DESC, pr.id DESC
         LIMIT $${limitParamIndex};`,
        queryParams,
      );

      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;

      const data: AdminProductRequestSummaryView[] = rows.map((r) => ({
        id: r.id,
        desiredName: r.desired_name,
        customerId: r.customer_id ?? null,
        customerDisplayName: r.customer_display_name ?? null,
        categoryId: r.category_id ?? null,
        categoryTitle: r.category_title ?? null,
        variantId: r.variant_id ?? null,
        variantTitle: r.variant_title ?? null,
        assignedStaffId: r.assigned_staff_id ?? null,
        assignedStaffDisplayName: r.assigned_staff_display_name ?? null,
        preferredVariation:
          typeof r.preferred_variation === 'string'
            ? JSON.parse(r.preferred_variation)
            : r.preferred_variation ?? {},
        minPriceMinor:
          r.min_price_minor !== null && r.min_price_minor !== undefined
            ? Number(r.min_price_minor)
            : null,
        maxPriceMinor:
          r.max_price_minor !== null && r.max_price_minor !== undefined
            ? Number(r.max_price_minor)
            : null,
        referenceUrl: r.reference_url ?? null,
        comments: r.comments ?? null,
        status: r.status,
        createdAt:
          r.created_at instanceof Date
            ? r.created_at.toISOString()
            : String(r.created_at),
        updatedAt:
          r.updated_at instanceof Date
            ? r.updated_at.toISOString()
            : String(r.updated_at),
      }));

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.created_at instanceof Date
            ? lastRow.created_at.toISOString()
            : String(lastRow.created_at);

        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: {
            actorType: 'staff',
            actorId: caller.staffId,
          },
          filters: {
            status: query.status ?? null,
            categoryId: query.categoryId ?? null,
            variantId: query.variantId ?? null,
          },
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
        },
      } as any;
    } else {
      let list = Array.from(this.memoryProductRequests.values());

      if (query.status) {
        list = list.filter((r) => r.status === query.status);
      }
      if (query.categoryId) {
        list = list.filter((r) => r.category_id === query.categoryId);
      }
      if (query.variantId) {
        list = list.filter((r) => r.variant_id === query.variantId);
      }

      list.sort((a, b) => {
        const timeA = new Date(a.created_at).getTime();
        const timeB = new Date(b.created_at).getTime();
        if (timeB !== timeA) return timeB - timeA;
        return b.id.localeCompare(a.id);
      });

      let filtered = list;
      if (cursorDate && cursorId) {
        const cursorTime = cursorDate.getTime();
        filtered = list.filter((r) => {
          const itemTime = new Date(r.created_at).getTime();
          if (itemTime < cursorTime) return true;
          if (itemTime === cursorTime && r.id < cursorId!) return true;
          return false;
        });
      }

      const hasMore = filtered.length > limit;
      const rows = hasMore ? filtered.slice(0, limit) : filtered;

      const data: AdminProductRequestSummaryView[] = rows.map((r) => {
        let customerProfile: any = null;
        if (r.customer_id) {
          for (const cp of this.memoryCustomerProfiles.values()) {
            if (cp.id === r.customer_id) {
              customerProfile = cp;
              break;
            }
          }
        }

        const assignedStaff = r.assigned_staff_id
          ? this.memoryStaffProfiles.get(r.assigned_staff_id)
          : null;

        const category = r.category_id
          ? this.memoryCategories.get(r.category_id)
          : null;

        const variant = r.variant_id
          ? this.memoryVariants.get(r.variant_id)
          : null;

        return {
          id: r.id,
          desiredName: r.desired_name,
          customerId: r.customer_id ?? null,
          customerDisplayName: customerProfile?.displayName ?? null,
          categoryId: r.category_id ?? null,
          categoryTitle: category?.name ?? null,
          variantId: r.variant_id ?? null,
          variantTitle: variant?.title ?? null,
          assignedStaffId: r.assigned_staff_id ?? null,
          assignedStaffDisplayName: assignedStaff?.displayName ?? null,
          preferredVariation: r.preferred_variation,
          minPriceMinor:
            r.min_price_minor !== null && r.min_price_minor !== undefined
              ? Number(r.min_price_minor)
              : null,
          maxPriceMinor:
            r.max_price_minor !== null && r.max_price_minor !== undefined
              ? Number(r.max_price_minor)
              : null,
          referenceUrl: r.reference_url ?? null,
          comments: r.comments ?? null,
          status: r.status,
          createdAt:
            r.created_at instanceof Date
              ? r.created_at.toISOString()
              : String(r.created_at),
          updatedAt:
            r.updated_at instanceof Date
              ? r.updated_at.toISOString()
              : String(r.updated_at),
        };
      });

      let nextCursor: string | null = null;
      if (hasMore && rows.length > 0) {
        const lastRow = rows[rows.length - 1];
        const lastDate =
          lastRow.created_at instanceof Date
            ? lastRow.created_at.toISOString()
            : String(lastRow.created_at);

        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue: lastDate,
          lastId: lastRow.id,
          scope: {
            actorType: 'staff',
            actorId: caller.staffId,
          },
          filters: {
            status: query.status ?? null,
            categoryId: query.categoryId ?? null,
            variantId: query.variantId ?? null,
          },
        });
      }

      return {
        data,
        meta: {
          nextCursor,
          hasMore,
          serverTime: new Date().toISOString(),
        },
      } as any;
    }
  }

  /**
   * Admin: Optimistic concurrency triage of product request.
   */
  async patchProductRequest(
    requestId: string,
    input: ProductRequestPatchInput,
    ifMatchHeader: string | undefined,
    caller: StaffCallerEngagementContext,
  ): Promise<{ view: AdminProductRequestDetailView; etag: string }> {
    const current = await this.getAdminProductRequest(requestId);
    this.etagService.validateIfMatch(ifMatchHeader, current.etag);

    if (input.assignedStaffId !== undefined && input.assignedStaffId !== null) {
      const staffId = input.assignedStaffId;
      if (this.db.isConfigured()) {
        try {
          const authority = await this.permissionEvaluator.evaluateAuthority(staffId);
          if (
            !authority ||
            authority.staffStatus !== 'active' ||
            authority.userStatus !== 'active'
          ) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message:
                'Assigned staff must be an active staff member with an active user account',
            });
          }
          const hasEngagementPerm =
            authority.permissions.has('engagement.view') ||
            authority.permissions.has('engagement.create') ||
            authority.permissions.has('engagement.edit');
          if (!hasEngagementPerm) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: 'Assigned staff lacks required engagement permissions',
            });
          }
        } catch (err: any) {
          if (err instanceof DomainException) throw err;
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Assigned staff does not exist or lacks authority',
          });
        }
      } else {
        const memStaff = this.memoryStaffProfiles.get(staffId);
        if (!memStaff) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Assigned staff not found',
          });
        }
        if (memStaff.staffStatus !== 'active' || memStaff.userStatus !== 'active') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'Assigned staff must be an active staff member with an active user account',
          });
        }
        const hasEngagementPerm =
          memStaff.permissions.has('engagement.view') ||
          memStaff.permissions.has('engagement.create') ||
          memStaff.permissions.has('engagement.edit');
        if (!hasEngagementPerm) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Assigned staff lacks required engagement permissions',
          });
        }
      }
    }

    const effectiveCategoryId =
      input.categoryId !== undefined ? input.categoryId : current.view.categoryId;
    const effectiveVariantId =
      input.variantId !== undefined ? input.variantId : current.view.variantId;

    if (input.categoryId !== undefined || input.variantId !== undefined) {
      await this.validateCatalogRelations(
        effectiveCategoryId ?? undefined,
        effectiveVariantId ?? undefined,
      );
    }

    const newStatus = input.status ?? current.view.status;
    const newAssignedStaffId =
      input.assignedStaffId !== undefined
        ? input.assignedStaffId
        : current.view.assignedStaffId;
    const now = new Date();

    if (this.db.isConfigured()) {
      await this.db.query(
        `UPDATE product_requests
         SET status = $1, assigned_staff_id = $2, category_id = $3, variant_id = $4, updated_at = $5
         WHERE id = $6`,
        [
          newStatus,
          newAssignedStaffId,
          effectiveCategoryId,
          effectiveVariantId,
          now,
          requestId,
        ],
      );

      // Transactional outbox event
      const outboxId = randomUUID();
      const outboxEventKey = `product_req_update:${requestId}:${now.getTime()}`;
      await this.db.query(
        `INSERT INTO outbox_events (
           id, event_key, topic, aggregate_type, aggregate_identity,
           payload_version, payload, status, attempt_count, available_at,
           fencing_token, created_at
         ) VALUES ($1, $2, 'product_request.updated', 'product_request', $3, 1, $4, 'pending', 0, $5, 0, $5)
         ON CONFLICT (event_key) DO NOTHING;`,
        [
          outboxId,
          outboxEventKey,
          requestId,
          JSON.stringify({
            requestId,
            status: newStatus,
            assignedStaffId: newAssignedStaffId,
            categoryId: effectiveCategoryId,
            variantId: effectiveVariantId,
            updatedAt: now.toISOString(),
          }),
          now,
        ],
      );
    } else {
      const existing = this.memoryProductRequests.get(requestId)!;
      existing.status = newStatus;
      existing.assigned_staff_id = newAssignedStaffId;
      existing.category_id = effectiveCategoryId;
      existing.variant_id = effectiveVariantId;
      existing.updated_at = now;

      this.memoryOutbox.set(randomUUID(), {
        aggregate_type: 'product_request',
        aggregate_id: requestId,
        event_type: 'product_request.updated',
        payload: {
          requestId,
          status: newStatus,
          assignedStaffId: newAssignedStaffId,
          categoryId: effectiveCategoryId,
          variantId: effectiveVariantId,
          updatedAt: now.toISOString(),
        },
        created_at: now,
      });
    }

    return this.getAdminProductRequest(requestId);
  }
}

