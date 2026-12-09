import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import { EngagementCryptoService } from './engagement-crypto.service.js';
import type {
  AdminRestockSubscriptionPage,
  AdminRestockSubscriptionView,
  CustomerCallerEngagementContext,
  NotificationOperationView,
  RestockChannel,
  RestockNotifyInput,
  RestockSubscribeInput,
  RestockSubscriptionListQuery,
  RestockSubscriptionPage,
  RestockSubscriptionRow,
  RestockSubscriptionStatus,
  RestockSubscriptionView,
  StaffCallerEngagementContext,
} from './engagement.types.js';

interface MemoryVariantInfo {
  id: string;
  productId: string;
  title: string;
  availableQuantity: number;
  stockCycle: string;
}

interface MemoryCustomerContact {
  customerProfileId: string;
  userId: string;
  email?: string;
  phone?: string;
}

interface MemoryConsentRecord {
  id: string;
  userId: string;
  customerProfileId?: string;
  purpose: string;
  decision: 'grant' | 'withdraw';
  policyVersion: string;
  occurredAt: string;
  source: string;
}

interface MemoryNotificationRecord {
  id: string;
  customerId: string | null;
  restockSubscriptionId: string;
  consentEventId: string;
  channel: RestockChannel;
  purpose: string;
  status: 'queued' | 'sent' | 'failed' | 'suppressed';
  templateKey: string;
  maskedDestination: string;
  deduplicationKey: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

@Injectable()
export class RestockSubscriptionsService {
  // In-memory fallback stores for tests/environments without active DB
  private readonly memorySubscriptions = new Map<string, RestockSubscriptionRow>();
  private readonly memoryVariants = new Map<string, MemoryVariantInfo>();
  private readonly memoryCustomerContacts = new Map<string, MemoryCustomerContact>();
  private readonly memoryConsentEvents = new Map<string, MemoryConsentRecord>();
  private readonly memoryNotifications = new Map<string, MemoryNotificationRecord>();

  constructor(
    private readonly db: DatabaseService,
    private readonly cryptoService: EngagementCryptoService,
    private readonly cursorService: CursorService,
  ) { }

  // ---------------------------------------------------------------------------
  // In-Memory Test Seeding & Lifecycle Helpers
  // ---------------------------------------------------------------------------

  clearMemoryStore(): void {
    this.memorySubscriptions.clear();
    this.memoryVariants.clear();
    this.memoryCustomerContacts.clear();
    this.memoryConsentEvents.clear();
    this.memoryNotifications.clear();
  }

  seedVariant(params: {
    id: string;
    productId: string;
    title: string;
    availableQuantity: number;
    stockCycle?: string;
  }): void {
    this.memoryVariants.set(params.id, {
      id: params.id,
      productId: params.productId,
      title: params.title,
      availableQuantity: params.availableQuantity,
      stockCycle: params.stockCycle ?? 'cycle-001',
    });
  }

  updateVariantStock(variantId: string, availableQuantity: number, stockCycle?: string): void {
    const existing = this.memoryVariants.get(variantId);
    if (existing) {
      existing.availableQuantity = availableQuantity;
      if (stockCycle) {
        existing.stockCycle = stockCycle;
      }
    }
  }

  seedCustomerContact(params: {
    customerProfileId: string;
    userId: string;
    email?: string;
    phone?: string;
  }): void {
    this.memoryCustomerContacts.set(params.customerProfileId, {
      customerProfileId: params.customerProfileId,
      userId: params.userId,
      email: params.email,
      phone: params.phone,
    });
    // Also index by userId for convenience
    this.memoryCustomerContacts.set(params.userId, {
      customerProfileId: params.customerProfileId,
      userId: params.userId,
      email: params.email,
      phone: params.phone,
    });
  }

  // ---------------------------------------------------------------------------
  // Storefront: Customer Restock Subscription Management
  // ---------------------------------------------------------------------------

  /**
   * Subscribes customer to back-in-stock alerts for a variant with affirmative consent.
   * Access: Customer (C)
   */
  async subscribe(
    caller: CustomerCallerEngagementContext,
    variantId: string,
    input: RestockSubscribeInput,
  ): Promise<RestockSubscriptionView> {
    if (this.db.isConfigured()) {
      return this.subscribeDb(caller, variantId, input);
    }
    return this.subscribeMem(caller, variantId, input);
  }

  private async subscribeDb(
    caller: CustomerCallerEngagementContext,
    variantId: string,
    input: RestockSubscribeInput,
  ): Promise<RestockSubscriptionView> {
    // 1. Verify variant existence
    const variantSql = `SELECT id FROM variants WHERE id = $1 LIMIT 1;`;
    const variantRes = await this.db.query(variantSql, [variantId]);
    if (variantRes.rowCount === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Product variant not found',
      });
    }

    // 2. Fetch customer's verified contact for chosen channel
    const contactSql = `
      SELECT u.email_normalized AS email, u.phone_e164 AS phone
      FROM customer_profiles cp
      JOIN users u ON u.id = cp.user_id
      WHERE cp.id = $1
      LIMIT 1;
    `;
    const contactRes = await this.db.query<{ email: string | null; phone: string | null }>(
      contactSql,
      [caller.customerProfileId],
    );

    let contactValue: string | null = null;
    if (contactRes.rowCount && contactRes.rows[0]) {
      contactValue =
        input.channel === 'email' ? contactRes.rows[0].email : contactRes.rows[0].phone;
    }

    if (!contactValue) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Verified ${input.channel} contact required to subscribe to restock alerts`,
      });
    }

    // 3. Encrypt contact and compute HMAC hash
    const contactObj = { channel: input.channel, value: contactValue };
    const ciphertext = this.cryptoService.encryptContact(contactObj);
    const contactHash = this.cryptoService.computeContactHash(contactObj);

    // 4. Record affirmative consent event in consent_events
    const consentEventId = randomUUID();
    const now = new Date();
    const consentSql = `
      INSERT INTO consent_events (
        id, user_id, purpose, decision, policy_version, source, occurred_at, created_at
      ) VALUES ($1, $2, 'restock_notification', 'grant', $3, 'customer_restock_subscription', $4, $4);
    `;
    await this.db.query(consentSql, [consentEventId, caller.userId, input.policyVersion, now]);

    // 5. Upsert restock_subscriptions
    const subSql = `
      INSERT INTO restock_subscriptions (
        id, customer_id, variant_id, contact_hash, contact_ciphertext, consent_event_id, status, last_notified_cycle, updated_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'active', NULL, $7, $7)
      ON CONFLICT (variant_id, contact_hash) DO UPDATE
      SET status = 'active',
          consent_event_id = EXCLUDED.consent_event_id,
          customer_id = EXCLUDED.customer_id,
          updated_at = EXCLUDED.updated_at
      RETURNING *;
    `;
    const subId = randomUUID();
    const subRes = await this.db.query<RestockSubscriptionRow>(subSql, [
      subId,
      caller.customerProfileId,
      variantId,
      contactHash,
      ciphertext,
      consentEventId,
      now,
    ]);

    return this.mapToCustomerView(subRes.rows[0], input.channel);
  }

  private async subscribeMem(
    caller: CustomerCallerEngagementContext,
    variantId: string,
    input: RestockSubscribeInput,
  ): Promise<RestockSubscriptionView> {
    const variant = this.memoryVariants.get(variantId);
    if (!variant) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Product variant not found',
      });
    }

    const contact =
      this.memoryCustomerContacts.get(caller.customerProfileId) ??
      this.memoryCustomerContacts.get(caller.userId);

    let contactValue: string | undefined;
    if (input.channel === 'email') {
      contactValue = contact?.email;
    } else {
      contactValue = contact?.phone;
    }

    if (!contactValue) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Verified ${input.channel} contact required to subscribe to restock alerts`,
      });
    }

    const contactObj = { channel: input.channel, value: contactValue };
    const ciphertext = this.cryptoService.encryptContact(contactObj);
    const contactHash = this.cryptoService.computeContactHash(contactObj);

    const consentEventId = randomUUID();
    const now = new Date();
    this.memoryConsentEvents.set(consentEventId, {
      id: consentEventId,
      userId: caller.userId,
      customerProfileId: caller.customerProfileId,
      purpose: 'restock_notification',
      decision: 'grant',
      policyVersion: input.policyVersion,
      occurredAt: now.toISOString(),
      source: 'customer_restock_subscription',
    });

    // Check existing unique (variant_id, contact_hash)
    let existingRow: RestockSubscriptionRow | undefined;
    for (const sub of this.memorySubscriptions.values()) {
      if (sub.variant_id === variantId && sub.contact_hash === contactHash) {
        existingRow = sub;
        break;
      }
    }

    if (existingRow) {
      existingRow.status = 'active';
      existingRow.consent_event_id = consentEventId;
      existingRow.customer_id = caller.customerProfileId;
      existingRow.updated_at = now;
      return this.mapToCustomerView(existingRow, input.channel);
    }

    const newSub: RestockSubscriptionRow = {
      id: randomUUID(),
      customer_id: caller.customerProfileId,
      variant_id: variantId,
      contact_hash: contactHash,
      contact_ciphertext: ciphertext,
      consent_event_id: consentEventId,
      status: 'active',
      last_notified_cycle: null,
      updated_at: now,
      created_at: now,
    };
    this.memorySubscriptions.set(newSub.id, newSub);

    return this.mapToCustomerView(newSub, input.channel);
  }

  /**
   * Unsubscribes / withdraws consent for restock alerts on a variant.
   * Access: Customer (C)
   */
  async unsubscribe(caller: CustomerCallerEngagementContext, variantId: string): Promise<void> {
    if (this.db.isConfigured()) {
      return this.unsubscribeDb(caller, variantId);
    }
    return this.unsubscribeMem(caller, variantId);
  }

  private async unsubscribeDb(
    caller: CustomerCallerEngagementContext,
    variantId: string,
  ): Promise<void> {
    const findSql = `
      SELECT * FROM restock_subscriptions
      WHERE customer_id = $1 AND variant_id = $2
      LIMIT 1;
    `;
    const findRes = await this.db.query<RestockSubscriptionRow>(findSql, [
      caller.customerProfileId,
      variantId,
    ]);

    if (findRes.rowCount === 0 || !findRes.rows[0]) {
      return; // Idempotent 204
    }

    const sub = findRes.rows[0];
    const now = new Date();

    // Record consent withdrawal
    const consentSql = `
      INSERT INTO consent_events (
        id, user_id, purpose, decision, policy_version, source, occurred_at, created_at
      ) VALUES ($1, $2, 'restock_notification', 'withdraw', 'current', 'customer_restock_unsubscribe', $3, $3);
    `;
    await this.db.query(consentSql, [randomUUID(), caller.userId, now]);

    // Update status to withdrawn
    const updateSql = `
      UPDATE restock_subscriptions
      SET status = 'withdrawn',
          updated_at = $1
      WHERE id = $2;
    `;
    await this.db.query(updateSql, [now, sub.id]);
  }

  private async unsubscribeMem(
    caller: CustomerCallerEngagementContext,
    variantId: string,
  ): Promise<void> {
    let targetSub: RestockSubscriptionRow | undefined;
    for (const sub of this.memorySubscriptions.values()) {
      if (sub.customer_id === caller.customerProfileId && sub.variant_id === variantId) {
        targetSub = sub;
        break;
      }
    }

    if (!targetSub) {
      return; // Idempotent 204
    }

    const now = new Date();
    const consentEventId = randomUUID();
    this.memoryConsentEvents.set(consentEventId, {
      id: consentEventId,
      userId: caller.userId,
      customerProfileId: caller.customerProfileId,
      purpose: 'restock_notification',
      decision: 'withdraw',
      policyVersion: 'current',
      occurredAt: now.toISOString(),
      source: 'customer_restock_unsubscribe',
    });

    targetSub.status = 'withdrawn';
    targetSub.updated_at = now;
  }

  /**
   * Lists customer's own restock subscriptions.
   * Access: Customer (C)
   */
  async listCustomerSubscriptions(
    caller: CustomerCallerEngagementContext,
    query: RestockSubscriptionListQuery,
  ): Promise<RestockSubscriptionPage> {
    const limit = query.limit ?? ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PAGE_LIMIT;

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        scope: caller.customerProfileId,
      });
      cursorDate = decoded.lastValue ? new Date(decoded.lastValue) : new Date();
      cursorId = decoded.lastId;
    }

    if (this.db.isConfigured()) {
      let sql = `
        SELECT * FROM restock_subscriptions
        WHERE customer_id = $1
      `;
      const params: unknown[] = [caller.customerProfileId];
      let pIdx = 2;

      if (cursorDate && cursorId) {
        sql += ` AND (created_at, id) < ($${pIdx}, $${pIdx + 1})`;
        params.push(cursorDate, cursorId);
        pIdx += 2;
      }

      sql += ` ORDER BY created_at DESC, id DESC LIMIT $${pIdx}`;
      params.push(limit + 1);

      const res = await this.db.query<RestockSubscriptionRow>(sql, params);
      const hasMore = res.rows.length > limit;
      const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue: new Date(last.created_at).toISOString(),
          lastId: last.id,
          scope: caller.customerProfileId,
        });
      }

      return {
        data: pageRows.map((r) => this.mapToCustomerView(r)),
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }

    // In-memory
    let all = Array.from(this.memorySubscriptions.values()).filter(
      (s) => s.customer_id === caller.customerProfileId,
    );

    all.sort((a, b) => {
      const timeDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    if (cursorDate && cursorId) {
      const cursorTime = cursorDate.getTime();
      all = all.filter((r) => {
        const rTime = new Date(r.created_at).getTime();
        if (rTime < cursorTime) return true;
        if (rTime === cursorTime) return r.id.localeCompare(cursorId!) < 0;
        return false;
      });
    }

    const hasMore = all.length > limit;
    const pageRows = hasMore ? all.slice(0, limit) : all;

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
        scope: caller.customerProfileId,
      });
    }

    return {
      data: pageRows.map((r) => this.mapToCustomerView(r)),
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Administrative Restock Subscriptions Stream & Trigger
  // ---------------------------------------------------------------------------

  /**
   * Lists restock subscriptions for administrative triage.
   * Access: Staff (S:engagement.view)
   * Strictly omits contact ciphertext and plaintext.
   */
  async listAdminSubscriptions(
    query: RestockSubscriptionListQuery,
  ): Promise<AdminRestockSubscriptionPage> {
    const limit = query.limit ?? ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_PAGE_LIMIT;

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        scope: 'staff',
      });
      cursorDate = decoded.lastValue ? new Date(decoded.lastValue) : new Date();
      cursorId = decoded.lastId;
    }

    if (this.db.isConfigured()) {
      let sql = `
        SELECT s.*, ce.purpose as consent_purpose, ce.policy_version as consent_policy_version, ce.occurred_at as consent_occurred_at
        FROM restock_subscriptions s
        LEFT JOIN consent_events ce ON ce.id = s.consent_event_id
        WHERE 1=1
      `;
      const params: unknown[] = [];
      let pIdx = 1;

      if (query.variantId) {
        sql += ` AND s.variant_id = $${pIdx}`;
        params.push(query.variantId);
        pIdx++;
      }

      if (query.status) {
        sql += ` AND s.status = $${pIdx}`;
        params.push(query.status);
        pIdx++;
      }

      if (cursorDate && cursorId) {
        sql += ` AND (s.created_at, s.id) < ($${pIdx}, $${pIdx + 1})`;
        params.push(cursorDate, cursorId);
        pIdx += 2;
      }

      sql += ` ORDER BY s.created_at DESC, s.id DESC LIMIT $${pIdx}`;
      params.push(limit + 1);

      const res = await this.db.query<
        RestockSubscriptionRow & {
          consent_purpose?: string;
          consent_policy_version?: string;
          consent_occurred_at?: Date | string;
        }
      >(sql, params);

      const hasMore = res.rows.length > limit;
      const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue: new Date(last.created_at).toISOString(),
          lastId: last.id,
          scope: 'staff',
        });
      }

      return {
        data: pageRows.map((r) =>
          this.mapToAdminView(r, {
            purpose: r.consent_purpose,
            policyVersion: r.consent_policy_version,
            occurredAt: r.consent_occurred_at,
          }),
        ),
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }

    // In-memory
    let all = Array.from(this.memorySubscriptions.values());
    if (query.variantId) {
      all = all.filter((s) => s.variant_id === query.variantId);
    }
    if (query.status) {
      all = all.filter((s) => s.status === query.status);
    }

    all.sort((a, b) => {
      const timeDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    if (cursorDate && cursorId) {
      const cursorTime = cursorDate.getTime();
      all = all.filter((r) => {
        const rTime = new Date(r.created_at).getTime();
        if (rTime < cursorTime) return true;
        if (rTime === cursorTime) return r.id.localeCompare(cursorId!) < 0;
        return false;
      });
    }

    const hasMore = all.length > limit;
    const pageRows = hasMore ? all.slice(0, limit) : all;

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
        scope: 'staff',
      });
    }

    return {
      data: pageRows.map((r) => {
        const consent = this.memoryConsentEvents.get(r.consent_event_id);
        return this.mapToAdminView(r, consent ? {
          purpose: consent.purpose,
          policyVersion: consent.policyVersion,
          occurredAt: consent.occurredAt,
        } : undefined);
      }),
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
   * Triggers restock notifications for all active subscribers of a variant.
   * Access: Staff (S:engagement.manage)
   * Enforces positive available stock, active consent rechecking, and cycle deduplication.
   */
  async triggerRestockNotification(
    caller: StaffCallerEngagementContext,
    variantId: string,
    input: RestockNotifyInput,
  ): Promise<NotificationOperationView> {
    if (this.db.isConfigured()) {
      return this.triggerRestockNotificationDb(caller, variantId, input);
    }
    return this.triggerRestockNotificationMem(caller, variantId, input);
  }

  private async triggerRestockNotificationDb(
    caller: StaffCallerEngagementContext,
    variantId: string,
    input: RestockNotifyInput,
  ): Promise<NotificationOperationView> {
    // 1. Verify variant exists and retrieve available stock + stock cycle
    const variantSql = `
      SELECT v.id, ib.sellable_on_hand, ib.reserved_quantity, ib.revision
      FROM variants v
      LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
      WHERE v.id = $1
      LIMIT 1;
    `;
    const vRes = await this.db.query<{
      id: string;
      sellable_on_hand: number | null;
      reserved_quantity: number | null;
      revision: bigint | number | null;
    }>(variantSql, [variantId]);

    if (vRes.rowCount === 0 || !vRes.rows[0]) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Product variant not found',
      });
    }

    const vRow = vRes.rows[0];
    const sellable = Number(vRow.sellable_on_hand ?? 0);
    const reserved = Number(vRow.reserved_quantity ?? 0);
    const available = sellable - reserved;

    if (available <= 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot notify restock for variant with zero available stock',
      });
    }

    // Determine current stock cycle from inventory movement / balance revision
    const currentCycle = `cycle-rev-${vRow.revision ?? 1}`;

    // 2. Fetch active subscriptions or subscriptions already notified in this cycle
    const subsSql = `
      SELECT * FROM restock_subscriptions
      WHERE variant_id = $1 AND (status = 'active' OR last_notified_cycle = $2);
    `;
    const subsRes = await this.db.query<RestockSubscriptionRow>(subsSql, [variantId, currentCycle]);

    let queuedCount = 0;
    let suppressedCount = 0;

    const now = new Date();

    for (const sub of subsRes.rows) {
      // Deduplicate if already notified for this cycle
      if (sub.last_notified_cycle === currentCycle) {
        suppressedCount++;
        continue;
      }

      if (sub.status !== 'active') {
        continue;
      }

      // Check current consent status for customer
      if (sub.customer_id) {
        const consentSql = `
          SELECT decision FROM consent_events
          WHERE user_id = (SELECT user_id FROM customer_profiles WHERE id = $1)
            AND purpose = 'restock_notification'
          ORDER BY occurred_at DESC, created_at DESC
          LIMIT 1;
        `;
        const cRes = await this.db.query<{ decision: string }>(consentSql, [sub.customer_id]);
        if (cRes.rowCount && cRes.rows[0]?.decision === 'withdraw') {
          // Consent withdrawn -> mark subscription withdrawn and suppress
          await this.db.query(
            `UPDATE restock_subscriptions SET status = 'withdrawn', updated_at = $1 WHERE id = $2`,
            [now, sub.id],
          );
          suppressedCount++;
          continue;
        }
      }

      // Decrypt contact to get masked destination and channel
      const decrypted = this.cryptoService.decryptContact(Buffer.from(sub.contact_ciphertext));
      const masked = this.maskDestination(decrypted.channel, decrypted.value);
      const deduplicationKey = `restock:${variantId}:${currentCycle}:${sub.id}`;

      // Insert into notifications with ON CONFLICT DO NOTHING for deduplication
      const notifSql = `
        INSERT INTO notifications (
          id, customer_id, restock_subscription_id, consent_event_id,
          channel, purpose, destination_ciphertext, deduplication_key,
          template_key, template_data, status, updated_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, 'restock', $6, $7, 'restock_available', $8, 'queued', $9, $9)
        ON CONFLICT (deduplication_key) DO NOTHING
        RETURNING id;
      `;
      const notifRes = await this.db.query(notifSql, [
        randomUUID(),
        sub.customer_id,
        sub.id,
        sub.consent_event_id,
        decrypted.channel,
        sub.contact_ciphertext,
        deduplicationKey,
        JSON.stringify({ variantId, stockCycle: currentCycle, reason: input.reason }),
        now,
      ]);

      if (notifRes.rowCount === 0) {
        // Was already deduplicated
        suppressedCount++;
      } else {
        // Mark subscription fulfilled for this cycle
        await this.db.query(
          `UPDATE restock_subscriptions SET status = 'fulfilled', last_notified_cycle = $1, updated_at = $2 WHERE id = $3`,
          [currentCycle, now, sub.id],
        );
        queuedCount++;
      }
    }

    return {
      operationId: randomUUID(),
      queuedCount,
      suppressedCount,
      statusUrl: '/api/v1/admin/notifications?purpose=restock',
    };
  }

  private async triggerRestockNotificationMem(
    caller: StaffCallerEngagementContext,
    variantId: string,
    input: RestockNotifyInput,
  ): Promise<NotificationOperationView> {
    const variant = this.memoryVariants.get(variantId);
    if (!variant) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Product variant not found',
      });
    }

    if (variant.availableQuantity <= 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot notify restock for variant with zero available stock',
      });
    }

    const currentCycle = variant.stockCycle;

    let queuedCount = 0;
    let suppressedCount = 0;

    const now = new Date();

    for (const sub of this.memorySubscriptions.values()) {
      if (sub.variant_id !== variantId) {
        continue;
      }

      // Check cycle deduplication
      if (sub.last_notified_cycle === currentCycle) {
        suppressedCount++;
        continue;
      }

      if (sub.status !== 'active') {
        continue;
      }

      // Check current consent status
      if (sub.customer_id) {
        const customerEvents = Array.from(this.memoryConsentEvents.values()).filter(
          (c) =>
            (c.customerProfileId === sub.customer_id || c.userId === sub.customer_id) &&
            c.purpose === 'restock_notification',
        );
        customerEvents.sort(
          (a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
        );

        if (customerEvents.length > 0 && customerEvents[0].decision === 'withdraw') {
          sub.status = 'withdrawn';
          sub.updated_at = now;
          suppressedCount++;
          continue;
        }
      }

      const decrypted = this.cryptoService.decryptContact(Buffer.from(sub.contact_ciphertext));
      const masked = this.maskDestination(decrypted.channel, decrypted.value);
      const deduplicationKey = `restock:${variantId}:${currentCycle}:${sub.id}`;

      // Deduplication check
      let alreadyNotified = false;
      for (const notif of this.memoryNotifications.values()) {
        if (notif.deduplicationKey === deduplicationKey) {
          alreadyNotified = true;
          break;
        }
      }

      if (alreadyNotified) {
        suppressedCount++;
        continue;
      }

      const notifId = randomUUID();
      this.memoryNotifications.set(notifId, {
        id: notifId,
        customerId: sub.customer_id,
        restockSubscriptionId: sub.id,
        consentEventId: sub.consent_event_id,
        channel: decrypted.channel as RestockChannel,
        purpose: 'restock',
        status: 'queued',
        templateKey: 'restock_available',
        maskedDestination: masked,
        deduplicationKey,
        payload: { variantId, stockCycle: currentCycle, reason: input.reason },
        createdAt: now.toISOString(),
      });

      sub.status = 'fulfilled';
      sub.last_notified_cycle = currentCycle;
      sub.updated_at = now;
      queuedCount++;
    }

    return {
      operationId: randomUUID(),
      queuedCount,
      suppressedCount,
      statusUrl: '/api/v1/admin/notifications?purpose=restock',
    };
  }

  // ---------------------------------------------------------------------------
  // Mapping & Projection Utilities
  // ---------------------------------------------------------------------------

  private mapToCustomerView(
    row: RestockSubscriptionRow,
    explicitChannel?: RestockChannel,
  ): RestockSubscriptionView {
    let channel: RestockChannel = explicitChannel ?? 'email';
    if (!explicitChannel && row.contact_ciphertext) {
      try {
        const decrypted = this.cryptoService.decryptContact(Buffer.from(row.contact_ciphertext));
        channel = decrypted.channel as RestockChannel;
      } catch {
        channel = 'email';
      }
    }

    return {
      id: row.id,
      variantId: row.variant_id,
      channel,
      status: row.status,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  private mapToAdminView(
    row: RestockSubscriptionRow,
    consentSummary?: {
      purpose?: string;
      policyVersion?: string;
      occurredAt?: Date | string;
    },
  ): AdminRestockSubscriptionView {
    let channel: RestockChannel = 'email';
    if (row.contact_ciphertext) {
      try {
        const decrypted = this.cryptoService.decryptContact(Buffer.from(row.contact_ciphertext));
        channel = decrypted.channel as RestockChannel;
      } catch {
        channel = 'email';
      }
    }

    return {
      id: row.id,
      variantId: row.variant_id,
      customerId: row.customer_id,
      channel,
      status: row.status,
      lastNotifiedCycle: row.last_notified_cycle,
      consentSummary: consentSummary
        ? {
          consentEventId: row.consent_event_id,
          purpose: consentSummary.purpose ?? 'restock_notification',
          policyVersion: consentSummary.policyVersion ?? '2026.1',
          grantedAt: consentSummary.occurredAt
            ? new Date(consentSummary.occurredAt).toISOString()
            : new Date(row.created_at).toISOString(),
        }
        : null,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private maskDestination(channel: string, value: string): string {
    if (channel === 'email') {
      const parts = value.split('@');
      if (parts.length !== 2) return '***';
      const local = parts[0];
      const domain = parts[1];
      if (local.length <= 2) {
        return `${local[0]}***@${domain}`;
      }
      return `${local[0]}***${local[local.length - 1]}@${domain}`;
    }
    // SMS / Phone (+8801712345678)
    if (value.length <= 6) return '***';
    const start = value.slice(0, 5);
    const end = value.slice(-2);
    return `${start}*****${end}`;
  }
}
