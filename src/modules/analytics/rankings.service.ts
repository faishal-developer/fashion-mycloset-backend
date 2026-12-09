import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import type {
  RankingKind,
  ProductRankingRecord,
  ProductRankingRowView,
  ProductRankingReport,
  ProductRankingQuery,
  TrendingEventInput,
  BestsellerUnitInput,
} from './rankings.types.js';

export const TRENDING_DAYS = 7;
export const TRENDING_DECAY = 0.8;
export const TRENDING_WEIGHTS = {
  product_view: 1,
  add_to_cart: 3,
  checkout_start: 5,
} as const;

export const BESTSELLER_DAYS = 30;
export const RANKINGS_RULE_VERSION = 1;
export const MAX_RANKINGS_LIMIT = 100;

@Injectable()
export class RankingsService {
  private readonly logger = new Logger(RankingsService.name);

  // In-memory simulation stores for testing and fallback
  private readonly memoryRankings = new Map<string, ProductRankingRecord>();
  private readonly memoryProducts = new Map<
    string,
    { id: string; title: string; status: string; categoryId?: string }
  >();
  private readonly memoryTrendingEvents: TrendingEventInput[] = [];
  private readonly memoryBestsellerUnits: BestsellerUnitInput[] = [];

  constructor(private readonly db: DatabaseService) {}

  clearMemory(): void {
    this.memoryRankings.clear();
    this.memoryProducts.clear();
    this.memoryTrendingEvents.length = 0;
    this.memoryBestsellerUnits.length = 0;
  }

  seedMemoryProduct(product: {
    id: string;
    title: string;
    status?: string;
    categoryId?: string;
  }): void {
    this.memoryProducts.set(product.id, {
      id: product.id,
      title: product.title,
      status: product.status ?? 'published',
      categoryId: product.categoryId,
    });
  }

  seedMemoryTrendingEvent(event: TrendingEventInput): void {
    this.memoryTrendingEvents.push(event);
  }

  seedMemoryBestsellerUnits(unit: BestsellerUnitInput): void {
    this.memoryBestsellerUnits.push(unit);
  }

  getMemoryRankings(): ProductRankingRecord[] {
    return Array.from(this.memoryRankings.values());
  }

  // ---------------------------------------------------------------------------
  // 1. Trending 7-Day Attention Ranking Snapshot
  // ---------------------------------------------------------------------------

  /**
   * Computes trending attention score over 7 days with exponential decay:
   * Score = SUM_{d=0..6} 0.8^d * (views * 1 + carts * 3 + checkouts * 5)
   * Capped per visitor/product/day to resist bots and click manipulation.
   */
  async computeTrendingSnapshot(
    asOfDate: Date = new Date(),
    scopeKey = 'global',
  ): Promise<ProductRankingRecord[]> {
    const periodEnd = new Date(asOfDate);
    const periodStart = new Date(
      periodEnd.getTime() - TRENDING_DAYS * 24 * 60 * 60 * 1000,
    );

    // Retrieve active published products
    const products = await this.getPublishedProducts();
    const productMap = new Map(products.map((p) => [p.id, p]));

    // Step 1: Gather and deduplicate events by (productId, dayIndex, visitorHash, actionType)
    // Map: productId -> dayIndex (0..6) -> actionType -> Set<visitorHash>
    const productStats = new Map<
      string,
      Map<number, Map<keyof typeof TRENDING_WEIGHTS, Set<string>>>
    >();

    const events = await this.getTrendingEvents(periodStart, periodEnd);

    for (const evt of events) {
      if (evt.isBot) continue; // Exclude automated bot traffic
      if (!productMap.has(evt.productId)) continue; // Exclude non-published / archived products

      const elapsedMs = periodEnd.getTime() - evt.occurredAt.getTime();
      const elapsedDays = Math.min(
        TRENDING_DAYS - 1,
        Math.max(0, Math.floor(elapsedMs / (24 * 60 * 60 * 1000))),
      );

      let dayMap = productStats.get(evt.productId);
      if (!dayMap) {
        dayMap = new Map();
        productStats.set(evt.productId, dayMap);
      }

      let actionMap = dayMap.get(elapsedDays);
      if (!actionMap) {
        actionMap = new Map();
        dayMap.set(elapsedDays, actionMap);
      }

      let visitorSet = actionMap.get(evt.actionType);
      if (!visitorSet) {
        visitorSet = new Set();
        actionMap.set(evt.actionType, visitorSet);
      }

      // Deduplication per visitor / product / day
      visitorSet.add(evt.visitorHash);
    }

    // Step 2: Compute decayed scores
    const scoredProducts: Array<{
      productId: string;
      score: number;
      totalRawEvents: number;
    }> = [];

    for (const [productId, dayMap] of productStats.entries()) {
      let score = 0;
      let totalRawEvents = 0;

      for (let d = 0; d < TRENDING_DAYS; d++) {
        const decayMultiplier = Math.pow(TRENDING_DECAY, d);
        const actionMap = dayMap.get(d);
        if (!actionMap) continue;

        const views = actionMap.get('product_view')?.size ?? 0;
        const carts = actionMap.get('add_to_cart')?.size ?? 0;
        const checkouts = actionMap.get('checkout_start')?.size ?? 0;

        const dayPoints =
          views * TRENDING_WEIGHTS.product_view +
          carts * TRENDING_WEIGHTS.add_to_cart +
          checkouts * TRENDING_WEIGHTS.checkout_start;

        score += dayPoints * decayMultiplier;
        totalRawEvents += views + carts + checkouts;
      }

      if (score > 0) {
        scoredProducts.push({
          productId,
          score: Number(score.toFixed(6)),
          totalRawEvents,
        });
      }
    }

    // Step 3: Deterministic tie-breaking: score DESC, rawEvents DESC, productId ASC
    scoredProducts.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.totalRawEvents !== a.totalRawEvents)
        return b.totalRawEvents - a.totalRawEvents;
      return a.productId.localeCompare(b.productId);
    });

    // Step 4: Assign positions and limit to MAX_RANKINGS_LIMIT (100)
    const records: ProductRankingRecord[] = [];
    const capped = scoredProducts.slice(0, MAX_RANKINGS_LIMIT);

    for (let i = 0; i < capped.length; i++) {
      const item = capped[i];
      records.push({
        id: randomUUID(),
        product_id: item.productId,
        ranking_kind: 'trending',
        scope_key: scopeKey,
        period_start: periodStart,
        period_end: periodEnd,
        rule_version: RANKINGS_RULE_VERSION,
        score: item.score,
        position: i + 1, // 1-based position
        calculated_at: asOfDate,
        created_at: new Date(),
      });
    }

    // Step 5: Atomically replace existing scope snapshot
    await this.persistScopeSnapshot('trending', scopeKey, records);
    return records;
  }

  // ---------------------------------------------------------------------------
  // 2. Bestseller 30-Day Sales Ranking Snapshot
  // ---------------------------------------------------------------------------

  /**
   * Computes bestseller rankings over 30 days based on delivered units net of returns:
   * Score = MAX(0, delivered_units - returned_units)
   */
  async computeBestsellerSnapshot(
    asOfDate: Date = new Date(),
    scopeKey = 'global',
  ): Promise<ProductRankingRecord[]> {
    const periodEnd = new Date(asOfDate);
    const periodStart = new Date(
      periodEnd.getTime() - BESTSELLER_DAYS * 24 * 60 * 60 * 1000,
    );

    const products = await this.getPublishedProducts();
    const productMap = new Map(products.map((p) => [p.id, p]));

    const units = await this.getBestsellerUnits(periodStart, periodEnd);

    const scoredProducts: Array<{
      productId: string;
      score: number;
      deliveredUnits: number;
    }> = [];

    for (const u of units) {
      if (!productMap.has(u.productId)) continue; // Omit unpublished/archived

      const netUnits = Math.max(0, u.deliveredUnits - u.returnedUnits);
      if (netUnits > 0) {
        scoredProducts.push({
          productId: u.productId,
          score: netUnits,
          deliveredUnits: u.deliveredUnits,
        });
      }
    }

    // Deterministic tie-breaking: score DESC, deliveredUnits DESC, productId ASC
    scoredProducts.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.deliveredUnits !== a.deliveredUnits)
        return b.deliveredUnits - a.deliveredUnits;
      return a.productId.localeCompare(b.productId);
    });

    const records: ProductRankingRecord[] = [];
    const capped = scoredProducts.slice(0, MAX_RANKINGS_LIMIT);

    for (let i = 0; i < capped.length; i++) {
      const item = capped[i];
      records.push({
        id: randomUUID(),
        product_id: item.productId,
        ranking_kind: 'bestseller',
        scope_key: scopeKey,
        period_start: periodStart,
        period_end: periodEnd,
        rule_version: RANKINGS_RULE_VERSION,
        score: item.score,
        position: i + 1,
        calculated_at: asOfDate,
        created_at: new Date(),
      });
    }

    await this.persistScopeSnapshot('bestseller', scopeKey, records);
    return records;
  }

  // ---------------------------------------------------------------------------
  // 3. Product Ranking Report Reader
  // ---------------------------------------------------------------------------

  /**
   * Reads published ranking snapshot for admin reports or storefront highlights.
   * Conforms to API SPECIFICATION.md § 13.1 (GET /admin/reports/products).
   */
  async getRankingReport(
    query: ProductRankingQuery,
    asOfDate: Date = new Date(),
  ): Promise<ProductRankingReport> {
    const { ranking, categoryId, limit = 50 } = query;
    const boundedLimit = Math.min(Math.max(1, limit), MAX_RANKINGS_LIMIT);
    const scopeKey = categoryId ? `category:${categoryId}` : 'global';

    let records = await this.readScopeSnapshot(ranking, scopeKey);

    // If no records in category scope, fallback to global or empty
    if (records.length === 0 && scopeKey !== 'global') {
      records = await this.readScopeSnapshot(ranking, 'global');
    }

    const products = await this.getPublishedProducts();
    const productTitleMap = new Map(products.map((p) => [p.id, p.title]));

    const rows: ProductRankingRowView[] = records
      .slice(0, boundedLimit)
      .map((r) => ({
        productId: r.product_id,
        title: productTitleMap.get(r.product_id) ?? 'Unknown Product',
        score: r.score,
        position: r.position,
      }));

    const periodStr =
      records.length > 0
        ? `${records[0].period_start.toISOString().slice(0, 10)} to ${records[0].period_end.toISOString().slice(0, 10)}`
        : 'recent';

    return {
      ranking,
      ruleVersion: RANKINGS_RULE_VERSION,
      period: periodStr,
      asOf: asOfDate.toISOString(),
      rows,
      coverage: rows.length > 0 ? 'complete' : 'insufficient_data',
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Persistence Adapters (Dual DB and In-Memory)
  // ---------------------------------------------------------------------------

  private async persistScopeSnapshot(
    rankingKind: RankingKind,
    scopeKey: string,
    records: ProductRankingRecord[],
  ): Promise<void> {
    // 1. In-Memory: Remove existing records for this (ranking_kind, scope_key)
    for (const [key, rec] of this.memoryRankings.entries()) {
      if (rec.ranking_kind === rankingKind && rec.scope_key === scopeKey) {
        this.memoryRankings.delete(key);
      }
    }

    // Insert new records
    for (const rec of records) {
      this.memoryRankings.set(rec.id, { ...rec });
    }

    // 2. Database Persistence with atomic transaction
    if (this.db.isConfigured()) {
      await this.db.transaction(async (client) => {
        await client.query(
          `DELETE FROM product_rankings
           WHERE ranking_kind = $1 AND scope_key = $2`,
          [rankingKind, scopeKey],
        );

        for (const r of records) {
          await client.query(
            `INSERT INTO product_rankings (
               id, product_id, ranking_kind, scope_key, period_start, period_end,
               rule_version, score, position, calculated_at, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              r.id,
              r.product_id,
              r.ranking_kind,
              r.scope_key,
              r.period_start,
              r.period_end,
              r.rule_version,
              r.score,
              r.position,
              r.calculated_at,
              r.created_at,
            ],
          );
        }
      });
    }
  }

  private async readScopeSnapshot(
    rankingKind: RankingKind,
    scopeKey: string,
  ): Promise<ProductRankingRecord[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<ProductRankingRecord>(
        `SELECT id, product_id, ranking_kind, scope_key, period_start, period_end,
                rule_version, score, position, calculated_at, created_at
         FROM product_rankings
         WHERE ranking_kind = $1 AND scope_key = $2
         ORDER BY position ASC`,
        [rankingKind, scopeKey],
      );
      return res.rows.map((r) => ({
        ...r,
        score: Number(r.score),
        position: Number(r.position),
        period_start: new Date(r.period_start),
        period_end: new Date(r.period_end),
        calculated_at: new Date(r.calculated_at),
        created_at: new Date(r.created_at),
      }));
    }

    return Array.from(this.memoryRankings.values())
      .filter((r) => r.ranking_kind === rankingKind && r.scope_key === scopeKey)
      .sort((a, b) => a.position - b.position);
  }

  private async getPublishedProducts(): Promise<
    Array<{ id: string; title: string; status: string }>
  > {
    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        title: string;
        status: string;
      }>(
        `SELECT p.id, COALESCE(pt.title, 'Product ' || SUBSTRING(p.id::text, 1, 8)) AS title, p.status
         FROM products p
         LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
         WHERE p.status = 'published'`,
      );
      return res.rows;
    }
    return Array.from(this.memoryProducts.values()).filter(
      (p) => p.status === 'published',
    );
  }

  private async getTrendingEvents(
    start: Date,
    end: Date,
  ): Promise<TrendingEventInput[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        product_id: string;
        visitor_hash: string;
        event_type: 'product_view' | 'add_to_cart' | 'checkout_start';
        occurred_at: Date;
      }>(
        `SELECT (properties->>'productId')::uuid as product_id,
                v.subject_hash as visitor_hash,
                e.event_type,
                e.occurred_at
         FROM analytics_events e
         JOIN analytics_sessions s ON s.id = e.session_id
         JOIN analytics_visitors v ON v.id = s.visitor_id
         WHERE e.occurred_at >= $1 AND e.occurred_at < $2
           AND e.event_type IN ('product_view', 'add_to_cart', 'checkout_start')
           AND properties->>'productId' IS NOT NULL`,
        [start, end],
      );
      return res.rows.map((r) => ({
        productId: r.product_id,
        visitorHash: r.visitor_hash,
        actionType: r.event_type,
        occurredAt: new Date(r.occurred_at),
      }));
    }

    return this.memoryTrendingEvents.filter(
      (e) => e.occurredAt >= start && e.occurredAt < end,
    );
  }

  private async getBestsellerUnits(
    start: Date,
    end: Date,
  ): Promise<BestsellerUnitInput[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        product_id: string;
        delivered_units: string | number;
        returned_units: string | number;
      }>(
        `SELECT pv.product_id,
                COALESCE(SUM(si.quantity), 0) as delivered_units,
                COALESCE(SUM(ri.inspected_quantity), 0) as returned_units
         FROM product_variants pv
         LEFT JOIN shipment_items si ON si.variant_id = pv.id
         LEFT JOIN shipments sh ON sh.id = si.shipment_id AND sh.status = 'delivered' AND sh.delivered_at >= $1 AND sh.delivered_at < $2
         LEFT JOIN return_items ri ON ri.variant_id = pv.id
         LEFT JOIN returns r ON r.id = ri.return_id AND r.status IN ('completed', 'partially_refunded', 'refunded') AND r.created_at >= $1 AND r.created_at < $2
         GROUP BY pv.product_id`,
        [start, end],
      );
      return res.rows.map((r) => ({
        productId: r.product_id,
        deliveredUnits: Number(r.delivered_units),
        returnedUnits: Number(r.returned_units),
      }));
    }

    return this.memoryBestsellerUnits;
  }
}
