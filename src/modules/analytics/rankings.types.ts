/**
 * ANL-006: Separate Attention and Bestseller Ranking Snapshots
 * Contracts and DTOs for product rankings, trending weights, and bestseller unit calculations.
 */

export type RankingKind = 'trending' | 'bestseller';

export interface ProductRankingRecord {
  id: string;
  product_id: string;
  ranking_kind: RankingKind;
  scope_key: string;
  period_start: Date;
  period_end: Date;
  rule_version: number;
  score: number;
  position: number;
  calculated_at: Date;
  created_at: Date;
}

export interface ProductRankingRowView {
  productId: string;
  title: string;
  score: number;
  position: number;
}

export interface ProductRankingReport {
  ranking: RankingKind;
  ruleVersion: number;
  period: string;
  asOf: string;
  rows: ProductRankingRowView[];
  coverage: 'complete' | 'insufficient_data' | 'unavailable';
}

export interface ProductRankingQuery {
  ranking: RankingKind;
  categoryId?: string;
  limit?: number;
  asOfDate?: string | Date;
}

export interface TrendingEventInput {
  productId: string;
  visitorHash: string;
  actionType: 'product_view' | 'add_to_cart' | 'checkout_start';
  occurredAt: Date;
  isBot?: boolean;
}

export interface BestsellerUnitInput {
  productId: string;
  deliveredUnits: number;
  returnedUnits: number;
}
