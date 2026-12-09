import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import { EngagementCryptoService } from './engagement-crypto.service.js';
import { OtpCryptoService } from '../identity/otp/otp-crypto.service.js';
import type {
  NotificationChannel,
  NotificationListQuery,
  NotificationPage,
  NotificationPurpose,
  NotificationRetryInput,
  NotificationRow,
  NotificationStatus,
  NotificationView,
  StaffCallerEngagementContext,
} from './engagement.types.js';

interface MemoryCustomerProfile {
  id: string;
  userId?: string;
  isActive: boolean;
}

interface MemoryVerificationChallenge {
  id: string;
  userId: string | null;
  purpose: string;
  generation: number;
  expiresAt: Date;
  consumedAt: Date | null;
  codeErased?: boolean;
}

interface MemoryRestockSub {
  id: string;
  variantId: string;
  customerId: string | null;
  status: string;
  consentEventId: string;
}

interface MemoryConsentEvent {
  id: string;
  purpose: string;
  decision: 'grant' | 'withdraw';
  customerProfileId?: string;
}

interface MemoryVariantStock {
  id: string;
  sellableStock: number;
}

interface OutboxDispatchRecord {
  topic: string;
  aggregateType: string;
  aggregateIdentity: string;
  payload: Record<string, unknown>;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  // In-memory test stores
  private readonly memoryNotifications = new Map<string, NotificationRow>();
  private readonly memoryCustomers = new Map<string, MemoryCustomerProfile>();
  private readonly memoryChallenges = new Map<
    string,
    MemoryVerificationChallenge
  >();
  private readonly memorySubscriptions = new Map<string, MemoryRestockSub>();
  private readonly memoryConsentEvents = new Map<string, MemoryConsentEvent>();
  private readonly memoryVariants = new Map<string, MemoryVariantStock>();
  private readonly memoryOutbox: OutboxDispatchRecord[] = [];

  constructor(
    private readonly db: DatabaseService,
    private readonly engagementCrypto: EngagementCryptoService,
    private readonly otpCrypto: OtpCryptoService,
    private readonly cursorService: CursorService,
  ) {}

  // ---------------------------------------------------------------------------
  // Memory Store Seed & Test Helpers
  // ---------------------------------------------------------------------------

  clearMemoryStore(): void {
    this.memoryNotifications.clear();
    this.memoryCustomers.clear();
    this.memoryChallenges.clear();
    this.memorySubscriptions.clear();
    this.memoryConsentEvents.clear();
    this.memoryVariants.clear();
    this.memoryOutbox.length = 0;
  }

  seedNotification(row: Partial<NotificationRow> & { id: string }): void {
    const defaultRow: NotificationRow = {
      id: row.id,
      customer_id: row.customer_id ?? null,
      order_id: row.order_id ?? null,
      restock_subscription_id: row.restock_subscription_id ?? null,
      consent_event_id: row.consent_event_id ?? null,
      channel: row.channel ?? 'sms',
      purpose: row.purpose ?? 'transactional',
      destination_ciphertext:
        row.destination_ciphertext ??
        this.otpCrypto.encryptToBytea('+8801712345678'),
      deduplication_key: row.deduplication_key ?? `notif:${row.id}`,
      template_key: row.template_key ?? 'otp_verification',
      template_data: row.template_data ?? {},
      status: row.status ?? 'queued',
      sent_at: row.sent_at ?? null,
      provider_reference: row.provider_reference ?? null,
      updated_at: row.updated_at ?? new Date(),
      created_at: row.created_at ?? new Date(),
    };
    this.memoryNotifications.set(row.id, defaultRow);
  }

  seedCustomer(customer: {
    id: string;
    userId?: string;
    isActive?: boolean;
  }): void {
    this.memoryCustomers.set(customer.id, {
      id: customer.id,
      userId: customer.userId,
      isActive: customer.isActive ?? true,
    });
  }

  seedChallenge(challenge: {
    id: string;
    userId?: string | null;
    purpose?: string;
    generation?: number;
    expiresAt?: Date;
    consumedAt?: Date | null;
    codeErased?: boolean;
  }): void {
    this.memoryChallenges.set(challenge.id, {
      id: challenge.id,
      userId: challenge.userId ?? null,
      purpose: challenge.purpose ?? 'registration',
      generation: challenge.generation ?? 1,
      expiresAt: challenge.expiresAt ?? new Date(Date.now() + 300_000),
      consumedAt: challenge.consumedAt ?? null,
      codeErased: challenge.codeErased ?? false,
    });
  }

  seedSubscription(sub: {
    id: string;
    variantId: string;
    customerId?: string | null;
    status?: string;
    consentEventId?: string;
  }): void {
    this.memorySubscriptions.set(sub.id, {
      id: sub.id,
      variantId: sub.variantId,
      customerId: sub.customerId ?? null,
      status: sub.status ?? 'active',
      consentEventId: sub.consentEventId ?? 'consent-1',
    });
  }

  seedConsent(consent: {
    id: string;
    purpose: string;
    decision: 'grant' | 'withdraw';
    customerProfileId?: string;
  }): void {
    this.memoryConsentEvents.set(consent.id, {
      id: consent.id,
      purpose: consent.purpose,
      decision: consent.decision,
      customerProfileId: consent.customerProfileId,
    });
  }

  seedVariant(variant: { id: string; sellableStock: number }): void {
    this.memoryVariants.set(variant.id, {
      id: variant.id,
      sellableStock: variant.sellableStock,
    });
  }

  getMemoryOutbox(): OutboxDispatchRecord[] {
    return [...this.memoryOutbox];
  }

  // ---------------------------------------------------------------------------
  // Destination Masking & Privacy Pruning
  // ---------------------------------------------------------------------------

  /**
   * Masks email or phone number for safe administrative projection.
   * Email: jo***e@example.com (or j*@example.com)
   * Phone/SMS: +8801****678
   */
  maskDestination(channel: NotificationChannel, plainValue: string): string {
    const trimmed = plainValue.trim();
    if (channel === 'email') {
      const parts = trimmed.split('@');
      if (parts.length === 2) {
        const local = parts[0];
        const domain = parts[1];
        if (local.length <= 2) {
          return `${local[0]}*@${domain}`;
        }
        return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
      }
      return '***@***';
    }

    if (channel === 'sms') {
      const cleaned = trimmed.replace(/[^\d+]/g, '');
      if (cleaned.length >= 8) {
        return `${cleaned.slice(0, 5)}****${cleaned.slice(-3)}`;
      }
      return '****';
    }

    // in_app or other
    if (trimmed.length > 6) {
      return `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
    }
    return '***';
  }

  /**
   * Safely decrypts destination bytea using EngagementCryptoService or OtpCryptoService,
   * then returns masked destination. Never throws and never exposes plaintext.
   */
  decryptAndMaskDestination(
    ciphertext: Buffer | Uint8Array,
    channel: NotificationChannel,
  ): string {
    const buf = Buffer.isBuffer(ciphertext)
      ? ciphertext
      : Buffer.from(ciphertext);

    // 1. Try Engagement contact format { channel, value }
    try {
      const contact = this.engagementCrypto.decryptContact(buf);
      if (contact && typeof contact.value === 'string') {
        return this.maskDestination(channel, contact.value);
      }
    } catch {
      // Fall through to raw string decrypt
    }

    // 2. Try OtpCrypto direct bytea string decrypt
    try {
      const plainStr = this.otpCrypto.decryptFromBytea(buf);
      if (plainStr) {
        return this.maskDestination(channel, plainStr);
      }
    } catch {
      // Fall through
    }

    return channel === 'email' ? '***@***' : '****';
  }

  // ---------------------------------------------------------------------------
  // API Operations
  // ---------------------------------------------------------------------------

  /**
   * GET /api/v1/admin/notifications
   * Staff view of notifications with cursor-based pagination and status/purpose/channel filters.
   */
  async listNotifications(
    _caller: StaffCallerEngagementContext,
    query: NotificationListQuery,
  ): Promise<NotificationPage> {
    const limit =
      query.limit ??
      ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_NOTIFICATION_PAGE_LIMIT;

    if (this.db.isConfigured()) {
      return this.listNotificationsDb(query, limit);
    }
    return this.listNotificationsMem(query, limit);
  }

  private async listNotificationsDb(
    query: NotificationListQuery,
    limit: number,
  ): Promise<NotificationPage> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let pIdx = 1;

    if (query.status) {
      conditions.push(`status = $${pIdx++}`);
      params.push(query.status);
    }
    if (query.purpose) {
      conditions.push(`purpose = $${pIdx++}`);
      params.push(query.purpose);
    }
    if (query.channel) {
      conditions.push(`channel = $${pIdx++}`);
      params.push(query.channel);
    }

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'created_at:desc,id:desc',
          },
        );
        conditions.push(`(created_at, id) < ($${pIdx++}, $${pIdx++})`);
        params.push(decoded.lastValue, decoded.lastId);
      } catch {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'The provided pagination cursor is invalid or malformed.',
        });
      }
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT id, customer_id, order_id, restock_subscription_id, consent_event_id,
             channel, purpose, destination_ciphertext, deduplication_key,
             template_key, template_data, status, sent_at, provider_reference,
             updated_at, created_at
      FROM notifications
      ${whereClause}
      ORDER BY created_at DESC, id DESC
      LIMIT $${pIdx};
    `;
    params.push(limit + 1);

    const result = await this.db.query<NotificationRow>(sql, params);
    const rows = result.rows;
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
      });
    }

    return {
      data: items.map((r) => this.mapRowToView(r)),
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private async listNotificationsMem(
    query: NotificationListQuery,
    limit: number,
  ): Promise<NotificationPage> {
    let rows = Array.from(this.memoryNotifications.values());

    if (query.status) {
      rows = rows.filter((r) => r.status === query.status);
    }
    if (query.purpose) {
      rows = rows.filter((r) => r.purpose === query.purpose);
    }
    if (query.channel) {
      rows = rows.filter((r) => r.channel === query.channel);
    }

    // Sort descending by created_at, id
    rows.sort((a, b) => {
      const timeDiff =
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'created_at:desc,id:desc',
          },
        );
        const cursorTime = new Date(decoded.lastValue as string).getTime();
        rows = rows.filter((r) => {
          const itemTime = new Date(r.created_at).getTime();
          if (itemTime < cursorTime) return true;
          if (itemTime === cursorTime) return r.id < decoded.lastId;
          return false;
        });
      } catch {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'The provided pagination cursor is invalid or malformed.',
        });
      }
    }

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
      });
    }

    return {
      data: items.map((r) => this.mapRowToView(r)),
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  /**
   * POST /api/v1/admin/notifications/:notificationId/retry
   * Retries only still-valid failed consented work.
   */
  async retryNotification(
    caller: StaffCallerEngagementContext,
    notificationId: string,
    input: NotificationRetryInput,
  ): Promise<NotificationView> {
    if (this.db.isConfigured()) {
      return this.retryNotificationDb(caller, notificationId, input);
    }
    return this.retryNotificationMem(caller, notificationId, input);
  }

  private async retryNotificationDb(
    caller: StaffCallerEngagementContext,
    notificationId: string,
    input: NotificationRetryInput,
  ): Promise<NotificationView> {
    const sql = `
      SELECT id, customer_id, order_id, restock_subscription_id, consent_event_id,
             channel, purpose, destination_ciphertext, deduplication_key,
             template_key, template_data, status, sent_at, provider_reference,
             updated_at, created_at
      FROM notifications
      WHERE id = $1;
    `;
    const res = await this.db.query<NotificationRow>(sql, [notificationId]);
    const row = res.rows[0];

    if (!row) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Notification ${notificationId} not found`,
      });
    }

    // 1. Status state machine check
    this.assertRetryableStatus(row);

    // 2. Account active check
    if (row.customer_id) {
      const custRes = await this.db.query<{ is_active: boolean }>(
        `SELECT is_active FROM customer_profiles WHERE id = $1;`,
        [row.customer_id],
      );
      if (custRes.rows[0] && !custRes.rows[0].is_active) {
        await this.db.query(
          `UPDATE notifications SET status = 'suppressed', updated_at = NOW() WHERE id = $1;`,
          [notificationId],
        );
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message: 'Target customer account is disabled',
        });
      }
    }

    // 3. Purpose-specific pre-flight validity checks
    await this.verifyPurposeValidityDb(row);

    // 4. Update status to queued and record retry audit
    const updatedData = {
      ...(typeof row.template_data === 'object' && row.template_data !== null
        ? row.template_data
        : {}),
      retryReason: input.reason,
      retriedBy: caller.staffId,
      retriedAt: new Date().toISOString(),
    };
    delete (updatedData as Record<string, unknown>).sanitizedFailureCode;
    delete (updatedData as Record<string, unknown>).failureCode;

    const updateSql = `
      UPDATE notifications
      SET status = 'queued',
          updated_at = NOW(),
          template_data = $1
      WHERE id = $2
      RETURNING *;
    `;
    const updateRes = await this.db.query<NotificationRow>(updateSql, [
      JSON.stringify(updatedData),
      notificationId,
    ]);

    const updatedRow = updateRes.rows[0];

    // Enqueue transactional outbox event
    await this.db.query(
      `INSERT INTO outbox_events (
         id, event_key, topic, aggregate_type, aggregate_identity,
         payload_version, payload, status, attempt_count, available_at,
         fencing_token, created_at
       ) VALUES (
         gen_random_uuid(), $1, 'notification.dispatch', 'notification', $2,
         1, $3, 'pending', 0, NOW(), 0, NOW()
       );`,
      [
        randomUUID(),
        notificationId,
        JSON.stringify({
          notificationId,
          channel: row.channel,
          purpose: row.purpose,
          templateKey: row.template_key,
          retriedBy: caller.staffId,
          retryReason: input.reason,
        }),
      ],
    );

    return this.mapRowToView(updatedRow);
  }

  private async retryNotificationMem(
    caller: StaffCallerEngagementContext,
    notificationId: string,
    input: NotificationRetryInput,
  ): Promise<NotificationView> {
    const row = this.memoryNotifications.get(notificationId);
    if (!row) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Notification ${notificationId} not found`,
      });
    }

    // 1. Status state machine check
    this.assertRetryableStatus(row);

    // 2. Account active check
    if (row.customer_id) {
      const cust = this.memoryCustomers.get(row.customer_id);
      if (cust && !cust.isActive) {
        row.status = 'suppressed';
        row.updated_at = new Date();
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message: 'Target customer account is disabled',
        });
      }
    }

    // 3. Purpose-specific pre-flight validity checks
    this.verifyPurposeValidityMem(row);

    // 4. Update status to queued and record retry audit
    const updatedData = {
      ...(typeof row.template_data === 'object' && row.template_data !== null
        ? row.template_data
        : {}),
      retryReason: input.reason,
      retriedBy: caller.staffId,
      retriedAt: new Date().toISOString(),
    };
    delete (updatedData as Record<string, unknown>).sanitizedFailureCode;
    delete (updatedData as Record<string, unknown>).failureCode;

    row.status = 'queued';
    row.template_data = updatedData;
    row.updated_at = new Date();

    // Record in memory outbox
    this.memoryOutbox.push({
      topic: 'notification.dispatch',
      aggregateType: 'notification',
      aggregateIdentity: notificationId,
      payload: {
        notificationId,
        channel: row.channel,
        purpose: row.purpose,
        templateKey: row.template_key,
        retriedBy: caller.staffId,
        retryReason: input.reason,
      },
    });

    return this.mapRowToView(row);
  }

  // ---------------------------------------------------------------------------
  // Outcome Reconciliation
  // ---------------------------------------------------------------------------

  /**
   * Reconciles external provider delivery outcomes (delivered, duplicate, rejected, timeout).
   */
  async reconcileOutcome(
    deduplicationKey: string,
    outcome: 'delivered' | 'duplicate' | 'rejected' | 'transient_error',
    providerReference?: string,
    failureCode?: string,
  ): Promise<void> {
    const now = new Date();

    if (this.db.isConfigured()) {
      if (outcome === 'delivered' || outcome === 'duplicate') {
        await this.db.query(
          `UPDATE notifications
           SET status = 'sent',
               sent_at = NOW(),
               provider_reference = COALESCE($1, provider_reference),
               updated_at = NOW()
           WHERE deduplication_key = $2;`,
          [providerReference ?? null, deduplicationKey],
        );
      } else if (outcome === 'rejected') {
        await this.db.query(
          `UPDATE notifications
           SET status = 'failed',
               provider_reference = COALESCE($1, provider_reference),
               template_data = jsonb_set(
                 template_data,
                 '{sanitizedFailureCode}',
                 to_jsonb($2::text)
               ),
               updated_at = NOW()
           WHERE deduplication_key = $3;`,
          [
            providerReference ?? null,
            failureCode ?? 'PROVIDER_REJECTED',
            deduplicationKey,
          ],
        );
      }
      return;
    }

    // In-memory reconciliation
    for (const notif of this.memoryNotifications.values()) {
      if (notif.deduplication_key === deduplicationKey) {
        if (outcome === 'delivered' || outcome === 'duplicate') {
          notif.status = 'sent';
          notif.sent_at = now;
          if (providerReference) notif.provider_reference = providerReference;
          notif.updated_at = now;
        } else if (outcome === 'rejected') {
          notif.status = 'failed';
          if (providerReference) notif.provider_reference = providerReference;
          notif.template_data = {
            ...notif.template_data,
            sanitizedFailureCode: failureCode ?? 'PROVIDER_REJECTED',
          };
          notif.updated_at = now;
        }
        break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Pre-flight Verification Helpers
  // ---------------------------------------------------------------------------

  private assertRetryableStatus(row: NotificationRow): void {
    if (row.status === 'sent') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Notification has already been successfully sent',
      });
    }
    if (row.status === 'queued') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Notification is already queued for dispatch',
      });
    }
    if (row.status === 'suppressed') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Suppressed notification cannot be retried',
      });
    }
    if (row.status !== 'failed') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Only failed notifications can be retried (current status: ${row.status})`,
      });
    }
  }

  private async verifyPurposeValidityDb(row: NotificationRow): Promise<void> {
    if (row.purpose === 'transactional') {
      await this.verifyTransactionalValidityDb(row);
    } else if (row.purpose === 'restock') {
      await this.verifyRestockValidityDb(row);
    } else if (row.purpose === 'marketing') {
      await this.verifyMarketingValidityDb(row);
    }
  }

  private verifyPurposeValidityMem(row: NotificationRow): void {
    if (row.purpose === 'transactional') {
      this.verifyTransactionalValidityMem(row);
    } else if (row.purpose === 'restock') {
      this.verifyRestockValidityMem(row);
    } else if (row.purpose === 'marketing') {
      this.verifyMarketingValidityMem(row);
    }
  }

  private async verifyTransactionalValidityDb(
    row: NotificationRow,
  ): Promise<void> {
    const challengeId =
      (row.template_data?.challengeId as string) ||
      this.extractChallengeIdFromDedup(row.deduplication_key);

    if (!challengeId) return;

    const res = await this.db.query<{
      generation: number;
      expires_at: string;
      consumed_at: string | null;
    }>(
      `SELECT generation, expires_at, consumed_at FROM verification_challenges WHERE id = $1;`,
      [challengeId],
    );

    const challenge = res.rows[0];
    if (!challenge) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Associated verification challenge not found',
      });
    }

    if (challenge.consumed_at) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Verification challenge has already been consumed',
      });
    }

    if (new Date(challenge.expires_at) <= new Date()) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_EXPIRED, {
        message:
          'Verification challenge has expired. A fresh challenge must be requested.',
      });
    }

    const storedGen =
      (row.template_data?.generation as number) ||
      this.extractGenerationFromDedup(row.deduplication_key);

    if (storedGen !== undefined && challenge.generation > storedGen) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message:
          'Verification challenge has been superseded by a newer generation.',
      });
    }

    // Check if secret code was erased in outbox
    const outboxRes = await this.db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events WHERE aggregate_identity = $1 AND topic = 'notification.otp' LIMIT 1;`,
      [challengeId],
    );
    if (
      outboxRes.rows[0] &&
      (!outboxRes.rows[0].payload.codeEnvelope ||
        outboxRes.rows[0].payload.erasedAt)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_EXPIRED, {
        message:
          'OTP secret was securely erased after delivery attempt; user must request a fresh challenge.',
      });
    }
  }

  private verifyTransactionalValidityMem(row: NotificationRow): void {
    const challengeId =
      (row.template_data?.challengeId as string) ||
      this.extractChallengeIdFromDedup(row.deduplication_key);

    if (!challengeId) return;

    const challenge = this.memoryChallenges.get(challengeId);
    if (!challenge) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Associated verification challenge not found',
      });
    }

    if (challenge.consumedAt) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Verification challenge has already been consumed',
      });
    }

    if (challenge.expiresAt <= new Date()) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_EXPIRED, {
        message:
          'Verification challenge has expired. A fresh challenge must be requested.',
      });
    }

    const storedGen =
      (row.template_data?.generation as number) ||
      this.extractGenerationFromDedup(row.deduplication_key);

    if (storedGen !== undefined && challenge.generation > storedGen) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message:
          'Verification challenge has been superseded by a newer generation.',
      });
    }

    if (challenge.codeErased) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_EXPIRED, {
        message:
          'OTP secret was securely erased after delivery attempt; user must request a fresh challenge.',
      });
    }
  }

  private async verifyRestockValidityDb(row: NotificationRow): Promise<void> {
    const subId = row.restock_subscription_id;
    if (!subId) return;

    const subRes = await this.db.query<{
      status: string;
      variant_id: string;
      consent_event_id: string;
    }>(
      `SELECT status, variant_id, consent_event_id FROM restock_subscriptions WHERE id = $1;`,
      [subId],
    );

    const sub = subRes.rows[0];
    if (!sub || sub.status === 'withdrawn') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Restock subscription has been withdrawn by customer',
      });
    }

    // Consent check
    if (sub.consent_event_id) {
      const consentRes = await this.db.query<{ decision: string }>(
        `SELECT decision FROM consent_events WHERE id = $1;`,
        [sub.consent_event_id],
      );
      if (consentRes.rows[0]?.decision === 'withdraw') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
          message: 'Customer consent for restock alerts has been withdrawn',
        });
      }
    }

    // Stock check
    const stockRes = await this.db.query<{ sellable: number }>(
      `SELECT (on_hand - reserved) AS sellable FROM inventory_levels WHERE variant_id = $1;`,
      [sub.variant_id],
    );
    if (!stockRes.rows[0] || stockRes.rows[0].sellable <= 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
        message: 'Variant currently has no sellable stock',
      });
    }
  }

  private verifyRestockValidityMem(row: NotificationRow): void {
    const subId = row.restock_subscription_id;
    if (!subId) return;

    const sub = this.memorySubscriptions.get(subId);
    if (!sub || sub.status === 'withdrawn') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Restock subscription has been withdrawn by customer',
      });
    }

    // Consent check
    if (sub.consentEventId) {
      const consent = this.memoryConsentEvents.get(sub.consentEventId);
      if (consent && consent.decision === 'withdraw') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
          message: 'Customer consent for restock alerts has been withdrawn',
        });
      }
    }

    // Stock check
    const variantStock = this.memoryVariants.get(sub.variantId);
    if (!variantStock || variantStock.sellableStock <= 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
        message: 'Variant currently has no sellable stock',
      });
    }
  }

  private async verifyMarketingValidityDb(row: NotificationRow): Promise<void> {
    if (row.consent_event_id) {
      const res = await this.db.query<{ decision: string }>(
        `SELECT decision FROM consent_events WHERE id = $1;`,
        [row.consent_event_id],
      );
      if (res.rows[0]?.decision === 'withdraw') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
          message: 'Customer marketing consent has been withdrawn',
        });
      }
    }
  }

  private verifyMarketingValidityMem(row: NotificationRow): void {
    if (row.consent_event_id) {
      const consent = this.memoryConsentEvents.get(row.consent_event_id);
      if (consent && consent.decision === 'withdraw') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONSENT_REQUIRED, {
          message: 'Customer marketing consent has been withdrawn',
        });
      }
    }
  }

  private extractChallengeIdFromDedup(dedupKey: string): string | undefined {
    if (dedupKey.startsWith('otp:')) {
      const parts = dedupKey.split(':');
      if (parts.length >= 2) return parts[1];
    }
    return undefined;
  }

  private extractGenerationFromDedup(dedupKey: string): number | undefined {
    if (dedupKey.startsWith('otp:')) {
      const parts = dedupKey.split(':');
      if (parts.length >= 3) {
        const num = Number(parts[2]);
        if (Number.isInteger(num)) return num;
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // View Mapping
  // ---------------------------------------------------------------------------

  private mapRowToView(row: NotificationRow): NotificationView {
    const maskedDestination = this.decryptAndMaskDestination(
      row.destination_ciphertext,
      row.channel,
    );

    let sanitizedFailureCode: string | null = null;
    if (row.status === 'failed') {
      const templateData =
        typeof row.template_data === 'object' && row.template_data !== null
          ? (row.template_data as Record<string, unknown>)
          : {};

      sanitizedFailureCode =
        (templateData.sanitizedFailureCode as string) ||
        (templateData.failureCode as string) ||
        (row.provider_reference?.startsWith('ERR_')
          ? row.provider_reference
          : null) ||
        'DELIVERY_FAILED';
    }

    return {
      id: row.id,
      channel: row.channel,
      purpose: row.purpose,
      status: row.status,
      maskedDestination,
      templateKey: row.template_key,
      sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      sanitizedFailureCode,
    };
  }
}
