/**
 * ANL-004: Correct Distincts, Weighted Ratios and Bounded Distributions
 * Types for nonadditive active users (DAU/WAU/MAU), weighted averages, and bounded histograms.
 */

import type { CoverageStatus } from './rollup.types.js';

export type IdentityBasis = 'anonymous' | 'account';

export interface DailyActivityMembershipRecord {
  id: string;
  business_date: string; // YYYY-MM-DD
  subject_hash: string;
  identity_basis: IdentityBasis;
  scope_key: string;
  expires_at: Date;
  created_at: Date;
}

export interface RecordMembershipParams {
  subjectHash: string;
  businessDate: string | Date;
  identityBasis?: IdentityBasis;
  scopeKey?: string;
}

export interface ActiveUsersQuery {
  from: string | Date;
  to: string | Date;
  interval?: 'day' | 'week' | 'month';
  identityBasis?: IdentityBasis;
  scopeKey?: string;
  asOfDate?: string | Date;
}

export interface ActiveUsersPoint {
  bucketStart: string;
  bucketEnd: string;
  value: number | null;
  approximate: boolean;
  coverage: CoverageStatus;
  status: 'final' | 'provisional' | 'unavailable';
}

export interface ActiveUsersTrendSeries {
  metric: 'active_users';
  unit: 'count';
  interval: 'day' | 'week' | 'month';
  identityBasis: IdentityBasis;
  scopeKey: string;
  approximate: boolean;
  coverage: CoverageStatus;
  asOf: string;
  points: ActiveUsersPoint[];
}

export interface HistogramBucket {
  min: number;
  max: number; // Infinity can be represented as Number.MAX_SAFE_INTEGER or similar
  count: number;
}

export interface HistogramDistribution {
  unit: string;
  buckets: HistogramBucket[];
  count: number;
  sum: number;
  p50?: number;
  p75?: number;
  p90?: number;
  p95?: number;
}

export interface WeightedRatioResult {
  numeratorSum: number;
  denominatorSum: number;
  ratio: number | null;
  sampleCount: number;
}
