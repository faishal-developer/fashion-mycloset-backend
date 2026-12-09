import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import type {
  IdentityBasis,
  DailyActivityMembershipRecord,
  RecordMembershipParams,
  ActiveUsersQuery,
  ActiveUsersPoint,
  ActiveUsersTrendSeries,
  HistogramBucket,
  HistogramDistribution,
  WeightedRatioResult,
} from './distincts.types.js';

export const MEMBERSHIP_RETENTION_DAYS = 90;

@Injectable()
export class DistinctsService {
  private readonly logger = new Logger(DistinctsService.name);

  // In-memory simulation store
  private readonly memoryMemberships = new Map<
    string,
    DailyActivityMembershipRecord
  >();

  constructor(private readonly db: DatabaseService) {}

  clearMemory(): void {
    this.memoryMemberships.clear();
  }

  getMemoryMemberships(): DailyActivityMembershipRecord[] {
    return Array.from(this.memoryMemberships.values());
  }

  // ---------------------------------------------------------------------------
  // 1. Membership Ingestion & Deduplication
  // ---------------------------------------------------------------------------

  /**
   * Records a daily activity membership for nonadditive active user reports.
   * Keyed on (business_date, subject_hash, identity_basis, scope_key).
   * Retention is bounded to 90 days.
   */
  async recordDailyMembership(
    params: RecordMembershipParams,
  ): Promise<DailyActivityMembershipRecord> {
    const {
      subjectHash,
      businessDate,
      identityBasis = 'anonymous',
      scopeKey = 'storefront',
    } = params;

    const bDateStr =
      typeof businessDate === 'string'
        ? businessDate.slice(0, 10)
        : businessDate.toISOString().slice(0, 10);

    const bDate = new Date(`${bDateStr}T00:00:00.000Z`);
    const expiresAt = new Date(
      bDate.getTime() + MEMBERSHIP_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    const memKey = `${bDateStr}:${subjectHash}:${identityBasis}:${scopeKey}`;

    // Memory Store
    let record = this.memoryMemberships.get(memKey);
    if (!record) {
      record = {
        id: randomUUID(),
        business_date: bDateStr,
        subject_hash: subjectHash,
        identity_basis: identityBasis,
        scope_key: scopeKey,
        expires_at: expiresAt,
        created_at: new Date(),
      };
      this.memoryMemberships.set(memKey, record);
    }

    // Database Persistence
    if (this.db.isConfigured()) {
      await this.db.query(
        `INSERT INTO daily_activity_memberships (
           id, business_date, subject_hash, identity_basis, scope_key, expires_at, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (business_date, subject_hash, identity_basis, scope_key) DO NOTHING`,
        [
          record.id,
          record.business_date,
          record.subject_hash,
          record.identity_basis,
          record.scope_key,
          record.expires_at,
          record.created_at,
        ],
      );
    }

    return record;
  }

  // ---------------------------------------------------------------------------
  // 2. Active User Queries (DAU / WAU / MAU - Never Summing DAU)
  // ---------------------------------------------------------------------------

  /**
   * Evaluates active users (DAU / WAU / MAU) over a date range.
   * Invariant: DAU sums are NEVER displayed as WAU or MAU. Multi-day windows query
   * the exact distinct union of subject_hash from daily memberships.
   * If the requested range exceeds the 90-day retention horizon, points are marked unavailable.
   */
  async getActiveUsersTrend(
    query: ActiveUsersQuery,
  ): Promise<ActiveUsersTrendSeries> {
    const {
      from,
      to,
      interval = 'day',
      identityBasis = 'anonymous',
      scopeKey = 'storefront',
      asOfDate = new Date(),
    } = query;

    const fromDate = new Date(from);
    const toDate = new Date(to);
    const asOf = new Date(asOfDate);

    const retentionHorizon = new Date(
      asOf.getTime() - MEMBERSHIP_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    // Generate intervals
    const windows = this.partitionWindows(fromDate, toDate, interval);
    const points: ActiveUsersPoint[] = [];

    for (const win of windows) {
      const isPastRetention = win.start < retentionHorizon;

      if (isPastRetention) {
        // Membership retention exceeded: exact distincts unavailable
        points.push({
          bucketStart: win.start.toISOString(),
          bucketEnd: win.end.toISOString(),
          value: null,
          approximate: true,
          coverage: 'unavailable',
          status: 'unavailable',
        });
        continue;
      }

      // Query exact distinct union across the window's date span
      const startStr = win.start.toISOString().slice(0, 10);
      const endStr = new Date(win.end.getTime() - 1).toISOString().slice(0, 10);

      const distinctCount = await this.queryDistinctSubjects(
        startStr,
        endStr,
        identityBasis,
        scopeKey,
      );

      points.push({
        bucketStart: win.start.toISOString(),
        bucketEnd: win.end.toISOString(),
        value: distinctCount,
        approximate: false,
        coverage: 'complete',
        status: 'final',
      });
    }

    const hasUnavailable = points.some((p) => p.coverage === 'unavailable');

    return {
      metric: 'active_users',
      unit: 'count',
      interval,
      identityBasis,
      scopeKey,
      approximate: hasUnavailable,
      coverage: hasUnavailable ? 'partial' : 'complete',
      asOf: asOf.toISOString(),
      points,
    };
  }

  private async queryDistinctSubjects(
    startDateStr: string,
    endDateStr: string,
    identityBasis: IdentityBasis,
    scopeKey: string,
  ): Promise<number> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<{ count: string | number }>(
        `SELECT COUNT(DISTINCT subject_hash) as count
         FROM daily_activity_memberships
         WHERE business_date >= $1 AND business_date <= $2
           AND identity_basis = $3 AND scope_key = $4`,
        [startDateStr, endDateStr, identityBasis, scopeKey],
      );
      return Number(res.rows[0]?.count ?? 0);
    }

    // In-Memory Evaluation
    const matchingSubjects = new Set<string>();
    for (const mem of this.memoryMemberships.values()) {
      if (
        mem.business_date >= startDateStr &&
        mem.business_date <= endDateStr &&
        mem.identity_basis === identityBasis &&
        mem.scope_key === scopeKey
      ) {
        matchingSubjects.add(mem.subject_hash);
      }
    }
    return matchingSubjects.size;
  }

  private partitionWindows(
    from: Date,
    to: Date,
    interval: 'day' | 'week' | 'month',
  ): Array<{ start: Date; end: Date }> {
    const windows: Array<{ start: Date; end: Date }> = [];
    const current = new Date(from);

    while (current < to) {
      const start = new Date(current);
      let end: Date;

      if (interval === 'day') {
        end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      } else if (interval === 'week') {
        end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
      } else {
        // calendar month
        end = new Date(
          Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1),
        );
      }

      if (end > to) {
        end = new Date(to);
      }

      windows.push({ start, end });
      current.setTime(end.getTime());
    }

    return windows;
  }

  // ---------------------------------------------------------------------------
  // 3. Converting Session Deduplication & Weighted Ratios
  // ---------------------------------------------------------------------------

  /**
   * Conversion Rate Invariant:
   * Two orders in one eligible session count as ONE converting session.
   * Numerator = unique converting sessions.
   * Denominator = total active sessions.
   */
  computeConversionRate(
    orders: Array<{ conversion_session_id?: string | null }>,
    totalSessions: number,
  ): WeightedRatioResult {
    if (totalSessions <= 0) {
      return {
        numeratorSum: 0,
        denominatorSum: totalSessions,
        ratio: null,
        sampleCount: 0,
      };
    }

    const uniqueConvertingSessions = new Set<string>();
    for (const o of orders) {
      if (o.conversion_session_id && o.conversion_session_id.trim()) {
        uniqueConvertingSessions.add(o.conversion_session_id);
      }
    }

    const numerator = uniqueConvertingSessions.size;
    const ratio = Number((numerator / totalSessions).toFixed(6));

    return {
      numeratorSum: numerator,
      denominatorSum: totalSessions,
      ratio,
      sampleCount: totalSessions,
    };
  }

  /**
   * Weighted Ratio Invariant:
   * Never average daily averages. Store sums and counts to recompute ratios:
   * Combined Ratio = SUM(numerators) / SUM(denominators).
   */
  computeWeightedRatio(
    points: Array<{ numerator?: number | null; denominator?: number | null }>,
  ): WeightedRatioResult {
    let numSum = 0;
    let denSum = 0;
    let samples = 0;

    for (const p of points) {
      if (p.numerator !== undefined && p.numerator !== null) {
        numSum += Number(p.numerator);
      }
      if (p.denominator !== undefined && p.denominator !== null) {
        denSum += Number(p.denominator);
        samples += 1;
      }
    }

    if (denSum === 0) {
      return {
        numeratorSum: numSum,
        denominatorSum: 0,
        ratio: null,
        sampleCount: samples,
      };
    }

    return {
      numeratorSum: numSum,
      denominatorSum: denSum,
      ratio: Number((numSum / denSum).toFixed(6)),
      sampleCount: samples,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Mergeable Bounded Histograms / Distributions (e.g. Web Vitals & Latencies)
  // ---------------------------------------------------------------------------

  /**
   * Creates a bounded histogram distribution from raw measurements.
   * Bucket boundaries e.g. [0, 1000, 2500, 4000] creates bins:
   * [0, 1000), [1000, 2500), [2500, 4000), [4000, Infinity)
   */
  createHistogram(
    values: number[],
    boundaries: number[],
    unit = 'ms',
  ): HistogramDistribution {
    const sortedBounds = [...boundaries].sort((a, b) => a - b);
    const buckets: HistogramBucket[] = [];

    for (let i = 0; i < sortedBounds.length; i++) {
      const min = sortedBounds[i];
      const max =
        i < sortedBounds.length - 1
          ? sortedBounds[i + 1]
          : Number.MAX_SAFE_INTEGER;
      buckets.push({ min, max, count: 0 });
    }

    let sum = 0;
    for (const val of values) {
      sum += val;
      for (const bucket of buckets) {
        if (val >= bucket.min && val < bucket.max) {
          bucket.count += 1;
          break;
        }
      }
    }

    const count = values.length;
    const quantiles = this.calculateQuantilesFromBuckets(buckets, count);

    return {
      unit,
      buckets,
      count,
      sum,
      ...quantiles,
    };
  }

  /**
   * Merges multiple bounded histograms into a single composite distribution.
   * Frequency counts across matching bins are summed.
   * True percentiles (p50, p75, p90, p95) are derived from the merged histogram.
   */
  mergeHistograms(
    distributions: HistogramDistribution[],
  ): HistogramDistribution | null {
    if (distributions.length === 0) return null;

    const base = distributions[0];
    const unit = base.unit;

    // Verify all distributions share identical bucket boundaries
    const mergedBuckets: HistogramBucket[] = base.buckets.map((b) => ({
      min: b.min,
      max: b.max,
      count: 0,
    }));

    let totalCount = 0;
    let totalSum = 0;

    for (const dist of distributions) {
      if (dist.buckets.length !== mergedBuckets.length) {
        throw new Error(
          'Cannot merge histograms with differing bucket counts.',
        );
      }
      for (let i = 0; i < dist.buckets.length; i++) {
        if (
          dist.buckets[i].min !== mergedBuckets[i].min ||
          dist.buckets[i].max !== mergedBuckets[i].max
        ) {
          throw new Error(
            'Cannot merge histograms with differing bucket boundary definitions.',
          );
        }
        mergedBuckets[i].count += dist.buckets[i].count;
      }
      totalCount += dist.count;
      totalSum += dist.sum;
    }

    const quantiles = this.calculateQuantilesFromBuckets(
      mergedBuckets,
      totalCount,
    );

    return {
      unit,
      buckets: mergedBuckets,
      count: totalCount,
      sum: totalSum,
      ...quantiles,
    };
  }

  private calculateQuantilesFromBuckets(
    buckets: HistogramBucket[],
    totalCount: number,
  ): { p50?: number; p75?: number; p90?: number; p95?: number } {
    if (totalCount === 0) return {};

    const findQuantile = (q: number): number => {
      const targetRank = q * totalCount;
      let cumulative = 0;

      for (const b of buckets) {
        cumulative += b.count;
        if (cumulative >= targetRank) {
          // Linear interpolation within bucket
          const prevCumulative = cumulative - b.count;
          const fractionInBucket =
            b.count > 0 ? (targetRank - prevCumulative) / b.count : 0;
          const bucketSpan =
            b.max === Number.MAX_SAFE_INTEGER ? b.min : b.max - b.min;
          return Number((b.min + fractionInBucket * bucketSpan).toFixed(2));
        }
      }
      return buckets[buckets.length - 1].min;
    };

    return {
      p50: findQuantile(0.5),
      p75: findQuantile(0.75),
      p90: findQuantile(0.9),
      p95: findQuantile(0.95),
    };
  }
}
