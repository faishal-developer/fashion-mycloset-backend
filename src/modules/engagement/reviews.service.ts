import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { PermissionEvaluatorService } from '../identity/permission-evaluator.service.js';
import { PrivacyConsentService } from '../privacy/privacy-consent.service.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import type {
  AdminReviewDetailView,
  AdminReviewSummaryView,
  CallerEngagementContext,
  CustomerCallerContext,
  PhoneReviewInput,
  PublicReview,
  PublicReviewPage,
  PublicReviewQuery,
  ReviewAggregateSummary,
  ReviewEditInput,
  ReviewListQuery,
  ReviewModerateInput,
  ReviewRevisionRow,
  ReviewRevisionView,
  ReviewRow,
  ReviewView,
  StaffCallerEngagementContext,
  WebsiteReviewInput,
} from './engagement.types.js';

interface InMemDeliveredOrderItem {
  orderItemId: string;
  productId: string;
  customerProfileId: string;
  customerId?: string | null;
  fulfillmentStatus: string;
}

interface InMemProduct {
  id: string;
  slug: string;
  title: string;
}

interface InMemConsentEvent {
  id: string;
  userId: string | null;
  customerProfileId?: string | null;
  purpose: string;
  decision: string;
  policyVersion: string;
  occurredAt: string;
  source: string;
  evidenceSummary?: string;
}

@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);

  // In-memory fallback and test store
  private readonly memoryReviews = new Map<string, ReviewRow>();
  private readonly memoryRevisions = new Map<string, ReviewRevisionRow[]>();
  private readonly memoryDeliveredOrderItems = new Map<string, InMemDeliveredOrderItem>();
  private readonly memoryProducts = new Map<string, InMemProduct>();
  private readonly memoryConsentEvents = new Map<string, InMemConsentEvent>();
  private readonly memoryOutbox = new Map<string, any>();

  constructor(
    private readonly db: DatabaseService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly permissionEvaluator: PermissionEvaluatorService,
    private readonly privacyConsentService: PrivacyConsentService,
  ) { }

  // ---------------------------------------------------------------------------
  // Test Helpers & Mock State Seeders
  // ---------------------------------------------------------------------------

  seedDeliveredOrderItem(
    orderItemId: string,
    productId: string,
    customerProfileId: string,
    customerId?: string | null,
    fulfillmentStatus: string = 'delivered',
  ): void {
    this.memoryDeliveredOrderItems.set(orderItemId, {
      orderItemId,
      productId,
      customerProfileId,
      customerId: customerId ?? customerProfileId,
      fulfillmentStatus,
    });
  }

  seedProduct(productId: string, slug: string, title: string): void {
    this.memoryProducts.set(productId, { id: productId, slug, title });
  }

  clearMemoryStore(): void {
    this.memoryReviews.clear();
    this.memoryRevisions.clear();
    this.memoryDeliveredOrderItems.clear();
    this.memoryProducts.clear();
    this.memoryConsentEvents.clear();
    this.memoryOutbox.clear();
  }

  // ---------------------------------------------------------------------------
  // Core Business Methods
  // ---------------------------------------------------------------------------

  /**
   * Submits a customer review from a verified website purchase.
   * Access: Customer (C)
   * Validates server-side that orderItemId exists, belongs to productId and the customer,
   * and that the order is delivered. Records publication consent in consent_events.
   */
  async submitWebsiteReview(
    caller: CustomerCallerContext,
    input: WebsiteReviewInput,
  ): Promise<ReviewView> {
    if (this.db.isConfigured()) {
      return this.submitWebsiteReviewDb(caller, input);
    }
    return this.submitWebsiteReviewMem(caller, input);
  }

  private async submitWebsiteReviewDb(
    caller: CustomerCallerContext,
    input: WebsiteReviewInput,
  ): Promise<ReviewView> {
    // 1. Verify delivered order item
    const orderLineSql = `
      SELECT oi.id, oi.product_id, o.customer_id, o.fulfillment_status
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.id = $1;
    `;
    const orderLineRes = await this.db.query<{
      id: string;
      product_id: string;
      customer_id: string | null;
      fulfillment_status: string;
    }>(orderLineSql, [input.orderItemId]);

    if (orderLineRes.rowCount === 0 || !orderLineRes.rows[0]) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Order item not found or does not belong to a valid order',
      });
    }

    const orderLine = orderLineRes.rows[0];

    // Must match productId
    if (orderLine.product_id !== input.productId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Order item does not match the specified productId',
      });
    }

    // Must belong to this customer
    if (orderLine.customer_id !== caller.customerProfileId) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'You can only review items purchased by your account',
      });
    }

    // Must be delivered
    if (orderLine.fulfillment_status !== 'delivered') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Order item cannot be reviewed because order status is '${orderLine.fulfillment_status}', not 'delivered'`,
      });
    }

    // 2. Check unique constraint for order_item_id
    const existingSql = `SELECT id FROM reviews WHERE order_item_id = $1 LIMIT 1;`;
    const existingRes = await this.db.query(existingSql, [input.orderItemId]);
    if (existingRes.rowCount && existingRes.rowCount > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: 'A review has already been submitted for this order item',
      });
    }

    // 3. Record affirmative consent in consent_events
    const consentId = randomUUID();
    const consentSql = `
      INSERT INTO consent_events (
        id, user_id, purpose, decision, policy_version, occurred_at, source, created_at
      ) VALUES ($1, $2, 'review_publication', 'grant', $3, NOW(), 'storefront_website_review', NOW());
    `;
    await this.db.query(consentSql, [
      consentId,
      caller.userId,
      input.publicationConsent.policyVersion,
    ]);

    // 4. Insert review row
    const reviewId = randomUUID();
    const now = new Date();
    const reviewSql = `
      INSERT INTO reviews (
        id, product_id, order_item_id, customer_id, rating, display_name, body,
        status, verified_purchase, channel, collected_by_staff_id, publication_consent_id,
        published_at, revision, updated_at, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        'pending', true, 'website', NULL, $8,
        NULL, 1, $9, $9
      ) RETURNING *;
    `;
    const reviewRes = await this.db.query<ReviewRow>(reviewSql, [
      reviewId,
      input.productId,
      input.orderItemId,
      caller.customerProfileId,
      input.rating,
      input.displayName,
      input.body,
      consentId,
      now,
    ]);

    // 5. Insert initial revision
    const revSql = `
      INSERT INTO review_revisions (
        id, review_id, revision, rating, body, status, changed_by_user_id, reason, created_at
      ) VALUES ($1, $2, 1, $3, $4, 'pending', $5, 'Initial website customer review', $6);
    `;
    await this.db.query(revSql, [
      randomUUID(),
      reviewId,
      input.rating,
      input.body,
      caller.userId,
      now,
    ]);

    return this.mapToReviewView(reviewRes.rows[0]);
  }

  private async submitWebsiteReviewMem(
    caller: CustomerCallerContext,
    input: WebsiteReviewInput,
  ): Promise<ReviewView> {
    const orderLine = this.memoryDeliveredOrderItems.get(input.orderItemId);
    if (!orderLine) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Order item not found or does not belong to a valid order',
      });
    }

    if (orderLine.productId !== input.productId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Order item does not match the specified productId',
      });
    }

    if (
      orderLine.customerProfileId !== caller.customerProfileId &&
      orderLine.customerId !== caller.userId
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'You can only review items purchased by your account',
      });
    }

    if (orderLine.fulfillmentStatus !== 'delivered') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Order item cannot be reviewed because order status is '${orderLine.fulfillmentStatus}', not 'delivered'`,
      });
    }

    // Check uniqueness
    for (const r of this.memoryReviews.values()) {
      if (r.order_item_id === input.orderItemId) {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: 'A review has already been submitted for this order item',
        });
      }
    }

    const consentId = randomUUID();
    const now = new Date();
    this.memoryConsentEvents.set(consentId, {
      id: consentId,
      userId: caller.userId,
      purpose: 'review_publication',
      decision: 'grant',
      policyVersion: input.publicationConsent.policyVersion,
      occurredAt: now.toISOString(),
      source: 'storefront_website_review',
    });

    const reviewId = randomUUID();
    const row: ReviewRow = {
      id: reviewId,
      product_id: input.productId,
      order_item_id: input.orderItemId,
      customer_id: caller.customerProfileId,
      collected_by_staff_id: null,
      publication_consent_id: consentId,
      rating: input.rating,
      display_name: input.displayName,
      body: input.body,
      status: 'pending',
      verified_purchase: true,
      channel: 'website',
      revision: 1,
      published_at: null,
      updated_at: now,
      created_at: now,
    };
    this.memoryReviews.set(reviewId, row);

    const rev: ReviewRevisionRow = {
      id: randomUUID(),
      review_id: reviewId,
      revision: 1,
      rating: input.rating,
      body: input.body,
      status: 'pending',
      changed_by_user_id: caller.userId,
      reason: 'Initial website customer review',
      created_at: now,
    };
    this.memoryRevisions.set(reviewId, [rev]);

    return this.mapToReviewView(row);
  }

  /**
   * Lists customer's own reviews with keyset cursor pagination.
   * Access: Customer (C)
   */
  async listCustomerReviews(
    caller: CustomerCallerContext,
    query: ReviewListQuery,
  ): Promise<Page<ReviewView>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT,
      max: ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_PAGE_LIMIT,
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
          scope: caller.customerProfileId,
        });
        if (decoded.lastValue !== undefined && decoded.lastId) {
          cursorDate = new Date(String(decoded.lastValue));
          cursorId = decoded.lastId;
        }
      } catch {
        // Fallback or rethrow on invalid signature
      }
    }

    if (this.db.isConfigured()) {
      let sql = `
        SELECT * FROM reviews
        WHERE customer_id = $1
      `;
      const params: any[] = [caller.customerProfileId];

      if (cursorDate && cursorId) {
        params.push(cursorDate, cursorId);
        sql += ` AND (created_at, id) < ($${params.length - 1}, $${params.length})`;
      }

      params.push(limit + 1);
      sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length};`;

      const res = await this.db.query<ReviewRow>(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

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
        data: pageRows.map((r) => this.mapToReviewView(r)),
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
    let all = Array.from(this.memoryReviews.values()).filter(
      (r) => r.customer_id === caller.customerProfileId,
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
      data: pageRows.map((r) => this.mapToReviewView(r)),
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
   * Withdraws review publication consent.
   * Access: Customer (C) or permitted Staff (M)
   * Records withdrawal in consent_events, sets review status to 'withdrawn',
   * unpublishes, and appends a new revision.
   */
  async withdrawReview(
    caller: CallerEngagementContext,
    reviewId: string,
    reason?: string,
  ): Promise<ReviewView> {
    if (this.db.isConfigured()) {
      return this.withdrawReviewDb(caller, reviewId, reason);
    }
    return this.withdrawReviewMem(caller, reviewId, reason);
  }

  private async withdrawReviewDb(
    caller: CallerEngagementContext,
    reviewId: string,
    reason?: string,
  ): Promise<ReviewView> {
    const revSql = `SELECT * FROM reviews WHERE id = $1 LIMIT 1;`;
    const revRes = await this.db.query<ReviewRow>(revSql, [reviewId]);
    if (revRes.rowCount === 0 || !revRes.rows[0]) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }
    const review = revRes.rows[0];

    // If caller is customer, must own the review
    if (caller.type === 'customer' && review.customer_id !== caller.customerProfileId) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'You can only withdraw your own reviews',
      });
    }

    const actorUserId =
      caller.type === 'customer'
        ? caller.userId
        : caller.type === 'staff'
          ? caller.userId
          : null;

    // Record withdrawal in consent_events
    const withdrawalSql = `
      INSERT INTO consent_events (
        id, user_id, purpose, decision, policy_version, occurred_at, source, created_at
      ) VALUES ($1, $2, 'review_publication', 'withdraw', 'current', NOW(), $3, NOW());
    `;
    await this.db.query(withdrawalSql, [
      randomUUID(),
      actorUserId,
      caller.type === 'customer'
        ? 'customer_review_withdrawal'
        : 'staff_review_withdrawal',
    ]);

    const newRev = Number(review.revision) + 1;
    const now = new Date();

    const updateSql = `
      UPDATE reviews
      SET status = 'withdrawn',
          published_at = NULL,
          revision = $1,
          updated_at = $2
      WHERE id = $3
      RETURNING *;
    `;
    const updatedRes = await this.db.query<ReviewRow>(updateSql, [newRev, now, reviewId]);

    const revLogSql = `
      INSERT INTO review_revisions (
        id, review_id, revision, rating, body, status, changed_by_user_id, reason, created_at
      ) VALUES ($1, $2, $3, $4, $5, 'withdrawn', $6, $7, $8);
    `;
    await this.db.query(revLogSql, [
      randomUUID(),
      reviewId,
      newRev,
      review.rating,
      review.body,
      actorUserId,
      reason ?? 'Publication consent withdrawn',
      now,
    ]);

    return this.mapToReviewView(updatedRes.rows[0]);
  }

  private async withdrawReviewMem(
    caller: CallerEngagementContext,
    reviewId: string,
    reason?: string,
  ): Promise<ReviewView> {
    const review = this.memoryReviews.get(reviewId);
    if (!review) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }

    if (caller.type === 'customer' && review.customer_id !== caller.customerProfileId) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'You can only withdraw your own reviews',
      });
    }

    const actorUserId =
      caller.type === 'customer'
        ? caller.userId
        : caller.type === 'staff'
          ? caller.userId
          : null;

    const withdrawalId = randomUUID();
    const now = new Date();
    this.memoryConsentEvents.set(withdrawalId, {
      id: withdrawalId,
      userId: actorUserId,
      customerProfileId: caller.type === 'customer' ? caller.customerProfileId : undefined,
      purpose: 'review_publication',
      decision: 'withdraw',
      policyVersion: 'current',
      occurredAt: now.toISOString(),
      source:
        caller.type === 'customer'
          ? 'customer_review_withdrawal'
          : 'staff_review_withdrawal',
    });

    const newRev = Number(review.revision) + 1;
    review.status = 'withdrawn';
    review.published_at = null;
    review.revision = newRev;
    review.updated_at = now;

    const revisions = this.memoryRevisions.get(reviewId) ?? [];
    revisions.push({
      id: randomUUID(),
      review_id: reviewId,
      revision: newRev,
      rating: review.rating,
      body: review.body,
      status: 'withdrawn',
      changed_by_user_id: actorUserId,
      reason: reason ?? 'Publication consent withdrawn',
      created_at: now,
    });
    this.memoryRevisions.set(reviewId, revisions);

    return this.mapToReviewView(review);
  }

  /**
   * Creates a phone review recorded by staff.
   * Access: Staff (S:engagement.create)
   * Validates truthful phone channel and recorder identity.
   * Rechecks delivered order line: if valid delivered purchase exists, sets verifiedPurchase: true;
   * if no purchase proof exists, sets verifiedPurchase: false (honest unverified phone review).
   * Rejects invalid/fabricated orderItemIds with 422.
   */
  async createPhoneReview(
    caller: StaffCallerEngagementContext,
    input: PhoneReviewInput,
  ): Promise<ReviewView> {
    if (this.db.isConfigured()) {
      return this.createPhoneReviewDb(caller, input);
    }
    return this.createPhoneReviewMem(caller, input);
  }

  private async createPhoneReviewDb(
    caller: StaffCallerEngagementContext,
    input: PhoneReviewInput,
  ): Promise<ReviewView> {
    let verifiedPurchase = false;

    if (input.orderItemId) {
      const orderSql = `
        SELECT oi.id, oi.product_id, o.customer_id, o.fulfillment_status
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE oi.id = $1;
      `;
      const orderRes = await this.db.query<{
        id: string;
        product_id: string;
        customer_id: string | null;
        fulfillment_status: string;
      }>(orderSql, [input.orderItemId]);

      if (orderRes.rowCount === 0 || !orderRes.rows[0]) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Supplied order item not found for phone review verification',
        });
      }

      const item = orderRes.rows[0];
      if (item.product_id !== input.productId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Supplied order item does not match the reviewed product',
        });
      }

      if (item.fulfillment_status !== 'delivered') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Supplied order item has status '${item.fulfillment_status}', not delivered`,
        });
      }

      if (input.customerId && item.customer_id && item.customer_id !== input.customerId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Supplied order item does not belong to specified customer',
        });
      }

      // Check uniqueness
      const uniqSql = `SELECT id FROM reviews WHERE order_item_id = $1 LIMIT 1;`;
      const uniqRes = await this.db.query(uniqSql, [input.orderItemId]);
      if (uniqRes.rowCount && uniqRes.rowCount > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: 'A review has already been recorded for this order item',
        });
      }

      verifiedPurchase = true;
    }

    // Record consent in consent_events
    const consentId = randomUUID();
    const consentSql = `
      INSERT INTO consent_events (
        id, user_id, purpose, decision, policy_version, occurred_at, source, created_at
      ) VALUES ($1, $2, 'review_publication', 'grant', $3, $4, $5, NOW());
    `;
    await this.db.query(consentSql, [
      consentId,
      input.customerId ?? null,
      input.publicationConsent.policyVersion,
      new Date(input.publicationConsent.recordedAt),
      `phone_recorded_by_staff:${caller.staffId}`,
    ]);

    const reviewId = randomUUID();
    const now = new Date();
    const insertSql = `
      INSERT INTO reviews (
        id, product_id, order_item_id, customer_id, rating, display_name, body,
        status, verified_purchase, channel, collected_by_staff_id, publication_consent_id,
        published_at, revision, updated_at, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        'pending', $8, 'phone', $9, $10,
        NULL, 1, $11, $11
      ) RETURNING *;
    `;
    const res = await this.db.query<ReviewRow>(insertSql, [
      reviewId,
      input.productId,
      input.orderItemId ?? null,
      input.customerId ?? null,
      input.rating,
      input.displayName,
      input.body,
      verifiedPurchase,
      caller.staffId,
      consentId,
      now,
    ]);

    const revSql = `
      INSERT INTO review_revisions (
        id, review_id, revision, rating, body, status, changed_by_user_id, reason, created_at
      ) VALUES ($1, $2, 1, $3, $4, 'pending', $5, 'Initial phone review collection', $6);
    `;
    await this.db.query(revSql, [
      randomUUID(),
      reviewId,
      input.rating,
      input.body,
      caller.userId,
      now,
    ]);

    return this.mapToReviewView(res.rows[0]);
  }

  private async createPhoneReviewMem(
    caller: StaffCallerEngagementContext,
    input: PhoneReviewInput,
  ): Promise<ReviewView> {
    let verifiedPurchase = false;

    if (input.orderItemId) {
      const orderLine = this.memoryDeliveredOrderItems.get(input.orderItemId);
      if (!orderLine) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Supplied order item not found for phone review verification',
        });
      }

      if (orderLine.productId !== input.productId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Supplied order item does not match the reviewed product',
        });
      }

      if (orderLine.fulfillmentStatus !== 'delivered') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Supplied order item has status '${orderLine.fulfillmentStatus}', not delivered`,
        });
      }

      if (
        input.customerId &&
        orderLine.customerProfileId &&
        orderLine.customerProfileId !== input.customerId &&
        orderLine.customerId !== input.customerId
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Supplied order item does not belong to specified customer',
        });
      }

      for (const r of this.memoryReviews.values()) {
        if (r.order_item_id === input.orderItemId) {
          throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
            message: 'A review has already been recorded for this order item',
          });
        }
      }

      verifiedPurchase = true;
    }

    const consentId = randomUUID();
    const now = new Date();
    this.memoryConsentEvents.set(consentId, {
      id: consentId,
      userId: input.customerId ?? null,
      purpose: 'review_publication',
      decision: 'grant',
      policyVersion: input.publicationConsent.policyVersion,
      occurredAt: input.publicationConsent.recordedAt,
      source: `phone_recorded_by_staff:${caller.staffId}`,
      evidenceSummary: input.publicationConsent.evidenceSummary,
    });

    const reviewId = randomUUID();
    const row: ReviewRow = {
      id: reviewId,
      product_id: input.productId,
      order_item_id: input.orderItemId ?? null,
      customer_id: input.customerId ?? null,
      collected_by_staff_id: caller.staffId,
      publication_consent_id: consentId,
      rating: input.rating,
      display_name: input.displayName,
      body: input.body,
      status: 'pending',
      verified_purchase: verifiedPurchase,
      channel: 'phone',
      revision: 1,
      published_at: null,
      updated_at: now,
      created_at: now,
    };
    this.memoryReviews.set(reviewId, row);

    const rev: ReviewRevisionRow = {
      id: randomUUID(),
      review_id: reviewId,
      revision: 1,
      rating: input.rating,
      body: input.body,
      status: 'pending',
      changed_by_user_id: caller.userId,
      reason: 'Initial phone review collection',
      created_at: now,
    };
    this.memoryRevisions.set(reviewId, [rev]);

    return this.mapToReviewView(row);
  }

  /**
   * Lists published reviews for a product by slug.
   * Access: Public (P)
   * Cache: C60
   * Calculates rating aggregate metadata and strictly omits private contacts,
   * order IDs, and staff identifiers.
   */
  async listPublicReviews(
    slug: string,
    query: PublicReviewQuery,
  ): Promise<PublicReviewPage> {
    const limit = query.limit ?? ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT;

    if (this.db.isConfigured()) {
      // Find product by slug
      const prodSql = `SELECT product_id AS id FROM product_translations WHERE slug = $1 LIMIT 1;`;
      const prodRes = await this.db.query<{ id: string }>(prodSql, [slug]);
      if (prodRes.rowCount === 0 || !prodRes.rows[0]) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Product with slug '${slug}' not found`,
        });
      }
      const productId = prodRes.rows[0].id;

      // Aggregates
      const aggSql = `
        SELECT
          COUNT(*)::int as total_count,
          COALESCE(AVG(rating), 0) as average_rating,
          COUNT(*) FILTER (WHERE rating = 1)::int as r1,
          COUNT(*) FILTER (WHERE rating = 2)::int as r2,
          COUNT(*) FILTER (WHERE rating = 3)::int as r3,
          COUNT(*) FILTER (WHERE rating = 4)::int as r4,
          COUNT(*) FILTER (WHERE rating = 5)::int as r5
        FROM reviews
        WHERE product_id = $1 AND status = 'published';
      `;
      const aggRes = await this.db.query<{
        total_count: number;
        average_rating: number | string;
        r1: number;
        r2: number;
        r3: number;
        r4: number;
        r5: number;
      }>(aggSql, [productId]);

      const agg = aggRes.rows[0] ?? {
        total_count: 0,
        average_rating: 0,
        r1: 0,
        r2: 0,
        r3: 0,
        r4: 0,
        r5: 0,
      };

      const aggregate: ReviewAggregateSummary = {
        totalCount: agg.total_count,
        averageRating: Math.round(Number(agg.average_rating) * 10) / 10,
        ratingDistribution: {
          '1': agg.r1,
          '2': agg.r2,
          '3': agg.r3,
          '4': agg.r4,
          '5': agg.r5,
        },
      };

      // Page query
      let cursorDate: Date | undefined;
      let cursorId: string | undefined;

      if (query.cursor) {
        try {
          const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
            scope: 'public',
          });
          if (decoded.lastValue !== undefined && decoded.lastId) {
            cursorDate = new Date(String(decoded.lastValue));
            cursorId = decoded.lastId;
          }
        } catch { }
      }

      let pageSql = `
        SELECT id, rating, body, display_name, channel, verified_purchase, published_at
        FROM reviews
        WHERE product_id = $1 AND status = 'published'
      `;
      const params: any[] = [productId];

      if (cursorDate && cursorId) {
        params.push(cursorDate, cursorId);
        pageSql += ` AND (published_at, id) < ($${params.length - 1}, $${params.length})`;
      }

      params.push(limit + 1);
      pageSql += ` ORDER BY published_at DESC, id DESC LIMIT $${params.length};`;

      const listRes = await this.db.query<ReviewRow>(pageSql, params);
      const rows = listRes.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'published_at:desc,id:desc',
          lastValue: last.published_at ? new Date(last.published_at).toISOString() : new Date().toISOString(),
          lastId: last.id,
          scope: 'public',
        });
      }

      const publicRows = pageRows.map((r) => this.mapToPublicReview(r));
      return {
        items: publicRows,
        data: publicRows,
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
          nextCursor,
          hasMore,
          aggregate,
        },
      };
    }

    // In-memory
    let product: InMemProduct | undefined;
    for (const p of this.memoryProducts.values()) {
      if (p.slug === slug) {
        product = p;
        break;
      }
    }

    if (!product) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Product with slug '${slug}' not found`,
      });
    }

    const published = Array.from(this.memoryReviews.values()).filter(
      (r) => r.product_id === product!.id && r.status === 'published',
    );

    const distribution: Record<'1' | '2' | '3' | '4' | '5', number> = {
      '1': 0,
      '2': 0,
      '3': 0,
      '4': 0,
      '5': 0,
    };
    let sumRating = 0;
    for (const r of published) {
      sumRating += r.rating;
      const key = String(r.rating) as '1' | '2' | '3' | '4' | '5';
      if (distribution[key] !== undefined) {
        distribution[key]++;
      }
    }
    const totalCount = published.length;
    const averageRating = totalCount > 0 ? Math.round((sumRating / totalCount) * 10) / 10 : 0;

    const aggregate: ReviewAggregateSummary = {
      averageRating,
      totalCount,
      ratingDistribution: distribution,
    };

    published.sort((a, b) => {
      const aTime = a.published_at ? new Date(a.published_at).getTime() : 0;
      const bTime = b.published_at ? new Date(b.published_at).getTime() : 0;
      if (bTime !== aTime) return bTime - aTime;
      return b.id.localeCompare(a.id);
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
          scope: 'public',
        });
        if (decoded.lastValue !== undefined && decoded.lastId) {
          cursorDate = new Date(String(decoded.lastValue));
          cursorId = decoded.lastId;
        }
      } catch { }
    }

    let filtered = published;
    if (cursorDate && cursorId) {
      const cursorTime = cursorDate.getTime();
      filtered = published.filter((r) => {
        const rTime = r.published_at ? new Date(r.published_at).getTime() : 0;
        if (rTime < cursorTime) return true;
        if (rTime === cursorTime) return r.id.localeCompare(cursorId!) < 0;
        return false;
      });
    }

    const hasMore = filtered.length > limit;
    const pageRows = hasMore ? filtered.slice(0, limit) : filtered;

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'published_at:desc,id:desc',
        lastValue: last.published_at ? new Date(last.published_at).toISOString() : new Date().toISOString(),
        lastId: last.id,
        scope: 'public',
      });
    }

    const publicRows = pageRows.map((r) => this.mapToPublicReview(r));
    return {
      items: publicRows,
      data: publicRows,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
        nextCursor,
        hasMore,
        aggregate,
      },
    };
  }

  /**
   * Lists reviews for administrative triage.
   * Access: Staff (S:engagement.view)
   * Omits private consent evidence from list summary.
   */
  async listAdminReviews(
    query: ReviewListQuery,
  ): Promise<Page<AdminReviewSummaryView>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: ENGAGEMENT_CONSTANTS.LIMITS.DEFAULT_REVIEW_PAGE_LIMIT,
      max: ENGAGEMENT_CONSTANTS.LIMITS.MAX_REVIEW_PAGE_LIMIT,
    });

    let cursorDate: Date | undefined;
    let cursorId: string | undefined;

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
          scope: 'staff',
        });
        if (decoded.lastValue !== undefined && decoded.lastId) {
          cursorDate = new Date(String(decoded.lastValue));
          cursorId = decoded.lastId;
        }
      } catch { }
    }

    if (this.db.isConfigured()) {
      let sql = `SELECT * FROM reviews WHERE 1=1`;
      const params: any[] = [];

      if (query.status) {
        params.push(query.status);
        sql += ` AND status = $${params.length}`;
      }
      if (query.productId) {
        params.push(query.productId);
        sql += ` AND product_id = $${params.length}`;
      }
      if (query.channel) {
        params.push(query.channel);
        sql += ` AND channel = $${params.length}`;
      }

      if (cursorDate && cursorId) {
        params.push(cursorDate, cursorId);
        sql += ` AND (created_at, id) < ($${params.length - 1}, $${params.length})`;
      }

      params.push(limit + 1);
      sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length};`;

      const res = await this.db.query<ReviewRow>(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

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
        data: pageRows.map((r) => this.mapToAdminSummary(r)),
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
    let all = Array.from(this.memoryReviews.values());
    if (query.status) {
      all = all.filter((r) => r.status === query.status);
    }
    if (query.productId) {
      all = all.filter((r) => r.product_id === query.productId);
    }
    if (query.channel) {
      all = all.filter((r) => r.channel === query.channel);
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
      data: pageRows.map((r) => this.mapToAdminSummary(r)),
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
   * Retrieves administrative detail of a single review.
   * Access: Staff (S:engagement.view)
   * Includes consent summary, full revision history, and canonical ETag.
   */
  async getAdminReviewDetail(
    reviewId: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    if (this.db.isConfigured()) {
      return this.getAdminReviewDetailDb(reviewId);
    }
    return this.getAdminReviewDetailMem(reviewId);
  }

  private async getAdminReviewDetailDb(
    reviewId: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    const revSql = `SELECT * FROM reviews WHERE id = $1 LIMIT 1;`;
    const revRes = await this.db.query<ReviewRow>(revSql, [reviewId]);
    if (revRes.rowCount === 0 || !revRes.rows[0]) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }
    const review = revRes.rows[0];

    // Consent summary
    let consentSummary: AdminReviewDetailView['consentSummary'] = null;
    if (review.publication_consent_id) {
      const cSql = `SELECT * FROM consent_events WHERE id = $1 LIMIT 1;`;
      const cRes = await this.db.query<any>(cSql, [review.publication_consent_id]);
      if (cRes.rowCount && cRes.rowCount > 0) {
        const c = cRes.rows[0];
        consentSummary = {
          id: c.id,
          purpose: c.purpose,
          decision: c.decision,
          policyVersion: c.policy_version,
          occurredAt: new Date(c.occurred_at).toISOString(),
          source: c.source,
        };
      }
    }

    // Revisions
    const revsSql = `
      SELECT * FROM review_revisions
      WHERE review_id = $1
      ORDER BY revision ASC;
    `;
    const revsRes = await this.db.query<ReviewRevisionRow>(revsSql, [reviewId]);
    const revisions: ReviewRevisionView[] = revsRes.rows.map((r) => ({
      id: r.id,
      reviewId: r.review_id,
      revision: Number(r.revision),
      rating: r.rating,
      body: r.body,
      status: r.status,
      changedByUserId: r.changed_by_user_id,
      reason: r.reason,
      createdAt: new Date(r.created_at).toISOString(),
    }));

    const view: AdminReviewDetailView = {
      ...this.mapToAdminSummary(review),
      consentSummary,
      revisions,
    };

    const etag = this.computeReviewETag(review);
    return { review: view, etag };
  }

  private async getAdminReviewDetailMem(
    reviewId: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    const review = this.memoryReviews.get(reviewId);
    if (!review) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }

    let consentSummary: AdminReviewDetailView['consentSummary'] = null;
    if (review.publication_consent_id) {
      const c = this.memoryConsentEvents.get(review.publication_consent_id);
      if (c) {
        consentSummary = {
          id: c.id,
          purpose: c.purpose,
          decision: c.decision,
          policyVersion: c.policyVersion,
          occurredAt: c.occurredAt,
          source: c.source,
        };
      }
    }

    const revs = this.memoryRevisions.get(reviewId) ?? [];
    const revisions: ReviewRevisionView[] = revs.map((r) => ({
      id: r.id,
      reviewId: r.review_id,
      revision: Number(r.revision),
      rating: r.rating,
      body: r.body,
      status: r.status,
      changedByUserId: r.changed_by_user_id,
      reason: r.reason,
      createdAt: new Date(r.created_at).toISOString(),
    }));

    const view: AdminReviewDetailView = {
      ...this.mapToAdminSummary(review),
      consentSummary,
      revisions,
    };

    const etag = this.computeReviewETag(review);
    return { review: view, etag };
  }

  /**
   * Updates review contents or rating.
   * Access: Staff (S:engagement.edit)
   * Requires If-Match concurrency header.
   * If rating or body changes on a published review, resets status to 'pending'
   * (material changes require renewed moderation approval).
   * Appends revision history.
   */
  async editAdminReview(
    caller: StaffCallerEngagementContext,
    reviewId: string,
    input: ReviewEditInput,
    ifMatch?: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for editing a review',
      });
    }

    if (this.db.isConfigured()) {
      return this.editAdminReviewDb(caller, reviewId, input, ifMatch);
    }
    return this.editAdminReviewMem(caller, reviewId, input, ifMatch);
  }

  private async editAdminReviewDb(
    caller: StaffCallerEngagementContext,
    reviewId: string,
    input: ReviewEditInput,
    ifMatch: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    const revSql = `SELECT * FROM reviews WHERE id = $1 LIMIT 1;`;
    const revRes = await this.db.query<ReviewRow>(revSql, [reviewId]);
    if (revRes.rowCount === 0 || !revRes.rows[0]) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }
    const current = revRes.rows[0];

    const currentEtag = this.computeReviewETag(current);
    if (this.cleanETag(ifMatch) !== this.cleanETag(currentEtag)) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'Review has been modified by another process. Please re-fetch and retry.',
      });
    }

    const newRating = input.rating !== undefined ? input.rating : current.rating;
    const newBody = input.body !== undefined ? input.body : current.body;
    const newDisplayName =
      input.displayName !== undefined ? input.displayName : current.display_name;

    // Check material edit
    const isMaterialEdit = newRating !== current.rating || newBody !== current.body;
    let newStatus = current.status;
    let publishedAt = current.published_at;

    if (current.status === 'published' && isMaterialEdit) {
      newStatus = 'pending';
      publishedAt = null;
    }

    const newRev = Number(current.revision) + 1;
    const now = new Date();

    const updateSql = `
      UPDATE reviews
      SET rating = $1,
          body = $2,
          display_name = $3,
          status = $4,
          published_at = $5,
          revision = $6,
          updated_at = $7
      WHERE id = $8
      RETURNING *;
    `;
    const updatedRes = await this.db.query<ReviewRow>(updateSql, [
      newRating,
      newBody,
      newDisplayName,
      newStatus,
      publishedAt,
      newRev,
      now,
      reviewId,
    ]);

    const revLogSql = `
      INSERT INTO review_revisions (
        id, review_id, revision, rating, body, status, changed_by_user_id, reason, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);
    `;
    await this.db.query(revLogSql, [
      randomUUID(),
      reviewId,
      newRev,
      newRating,
      newBody,
      newStatus,
      caller.userId,
      input.reason,
      now,
    ]);

    return this.getAdminReviewDetailDb(reviewId);
  }

  private async editAdminReviewMem(
    caller: StaffCallerEngagementContext,
    reviewId: string,
    input: ReviewEditInput,
    ifMatch: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    const current = this.memoryReviews.get(reviewId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }

    const currentEtag = this.computeReviewETag(current);
    if (this.cleanETag(ifMatch) !== this.cleanETag(currentEtag)) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'Review has been modified by another process. Please re-fetch and retry.',
      });
    }

    const newRating = input.rating !== undefined ? input.rating : current.rating;
    const newBody = input.body !== undefined ? input.body : current.body;
    const newDisplayName =
      input.displayName !== undefined ? input.displayName : current.display_name;

    const isMaterialEdit = newRating !== current.rating || newBody !== current.body;
    let newStatus = current.status;
    let publishedAt = current.published_at;

    if (current.status === 'published' && isMaterialEdit) {
      newStatus = 'pending';
      publishedAt = null;
    }

    const newRev = Number(current.revision) + 1;
    const now = new Date();

    current.rating = newRating;
    current.body = newBody;
    current.display_name = newDisplayName;
    current.status = newStatus;
    current.published_at = publishedAt;
    current.revision = newRev;
    current.updated_at = now;

    const revs = this.memoryRevisions.get(reviewId) ?? [];
    revs.push({
      id: randomUUID(),
      review_id: reviewId,
      revision: newRev,
      rating: newRating,
      body: newBody,
      status: newStatus,
      changed_by_user_id: caller.userId,
      reason: input.reason,
      created_at: now,
    });
    this.memoryRevisions.set(reviewId, revs);

    return this.getAdminReviewDetailMem(reviewId);
  }

  /**
   * Moderates a review to published, rejected, or withdrawn.
   * Access: Staff (S:engagement.publish)
   * Requires If-Match concurrency header.
   * Rechecks active publication consent and purchase proof before publishing.
   * Emits review.moderated outbox event.
   */
  async moderateReview(
    caller: StaffCallerEngagementContext,
    reviewId: string,
    input: ReviewModerateInput,
    ifMatch?: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for moderating a review',
      });
    }

    if (this.db.isConfigured()) {
      return this.moderateReviewDb(caller, reviewId, input, ifMatch);
    }
    return this.moderateReviewMem(caller, reviewId, input, ifMatch);
  }

  private async moderateReviewDb(
    caller: StaffCallerEngagementContext,
    reviewId: string,
    input: ReviewModerateInput,
    ifMatch: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    const revSql = `SELECT * FROM reviews WHERE id = $1 LIMIT 1;`;
    const revRes = await this.db.query<ReviewRow>(revSql, [reviewId]);
    if (revRes.rowCount === 0 || !revRes.rows[0]) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }
    const current = revRes.rows[0];

    const currentEtag = this.computeReviewETag(current);
    if (this.cleanETag(ifMatch) !== this.cleanETag(currentEtag)) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'Review has been modified by another process. Please re-fetch and retry.',
      });
    }

    let publishedAt: Date | null = current.published_at ? new Date(current.published_at) : null;

    if (input.status === 'published') {
      if (current.status === 'withdrawn') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cannot publish review because customer consent has been withdrawn',
        });
      }

      // Recheck active consent in consent_events
      if (current.customer_id) {
        // Query latest decision for review_publication
        const consentSql = `
          SELECT decision FROM consent_events
          WHERE user_id = (SELECT user_id FROM customer_profiles WHERE id = $1)
            AND purpose = 'review_publication'
          ORDER BY occurred_at DESC, created_at DESC, id DESC
          LIMIT 1;
        `;
        const consentRes = await this.db.query<{ decision: string }>(consentSql, [
          current.customer_id,
        ]);
        if (consentRes.rowCount && consentRes.rows[0]?.decision === 'withdraw') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Cannot publish review because customer consent has been withdrawn',
          });
        }
      } else if (current.publication_consent_id) {
        const consentSql = `
          SELECT decision FROM consent_events
          WHERE id = $1 LIMIT 1;
        `;
        const consentRes = await this.db.query<{ decision: string }>(consentSql, [
          current.publication_consent_id,
        ]);
        if (consentRes.rowCount && consentRes.rows[0]?.decision === 'withdraw') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Cannot publish review because publication consent has been withdrawn',
          });
        }
      }

      // Recheck verified purchase proof if verified_purchase is true
      if (current.verified_purchase) {
        if (!current.order_item_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Cannot publish verified review without matching delivered order item',
          });
        }
        const itemSql = `
          SELECT oi.id, o.fulfillment_status
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
          WHERE oi.id = $1;
        `;
        const itemRes = await this.db.query<{ id: string; fulfillment_status: string }>(
          itemSql,
          [current.order_item_id],
        );
        if (
          itemRes.rowCount === 0 ||
          itemRes.rows[0]?.fulfillment_status !== 'delivered'
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Order item delivery verification failed upon publication',
          });
        }
      }

      publishedAt = new Date();
    } else {
      publishedAt = null;
    }

    const newRev = Number(current.revision) + 1;
    const now = new Date();

    const updateSql = `
      UPDATE reviews
      SET status = $1,
          published_at = $2,
          revision = $3,
          updated_at = $4
      WHERE id = $5
      RETURNING *;
    `;
    await this.db.query(updateSql, [input.status, publishedAt, newRev, now, reviewId]);

    const revLogSql = `
      INSERT INTO review_revisions (
        id, review_id, revision, rating, body, status, changed_by_user_id, reason, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);
    `;
    await this.db.query(revLogSql, [
      randomUUID(),
      reviewId,
      newRev,
      current.rating,
      current.body,
      input.status,
      caller.userId,
      input.reason,
      now,
    ]);

    // Outbox event
    const eventKey = `review_mod:${reviewId}:${now.getTime()}`;
    const outboxSql = `
      INSERT INTO outbox_events (
        id, event_key, topic, aggregate_type, aggregate_identity,
        payload_version, payload, status, attempt_count, available_at,
        fencing_token, created_at
      ) VALUES ($1, $2, 'review.moderated', 'review', $3, 1, $4, 'pending', 0, $5, 0, $5)
      ON CONFLICT (event_key) DO NOTHING;
    `;
    await this.db.query(outboxSql, [
      randomUUID(),
      eventKey,
      reviewId,
      JSON.stringify({
        reviewId,
        productId: current.product_id,
        status: input.status,
        reason: input.reason,
        moderatedByUserId: caller.userId,
        publishedAt: publishedAt?.toISOString() ?? null,
      }),
      now,
    ]);

    return this.getAdminReviewDetailDb(reviewId);
  }

  private async moderateReviewMem(
    caller: StaffCallerEngagementContext,
    reviewId: string,
    input: ReviewModerateInput,
    ifMatch: string,
  ): Promise<{ review: AdminReviewDetailView; etag: string }> {
    const current = this.memoryReviews.get(reviewId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Review not found',
      });
    }

    const currentEtag = this.computeReviewETag(current);
    if (this.cleanETag(ifMatch) !== this.cleanETag(currentEtag)) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'Review has been modified by another process. Please re-fetch and retry.',
      });
    }

    let publishedAt: Date | null = current.published_at ? new Date(current.published_at) : null;

    if (input.status === 'published') {
      if (current.status === 'withdrawn') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cannot publish review because customer consent has been withdrawn',
        });
      }

      // Recheck active consent in memory
      if (current.customer_id) {
        // Find consent events for user
        const customerEvents = Array.from(this.memoryConsentEvents.values()).filter(
          (c) =>
            (c.userId === current.customer_id || c.customerProfileId === current.customer_id) &&
            c.purpose === 'review_publication',
        );
        customerEvents.sort(
          (a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
        );
        if (customerEvents.length > 0 && customerEvents[0].decision === 'withdraw') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Cannot publish review because customer consent has been withdrawn',
          });
        }
      } else if (current.publication_consent_id) {
        const c = this.memoryConsentEvents.get(current.publication_consent_id);
        if (c && c.decision === 'withdraw') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Cannot publish review because publication consent has been withdrawn',
          });
        }
      }

      if (current.verified_purchase) {
        if (!current.order_item_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Cannot publish verified review without matching delivered order item',
          });
        }
        const item = this.memoryDeliveredOrderItems.get(current.order_item_id);
        if (!item || item.fulfillmentStatus !== 'delivered') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Order item delivery verification failed upon publication',
          });
        }
      }

      publishedAt = new Date();
    } else {
      publishedAt = null;
    }

    const newRev = Number(current.revision) + 1;
    const now = new Date();

    current.status = input.status;
    current.published_at = publishedAt;
    current.revision = newRev;
    current.updated_at = now;

    const revs = this.memoryRevisions.get(reviewId) ?? [];
    revs.push({
      id: randomUUID(),
      review_id: reviewId,
      revision: newRev,
      rating: current.rating,
      body: current.body,
      status: input.status,
      changed_by_user_id: caller.userId,
      reason: input.reason,
      created_at: now,
    });
    this.memoryRevisions.set(reviewId, revs);

    this.memoryOutbox.set(randomUUID(), {
      aggregateType: 'review',
      aggregateId: reviewId,
      eventType: 'review.moderated',
      payload: {
        reviewId,
        productId: current.product_id,
        status: input.status,
        reason: input.reason,
        moderatedByUserId: caller.userId,
        publishedAt: publishedAt?.toISOString() ?? null,
      },
    });

    return this.getAdminReviewDetailMem(reviewId);
  }

  // ---------------------------------------------------------------------------
  // Mapping & Utility Helpers
  // ---------------------------------------------------------------------------

  computeReviewETag(review: ReviewRow): string {
    const state = {
      id: review.id,
      revision: Number(review.revision),
      status: review.status,
      rating: review.rating,
      body: review.body,
      displayName: review.display_name,
      updatedAt: new Date(review.updated_at).toISOString(),
    };
    return this.etagService.computeStateETag('review', review.id, state);
  }

  private cleanETag(etag: string): string {
    return etag.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  }

  private mapToReviewView(row: ReviewRow): ReviewView {
    return {
      id: row.id,
      productId: row.product_id,
      orderItemId: row.order_item_id,
      rating: row.rating,
      displayName: row.display_name,
      body: row.body,
      channel: row.channel,
      verifiedPurchase: row.verified_purchase,
      status: row.status,
      publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private mapToPublicReview(row: ReviewRow): PublicReview {
    return {
      id: row.id,
      rating: row.rating,
      displayName: row.display_name,
      body: row.body,
      channel: row.channel,
      verifiedPurchase: row.verified_purchase,
      publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null,
    };
  }

  private mapToAdminSummary(row: ReviewRow): AdminReviewSummaryView {
    return {
      id: row.id,
      productId: row.product_id,
      orderItemId: row.order_item_id,
      customerId: row.customer_id,
      collectedByStaffId: row.collected_by_staff_id,
      rating: row.rating,
      displayName: row.display_name,
      body: row.body,
      channel: row.channel,
      verifiedPurchase: row.verified_purchase,
      status: row.status,
      revision: Number(row.revision),
      publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}
