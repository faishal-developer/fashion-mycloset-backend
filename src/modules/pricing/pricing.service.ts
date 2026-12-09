import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import {
  parseMoney,
  formatMoney,
  applyPercentageDiscount,
} from '../platform/finance/money.util.js';
import {
  allocateLargestRemainder,
  type AllocationItem,
} from '../platform/finance/allocation.util.js';
import { PricingValidatorService } from './pricing-validator.service.js';
import { PRICING_CONSTANTS, UUID_REGEX } from './pricing.constants.js';
import type {
  AppliedPromotionSnapshot,
  ClaimStatus,
  CouponClaimRecord,
  CouponClaimResult,
  CouponCustomerRecord,
  CouponEvaluationResult,
  CouponInput,
  CouponPatchInput,
  CouponQuery,
  CouponRecord,
  CouponStatus,
  CouponView,
  CustomerScope,
  DeliveryPolicy,
  DeliveryPricingBreakdown,
  LineDiscountAllocation,
  PricingCalculationResult,
  PricingContext,
  PricingLineItem,
  PricingPreview,
  PromotionInput,
  PromotionPatchInput,
  PromotionPreviewInput,
  PromotionQuery,
  PromotionRecord,
  PromotionTargetRecord,
  PromotionTargetView,
  PromotionTierInput,
  PromotionTierRecord,
  PromotionTierView,
  PromotionView,
  TargetKind,
} from './pricing.types.js';

@Injectable()
export class PricingService {
  private readonly logger = new Logger(PricingService.name);

  // In-memory fallback stores for test isolation and environments without live DB
  private readonly memoryPromotions = new Map<string, PromotionRecord>();
  private readonly memoryTargets = new Map<string, PromotionTargetRecord[]>();
  private readonly memoryTiers = new Map<string, PromotionTierRecord[]>();
  private readonly memoryVariants = new Map<
    string,
    {
      priceMinor: string;
      weightGrams: number | null;
      productId: string;
      categoryId: string;
      collectionIds?: string[];
    }
  >();
  private readonly memoryZones = new Map<
    string,
    { id: string; code: string; name: string }
  >();
  private readonly memoryRates = new Map<
    string,
    {
      id: string;
      zoneId: string;
      methodCode: string;
      baseMinor: string;
      perKgMinor: string;
      codFeeMinor: string;
      freeThresholdMinor: string | null;
      active: boolean;
    }
  >();
  private readonly memoryCoupons = new Map<string, CouponRecord>();
  private readonly memoryCouponCustomers = new Map<string, string[]>();
  private readonly memoryCouponClaims = new Map<string, CouponClaimRecord>();
  private readonly memoryCustomers = new Map<
    string,
    { id: string; status: string }
  >();
  private readonly memoryCategories = new Map<
    string,
    { id: string; parent_id: string | null }
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly validator: PricingValidatorService,
  ) {}

  /**
   * Resets in-memory stores for isolated unit/integration tests.
   */
  public resetMemoryStore(): void {
    this.memoryPromotions.clear();
    this.memoryTargets.clear();
    this.memoryTiers.clear();
    this.memoryVariants.clear();
    this.memoryZones.clear();
    this.memoryRates.clear();
    this.memoryCoupons.clear();
    this.memoryCouponCustomers.clear();
    this.memoryCouponClaims.clear();
    this.memoryCustomers.clear();
    this.memoryCategories.clear();
  }

  public seedMemoryCategory(id: string, parentId: string | null = null): void {
    this.memoryCategories.set(id, { id, parent_id: parentId });
  }

  /**
   * Seed helper for tests.
   */
  public seedMemoryCoupon(
    coupon: CouponRecord,
    customerIds: string[] = [],
  ): void {
    this.memoryCoupons.set(coupon.id, { ...coupon });
    if (customerIds.length > 0) {
      this.memoryCouponCustomers.set(coupon.id, [...customerIds]);
    }
  }

  public seedMemoryCouponClaim(claim: CouponClaimRecord): void {
    this.memoryCouponClaims.set(claim.id, { ...claim });
  }

  public seedMemoryCustomer(customerId: string, status = 'active'): void {
    this.memoryCustomers.set(customerId, { id: customerId, status });
  }

  /**
   * Seed helper for tests.
   */
  public seedMemoryPromotion(
    record: PromotionRecord,
    targets: PromotionTargetRecord[] = [],
    tiers: PromotionTierRecord[] = [],
  ): void {
    this.memoryPromotions.set(record.id, { ...record });
    this.memoryTargets.set(
      record.id,
      targets.map((t) => ({ ...t })),
    );
    this.memoryTiers.set(
      record.id,
      tiers.map((t) => ({ ...t })),
    );
  }

  public seedMemoryTier(record: PromotionTierRecord): void {
    const list = this.memoryTiers.get(record.promotion_id) ?? [];
    list.push({ ...record });
    this.memoryTiers.set(record.promotion_id, list);
  }

  public seedMemoryVariant(
    variantId: string,
    data: {
      priceMinor: string;
      weightGrams: number | null;
      productId: string;
      categoryId: string;
      collectionIds?: string[];
    },
  ): void {
    this.memoryVariants.set(variantId, { ...data });
  }

  public seedMemoryZone(zone: {
    id: string;
    code: string;
    name: string;
  }): void {
    this.memoryZones.set(zone.id, { ...zone });
  }

  public seedMemoryRate(rate: {
    id: string;
    zoneId: string;
    methodCode: string;
    baseMinor: string;
    perKgMinor: string;
    codFeeMinor: string;
    freeThresholdMinor: string | null;
    active: boolean;
  }): void {
    this.memoryRates.set(rate.id, { ...rate });
  }

  private formatIsoDate(val: string | Date | null | undefined): string {
    if (!val) return '';
    return val instanceof Date
      ? val.toISOString()
      : new Date(val).toISOString();
  }

  private formatOptionalIsoDate(
    val: string | Date | null | undefined,
  ): string | null {
    if (!val) return null;
    return val instanceof Date
      ? val.toISOString()
      : new Date(val).toISOString();
  }

  /**
   * Converts database/memory records to a PromotionView.
   */
  private mapToView(
    record: PromotionRecord,
    targetRecords: PromotionTargetRecord[],
    tierRecords: PromotionTierRecord[] = [],
  ): PromotionView {
    const targets: PromotionTargetView[] = targetRecords.map((t) => {
      let kind: TargetKind = 'product';
      let targetId = t.product_id ?? '';
      if (t.category_id) {
        kind = 'category';
        targetId = t.category_id;
      } else if (t.collection_id) {
        kind = 'collection';
        targetId = t.collection_id;
      }
      return {
        id: t.id,
        promotionId: t.promotion_id,
        kind,
        targetId,
        createdAt: this.formatIsoDate(t.created_at),
      };
    });

    const tiers: PromotionTierView[] = tierRecords.map((t) => ({
      id: t.id,
      promotionId: t.promotion_id,
      minQuantity: t.min_quantity,
      benefitType: t.benefit_type,
      amountMinor: t.amount_minor !== null ? String(t.amount_minor) : null,
      percentage: t.percentage !== null ? String(t.percentage) : null,
      createdAt: this.formatIsoDate(t.created_at),
    }));

    return {
      id: record.id,
      name: record.name,
      triggerType: record.trigger_type,
      benefitType: record.benefit_type,
      startsAt: this.formatIsoDate(record.starts_at),
      endsAt: this.formatOptionalIsoDate(record.ends_at),
      amountMinor:
        record.amount_minor !== null ? String(record.amount_minor) : null,
      percentage: record.percentage !== null ? String(record.percentage) : null,
      minSubtotalMinor: String(record.min_subtotal_minor ?? '0'),
      minQuantity: Number(record.min_quantity ?? 1),
      maxDiscountMinor:
        record.max_discount_minor !== null
          ? String(record.max_discount_minor)
          : null,
      targetScope: record.target_scope,
      targets,
      tiers: tiers.length > 0 ? tiers : undefined,
      deliveryPolicy: record.delivery_policy,
      stackingGroup: record.stacking_group ?? null,
      stackable: Boolean(record.stackable),
      priority: Number(record.priority ?? 0),
      ruleVersion: Number(record.rule_version ?? 1),
      status: record.status,
      updatedAt: this.formatIsoDate(record.updated_at),
      createdAt: this.formatIsoDate(record.created_at),
    };
  }

  /**
   * Converts database/memory records to a CouponView.
   */
  private mapCouponToView(
    record: CouponRecord,
    customerIds: string[] = [],
    claimedCount = 0,
    redeemedCount = 0,
  ): CouponView {
    return {
      id: record.id,
      promotionId: record.promotion_id,
      campaignId: record.campaign_id,
      code: record.code_normalized,
      maxRedemptions: record.max_redemptions,
      perCustomerLimit: record.per_customer_limit,
      customerScope: record.customer_scope,
      customerIds:
        record.customer_scope === 'selected' ? [...customerIds] : undefined,
      expiresAt: this.formatOptionalIsoDate(record.expires_at),
      status: record.status,
      claimedCount,
      redeemedCount,
      updatedAt: this.formatIsoDate(record.updated_at),
      createdAt: this.formatIsoDate(record.created_at),
    };
  }

  /**
   * Computes a strong ETag for a coupon aggregate state.
   */
  private computeCouponETag(coupon: CouponRecord): string {
    return this.etagService.computeStateETag('coupon', coupon.id, {
      id: coupon.id,
      promotion_id: coupon.promotion_id,
      campaign_id: coupon.campaign_id,
      code_normalized: coupon.code_normalized,
      max_redemptions: coupon.max_redemptions,
      per_customer_limit: coupon.per_customer_limit,
      customer_scope: coupon.customer_scope,
      expires_at: this.formatOptionalIsoDate(coupon.expires_at),
      status: coupon.status,
      updated_at: this.formatIsoDate(coupon.updated_at),
    });
  }

  /**
   * Asserts staff has a required permission.
   */
  private assertPermission(
    authority: EffectiveStaffAuthority,
    permissionCode: string,
  ): void {
    if (authority.isSuperAdmin) {
      return;
    }
    if (!authority.hasPermission(permissionCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: `Forbidden: requires permission ${permissionCode}`,
        details: [
          {
            field: 'permission',
            code: 'FORBIDDEN',
            message: `Requires ${permissionCode}`,
          },
        ],
      });
    }
  }

  /**
   * Lists promotions with cursor pagination and optional triggerType and status filters.
   * Access: promotions.view
   */
  public async listPromotions(
    rawQuery: unknown,
    authority: EffectiveStaffAuthority,
  ): Promise<Page<PromotionView>> {
    this.assertPermission(authority, 'promotions.view');
    const query = this.validator.validatePromotionQuery(rawQuery);
    const limit = query.limit ?? PRICING_CONSTANTS.DEFAULT_LIMIT;

    if (this.db.isConfigured()) {
      let cursorCreatedAt: string | null = null;
      let cursorId: string | null = null;

      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'created_at:desc,id:desc',
            filters: {
              triggerType: query.triggerType ?? null,
              status: query.status ?? null,
            },
          },
        );
        cursorCreatedAt = String(decoded.lastValue);
        cursorId = decoded.lastId;
      }

      const conditions: string[] = [];
      const params: unknown[] = [];
      let paramIdx = 1;

      if (query.triggerType) {
        conditions.push(`trigger_type = $${paramIdx++}`);
        params.push(query.triggerType);
      }
      if (query.status) {
        conditions.push(`status = $${paramIdx++}`);
        params.push(query.status);
      }
      if (cursorCreatedAt && cursorId) {
        conditions.push(`(created_at, id) < ($${paramIdx++}, $${paramIdx++})`);
        params.push(cursorCreatedAt, cursorId);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const sql = `
        SELECT * FROM promotions
        ${whereClause}
        ORDER BY created_at DESC, id DESC
        LIMIT $${paramIdx};
      `;
      params.push(limit + 1);

      const res = await this.db.query<PromotionRecord>(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      // Batch load targets and tiers for returned promotions
      const promotionIds = pageRows.map((r) => r.id);
      const targetMap = new Map<string, PromotionTargetRecord[]>();
      const tierMap = new Map<string, PromotionTierRecord[]>();

      if (promotionIds.length > 0) {
        const targetRes = await this.db.query<PromotionTargetRecord>(
          `SELECT * FROM promotion_targets WHERE promotion_id = ANY($1) ORDER BY created_at ASC;`,
          [promotionIds],
        );
        for (const t of targetRes.rows) {
          const arr = targetMap.get(t.promotion_id) ?? [];
          arr.push(t);
          targetMap.set(t.promotion_id, arr);
        }

        const tierRes = await this.db.query<PromotionTierRecord>(
          `SELECT * FROM promotion_tiers WHERE promotion_id = ANY($1) ORDER BY min_quantity ASC;`,
          [promotionIds],
        );
        for (const t of tierRes.rows) {
          const arr = tierMap.get(t.promotion_id) ?? [];
          arr.push(t);
          tierMap.set(t.promotion_id, arr);
        }
      }

      const items: PromotionView[] = pageRows.map((row) =>
        this.mapToView(
          row,
          targetMap.get(row.id) ?? [],
          tierMap.get(row.id) ?? [],
        ),
      );

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue: this.formatIsoDate(last.created_at),
          lastId: last.id,
          filters: {
            triggerType: query.triggerType ?? null,
            status: query.status ?? null,
          },
        });
      }

      return {
        data: items,
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }

    // In-memory fallback
    let all = Array.from(this.memoryPromotions.values());
    if (query.triggerType) {
      all = all.filter((p) => p.trigger_type === query.triggerType);
    }
    if (query.status) {
      all = all.filter((p) => p.status === query.status);
    }

    // Sort by created_at DESC, id DESC
    all.sort((a, b) => {
      const timeA = new Date(a.created_at).getTime();
      const timeB = new Date(b.created_at).getTime();
      if (timeB !== timeA) return timeB - timeA;
      return b.id.localeCompare(a.id);
    });

    let startIndex = 0;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters: {
          triggerType: query.triggerType ?? null,
          status: query.status ?? null,
        },
      });
      const idx = all.findIndex((p) => p.id === decoded.lastId);
      if (idx !== -1) {
        startIndex = idx + 1;
      }
    }

    const pageRows = all.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < all.length;

    const items: PromotionView[] = pageRows.map((p) =>
      this.mapToView(
        p,
        this.memoryTargets.get(p.id) ?? [],
        this.memoryTiers.get(p.id) ?? [],
      ),
    );

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: last.createdAt,
        lastId: last.id,
        filters: {
          triggerType: query.triggerType ?? null,
          status: query.status ?? null,
        },
      });
    }

    return {
      data: items,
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
   * Retrieves a single promotion by ID with strong ETag and populated targets.
   * Access: promotions.view
   */
  public async getPromotionById(
    promotionId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ promotion: PromotionView; etag: string }> {
    this.assertPermission(authority, 'promotions.view');

    if (!UUID_REGEX.test(promotionId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Promotion not found: invalid ID ${promotionId}`,
      });
    }

    if (this.db.isConfigured()) {
      const res = await this.db.query<PromotionRecord>(
        'SELECT * FROM promotions WHERE id = $1',
        [promotionId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Promotion ${promotionId} not found`,
        });
      }
      const record = res.rows[0];
      const targetRes = await this.db.query<PromotionTargetRecord>(
        'SELECT * FROM promotion_targets WHERE promotion_id = $1 ORDER BY created_at ASC',
        [promotionId],
      );
      const tierRes = await this.db.query<PromotionTierRecord>(
        'SELECT * FROM promotion_tiers WHERE promotion_id = $1 ORDER BY min_quantity ASC',
        [promotionId],
      );
      const view = this.mapToView(record, targetRes.rows, tierRes.rows);
      const etag = this.etagService.computeRevisionETag(
        'promotion',
        promotionId,
        view.ruleVersion,
      );
      return { promotion: view, etag };
    }

    // In-memory fallback
    const record = this.memoryPromotions.get(promotionId);
    if (!record) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Promotion ${promotionId} not found`,
      });
    }
    const targets = this.memoryTargets.get(promotionId) ?? [];
    const tiers = this.memoryTiers.get(promotionId) ?? [];
    const view = this.mapToView(record, targets, tiers);
    const etag = this.etagService.computeRevisionETag(
      'promotion',
      promotionId,
      view.ruleVersion,
    );
    return { promotion: view, etag };
  }

  /**
   * Creates a new promotion with targets.
   * Access: promotions.create
   */
  public async createPromotion(
    rawInput: unknown,
    authority: EffectiveStaffAuthority,
  ): Promise<{ promotion: PromotionView; etag: string }> {
    this.assertPermission(authority, 'promotions.create');
    const input: PromotionInput =
      this.validator.validateCreatePromotionInput(rawInput);

    const promotionId = randomUUID();
    const nowIso = new Date().toISOString();
    const ruleVersion = PRICING_CONSTANTS.DEFAULT_RULE_VERSION;

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        const insertSql = `
          INSERT INTO promotions (
            id, name, trigger_type, benefit_type, amount_minor, percentage,
            min_subtotal_minor, min_quantity, max_discount_minor, target_scope,
            delivery_policy, stacking_group, stackable, priority, starts_at,
            ends_at, rule_version, status, updated_at, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10,
            $11, $12, $13, $14, $15,
            $16, $17, $18, NOW(), NOW()
          ) RETURNING *;
        `;
        const params = [
          promotionId,
          input.name,
          input.triggerType,
          input.benefitType,
          input.amountMinor ? BigInt(input.amountMinor) : null,
          input.percentage ? input.percentage : null,
          BigInt(input.minSubtotalMinor ?? '0'),
          input.minQuantity ?? 1,
          input.maxDiscountMinor ? BigInt(input.maxDiscountMinor) : null,
          input.targetScope ?? 'all',
          input.deliveryPolicy ?? 'none',
          input.stackingGroup ?? null,
          input.stackable ?? false,
          input.priority ?? 0,
          input.startsAt,
          input.endsAt ?? null,
          ruleVersion,
          input.status ?? 'draft',
        ];

        const res = await ctx.client.query<PromotionRecord>(insertSql, params);
        const record = res.rows[0];

        // Insert targets if any
        const targetRecords: PromotionTargetRecord[] = [];
        if (input.targets && input.targets.length > 0) {
          for (const t of input.targets) {
            const targetId = randomUUID();
            const pId = t.kind === 'product' ? t.targetId : null;
            const cId = t.kind === 'category' ? t.targetId : null;
            const colId = t.kind === 'collection' ? t.targetId : null;

            const tRes = await ctx.client.query<PromotionTargetRecord>(
              `INSERT INTO promotion_targets (id, promotion_id, product_id, category_id, collection_id, created_at)
               VALUES ($1, $2, $3, $4, $5, NOW()) RETURNING *;`,
              [targetId, promotionId, pId, cId, colId],
            );
            targetRecords.push(tRes.rows[0]);
          }
        }

        // Insert tiers if any
        const tierRecords: PromotionTierRecord[] = [];
        if (input.tiers && input.tiers.length > 0) {
          for (const tier of input.tiers) {
            const tierId = randomUUID();
            const amt =
              tier.benefitType === 'fixed' && tier.amountMinor
                ? BigInt(tier.amountMinor)
                : null;
            const pct =
              tier.benefitType === 'percentage' && tier.percentage
                ? tier.percentage
                : null;
            const tRes = await ctx.client.query<PromotionTierRecord>(
              `INSERT INTO promotion_tiers (id, promotion_id, min_quantity, benefit_type, amount_minor, percentage, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING *;`,
              [
                tierId,
                promotionId,
                tier.minQuantity,
                tier.benefitType,
                amt,
                pct,
              ],
            );
            tierRecords.push(tRes.rows[0]);
          }
        }

        await ctx.recordAudit({
          action: 'promotion.create',
          resourceType: 'promotion',
          resourceIdentity: promotionId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          beforeRedacted: null,
          afterRedacted: {
            id: record.id,
            name: record.name,
            triggerType: record.trigger_type,
            benefitType: record.benefit_type,
            status: record.status,
          },
          correlationId: randomUUID(),
        });

        const view = this.mapToView(record, targetRecords, tierRecords);
        const etag = this.etagService.computeRevisionETag(
          'promotion',
          promotionId,
          view.ruleVersion,
        );
        return { promotion: view, etag };
      });
    }

    // In-memory fallback
    const targetRecords: PromotionTargetRecord[] = (input.targets ?? []).map(
      (t) => ({
        id: randomUUID(),
        promotion_id: promotionId,
        product_id: t.kind === 'product' ? t.targetId : null,
        category_id: t.kind === 'category' ? t.targetId : null,
        collection_id: t.kind === 'collection' ? t.targetId : null,
        created_at: nowIso,
      }),
    );

    const tierRecords: PromotionTierRecord[] = (input.tiers ?? []).map((t) => ({
      id: randomUUID(),
      promotion_id: promotionId,
      min_quantity: t.minQuantity,
      benefit_type: t.benefitType,
      amount_minor:
        t.benefitType === 'fixed' && t.amountMinor
          ? String(t.amountMinor)
          : null,
      percentage:
        t.benefitType === 'percentage' && t.percentage
          ? String(t.percentage)
          : null,
      created_at: nowIso,
    }));

    const record: PromotionRecord = {
      id: promotionId,
      name: input.name,
      trigger_type: input.triggerType,
      benefit_type: input.benefitType,
      amount_minor: input.amountMinor ? String(input.amountMinor) : null,
      percentage: input.percentage ? String(input.percentage) : null,
      min_subtotal_minor: String(input.minSubtotalMinor ?? '0'),
      min_quantity: Number(input.minQuantity ?? 1),
      max_discount_minor: input.maxDiscountMinor
        ? String(input.maxDiscountMinor)
        : null,
      target_scope: input.targetScope ?? 'all',
      delivery_policy: input.deliveryPolicy ?? 'none',
      stacking_group: input.stackingGroup ?? null,
      stackable: Boolean(input.stackable),
      priority: Number(input.priority ?? 0),
      starts_at: input.startsAt,
      ends_at: input.endsAt ?? null,
      rule_version: ruleVersion,
      status: input.status ?? 'draft',
      updated_at: nowIso,
      created_at: nowIso,
    };

    this.memoryPromotions.set(promotionId, record);
    this.memoryTargets.set(promotionId, targetRecords);
    this.memoryTiers.set(promotionId, tierRecords);

    const view = this.mapToView(record, targetRecords, tierRecords);
    const etag = this.etagService.computeRevisionETag(
      'promotion',
      promotionId,
      view.ruleVersion,
    );
    return { promotion: view, etag };
  }

  /**
   * Partially updates a promotion, validating with If-Match and incrementing rule_version.
   * Access: promotions.edit
   */
  public async updatePromotion(
    promotionId: string,
    rawPatch: unknown,
    ifMatchHeader: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ promotion: PromotionView; etag: string }> {
    this.assertPermission(authority, 'promotions.edit');

    if (!UUID_REGEX.test(promotionId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Promotion not found: invalid ID ${promotionId}`,
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        const lockRes = await ctx.client.query<PromotionRecord>(
          'SELECT * FROM promotions WHERE id = $1 FOR UPDATE;',
          [promotionId],
        );
        if (lockRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Promotion ${promotionId} not found`,
          });
        }
        const current = lockRes.rows[0];

        const targetRes = await ctx.client.query<PromotionTargetRecord>(
          'SELECT * FROM promotion_targets WHERE promotion_id = $1 ORDER BY created_at ASC;',
          [promotionId],
        );
        const currentTargets = targetRes.rows;

        const tierRes = await ctx.client.query<PromotionTierRecord>(
          'SELECT * FROM promotion_tiers WHERE promotion_id = $1 ORDER BY min_quantity ASC;',
          [promotionId],
        );
        const currentTiers = tierRes.rows;

        const currentETag = this.etagService.computeRevisionETag(
          'promotion',
          promotionId,
          current.rule_version,
        );
        this.etagService.validateIfMatch(ifMatchHeader, currentETag);

        const validated: PromotionInput =
          this.validator.validatePatchPromotionInput(
            rawPatch,
            current,
            currentTargets,
          );

        const newRuleVersion = current.rule_version + 1;

        const updateSql = `
          UPDATE promotions SET
            name = $1,
            trigger_type = $2,
            benefit_type = $3,
            amount_minor = $4,
            percentage = $5,
            min_subtotal_minor = $6,
            min_quantity = $7,
            max_discount_minor = $8,
            target_scope = $9,
            delivery_policy = $10,
            stacking_group = $11,
            stackable = $12,
            priority = $13,
            starts_at = $14,
            ends_at = $15,
            rule_version = $16,
            status = $17,
            updated_at = NOW()
          WHERE id = $18
          RETURNING *;
        `;
        const params = [
          validated.name,
          validated.triggerType,
          validated.benefitType,
          validated.amountMinor ? BigInt(validated.amountMinor) : null,
          validated.percentage ? validated.percentage : null,
          BigInt(validated.minSubtotalMinor ?? '0'),
          validated.minQuantity ?? 1,
          validated.maxDiscountMinor
            ? BigInt(validated.maxDiscountMinor)
            : null,
          validated.targetScope ?? 'all',
          validated.deliveryPolicy ?? 'none',
          validated.stackingGroup ?? null,
          validated.stackable ?? false,
          validated.priority ?? 0,
          validated.startsAt,
          validated.endsAt ?? null,
          newRuleVersion,
          validated.status ?? current.status,
          promotionId,
        ];

        const updatedRes = await ctx.client.query<PromotionRecord>(
          updateSql,
          params,
        );
        const updatedRecord = updatedRes.rows[0];

        // Replace targets if targets was supplied or targetScope is 'all'
        let updatedTargets: PromotionTargetRecord[] = currentTargets;
        const patchRaw = rawPatch as Record<string, unknown>;
        if (
          patchRaw.targets !== undefined ||
          patchRaw.targetScope !== undefined
        ) {
          await ctx.client.query(
            'DELETE FROM promotion_targets WHERE promotion_id = $1;',
            [promotionId],
          );
          updatedTargets = [];

          if (
            validated.targetScope === 'selected' &&
            validated.targets &&
            validated.targets.length > 0
          ) {
            for (const t of validated.targets) {
              const targetId = randomUUID();
              const pId = t.kind === 'product' ? t.targetId : null;
              const cId = t.kind === 'category' ? t.targetId : null;
              const colId = t.kind === 'collection' ? t.targetId : null;

              const tRes = await ctx.client.query<PromotionTargetRecord>(
                `INSERT INTO promotion_targets (id, promotion_id, product_id, category_id, collection_id, created_at)
                 VALUES ($1, $2, $3, $4, $5, NOW()) RETURNING *;`,
                [targetId, promotionId, pId, cId, colId],
              );
              updatedTargets.push(tRes.rows[0]);
            }
          }
        }

        // Replace tiers if tiers was supplied
        let updatedTiers: PromotionTierRecord[] = currentTiers;
        if (patchRaw.tiers !== undefined) {
          await ctx.client.query(
            'DELETE FROM promotion_tiers WHERE promotion_id = $1;',
            [promotionId],
          );
          updatedTiers = [];

          if (validated.tiers && validated.tiers.length > 0) {
            for (const tier of validated.tiers) {
              const tierId = randomUUID();
              const amt =
                tier.benefitType === 'fixed' && tier.amountMinor
                  ? BigInt(tier.amountMinor)
                  : null;
              const pct =
                tier.benefitType === 'percentage' && tier.percentage
                  ? tier.percentage
                  : null;

              const tRes = await ctx.client.query<PromotionTierRecord>(
                `INSERT INTO promotion_tiers (id, promotion_id, min_quantity, benefit_type, amount_minor, percentage, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING *;`,
                [
                  tierId,
                  promotionId,
                  tier.minQuantity,
                  tier.benefitType,
                  amt,
                  pct,
                ],
              );
              updatedTiers.push(tRes.rows[0]);
            }
          }
        }

        await ctx.recordAudit({
          action: 'promotion.update',
          resourceType: 'promotion',
          resourceIdentity: promotionId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          beforeRedacted: {
            name: current.name,
            ruleVersion: current.rule_version,
            status: current.status,
          },
          afterRedacted: {
            name: updatedRecord.name,
            ruleVersion: updatedRecord.rule_version,
            status: updatedRecord.status,
          },
          correlationId: randomUUID(),
        });

        const view = this.mapToView(
          updatedRecord,
          updatedTargets,
          updatedTiers,
        );
        const etag = this.etagService.computeRevisionETag(
          'promotion',
          promotionId,
          view.ruleVersion,
        );
        return { promotion: view, etag };
      });
    }

    // In-memory fallback
    const current = this.memoryPromotions.get(promotionId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Promotion ${promotionId} not found`,
      });
    }
    const currentTargets = this.memoryTargets.get(promotionId) ?? [];
    const currentTiers = this.memoryTiers.get(promotionId) ?? [];

    const currentETag = this.etagService.computeRevisionETag(
      'promotion',
      promotionId,
      current.rule_version,
    );
    this.etagService.validateIfMatch(ifMatchHeader, currentETag);

    const validated: PromotionInput =
      this.validator.validatePatchPromotionInput(
        rawPatch,
        current,
        currentTargets,
      );

    const nowIso = new Date().toISOString();
    const newRuleVersion = current.rule_version + 1;

    let updatedTargets: PromotionTargetRecord[] = currentTargets;
    const patchRaw = rawPatch as Record<string, unknown>;
    if (patchRaw.targets !== undefined || patchRaw.targetScope !== undefined) {
      if (
        validated.targetScope === 'selected' &&
        validated.targets &&
        validated.targets.length > 0
      ) {
        updatedTargets = validated.targets.map((t) => ({
          id: randomUUID(),
          promotion_id: promotionId,
          product_id: t.kind === 'product' ? t.targetId : null,
          category_id: t.kind === 'category' ? t.targetId : null,
          collection_id: t.kind === 'collection' ? t.targetId : null,
          created_at: nowIso,
        }));
      } else {
        updatedTargets = [];
      }
      this.memoryTargets.set(promotionId, updatedTargets);
    }

    let updatedTiers: PromotionTierRecord[] = currentTiers;
    if (patchRaw.tiers !== undefined) {
      if (validated.tiers && validated.tiers.length > 0) {
        updatedTiers = validated.tiers.map((t) => ({
          id: randomUUID(),
          promotion_id: promotionId,
          min_quantity: t.minQuantity,
          benefit_type: t.benefitType,
          amount_minor:
            t.benefitType === 'fixed' && t.amountMinor
              ? String(t.amountMinor)
              : null,
          percentage:
            t.benefitType === 'percentage' && t.percentage
              ? String(t.percentage)
              : null,
          created_at: nowIso,
        }));
      } else {
        updatedTiers = [];
      }
      this.memoryTiers.set(promotionId, updatedTiers);
    }

    const updatedRecord: PromotionRecord = {
      ...current,
      name: validated.name,
      trigger_type: validated.triggerType,
      benefit_type: validated.benefitType,
      amount_minor: validated.amountMinor
        ? String(validated.amountMinor)
        : null,
      percentage: validated.percentage ? String(validated.percentage) : null,
      min_subtotal_minor: String(validated.minSubtotalMinor ?? '0'),
      min_quantity: Number(validated.minQuantity ?? 1),
      max_discount_minor: validated.maxDiscountMinor
        ? String(validated.maxDiscountMinor)
        : null,
      target_scope: validated.targetScope ?? 'all',
      delivery_policy: validated.deliveryPolicy ?? 'none',
      stacking_group: validated.stackingGroup ?? null,
      stackable: Boolean(validated.stackable),
      priority: Number(validated.priority ?? 0),
      starts_at: validated.startsAt,
      ends_at: validated.endsAt ?? null,
      rule_version: newRuleVersion,
      status: validated.status ?? current.status,
      updated_at: nowIso,
    };

    this.memoryPromotions.set(promotionId, updatedRecord);

    const view = this.mapToView(updatedRecord, updatedTargets, updatedTiers);
    const etag = this.etagService.computeRevisionETag(
      'promotion',
      promotionId,
      view.ruleVersion,
    );
    return { promotion: view, etag };
  }

  private assertValidUuid(id: string, fieldName: string): void {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID.`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }
  }

  /**
   * Lists coupons with cursor pagination and optional status & code filters.
   * Access: promotions.view
   */
  public async listCoupons(
    rawQuery: unknown,
    authority: EffectiveStaffAuthority,
  ): Promise<Page<CouponView>> {
    this.assertPermission(authority, 'promotions.view');
    const query = this.validator.validateCouponQuery(rawQuery);
    const limit = query.limit ?? PRICING_CONSTANTS.DEFAULT_LIMIT;

    if (this.db.isConfigured()) {
      let cursorCreatedAt: string | null = null;
      let cursorId: string | null = null;

      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'created_at:desc,id:desc',
            filters: {
              status: query.status ?? null,
              code: query.code ?? null,
            },
          },
        );
        cursorCreatedAt = String(decoded.lastValue);
        cursorId = decoded.lastId;
      }

      const conditions: string[] = [];
      const params: unknown[] = [];
      let paramIdx = 1;

      if (query.status) {
        conditions.push(`status = $${paramIdx++}`);
        params.push(query.status);
      }
      if (query.code) {
        conditions.push(`code_normalized = $${paramIdx++}`);
        params.push(query.code);
      }
      if (cursorCreatedAt && cursorId) {
        conditions.push(`(created_at, id) < ($${paramIdx++}, $${paramIdx++})`);
        params.push(cursorCreatedAt, cursorId);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const sql = `
        SELECT * FROM coupons
        ${whereClause}
        ORDER BY created_at DESC, id DESC
        LIMIT $${paramIdx};
      `;
      params.push(limit + 1);

      const res = await this.db.query<CouponRecord>(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      const couponIds = pageRows.map((r) => r.id);
      const customersMap = new Map<string, string[]>();
      const claimsMap = new Map<
        string,
        { claimed: number; redeemed: number }
      >();

      if (couponIds.length > 0) {
        const custRes = await this.db.query<{
          coupon_id: string;
          customer_id: string;
        }>(
          `SELECT coupon_id, customer_id FROM coupon_customers WHERE coupon_id = ANY($1) ORDER BY created_at ASC;`,
          [couponIds],
        );
        for (const c of custRes.rows) {
          const arr = customersMap.get(c.coupon_id) ?? [];
          arr.push(c.customer_id);
          customersMap.set(c.coupon_id, arr);
        }

        const claimsRes = await this.db.query<{
          coupon_id: string;
          claimed_count: string;
          redeemed_count: string;
        }>(
          `SELECT
             coupon_id,
             COUNT(*) FILTER (WHERE status IN ('reserved', 'redeemed'))::int AS claimed_count,
             COUNT(*) FILTER (WHERE status = 'redeemed')::int AS redeemed_count
           FROM coupon_claims
           WHERE coupon_id = ANY($1)
           GROUP BY coupon_id;`,
          [couponIds],
        );
        for (const cl of claimsRes.rows) {
          claimsMap.set(cl.coupon_id, {
            claimed: Number(cl.claimed_count),
            redeemed: Number(cl.redeemed_count),
          });
        }
      }

      const items: CouponView[] = pageRows.map((row) => {
        const custs = customersMap.get(row.id) ?? [];
        const claims = claimsMap.get(row.id) ?? { claimed: 0, redeemed: 0 };
        return this.mapCouponToView(
          row,
          custs,
          claims.claimed,
          claims.redeemed,
        );
      });

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue: this.formatIsoDate(last.created_at),
          lastId: last.id,
          filters: {
            status: query.status ?? null,
            code: query.code ?? null,
          },
        });
      }

      return {
        data: items,
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }

    // In-memory fallback
    let all = Array.from(this.memoryCoupons.values());
    if (query.status) {
      all = all.filter((c) => c.status === query.status);
    }
    if (query.code) {
      all = all.filter((c) => c.code_normalized === query.code);
    }

    all.sort((a, b) => {
      const timeA = new Date(a.created_at).getTime();
      const timeB = new Date(b.created_at).getTime();
      if (timeB !== timeA) return timeB - timeA;
      return b.id.localeCompare(a.id);
    });

    let startIndex = 0;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters: {
          status: query.status ?? null,
          code: query.code ?? null,
        },
      });
      const cursorTime = new Date(String(decoded.lastValue)).getTime();
      const foundIdx = all.findIndex((c) => {
        const t = new Date(c.created_at).getTime();
        return t < cursorTime || (t === cursorTime && c.id < decoded.lastId);
      });
      if (foundIdx >= 0) {
        startIndex = foundIdx;
      } else {
        startIndex = all.length;
      }
    }

    const pageRows = all.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < all.length;

    const items: CouponView[] = pageRows.map((row) => {
      const custs = this.memoryCouponCustomers.get(row.id) ?? [];
      const claims = Array.from(this.memoryCouponClaims.values()).filter(
        (cl) => cl.coupon_id === row.id,
      );
      const claimed = claims.filter(
        (cl) => cl.status === 'reserved' || cl.status === 'redeemed',
      ).length;
      const redeemed = claims.filter((cl) => cl.status === 'redeemed').length;
      return this.mapCouponToView(row, custs, claimed, redeemed);
    });

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: this.formatIsoDate(last.created_at),
        lastId: last.id,
        filters: {
          status: query.status ?? null,
          code: query.code ?? null,
        },
      });
    }

    return {
      data: items,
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
   * Retrieves coupon by ID with strong ETag and active usage counts.
   * Access: promotions.view
   */
  public async getCouponById(
    couponId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ coupon: CouponView; etag: string }> {
    this.assertPermission(authority, 'promotions.view');
    this.assertValidUuid(couponId, 'couponId');

    if (this.db.isConfigured()) {
      const res = await this.db.query<CouponRecord>(
        `SELECT * FROM coupons WHERE id = $1;`,
        [couponId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Coupon ${couponId} not found`,
        });
      }
      const record = res.rows[0];

      let customerIds: string[] = [];
      if (record.customer_scope === 'selected') {
        const custRes = await this.db.query<{ customer_id: string }>(
          `SELECT customer_id FROM coupon_customers WHERE coupon_id = $1 ORDER BY created_at ASC;`,
          [couponId],
        );
        customerIds = custRes.rows.map((r) => r.customer_id);
      }

      const claimsRes = await this.db.query<{
        claimed_count: string;
        redeemed_count: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('reserved', 'redeemed'))::int AS claimed_count,
           COUNT(*) FILTER (WHERE status = 'redeemed')::int AS redeemed_count
         FROM coupon_claims
         WHERE coupon_id = $1;`,
        [couponId],
      );
      const claimedCount = Number(claimsRes.rows[0]?.claimed_count ?? 0);
      const redeemedCount = Number(claimsRes.rows[0]?.redeemed_count ?? 0);

      const view = this.mapCouponToView(
        record,
        customerIds,
        claimedCount,
        redeemedCount,
      );
      const etag = this.computeCouponETag(record);
      return { coupon: view, etag };
    }

    // In-memory fallback
    const record = this.memoryCoupons.get(couponId);
    if (!record) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Coupon ${couponId} not found`,
      });
    }
    const customerIds = this.memoryCouponCustomers.get(couponId) ?? [];
    const claims = Array.from(this.memoryCouponClaims.values()).filter(
      (cl) => cl.coupon_id === couponId,
    );
    const claimedCount = claims.filter(
      (cl) => cl.status === 'reserved' || cl.status === 'redeemed',
    ).length;
    const redeemedCount = claims.filter(
      (cl) => cl.status === 'redeemed',
    ).length;

    const view = this.mapCouponToView(
      record,
      customerIds,
      claimedCount,
      redeemedCount,
    );
    const etag = this.computeCouponETag(record);
    return { coupon: view, etag };
  }

  /**
   * Creates a new coupon linked to a promotion with trigger_type = 'coupon'.
   * Access: promotions.create
   */
  public async createCoupon(
    rawInput: unknown,
    authority: EffectiveStaffAuthority,
  ): Promise<{ coupon: CouponView; etag: string }> {
    this.assertPermission(authority, 'promotions.create');
    const input = this.validator.validateCouponInput(rawInput);

    // Verify linked promotion exists and has trigger_type = 'coupon'
    let linkedPromotion: PromotionRecord | undefined;
    if (this.db.isConfigured()) {
      const promoRes = await this.db.query<PromotionRecord>(
        `SELECT * FROM promotions WHERE id = $1;`,
        [input.promotionId],
      );
      if (promoRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Linked promotion ${input.promotionId} not found`,
          details: [
            {
              field: 'promotionId',
              code: 'PROMOTION_NOT_FOUND',
              message: 'Linked promotion does not exist',
            },
          ],
        });
      }
      linkedPromotion = promoRes.rows[0];
    } else {
      linkedPromotion = this.memoryPromotions.get(input.promotionId);
      if (!linkedPromotion) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Linked promotion ${input.promotionId} not found`,
          details: [
            {
              field: 'promotionId',
              code: 'PROMOTION_NOT_FOUND',
              message: 'Linked promotion does not exist',
            },
          ],
        });
      }
    }

    if (linkedPromotion.trigger_type !== 'coupon') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Promotion trigger_type must be 'coupon', but got '${linkedPromotion.trigger_type}'`,
        details: [
          {
            field: 'promotionId',
            code: 'INVALID_PROMOTION_TRIGGER',
            message:
              "Only promotions with trigger_type 'coupon' can be linked to coupons",
          },
        ],
      });
    }

    // Check code uniqueness
    if (this.db.isConfigured()) {
      const codeRes = await this.db.query<{ id: string }>(
        `SELECT id FROM coupons WHERE code_normalized = $1;`,
        [input.code],
      );
      if (codeRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Coupon code '${input.code}' already exists`,
          details: [
            {
              field: 'code',
              code: 'COUPON_CODE_EXISTS',
              message: 'Coupon code already exists',
            },
          ],
        });
      }

      const couponId = randomUUID();
      return await this.uow.execute(async (ctx) => {
        const insertSql = `
          INSERT INTO coupons (
            id, promotion_id, campaign_id, code_normalized, max_redemptions,
            per_customer_limit, customer_scope, expires_at, status, updated_at, created_at
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, NOW(), NOW()
          ) RETURNING *;
        `;
        const res = await ctx.client.query<CouponRecord>(insertSql, [
          couponId,
          input.promotionId,
          input.campaignId ?? null,
          input.code,
          input.maxRedemptions ?? null,
          input.perCustomerLimit ??
            PRICING_CONSTANTS.DEFAULT_PER_CUSTOMER_LIMIT,
          input.customerScope ?? PRICING_CONSTANTS.DEFAULT_CUSTOMER_SCOPE,
          input.expiresAt ? new Date(input.expiresAt) : null,
          input.status ?? PRICING_CONSTANTS.DEFAULT_COUPON_STATUS,
        ]);
        const record = res.rows[0];

        if (input.customerScope === 'selected' && input.customerIds?.length) {
          for (const custId of input.customerIds) {
            await ctx.client.query(
              `INSERT INTO coupon_customers (id, coupon_id, customer_id, created_at)
               VALUES ($1, $2, $3, NOW());`,
              [randomUUID(), couponId, custId],
            );
          }
        }

        const view = this.mapCouponToView(
          record,
          input.customerScope === 'selected' ? input.customerIds : [],
          0,
          0,
        );
        const etag = this.computeCouponETag(record);
        return { coupon: view, etag };
      });
    }

    // In-memory fallback
    const existing = Array.from(this.memoryCoupons.values()).find(
      (c) => c.code_normalized === input.code,
    );
    if (existing) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Coupon code '${input.code}' already exists`,
        details: [
          {
            field: 'code',
            code: 'COUPON_CODE_EXISTS',
            message: 'Coupon code already exists',
          },
        ],
      });
    }

    const couponId = randomUUID();
    const nowIso = new Date().toISOString();
    const record: CouponRecord = {
      id: couponId,
      promotion_id: input.promotionId,
      campaign_id: input.campaignId ?? null,
      code_normalized: input.code,
      max_redemptions: input.maxRedemptions ?? null,
      per_customer_limit:
        input.perCustomerLimit ?? PRICING_CONSTANTS.DEFAULT_PER_CUSTOMER_LIMIT,
      customer_scope:
        input.customerScope ?? PRICING_CONSTANTS.DEFAULT_CUSTOMER_SCOPE,
      expires_at: input.expiresAt ?? null,
      status: input.status ?? PRICING_CONSTANTS.DEFAULT_COUPON_STATUS,
      updated_at: nowIso,
      created_at: nowIso,
    };

    this.memoryCoupons.set(couponId, record);
    if (input.customerScope === 'selected' && input.customerIds?.length) {
      this.memoryCouponCustomers.set(couponId, [...input.customerIds]);
    }

    const view = this.mapCouponToView(
      record,
      input.customerScope === 'selected' ? input.customerIds : [],
      0,
      0,
    );
    const etag = this.computeCouponETag(record);
    return { coupon: view, etag };
  }

  /**
   * Updates an existing coupon under If-Match strong ETag guard.
   * Access: promotions.edit
   */
  public async updateCoupon(
    couponId: string,
    rawPatch: unknown,
    ifMatchHeader: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ coupon: CouponView; etag: string }> {
    this.assertPermission(authority, 'promotions.edit');
    this.assertValidUuid(couponId, 'couponId');

    if (this.db.isConfigured()) {
      return await this.uow.execute(async (ctx) => {
        // Lock coupon row
        const lockRes = await ctx.client.query<CouponRecord>(
          `SELECT * FROM coupons WHERE id = $1 FOR UPDATE;`,
          [couponId],
        );
        if (lockRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Coupon ${couponId} not found`,
          });
        }
        const current = lockRes.rows[0];

        const currentETag = this.computeCouponETag(current);
        this.etagService.validateIfMatch(ifMatchHeader, currentETag);

        // Fetch existing claims count
        const claimsRes = await ctx.client.query<{
          claimed_count: string;
          redeemed_count: string;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE status IN ('reserved', 'redeemed'))::int AS claimed_count,
             COUNT(*) FILTER (WHERE status = 'redeemed')::int AS redeemed_count
           FROM coupon_claims
           WHERE coupon_id = $1;`,
          [couponId],
        );
        const claimedCount = Number(claimsRes.rows[0]?.claimed_count ?? 0);
        const redeemedCount = Number(claimsRes.rows[0]?.redeemed_count ?? 0);

        // Fetch current customer IDs
        let currentCustomers: string[] = [];
        if (current.customer_scope === 'selected') {
          const custRes = await ctx.client.query<{ customer_id: string }>(
            `SELECT customer_id FROM coupon_customers WHERE coupon_id = $1;`,
            [couponId],
          );
          currentCustomers = custRes.rows.map(
            (r: { customer_id: string }) => r.customer_id,
          );
        }

        const validated = this.validator.validatePatchCouponInput(
          rawPatch,
          current,
          currentCustomers,
          claimedCount,
        );

        // If code changed, check uniqueness
        if (validated.code !== current.code_normalized) {
          const codeRes = await ctx.client.query<{ id: string }>(
            `SELECT id FROM coupons WHERE code_normalized = $1 AND id <> $2;`,
            [validated.code, couponId],
          );
          if (codeRes.rows.length > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Coupon code '${validated.code}' already exists`,
              details: [
                {
                  field: 'code',
                  code: 'COUPON_CODE_EXISTS',
                  message: 'Coupon code already exists',
                },
              ],
            });
          }
        }

        // If promotionId changed, verify new promotion
        if (validated.promotionId !== current.promotion_id) {
          const promoRes = await ctx.client.query<PromotionRecord>(
            `SELECT * FROM promotions WHERE id = $1;`,
            [validated.promotionId],
          );
          if (promoRes.rows.length === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Promotion ${validated.promotionId} not found`,
              details: [
                {
                  field: 'promotionId',
                  code: 'PROMOTION_NOT_FOUND',
                  message: 'Promotion does not exist',
                },
              ],
            });
          }
          if (promoRes.rows[0].trigger_type !== 'coupon') {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: "Promotion trigger_type must be 'coupon'",
              details: [
                {
                  field: 'promotionId',
                  code: 'INVALID_PROMOTION_TRIGGER',
                  message: "Promotion trigger_type must be 'coupon'",
                },
              ],
            });
          }
        }

        const updateSql = `
          UPDATE coupons
          SET promotion_id = $2,
              campaign_id = $3,
              code_normalized = $4,
              max_redemptions = $5,
              per_customer_limit = $6,
              customer_scope = $7,
              expires_at = $8,
              status = $9,
              updated_at = NOW()
          WHERE id = $1
          RETURNING *;
        `;
        const updatedRes = await ctx.client.query<CouponRecord>(updateSql, [
          couponId,
          validated.promotionId,
          validated.campaignId ?? null,
          validated.code,
          validated.maxRedemptions ?? null,
          validated.perCustomerLimit,
          validated.customerScope,
          validated.expiresAt ? new Date(validated.expiresAt) : null,
          validated.status,
        ]);
        const updatedRecord = updatedRes.rows[0];

        // Sync coupon_customers
        await ctx.client.query(
          `DELETE FROM coupon_customers WHERE coupon_id = $1;`,
          [couponId],
        );
        let finalCustomerIds: string[] = [];
        if (
          validated.customerScope === 'selected' &&
          validated.customerIds?.length
        ) {
          finalCustomerIds = [...validated.customerIds];
          for (const cId of finalCustomerIds) {
            await ctx.client.query(
              `INSERT INTO coupon_customers (id, coupon_id, customer_id, created_at)
               VALUES ($1, $2, $3, NOW());`,
              [randomUUID(), couponId, cId],
            );
          }
        }

        const view = this.mapCouponToView(
          updatedRecord,
          finalCustomerIds,
          claimedCount,
          redeemedCount,
        );
        const etag = this.computeCouponETag(updatedRecord);
        return { coupon: view, etag };
      });
    }

    // In-memory fallback
    const current = this.memoryCoupons.get(couponId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Coupon ${couponId} not found`,
      });
    }

    const currentETag = this.computeCouponETag(current);
    this.etagService.validateIfMatch(ifMatchHeader, currentETag);

    const currentCustomers = this.memoryCouponCustomers.get(couponId) ?? [];
    const claims = Array.from(this.memoryCouponClaims.values()).filter(
      (cl) => cl.coupon_id === couponId,
    );
    const claimedCount = claims.filter(
      (cl) => cl.status === 'reserved' || cl.status === 'redeemed',
    ).length;
    const redeemedCount = claims.filter(
      (cl) => cl.status === 'redeemed',
    ).length;

    const validated = this.validator.validatePatchCouponInput(
      rawPatch,
      current,
      currentCustomers,
      claimedCount,
    );

    if (validated.code !== current.code_normalized) {
      const conflict = Array.from(this.memoryCoupons.values()).find(
        (c) => c.code_normalized === validated.code && c.id !== couponId,
      );
      if (conflict) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Coupon code '${validated.code}' already exists`,
          details: [
            {
              field: 'code',
              code: 'COUPON_CODE_EXISTS',
              message: 'Coupon code already exists',
            },
          ],
        });
      }
    }

    const nowIso = new Date().toISOString();
    const updatedRecord: CouponRecord = {
      ...current,
      promotion_id: validated.promotionId,
      campaign_id: validated.campaignId ?? null,
      code_normalized: validated.code,
      max_redemptions: validated.maxRedemptions ?? null,
      per_customer_limit:
        validated.perCustomerLimit ?? current.per_customer_limit,
      customer_scope: validated.customerScope ?? current.customer_scope,
      expires_at: validated.expiresAt ?? null,
      status: validated.status ?? current.status,
      updated_at: nowIso,
    };

    this.memoryCoupons.set(couponId, updatedRecord);

    let finalCustomerIds: string[] = [];
    if (
      validated.customerScope === 'selected' &&
      validated.customerIds?.length
    ) {
      finalCustomerIds = [...validated.customerIds];
      this.memoryCouponCustomers.set(couponId, finalCustomerIds);
    } else {
      this.memoryCouponCustomers.delete(couponId);
    }

    const view = this.mapCouponToView(
      updatedRecord,
      finalCustomerIds,
      claimedCount,
      redeemedCount,
    );
    const etag = this.computeCouponETag(updatedRecord);
    return { coupon: view, etag };
  }

  /**
   * Evaluates member coupon eligibility and calculates line discounts.
   * Enforces that minimum subtotal is evaluated strictly after automatic discounts.
   */
  public async evaluateMemberCoupon(
    couponCode: string,
    customerId: string | null | undefined,
    merchandiseSubtotalAfterAutoDiscounts: bigint,
    lines: PricingLineItem[],
    now: Date = new Date(),
  ): Promise<CouponEvaluationResult> {
    // 1. Authenticated customer guard
    if (
      !customerId ||
      typeof customerId !== 'string' ||
      !UUID_REGEX.test(customerId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED, {
        message:
          'A verified customer account is required to apply coupon discounts.',
        details: [
          {
            field: 'customerId',
            code: 'CUSTOMER_REQUIRED',
            message: 'Authentication required',
          },
        ],
      });
    }

    // Verify customer is active
    if (this.db.isConfigured()) {
      const custRes = await this.db.query<{ id: string; status: string }>(
        `SELECT cp.id, u.status
         FROM customer_profiles cp
         JOIN users u ON u.id = cp.user_id
         WHERE cp.id = $1;`,
        [customerId],
      );
      if (custRes.rows.length === 0 || custRes.rows[0].status !== 'active') {
        throw new DomainException(DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED, {
          message:
            'Active registered customer account required to apply coupon.',
          details: [
            {
              field: 'customerId',
              code: 'CUSTOMER_INACTIVE',
              message: 'Customer account not active',
            },
          ],
        });
      }
    } else {
      const cust = this.memoryCustomers.get(customerId);
      if (cust && cust.status !== 'active') {
        throw new DomainException(DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED, {
          message:
            'Active registered customer account required to apply coupon.',
          details: [
            {
              field: 'customerId',
              code: 'CUSTOMER_INACTIVE',
              message: 'Customer account not active',
            },
          ],
        });
      }
    }

    // 2. Lookup coupon
    const normalizedCode = couponCode.trim().toUpperCase();
    let coupon: CouponRecord | undefined;
    let customerIds: string[] = [];

    if (this.db.isConfigured()) {
      const couponRes = await this.db.query<CouponRecord>(
        `SELECT * FROM coupons WHERE code_normalized = $1;`,
        [normalizedCode],
      );
      if (couponRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Coupon code '${normalizedCode}' not found`,
        });
      }
      coupon = couponRes.rows[0];

      if (coupon.customer_scope === 'selected') {
        const custRes = await this.db.query<{ customer_id: string }>(
          `SELECT customer_id FROM coupon_customers WHERE coupon_id = $1;`,
          [coupon.id],
        );
        customerIds = custRes.rows.map((r) => r.customer_id);
      }
    } else {
      coupon = Array.from(this.memoryCoupons.values()).find(
        (c) => c.code_normalized === normalizedCode,
      );
      if (!coupon) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Coupon code '${normalizedCode}' not found`,
        });
      }
      customerIds = this.memoryCouponCustomers.get(coupon.id) ?? [];
    }

    // Status check
    if (coupon.status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Coupon code '${normalizedCode}' is currently ${coupon.status}`,
        details: [
          {
            field: 'couponCode',
            code: 'COUPON_INACTIVE',
            message: 'Coupon is not active',
          },
        ],
      });
    }

    // Expiry check
    if (coupon.expires_at && new Date(coupon.expires_at) <= now) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Coupon code '${normalizedCode}' has expired`,
        details: [
          {
            field: 'couponCode',
            code: 'COUPON_EXPIRED',
            message: 'Coupon has expired',
          },
        ],
      });
    }

    // Customer scope check
    if (
      coupon.customer_scope === 'selected' &&
      !customerIds.includes(customerId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'This coupon is not available for your customer account.',
        details: [
          {
            field: 'customerId',
            code: 'COUPON_NOT_ELIGIBLE',
            message: 'Customer not selected for coupon',
          },
        ],
      });
    }

    // 3. Check redemption capacity limits
    let activeClaimsCount = 0;
    let customerClaimsCount = 0;

    if (this.db.isConfigured()) {
      const claimsRes = await this.db.query<{
        total_active: string;
        customer_active: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('reserved', 'redeemed'))::int AS total_active,
           COUNT(*) FILTER (WHERE customer_id = $2 AND status IN ('reserved', 'redeemed'))::int AS customer_active
         FROM coupon_claims
         WHERE coupon_id = $1;`,
        [coupon.id, customerId],
      );
      activeClaimsCount = Number(claimsRes.rows[0]?.total_active ?? 0);
      customerClaimsCount = Number(claimsRes.rows[0]?.customer_active ?? 0);
    } else {
      const claims = Array.from(this.memoryCouponClaims.values()).filter(
        (cl) => cl.coupon_id === coupon!.id,
      );
      activeClaimsCount = claims.filter(
        (cl) => cl.status === 'reserved' || cl.status === 'redeemed',
      ).length;
      customerClaimsCount = claims.filter(
        (cl) =>
          cl.customer_id === customerId &&
          (cl.status === 'reserved' || cl.status === 'redeemed'),
      ).length;
    }

    if (
      coupon.max_redemptions !== null &&
      activeClaimsCount >= coupon.max_redemptions
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED, {
        message: 'The usage limit for this coupon has been reached.',
        details: [
          {
            field: 'couponCode',
            code: 'MAX_REDEMPTIONS_REACHED',
            message: 'Coupon overall capacity exhausted',
          },
        ],
      });
    }

    if (customerClaimsCount >= coupon.per_customer_limit) {
      throw new DomainException(DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED, {
        message: 'You have reached the maximum allowed uses for this coupon.',
        details: [
          {
            field: 'couponCode',
            code: 'PER_CUSTOMER_LIMIT_REACHED',
            message: 'Customer usage limit reached',
          },
        ],
      });
    }

    // 4. Fetch linked promotion
    let promotion: PromotionRecord | undefined;
    let targets: PromotionTargetRecord[] = [];
    let tiers: PromotionTierRecord[] = [];

    if (this.db.isConfigured()) {
      const promoRes = await this.db.query<PromotionRecord>(
        `SELECT * FROM promotions WHERE id = $1;`,
        [coupon.promotion_id],
      );
      if (promoRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Linked promotion ${coupon.promotion_id} not found`,
        });
      }
      promotion = promoRes.rows[0];

      const targetRes = await this.db.query<PromotionTargetRecord>(
        `SELECT * FROM promotion_targets WHERE promotion_id = $1 ORDER BY created_at ASC;`,
        [promotion.id],
      );
      targets = targetRes.rows;

      const tierRes = await this.db.query<PromotionTierRecord>(
        `SELECT * FROM promotion_tiers WHERE promotion_id = $1 ORDER BY min_quantity ASC;`,
        [promotion.id],
      );
      tiers = tierRes.rows;
    } else {
      promotion = this.memoryPromotions.get(coupon.promotion_id);
      if (!promotion) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Linked promotion ${coupon.promotion_id} not found`,
        });
      }
      targets = this.memoryTargets.get(promotion.id) ?? [];
      tiers = this.memoryTiers.get(promotion.id) ?? [];
    }

    // Check promotion active & date window
    if (promotion.status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Promotion linked to coupon is ${promotion.status}`,
        details: [
          {
            field: 'promotionId',
            code: 'PROMOTION_INACTIVE',
            message: 'Promotion is not active',
          },
        ],
      });
    }
    if (new Date(promotion.starts_at) > now) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Promotion linked to coupon has not started yet',
        details: [
          {
            field: 'promotionId',
            code: 'PROMOTION_NOT_STARTED',
            message: 'Promotion has not started',
          },
        ],
      });
    }
    if (promotion.ends_at && new Date(promotion.ends_at) <= now) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Promotion linked to coupon has ended',
        details: [
          {
            field: 'promotionId',
            code: 'PROMOTION_ENDED',
            message: 'Promotion has ended',
          },
        ],
      });
    }

    // 5. THRESHOLD INVARIANT: Evaluate min_subtotal strictly AFTER automatic discounts
    const minSubtotal = BigInt(promotion.min_subtotal_minor ?? '0');
    if (merchandiseSubtotalAfterAutoDiscounts < minSubtotal) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Merchandise subtotal after discounts (BDT ${formatMoney(merchandiseSubtotalAfterAutoDiscounts)}) does not meet minimum subtotal (BDT ${formatMoney(minSubtotal)})`,
        details: [
          {
            field: 'minSubtotalMinor',
            code: 'MIN_SUBTOTAL_NOT_MET',
            message: 'Subtotal threshold after automatic discounts not reached',
          },
        ],
      });
    }

    // Min quantity check
    const totalCartQty = lines.reduce((sum, l) => sum + l.quantity, 0);
    if (promotion.min_quantity && totalCartQty < promotion.min_quantity) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cart item quantity (${totalCartQty}) does not meet minimum required quantity (${promotion.min_quantity})`,
        details: [
          {
            field: 'minQuantity',
            code: 'MIN_QUANTITY_NOT_MET',
            message: 'Quantity threshold not reached',
          },
        ],
      });
    }

    // 6. Find matching lines
    const ancestorsMap = await this.buildCategoryAncestorsMap(
      lines.map((l) => l.categoryId),
    );
    const matchingLines = lines.filter(
      (line) =>
        promotion!.target_scope === 'all' ||
        this.isLineMatchingTargetsSync(line, targets, ancestorsMap),
    );
    if (matchingLines.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'No eligible items in cart for this coupon',
        details: [
          {
            field: 'lines',
            code: 'NO_MATCHING_ITEMS',
            message: 'No lines match coupon promotion targets',
          },
        ],
      });
    }

    const matchingSubtotal = matchingLines.reduce(
      (sum, l) => sum + parseMoney(l.unitPriceMinor) * BigInt(l.quantity),
      0n,
    );
    const matchingQty = matchingLines.reduce((sum, l) => sum + l.quantity, 0);

    // 7. Calculate saving
    let saving = 0n;
    if (promotion.benefit_type === 'percentage') {
      const rawDiscount = applyPercentageDiscount(
        matchingSubtotal,
        String(promotion.percentage ?? '0'),
      );
      saving = parseMoney(rawDiscount);
    } else if (promotion.benefit_type === 'fixed') {
      const fixedAmt = BigInt(promotion.amount_minor ?? '0');
      saving = fixedAmt < matchingSubtotal ? fixedAmt : matchingSubtotal;
    } else if (promotion.benefit_type === 'quantity_tier') {
      const qualifying = tiers
        .filter((t) => t.min_quantity <= matchingQty)
        .sort((a, b) => b.min_quantity - a.min_quantity);

      if (qualifying.length > 0) {
        const topTier = qualifying[0];
        if (topTier.benefit_type === 'percentage') {
          const rawDiscount = applyPercentageDiscount(
            matchingSubtotal,
            String(topTier.percentage ?? '0'),
          );
          saving = parseMoney(rawDiscount);
        } else if (topTier.benefit_type === 'fixed') {
          const amt = BigInt(topTier.amount_minor ?? '0');
          saving = amt < matchingSubtotal ? amt : matchingSubtotal;
        }
      }
    } else if (promotion.benefit_type === 'free_delivery') {
      saving = 0n;
    }

    // Cap by max_discount_minor
    if (promotion.max_discount_minor) {
      const cap = BigInt(promotion.max_discount_minor);
      if (saving > cap) {
        saving = cap;
      }
    }

    // Cap by available merchandise subtotal after auto discounts
    if (saving > merchandiseSubtotalAfterAutoDiscounts) {
      saving = merchandiseSubtotalAfterAutoDiscounts;
    }

    // 8. Allocate across matching lines using largest remainder
    const allocations = new Map<string, bigint>();
    if (saving > 0n && matchingLines.length > 0) {
      const allocItems: AllocationItem[] = matchingLines.map((l, index) => {
        const lineSubtotal = parseMoney(l.unitPriceMinor) * BigInt(l.quantity);
        return {
          id: l.id,
          lineNumber: index + 1,
          baseAmount: formatMoney(lineSubtotal),
          quantity: l.quantity,
        };
      });
      const lineDiscounts = allocateLargestRemainder(saving, allocItems);
      for (const res of lineDiscounts) {
        allocations.set(res.id, parseMoney(res.allocatedMinor));
      }
    }

    return {
      coupon,
      promotion,
      targets,
      tiers,
      discountMinor: formatMoney(saving),
      savingBigInt: saving,
      allocations,
    };
  }

  /**
   * Concurrency-safe coupon reservation claim.
   * Runs under FOR UPDATE lock to enforce max_redemptions and per_customer_limit.
   */
  public async claimCoupon(
    couponId: string,
    customerId: string,
    checkoutId: string,
    orderId?: string | null,
  ): Promise<CouponClaimResult> {
    this.assertValidUuid(couponId, 'couponId');
    this.assertValidUuid(customerId, 'customerId');
    this.assertValidUuid(checkoutId, 'checkoutId');
    if (orderId) this.assertValidUuid(orderId, 'orderId');

    const expiryDate = new Date(
      Date.now() + PRICING_CONSTANTS.CLAIM_EXPIRY_MINUTES * 60 * 1000,
    );

    if (this.db.isConfigured()) {
      return await this.uow.execute(async (ctx) => {
        // Lock coupon row for capacity
        const lockRes = await ctx.client.query<CouponRecord>(
          `SELECT * FROM coupons WHERE id = $1 FOR UPDATE;`,
          [couponId],
        );
        if (lockRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Coupon ${couponId} not found`,
          });
        }
        const coupon = lockRes.rows[0];

        if (coupon.status !== 'active') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Coupon is not active',
          });
        }
        if (coupon.expires_at && new Date(coupon.expires_at) <= new Date()) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Coupon has expired',
          });
        }

        // Check if this checkout already has an active claim for this coupon
        const existingClaimRes = await ctx.client.query<CouponClaimRecord>(
          `SELECT * FROM coupon_claims WHERE coupon_id = $1 AND checkout_id = $2;`,
          [couponId, checkoutId],
        );
        if (existingClaimRes.rows.length > 0) {
          const existing = existingClaimRes.rows[0];
          if (
            existing.status === 'reserved' ||
            existing.status === 'redeemed'
          ) {
            return {
              claimId: existing.id,
              couponId: existing.coupon_id,
              customerId: existing.customer_id,
              checkoutId: existing.checkout_id,
              status: existing.status,
              expiresAt: new Date(existing.expires_at).toISOString(),
            };
          }
        }

        // Count active claims under lock
        const claimsRes = await ctx.client.query<{
          total_active: string;
          customer_active: string;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE status IN ('reserved', 'redeemed'))::int AS total_active,
             COUNT(*) FILTER (WHERE customer_id = $2 AND status IN ('reserved', 'redeemed'))::int AS customer_active
           FROM coupon_claims
           WHERE coupon_id = $1;`,
          [couponId, customerId],
        );
        const totalActive = Number(claimsRes.rows[0]?.total_active ?? 0);
        const customerActive = Number(claimsRes.rows[0]?.customer_active ?? 0);

        if (
          coupon.max_redemptions !== null &&
          totalActive >= coupon.max_redemptions
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED, {
            message: 'The usage limit for this coupon has been reached.',
            details: [
              {
                field: 'couponId',
                code: 'MAX_REDEMPTIONS_REACHED',
                message: 'Coupon capacity exhausted',
              },
            ],
          });
        }

        if (customerActive >= coupon.per_customer_limit) {
          throw new DomainException(DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED, {
            message:
              'You have reached the maximum allowed uses for this coupon.',
            details: [
              {
                field: 'couponId',
                code: 'PER_CUSTOMER_LIMIT_REACHED',
                message: 'Customer usage limit reached',
              },
            ],
          });
        }

        const claimId = randomUUID();
        const insertRes = await ctx.client.query<CouponClaimRecord>(
          `INSERT INTO coupon_claims (
             id, coupon_id, customer_id, checkout_id, order_id, status, expires_at, created_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'reserved', $6, NOW()
           ) RETURNING *;`,
          [
            claimId,
            couponId,
            customerId,
            checkoutId,
            orderId ?? null,
            expiryDate,
          ],
        );
        const claim = insertRes.rows[0];

        return {
          claimId: claim.id,
          couponId: claim.coupon_id,
          customerId: claim.customer_id,
          checkoutId: claim.checkout_id,
          status: claim.status,
          expiresAt: new Date(claim.expires_at).toISOString(),
        };
      });
    }

    // In-memory fallback
    const coupon = this.memoryCoupons.get(couponId);
    if (!coupon) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Coupon ${couponId} not found`,
      });
    }
    if (coupon.status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Coupon is not active',
      });
    }
    if (coupon.expires_at && new Date(coupon.expires_at) <= new Date()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Coupon has expired',
      });
    }

    const existing = Array.from(this.memoryCouponClaims.values()).find(
      (cl) => cl.coupon_id === couponId && cl.checkout_id === checkoutId,
    );
    if (
      existing &&
      (existing.status === 'reserved' || existing.status === 'redeemed')
    ) {
      return {
        claimId: existing.id,
        couponId: existing.coupon_id,
        customerId: existing.customer_id,
        checkoutId: existing.checkout_id,
        status: existing.status,
        expiresAt: new Date(existing.expires_at).toISOString(),
      };
    }

    const claims = Array.from(this.memoryCouponClaims.values()).filter(
      (cl) => cl.coupon_id === couponId,
    );
    const totalActive = claims.filter(
      (cl) => cl.status === 'reserved' || cl.status === 'redeemed',
    ).length;
    const customerActive = claims.filter(
      (cl) =>
        cl.customer_id === customerId &&
        (cl.status === 'reserved' || cl.status === 'redeemed'),
    ).length;

    if (
      coupon.max_redemptions !== null &&
      totalActive >= coupon.max_redemptions
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED, {
        message: 'The usage limit for this coupon has been reached.',
        details: [
          {
            field: 'couponId',
            code: 'MAX_REDEMPTIONS_REACHED',
            message: 'Coupon capacity exhausted',
          },
        ],
      });
    }

    if (customerActive >= coupon.per_customer_limit) {
      throw new DomainException(DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED, {
        message: 'You have reached the maximum allowed uses for this coupon.',
        details: [
          {
            field: 'couponId',
            code: 'PER_CUSTOMER_LIMIT_REACHED',
            message: 'Customer usage limit reached',
          },
        ],
      });
    }

    const claimId = randomUUID();
    const nowIso = new Date().toISOString();
    const record: CouponClaimRecord = {
      id: claimId,
      coupon_id: couponId,
      customer_id: customerId,
      checkout_id: checkoutId,
      order_id: orderId ?? null,
      status: 'reserved',
      expires_at: expiryDate.toISOString(),
      redeemed_at: null,
      released_at: null,
      created_at: nowIso,
    };
    this.memoryCouponClaims.set(claimId, record);

    return {
      claimId,
      couponId,
      customerId,
      checkoutId,
      status: 'reserved',
      expiresAt: expiryDate.toISOString(),
    };
  }

  public getMemoryCouponClaimByCheckout(
    checkoutId: string,
  ): CouponClaimRecord | undefined {
    return Array.from(this.memoryCouponClaims.values()).find(
      (cl) =>
        cl.checkout_id === checkoutId &&
        (cl.status === 'reserved' || cl.status === 'redeemed'),
    );
  }

  /**
   * Redeems a reserved coupon claim during order placement.
   */
  public async redeemCoupon(claimId: string, orderId: string): Promise<void> {
    this.assertValidUuid(claimId, 'claimId');
    this.assertValidUuid(orderId, 'orderId');

    if (this.db.isConfigured()) {
      const res = await this.db.query(
        `UPDATE coupon_claims
         SET status = 'redeemed', order_id = $2, redeemed_at = NOW()
         WHERE id = $1 AND status = 'reserved'
         RETURNING id;`,
        [claimId, orderId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot redeem claim ${claimId}: claim not in reserved status`,
        });
      }
      return;
    }

    const claim = this.memoryCouponClaims.get(claimId);
    if (!claim || claim.status !== 'reserved') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot redeem claim ${claimId}: claim not in reserved status`,
      });
    }
    claim.status = 'redeemed';
    claim.order_id = orderId;
    claim.redeemed_at = new Date().toISOString();
  }

  /**
   * Releases a coupon claim upon pre-dispatch whole-order cancellation.
   * Hold expiry and later returns/refunds do NOT release usage.
   */
  public async releaseCoupon(claimId: string, _reason?: string): Promise<void> {
    this.assertValidUuid(claimId, 'claimId');

    if (this.db.isConfigured()) {
      await this.db.query(
        `UPDATE coupon_claims
         SET status = 'released', released_at = NOW()
         WHERE id = $1 AND status IN ('reserved', 'redeemed');`,
        [claimId],
      );
      return;
    }

    const claim = this.memoryCouponClaims.get(claimId);
    if (claim && (claim.status === 'reserved' || claim.status === 'redeemed')) {
      claim.status = 'released';
      claim.released_at = new Date().toISOString();
    }
  }

  /**
   * Builds an ancestor category set for a given category ID using recursive query or memory tree.
   */
  private async getCategoryAncestorIds(
    categoryId: string,
  ): Promise<Set<string>> {
    const ancestors = new Set<string>();
    if (!categoryId) return ancestors;
    ancestors.add(categoryId);

    if (this.db.isConfigured()) {
      try {
        const res = await this.db.query<{ id: string }>(
          `WITH RECURSIVE category_tree AS (
             SELECT id, parent_id FROM categories WHERE id = $1
             UNION ALL
             SELECT c.id, c.parent_id FROM categories c
             INNER JOIN category_tree ct ON ct.parent_id = c.id
           )
           SELECT id FROM category_tree;`,
          [categoryId],
        );
        for (const row of res.rows) {
          ancestors.add(row.id);
        }
      } catch (err) {
        this.logger.warn(`Failed loading ancestor categories: ${err}`);
      }
    } else {
      let currentId: string | null = categoryId;
      let depth = 0;
      while (currentId && depth < 10) {
        ancestors.add(currentId);
        const cat = this.memoryCategories.get(currentId);
        currentId = cat ? cat.parent_id : null;
        depth++;
      }
    }
    return ancestors;
  }

  /**
   * Pre-resolves category ancestors for all unique line categories into a lookup map.
   */
  private async buildCategoryAncestorsMap(
    categoryIds: string[],
  ): Promise<Map<string, Set<string>>> {
    const map = new Map<string, Set<string>>();
    for (const cId of categoryIds) {
      if (cId && !map.has(cId)) {
        map.set(cId, await this.getCategoryAncestorIds(cId));
      }
    }
    return map;
  }

  /**
   * Synchronous check matching a line item to targets using pre-resolved category ancestors.
   */
  private isLineMatchingTargetsSync(
    line: {
      productId: string;
      categoryId: string;
      collectionIds?: string[];
    },
    targets: PromotionTargetRecord[],
    ancestorsMap?: Map<string, Set<string>>,
  ): boolean {
    const ancestors = ancestorsMap?.get(line.categoryId);

    for (const t of targets) {
      if (t.product_id && t.product_id === line.productId) {
        return true;
      }
      if (t.category_id) {
        if (t.category_id === line.categoryId) {
          return true;
        }
        if (ancestors && ancestors.has(t.category_id)) {
          return true;
        }
        // Direct in-memory category parent check if ancestorsMap not supplied
        let currentId: string | null = line.categoryId;
        let depth = 0;
        while (currentId && depth < 10) {
          if (currentId === t.category_id) return true;
          const cat = this.memoryCategories.get(currentId);
          currentId = cat ? cat.parent_id : null;
          depth++;
        }
      }
      if (
        t.collection_id &&
        line.collectionIds &&
        line.collectionIds.includes(t.collection_id)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates if a given line item matches any target of a promotion.
   * Supports specific product, category/subcategory/sub-subcategory hierarchy, and collection.
   */
  private async isLineMatchingTargets(
    line: {
      productId: string;
      categoryId: string;
      collectionIds?: string[];
    },
    targets: PromotionTargetRecord[],
  ): Promise<boolean> {
    const ancestors = await this.getCategoryAncestorIds(line.categoryId);
    for (const t of targets) {
      if (t.product_id && t.product_id === line.productId) {
        return true;
      }
      if (t.category_id) {
        if (t.category_id === line.categoryId) {
          return true;
        }
        if (ancestors.has(t.category_id)) {
          return true;
        }
      }
      if (
        t.collection_id &&
        line.collectionIds &&
        line.collectionIds.includes(t.collection_id)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fetches active automatic promotions at the given timestamp.
   * Checks starts_at <= now AND (ends_at IS NULL OR ends_at > now) AND status = 'active'.
   */
  private async getActiveAutomaticPromotions(now: Date): Promise<
    {
      promotion: PromotionRecord;
      targets: PromotionTargetRecord[];
      tiers: PromotionTierRecord[];
    }[]
  > {
    if (this.db.isConfigured()) {
      const sql = `
        SELECT * FROM promotions
        WHERE trigger_type = 'automatic'
          AND status = 'active'
          AND starts_at <= $1
          AND (ends_at IS NULL OR ends_at > $1)
        ORDER BY priority DESC, id ASC;
      `;
      const res = await this.db.query<PromotionRecord>(sql, [
        now.toISOString(),
      ]);
      const promotions = res.rows;
      if (promotions.length === 0) {
        return [];
      }

      const promotionIds = promotions.map((p) => p.id);
      const targetRes = await this.db.query<PromotionTargetRecord>(
        `SELECT * FROM promotion_targets WHERE promotion_id = ANY($1) ORDER BY created_at ASC;`,
        [promotionIds],
      );
      const targetMap = new Map<string, PromotionTargetRecord[]>();
      for (const t of targetRes.rows) {
        const arr = targetMap.get(t.promotion_id) ?? [];
        arr.push(t);
        targetMap.set(t.promotion_id, arr);
      }

      const tierRes = await this.db.query<PromotionTierRecord>(
        `SELECT * FROM promotion_tiers WHERE promotion_id = ANY($1) ORDER BY min_quantity ASC;`,
        [promotionIds],
      );
      const tierMap = new Map<string, PromotionTierRecord[]>();
      for (const t of tierRes.rows) {
        const arr = tierMap.get(t.promotion_id) ?? [];
        arr.push(t);
        tierMap.set(t.promotion_id, arr);
      }

      return promotions.map((p) => ({
        promotion: p,
        targets: targetMap.get(p.id) ?? [],
        tiers: tierMap.get(p.id) ?? [],
      }));
    }

    // In-memory fallback
    const nowTime = now.getTime();
    const active = Array.from(this.memoryPromotions.values()).filter((p) => {
      if (p.trigger_type !== 'automatic' || p.status !== 'active') {
        return false;
      }
      const starts = new Date(p.starts_at).getTime();
      if (starts > nowTime) {
        return false;
      }
      if (p.ends_at) {
        const ends = new Date(p.ends_at).getTime();
        if (ends <= nowTime) {
          return false;
        }
      }
      return true;
    });

    return active.map((p) => ({
      promotion: p,
      targets: this.memoryTargets.get(p.id) ?? [],
      tiers: this.memoryTiers.get(p.id) ?? [],
    }));
  }

  /**
   * Shared Domain Pricing Engine:
   * Calculates automatic discounts across cart/order lines for guest and authenticated customers alike.
   * Conforms to:
   * - BACKEND-DECISIONS.md §§ 1, 4 (Conservation, half-up rounding, largest remainders, clamping)
   * - task-backlog.md #prc-001, #prc-002 (Quantity tiers, stacking groups, stackable remaining-base sequence)
   */
  public async calculateAutomaticDiscounts(
    lines: PricingLineItem[],
    context?: PricingContext,
    candidatePromotions?: Array<{
      promotion: PromotionRecord;
      targets: PromotionTargetRecord[];
      tiers: PromotionTierRecord[];
    }>,
  ): Promise<PricingCalculationResult> {
    if (lines.length > PRICING_CONSTANTS.MAX_CART_LINES) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cart lines count exceeds maximum ceiling of ${PRICING_CONSTANTS.MAX_CART_LINES} (received ${lines.length})`,
        details: [
          {
            field: 'lines',
            code: 'EXCEEDED_CEILING',
            message: `Maximum ${PRICING_CONSTANTS.MAX_CART_LINES} lines allowed`,
          },
        ],
      });
    }

    // Parse lines and compute line subtotals
    let totalSubtotal = 0n;
    const parsedLines = lines.map((line, index) => {
      const lineNum = line.lineNumber ?? index + 1;
      const unitPrice = parseMoney(line.unitPriceMinor);
      const qty = Math.max(0, line.quantity);
      const lineSubtotal = unitPrice * BigInt(qty);
      totalSubtotal += lineSubtotal;

      return {
        id: line.id,
        lineNumber: lineNum,
        variantId: line.variantId,
        productId: line.productId,
        categoryId: line.categoryId,
        collectionIds: line.collectionIds,
        unitPrice,
        unitPriceMinor: String(line.unitPriceMinor),
        quantity: qty,
        lineSubtotal,
        remainingBase: lineSubtotal,
        totalDiscountAllocated: 0n,
        appliedPromotionIds: [] as string[],
        weightGrams: line.weightGrams,
      };
    });

    // If no lines or subtotal is zero, no discount
    if (parsedLines.length === 0 || totalSubtotal === 0n) {
      return {
        subtotalMinor: formatMoney(totalSubtotal),
        discountMinor: '0',
        netTotalMinor: formatMoney(totalSubtotal),
        appliedPromotions: [],
        lineAllocations: parsedLines.map((l) => ({
          lineId: l.id,
          lineNumber: l.lineNumber,
          variantId: l.variantId,
          quantity: l.quantity,
          unitPriceMinor: formatMoney(l.unitPrice),
          lineSubtotalMinor: formatMoney(l.lineSubtotal),
          discountMinor: '0',
          lineTotalMinor: formatMoney(l.lineSubtotal),
          appliedPromotionIds: [],
        })),
      };
    }

    const now = context?.now ?? new Date();
    const candidates =
      candidatePromotions ?? (await this.getActiveAutomaticPromotions(now));

    const ancestorsMap = await this.buildCategoryAncestorsMap(
      lines.map((l) => l.categoryId),
    );

    type CandidateType = (typeof candidates)[number];

    const evaluateOffer = (
      candidate: CandidateType,
      currentLines: typeof parsedLines,
    ): {
      totalSaving: bigint;
      allocations: Map<string, bigint>;
      tierApplied?: {
        minQuantity: number;
        benefitType: 'fixed' | 'percentage';
      };
    } | null => {
      // 1. Determine eligible lines for this candidate where remainingBase > 0
      const eligibleLines = currentLines.filter((l) => {
        if (l.remainingBase <= 0n) return false;
        if (candidate.promotion.target_scope === 'all') return true;
        return this.isLineMatchingTargetsSync(
          l,
          candidate.targets,
          ancestorsMap,
        );
      });

      if (eligibleLines.length === 0) {
        return null;
      }

      // 2. Check thresholds on eligible lines
      const eligibleBase = eligibleLines.reduce(
        (sum, l) => sum + l.remainingBase,
        0n,
      );
      const eligibleQuantity = eligibleLines.reduce(
        (sum, l) => sum + l.quantity,
        0,
      );

      const minSubtotal = parseMoney(
        candidate.promotion.min_subtotal_minor ?? '0',
      );
      if (eligibleBase < minSubtotal) {
        return null;
      }

      const minQuantity = candidate.promotion.min_quantity ?? 1;
      if (eligibleQuantity < minQuantity) {
        return null;
      }

      let discountAmount = 0n;
      let tierApplied:
        | { minQuantity: number; benefitType: 'fixed' | 'percentage' }
        | undefined;

      if (candidate.promotion.benefit_type === 'fixed') {
        if (!candidate.promotion.amount_minor) return null;
        const fixedAmt = parseMoney(candidate.promotion.amount_minor);
        discountAmount = fixedAmt > eligibleBase ? eligibleBase : fixedAmt;
      } else if (candidate.promotion.benefit_type === 'percentage') {
        if (!candidate.promotion.percentage) return null;
        const rawDiscountStr = applyPercentageDiscount(
          eligibleBase,
          candidate.promotion.percentage,
        );
        let pctDiscount = parseMoney(rawDiscountStr);
        if (candidate.promotion.max_discount_minor) {
          const maxCap = parseMoney(candidate.promotion.max_discount_minor);
          if (pctDiscount > maxCap) {
            pctDiscount = maxCap;
          }
        }
        discountAmount =
          pctDiscount > eligibleBase ? eligibleBase : pctDiscount;
      } else if (candidate.promotion.benefit_type === 'quantity_tier') {
        const qualifyingTiers = candidate.tiers
          .filter((t) => t.min_quantity <= eligibleQuantity)
          .sort((a, b) => b.min_quantity - a.min_quantity);

        if (qualifyingTiers.length === 0) {
          return null;
        }

        const winningTier = qualifyingTiers[0];
        tierApplied = {
          minQuantity: winningTier.min_quantity,
          benefitType: winningTier.benefit_type,
        };

        if (winningTier.benefit_type === 'fixed') {
          if (!winningTier.amount_minor) return null;
          const fixedAmt = parseMoney(winningTier.amount_minor);
          discountAmount = fixedAmt > eligibleBase ? eligibleBase : fixedAmt;
        } else if (winningTier.benefit_type === 'percentage') {
          if (!winningTier.percentage) return null;
          const rawDiscountStr = applyPercentageDiscount(
            eligibleBase,
            winningTier.percentage,
          );
          let pctDiscount = parseMoney(rawDiscountStr);
          if (candidate.promotion.max_discount_minor) {
            const maxCap = parseMoney(candidate.promotion.max_discount_minor);
            if (pctDiscount > maxCap) {
              pctDiscount = maxCap;
            }
          }
          discountAmount =
            pctDiscount > eligibleBase ? eligibleBase : pctDiscount;
        }
      } else if (candidate.promotion.benefit_type === 'free_delivery') {
        return {
          totalSaving: 0n,
          allocations: new Map(),
        };
      }

      if (discountAmount <= 0n) {
        return null;
      }

      // 4. Proportional largest-remainder allocation across eligible lines
      const allocationItems: AllocationItem[] = eligibleLines.map((l) => ({
        id: l.id,
        lineNumber: l.lineNumber,
        baseAmount: l.remainingBase,
        quantity: l.quantity,
      }));

      const allocResults = allocateLargestRemainder(
        discountAmount,
        allocationItems,
      );
      const allocations = new Map<string, bigint>();
      let actualSaving = 0n;

      for (const res of allocResults) {
        let allocated = parseMoney(res.allocatedMinor);
        const line = eligibleLines.find((l) => l.id === res.id);
        if (line && allocated > line.remainingBase) {
          allocated = line.remainingBase;
        }
        allocations.set(res.id, allocated);
        actualSaving += allocated;
      }

      if (actualSaving <= 0n) {
        return null;
      }

      return {
        totalSaving: actualSaving,
        allocations,
        tierApplied,
      };
    };

    const appliedPromotions: AppliedPromotionSnapshot[] = [];

    // Separate candidates into non-stackable vs stackable
    const nonStackableCandidates = candidates.filter(
      (c) => !c.promotion.stackable,
    );
    const stackableCandidates = candidates.filter((c) => c.promotion.stackable);

    // Group non-stackable candidates by stacking_group (null => '__ungrouped__')
    const nonStackableGroups = new Map<string, CandidateType[]>();
    for (const c of nonStackableCandidates) {
      const groupKey = c.promotion.stacking_group ?? '__ungrouped__';
      const arr = nonStackableGroups.get(groupKey) ?? [];
      arr.push(c);
      nonStackableGroups.set(groupKey, arr);
    }

    interface WinningGroupOffer {
      candidate: CandidateType;
      totalSaving: bigint;
      allocations: Map<string, bigint>;
      tierApplied?: {
        minQuantity: number;
        benefitType: 'fixed' | 'percentage';
      };
    }

    const winningGroupOffers: WinningGroupOffer[] = [];

    for (const [_groupKey, groupCandidates] of nonStackableGroups.entries()) {
      const evaluated: WinningGroupOffer[] = [];
      for (const candidate of groupCandidates) {
        const evalResult = evaluateOffer(candidate, parsedLines);
        if (
          evalResult &&
          (evalResult.totalSaving > 0n ||
            candidate.promotion.benefit_type === 'free_delivery')
        ) {
          evaluated.push({
            candidate,
            totalSaving: evalResult.totalSaving,
            allocations: evalResult.allocations,
            tierApplied: evalResult.tierApplied,
          });
        }
      }

      // In each group: Highest customer saving -> Higher priority -> UUID ASC
      evaluated.sort((a, b) => {
        if (b.totalSaving !== a.totalSaving) {
          return b.totalSaving > a.totalSaving ? 1 : -1;
        }
        if (b.candidate.promotion.priority !== a.candidate.promotion.priority) {
          return (
            b.candidate.promotion.priority - a.candidate.promotion.priority
          );
        }
        return a.candidate.promotion.id.localeCompare(b.candidate.promotion.id);
      });

      if (evaluated.length > 0) {
        winningGroupOffers.push(evaluated[0]);
      }
    }

    // Sort winning non-stackable offers: Higher priority -> UUID ASC
    winningGroupOffers.sort((a, b) => {
      if (b.candidate.promotion.priority !== a.candidate.promotion.priority) {
        return b.candidate.promotion.priority - a.candidate.promotion.priority;
      }
      return a.candidate.promotion.id.localeCompare(b.candidate.promotion.id);
    });

    // Apply winning non-stackable offers sequentially on remaining base
    for (const win of winningGroupOffers) {
      const evalResult = evaluateOffer(win.candidate, parsedLines);
      if (!evalResult) {
        continue;
      }

      if (evalResult.totalSaving > 0n) {
        for (const [lineId, allocated] of evalResult.allocations.entries()) {
          const line = parsedLines.find((l) => l.id === lineId);
          if (line) {
            line.remainingBase -= allocated;
            line.totalDiscountAllocated += allocated;
            line.appliedPromotionIds.push(win.candidate.promotion.id);
          }
        }
      }

      if (
        evalResult.totalSaving > 0n ||
        win.candidate.promotion.benefit_type === 'free_delivery'
      ) {
        appliedPromotions.push({
          promotionId: win.candidate.promotion.id,
          name: win.candidate.promotion.name,
          triggerType: win.candidate.promotion.trigger_type,
          benefitType: win.candidate.promotion.benefit_type,
          discountMinor: formatMoney(evalResult.totalSaving),
          ruleVersion: win.candidate.promotion.rule_version,
          ...(evalResult.tierApplied
            ? { tierApplied: evalResult.tierApplied }
            : {}),
        });
      }
    }

    // Now evaluate stackable candidates in descending priority, UUID ASC
    stackableCandidates.sort((a, b) => {
      if (b.promotion.priority !== a.promotion.priority) {
        return b.promotion.priority - a.promotion.priority;
      }
      return a.promotion.id.localeCompare(b.promotion.id);
    });

    for (const stackable of stackableCandidates) {
      const evalResult = evaluateOffer(stackable, parsedLines);
      if (!evalResult) {
        continue;
      }

      if (evalResult.totalSaving > 0n) {
        for (const [lineId, allocated] of evalResult.allocations.entries()) {
          const line = parsedLines.find((l) => l.id === lineId);
          if (line) {
            line.remainingBase -= allocated;
            line.totalDiscountAllocated += allocated;
            line.appliedPromotionIds.push(stackable.promotion.id);
          }
        }
      }

      if (
        evalResult.totalSaving > 0n ||
        stackable.promotion.benefit_type === 'free_delivery'
      ) {
        appliedPromotions.push({
          promotionId: stackable.promotion.id,
          name: stackable.promotion.name,
          triggerType: stackable.promotion.trigger_type,
          benefitType: stackable.promotion.benefit_type,
          discountMinor: formatMoney(evalResult.totalSaving),
          ruleVersion: stackable.promotion.rule_version,
          ...(evalResult.tierApplied
            ? { tierApplied: evalResult.tierApplied }
            : {}),
        });
      }
    }

    const totalDiscount = parsedLines.reduce(
      (sum, l) => sum + l.totalDiscountAllocated,
      0n,
    );
    const netTotal = totalSubtotal - totalDiscount;

    const lineAllocations: LineDiscountAllocation[] = parsedLines.map((l) => ({
      lineId: l.id,
      lineNumber: l.lineNumber,
      variantId: l.variantId,
      quantity: l.quantity,
      unitPriceMinor: formatMoney(l.unitPrice),
      lineSubtotalMinor: formatMoney(l.lineSubtotal),
      discountMinor: formatMoney(l.totalDiscountAllocated),
      lineTotalMinor: formatMoney(l.lineSubtotal - l.totalDiscountAllocated),
      appliedPromotionIds: l.appliedPromotionIds,
    }));

    return {
      subtotalMinor: formatMoney(totalSubtotal),
      discountMinor: formatMoney(totalDiscount),
      netTotalMinor: formatMoney(netTotal),
      appliedPromotions,
      lineAllocations,
    };
  }

  /**
   * Calculates delivery charge and policy breakdown according to BACKEND-DECISIONS.md § 4.
   */
  public calculateDeliveryCharge(
    lines: Array<{
      id: string;
      lineNumber?: number;
      variantId?: string;
      productId: string;
      categoryId: string;
      collectionIds?: string[];
      quantity: number;
      weightGrams?: number | null;
      lineSubtotal: bigint;
      remainingBase?: bigint;
    }>,
    rate: {
      id: string;
      zoneId: string;
      methodCode: string;
      baseMinor: string;
      perKgMinor: string;
      codFeeMinor: string;
      freeThresholdMinor: string | null;
    },
    netMerchandiseTotal: bigint,
    appliedCandidates: Array<{
      promotion: PromotionRecord;
      targets: PromotionTargetRecord[];
    }>,
  ): {
    deliveryChargeMinor: string;
    deliveryDetails: DeliveryPricingBreakdown;
  } {
    const baseMinor = parseMoney(rate.baseMinor);
    const perKgMinor = parseMoney(rate.perKgMinor);
    const codFeeMinor = parseMoney(rate.codFeeMinor);

    // Missing weight guard:
    // "For an active perKgMinor>0 rate, missing weights cause a validation error; weight zero is allowed but explicitly declared."
    if (perKgMinor > 0n) {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.weightGrams === null || l.weightGrams === undefined) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Variant weight is required for weight-rated delivery (line ${l.lineNumber ?? i + 1})`,
            details: [
              {
                field: `items[${i}].weightGrams`,
                code: 'WEIGHT_REQUIRED',
                message: 'Variant weight is missing for weight-rated delivery',
              },
            ],
          });
        }
      }
    }

    const totalWeightGrams = lines.reduce(
      (sum, l) => sum + l.quantity * (l.weightGrams ?? 0),
      0,
    );
    const billableKg = Math.ceil(totalWeightGrams / 1000);
    const standardWeightCharge = perKgMinor * BigInt(billableKg);

    // 1. Check rate freeThresholdMinor against net merchandise total
    if (
      rate.freeThresholdMinor !== null &&
      rate.freeThresholdMinor !== undefined
    ) {
      const freeThreshold = parseMoney(rate.freeThresholdMinor);
      if (netMerchandiseTotal >= freeThreshold) {
        return {
          deliveryChargeMinor: '0',
          deliveryDetails: {
            zoneId: rate.zoneId,
            rateId: rate.id,
            methodCode: rate.methodCode,
            baseMinor: '0',
            weightChargeMinor: '0',
            codFeeMinor: '0',
            billableKg,
            waivedByPolicy: 'threshold',
          },
        };
      }
    }

    // 2. Check applied whole_order delivery policy
    const wholeOrderPromo = appliedCandidates.find(
      (c) => c.promotion.delivery_policy === 'whole_order',
    );
    if (wholeOrderPromo) {
      return {
        deliveryChargeMinor: '0',
        deliveryDetails: {
          zoneId: rate.zoneId,
          rateId: rate.id,
          methodCode: rate.methodCode,
          baseMinor: '0',
          weightChargeMinor: '0',
          codFeeMinor: '0',
          billableKg,
          waivedByPolicy: 'whole_order',
        },
      };
    }

    // 3. Check applied eligible_items delivery policy
    const eligibleItemsPromo = appliedCandidates.find(
      (c) => c.promotion.delivery_policy === 'eligible_items',
    );
    if (eligibleItemsPromo) {
      const nonEligibleLines = lines.filter((l) => {
        if (eligibleItemsPromo.promotion.target_scope === 'all') {
          return false;
        }
        return !this.isLineMatchingTargetsSync(
          l,
          eligibleItemsPromo.targets,
        );
      });

      if (nonEligibleLines.length === 0) {
        // All items eligible: waive base and weight. COD fee remains charged!
        return {
          deliveryChargeMinor: formatMoney(codFeeMinor),
          deliveryDetails: {
            zoneId: rate.zoneId,
            rateId: rate.id,
            methodCode: rate.methodCode,
            baseMinor: '0',
            weightChargeMinor: '0',
            codFeeMinor: formatMoney(codFeeMinor),
            billableKg: 0,
            waivedByPolicy: 'eligible_items',
          },
        };
      } else {
        // Mixed items: charge 1 base fee + weight of non-eligible items + COD fee
        const nonEligibleWeightGrams = nonEligibleLines.reduce(
          (sum, l) => sum + l.quantity * (l.weightGrams ?? 0),
          0,
        );
        const nonEligibleBillableKg = Math.ceil(nonEligibleWeightGrams / 1000);
        const nonEligibleWeightCharge =
          perKgMinor * BigInt(nonEligibleBillableKg);
        const totalDelivery = baseMinor + nonEligibleWeightCharge + codFeeMinor;

        return {
          deliveryChargeMinor: formatMoney(totalDelivery),
          deliveryDetails: {
            zoneId: rate.zoneId,
            rateId: rate.id,
            methodCode: rate.methodCode,
            baseMinor: formatMoney(baseMinor),
            weightChargeMinor: formatMoney(nonEligibleWeightCharge),
            codFeeMinor: formatMoney(codFeeMinor),
            billableKg: nonEligibleBillableKg,
            waivedByPolicy: 'eligible_items',
          },
        };
      }
    }

    // 4. Standard delivery (none)
    const totalDelivery = baseMinor + standardWeightCharge + codFeeMinor;
    return {
      deliveryChargeMinor: formatMoney(totalDelivery),
      deliveryDetails: {
        zoneId: rate.zoneId,
        rateId: rate.id,
        methodCode: rate.methodCode,
        baseMinor: formatMoney(baseMinor),
        weightChargeMinor: formatMoney(standardWeightCharge),
        codFeeMinor: formatMoney(codFeeMinor),
        billableKg,
        waivedByPolicy: 'none',
      },
    };
  }

  /**
   * Admin Promotion Preview:
   * Preview pricing calculation and delivery charges with optional in-memory proposed promotion.
   * Zero side effects: proposed promotion is NEVER persisted.
   * Conforms to API SPECIFICATION.md § 9.2.
   * Access: promotions.view
   */
  public async previewPricing(
    rawInput: unknown,
    authority: EffectiveStaffAuthority,
  ): Promise<PricingPreview> {
    this.assertPermission(authority, 'promotions.view');
    const input: PromotionPreviewInput =
      this.validator.validatePromotionPreviewInput(rawInput);

    // 1. Resolve variant details
    const variantIds = input.items.map((it) => it.variantId);
    let lines: PricingLineItem[];

    if (this.db.isConfigured()) {
      const variantRes = await this.db.query<{
        variant_id: string;
        price_minor: string | bigint;
        weight_grams: number | null;
        product_id: string;
        category_id: string;
        collection_ids: string[];
      }>(
        `SELECT pv.id AS variant_id, pv.price_minor, pv.weight_grams,
                p.id AS product_id, p.category_id,
                COALESCE(
                  ARRAY(SELECT collection_id FROM collection_products WHERE product_id = p.id),
                  '{}'::uuid[]
                ) AS collection_ids
         FROM product_variants pv
         JOIN products p ON pv.product_id = p.id
         WHERE pv.id = ANY($1);`,
        [variantIds],
      );
      const variantMap = new Map(variantRes.rows.map((r) => [r.variant_id, r]));

      for (let idx = 0; idx < input.items.length; idx++) {
        const it = input.items[idx];
        if (!variantMap.has(it.variantId)) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant ${it.variantId} not found`,
            details: [
              {
                field: `items[${idx}].variantId`,
                code: 'NOT_FOUND',
                message: `Variant ${it.variantId} not found`,
              },
            ],
          });
        }
      }

      lines = input.items.map((it, idx) => {
        const v = variantMap.get(it.variantId)!;
        return {
          id: randomUUID(),
          lineNumber: idx + 1,
          variantId: it.variantId,
          productId: v.product_id,
          categoryId: v.category_id,
          collectionIds: v.collection_ids ?? [],
          unitPriceMinor: String(v.price_minor),
          quantity: it.quantity,
          weightGrams: v.weight_grams,
        };
      });
    } else {
      // In-memory fallback
      for (let idx = 0; idx < input.items.length; idx++) {
        const it = input.items[idx];
        if (!this.memoryVariants.has(it.variantId)) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant ${it.variantId} not found`,
            details: [
              {
                field: `items[${idx}].variantId`,
                code: 'NOT_FOUND',
                message: `Variant ${it.variantId} not found`,
              },
            ],
          });
        }
      }

      lines = input.items.map((it, idx) => {
        const v = this.memoryVariants.get(it.variantId)!;
        return {
          id: randomUUID(),
          lineNumber: idx + 1,
          variantId: it.variantId,
          productId: v.productId,
          categoryId: v.categoryId,
          collectionIds: v.collectionIds ?? [],
          unitPriceMinor: v.priceMinor,
          quantity: it.quantity,
          weightGrams: v.weightGrams,
        };
      });
    }

    // 2. Resolve delivery zone and rate
    let resolvedRate: {
      id: string;
      zoneId: string;
      methodCode: string;
      baseMinor: string;
      perKgMinor: string;
      codFeeMinor: string;
      freeThresholdMinor: string | null;
    };

    if (this.db.isConfigured()) {
      const zoneRes = await this.db.query(
        'SELECT * FROM delivery_zones WHERE id = $1 AND active = true;',
        [input.deliveryZoneId],
      );
      if (zoneRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Delivery zone ${input.deliveryZoneId} not found or inactive`,
          details: [
            {
              field: 'deliveryZoneId',
              code: 'NOT_FOUND',
              message: 'Zone not found or inactive',
            },
          ],
        });
      }

      if (input.deliveryRateId) {
        const rateRes = await this.db.query<{
          id: string;
          zone_id: string;
          method_code: string;
          base_minor: string | bigint;
          per_kg_minor: string | bigint;
          cod_fee_minor: string | bigint;
          free_threshold_minor: string | bigint | null;
        }>(
          'SELECT * FROM delivery_rates WHERE id = $1 AND zone_id = $2 AND active = true;',
          [input.deliveryRateId, input.deliveryZoneId],
        );
        if (rateRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Delivery rate ${input.deliveryRateId} not found for zone ${input.deliveryZoneId}`,
            details: [
              {
                field: 'deliveryRateId',
                code: 'NOT_FOUND',
                message: 'Rate not found for zone',
              },
            ],
          });
        }
        const r = rateRes.rows[0];
        resolvedRate = {
          id: r.id,
          zoneId: r.zone_id,
          methodCode: r.method_code,
          baseMinor: String(r.base_minor),
          perKgMinor: String(r.per_kg_minor),
          codFeeMinor: String(r.cod_fee_minor),
          freeThresholdMinor:
            r.free_threshold_minor !== null
              ? String(r.free_threshold_minor)
              : null,
        };
      } else {
        const rateRes = await this.db.query<{
          id: string;
          zone_id: string;
          method_code: string;
          base_minor: string | bigint;
          per_kg_minor: string | bigint;
          cod_fee_minor: string | bigint;
          free_threshold_minor: string | bigint | null;
        }>(
          'SELECT * FROM delivery_rates WHERE zone_id = $1 AND active = true ORDER BY created_at ASC LIMIT 1;',
          [input.deliveryZoneId],
        );
        if (rateRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `No active delivery rate found for zone ${input.deliveryZoneId}`,
            details: [
              {
                field: 'deliveryZoneId',
                code: 'RATE_NOT_FOUND',
                message: 'No rate found for zone',
              },
            ],
          });
        }
        const r = rateRes.rows[0];
        resolvedRate = {
          id: r.id,
          zoneId: r.zone_id,
          methodCode: r.method_code,
          baseMinor: String(r.base_minor),
          perKgMinor: String(r.per_kg_minor),
          codFeeMinor: String(r.cod_fee_minor),
          freeThresholdMinor:
            r.free_threshold_minor !== null
              ? String(r.free_threshold_minor)
              : null,
        };
      }
    } else {
      // In-memory fallback
      const zone = this.memoryZones.get(input.deliveryZoneId);
      if (!zone) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Delivery zone ${input.deliveryZoneId} not found`,
          details: [
            {
              field: 'deliveryZoneId',
              code: 'NOT_FOUND',
              message: 'Zone not found',
            },
          ],
        });
      }

      if (input.deliveryRateId) {
        const r = this.memoryRates.get(input.deliveryRateId);
        if (!r || r.zoneId !== input.deliveryZoneId || !r.active) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Delivery rate ${input.deliveryRateId} not found for zone ${input.deliveryZoneId}`,
            details: [
              {
                field: 'deliveryRateId',
                code: 'NOT_FOUND',
                message: 'Rate not found for zone',
              },
            ],
          });
        }
        resolvedRate = {
          id: r.id,
          zoneId: r.zoneId,
          methodCode: r.methodCode,
          baseMinor: r.baseMinor,
          perKgMinor: r.perKgMinor,
          codFeeMinor: r.codFeeMinor,
          freeThresholdMinor: r.freeThresholdMinor,
        };
      } else {
        const rates = Array.from(this.memoryRates.values()).filter(
          (r) => r.zoneId === input.deliveryZoneId && r.active,
        );
        if (rates.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `No active delivery rate found for zone ${input.deliveryZoneId}`,
            details: [
              {
                field: 'deliveryZoneId',
                code: 'RATE_NOT_FOUND',
                message: 'No rate found for zone',
              },
            ],
          });
        }
        const r = rates[0];
        resolvedRate = {
          id: r.id,
          zoneId: r.zoneId,
          methodCode: r.methodCode,
          baseMinor: r.baseMinor,
          perKgMinor: r.perKgMinor,
          codFeeMinor: r.codFeeMinor,
          freeThresholdMinor: r.freeThresholdMinor,
        };
      }
    }

    // 3. Candidate pool & proposed promotion handling
    const ruleWarnings: string[] = [];
    const now = new Date();
    const activePromos = await this.getActiveAutomaticPromotions(now);
    const candidates = [...activePromos];

    if (input.proposedPromotion) {
      const prop = input.proposedPromotion;
      const tempId = randomUUID();
      const proposedRecord: PromotionRecord = {
        id: tempId,
        name: prop.name,
        trigger_type: prop.triggerType,
        benefit_type: prop.benefitType,
        amount_minor: prop.amountMinor ?? null,
        percentage: prop.percentage ?? null,
        min_subtotal_minor: prop.minSubtotalMinor ?? '0',
        min_quantity: prop.minQuantity ?? 1,
        max_discount_minor: prop.maxDiscountMinor ?? null,
        target_scope: prop.targetScope ?? 'all',
        delivery_policy: prop.deliveryPolicy ?? 'none',
        stacking_group: prop.stackingGroup ?? null,
        stackable: Boolean(prop.stackable),
        priority: prop.priority ?? 0,
        starts_at: prop.startsAt,
        ends_at: prop.endsAt ?? null,
        rule_version: 1,
        status: prop.status ?? 'active',
        updated_at: now,
        created_at: now,
      };

      const proposedTargets: PromotionTargetRecord[] = (prop.targets ?? []).map(
        (t) => ({
          id: randomUUID(),
          promotion_id: tempId,
          product_id: t.kind === 'product' ? t.targetId : null,
          category_id: t.kind === 'category' ? t.targetId : null,
          collection_id: t.kind === 'collection' ? t.targetId : null,
          created_at: now,
        }),
      );

      const proposedTiers: PromotionTierRecord[] = (prop.tiers ?? []).map(
        (t) => ({
          id: randomUUID(),
          promotion_id: tempId,
          min_quantity: t.minQuantity,
          benefit_type: t.benefitType,
          amount_minor: t.amountMinor ?? null,
          percentage: t.percentage ?? null,
          created_at: now,
        }),
      );

      // Rule warnings for proposed promotion
      const startsAtTime = new Date(prop.startsAt).getTime();
      if (startsAtTime > now.getTime()) {
        ruleWarnings.push('Proposed promotion schedule has not started yet');
      }
      if (prop.endsAt) {
        const endsAtTime = new Date(prop.endsAt).getTime();
        if (endsAtTime <= now.getTime()) {
          ruleWarnings.push('Proposed promotion schedule has already expired');
        }
      }

      const previewAncestorsMap = await this.buildCategoryAncestorsMap(
        lines.map((l) => l.categoryId),
      );

      const matchingLines = lines.filter((l) => {
        if (prop.targetScope === 'all') return true;
        return this.isLineMatchingTargetsSync(
          l,
          proposedTargets,
          previewAncestorsMap,
        );
      });

      if (prop.targetScope === 'selected' && matchingLines.length === 0) {
        ruleWarnings.push('No preview items match proposed promotion targets');
      }

      const matchingSubtotal = matchingLines.reduce(
        (sum, l) => sum + parseMoney(l.unitPriceMinor) * BigInt(l.quantity),
        0n,
      );
      const matchingQty = matchingLines.reduce((sum, l) => sum + l.quantity, 0);

      if (
        prop.minSubtotalMinor &&
        matchingSubtotal < parseMoney(prop.minSubtotalMinor)
      ) {
        ruleWarnings.push(
          'Proposed promotion minimum subtotal threshold not reached',
        );
      }

      if (prop.minQuantity && matchingQty < prop.minQuantity) {
        ruleWarnings.push(
          'Proposed promotion minimum quantity threshold not reached',
        );
      }

      if (prop.benefitType === 'quantity_tier') {
        const qualifying = proposedTiers.filter(
          (t) => t.min_quantity <= matchingQty,
        );
        if (qualifying.length === 0) {
          ruleWarnings.push(
            'Proposed promotion quantity tier minimum quantity not reached',
          );
        }
      }

      // Add to candidates pool
      candidates.push({
        promotion: proposedRecord,
        targets: proposedTargets,
        tiers: proposedTiers,
      });
    }

    // 4. Run discount engine
    const calcResult = await this.calculateAutomaticDiscounts(
      lines,
      { now, customerId: input.customerId },
      candidates,
    );

    let couponDiscountMinor = '0';
    let couponAppliedSnapshot: AppliedPromotionSnapshot | null = null;
    let couponCandidate: {
      promotion: PromotionRecord;
      targets: PromotionTargetRecord[];
      tiers: PromotionTierRecord[];
    } | null = null;

    if (input.couponCode) {
      const merchandiseSubtotalAfterAuto = parseMoney(calcResult.netTotalMinor);
      const couponEval = await this.evaluateMemberCoupon(
        input.couponCode,
        input.customerId,
        merchandiseSubtotalAfterAuto,
        lines,
        now,
      );

      couponDiscountMinor = couponEval.discountMinor;
      couponCandidate = {
        promotion: couponEval.promotion,
        targets: couponEval.targets,
        tiers: couponEval.tiers,
      };

      couponAppliedSnapshot = {
        promotionId: couponEval.promotion.id,
        name: couponEval.promotion.name,
        triggerType: 'coupon',
        benefitType: couponEval.promotion.benefit_type,
        discountMinor: couponEval.discountMinor,
        ruleVersion: couponEval.promotion.rule_version,
      };

      // Add coupon line allocations
      for (const [lineId, disc] of couponEval.allocations.entries()) {
        const existing = calcResult.lineAllocations.find(
          (la) => la.lineId === lineId,
        );
        if (existing) {
          const combinedDisc = parseMoney(existing.discountMinor) + disc;
          existing.discountMinor = formatMoney(combinedDisc);
          const lineSubtotal = parseMoney(existing.lineSubtotalMinor);
          const remaining = lineSubtotal - combinedDisc;
          existing.lineTotalMinor = formatMoney(
            remaining > 0n ? remaining : 0n,
          );
          if (!existing.appliedPromotionIds.includes(couponEval.promotion.id)) {
            existing.appliedPromotionIds.push(couponEval.promotion.id);
          }
        }
      }
    }

    // 5. Run delivery charge calculation
    const appliedCandidates = calcResult.appliedPromotions
      .map((ap) => candidates.find((c) => c.promotion.id === ap.promotionId))
      .filter((c): c is NonNullable<typeof c> => c !== undefined);

    if (couponCandidate) {
      appliedCandidates.push(couponCandidate);
    }

    const netMerchandiseTotal =
      parseMoney(calcResult.netTotalMinor) - parseMoney(couponDiscountMinor);
    const finalNetMerchandise =
      netMerchandiseTotal > 0n ? netMerchandiseTotal : 0n;

    const deliveryResult = this.calculateDeliveryCharge(
      lines.map((l) => ({
        ...l,
        lineSubtotal: parseMoney(l.unitPriceMinor) * BigInt(l.quantity),
      })),
      resolvedRate,
      finalNetMerchandise,
      appliedCandidates,
    );

    // 6. Net payable: finalNetMerchandise + deliveryCharge (tax is 0)
    const deliveryCharge = parseMoney(deliveryResult.deliveryChargeMinor);
    const netPayable = finalNetMerchandise + deliveryCharge;

    const previewLineAllocations: LineDiscountAllocation[] =
      calcResult.lineAllocations.map((la) => {
        const orig = lines.find((l) => l.id === la.lineId);
        return {
          ...la,
          variantId: orig?.variantId,
          quantity: orig?.quantity,
          unitPriceMinor: orig?.unitPriceMinor
            ? String(orig.unitPriceMinor)
            : undefined,
        };
      });

    const finalAppliedPromotions = [...calcResult.appliedPromotions];
    if (couponAppliedSnapshot) {
      finalAppliedPromotions.push(couponAppliedSnapshot);
    }

    const totalDiscount =
      parseMoney(calcResult.discountMinor) + parseMoney(couponDiscountMinor);

    return {
      previewOnly: true,
      subtotalMinor: calcResult.subtotalMinor,
      discountMinor: formatMoney(totalDiscount),
      merchandiseTotalMinor: formatMoney(finalNetMerchandise),
      deliveryChargeMinor: deliveryResult.deliveryChargeMinor,
      deliveryDetails: deliveryResult.deliveryDetails,
      taxMinor: '0',
      netPayableMinor: formatMoney(netPayable),
      appliedPromotions: finalAppliedPromotions,
      lineAllocations: previewLineAllocations,
      ruleWarnings,
    };
  }
}
