import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DistinctsService } from '../../src/modules/analytics/distincts.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('ANL-004: Correct Distincts, Weighted Ratios and Bounded Distributions (Unit)', () => {
  let distinctsService: DistinctsService;
  let mockDb: any;

  beforeEach(() => {
    mockDb = {
      isConfigured: vi.fn().mockReturnValue(false),
      query: vi.fn(),
      getClient: vi.fn(),
      transaction: vi.fn(),
    };

    distinctsService = new DistinctsService(mockDb);
    distinctsService.clearMemory();
  });

  describe('Nonadditive Active Users (DAU / WAU / MAU)', () => {
    it('never sums DAU to compute WAU: visitor active on multiple days counts once in WAU', async () => {
      // Golden duplicate multi-day identity: 'visitor-alpha' active Monday, Tuesday, Wednesday
      const monday = '2026-06-01';
      const tuesday = '2026-06-02';
      const wednesday = '2026-06-03';

      await distinctsService.recordDailyMembership({
        subjectHash: 'visitor-alpha',
        businessDate: monday,
      });
      await distinctsService.recordDailyMembership({
        subjectHash: 'visitor-alpha',
        businessDate: tuesday,
      });
      await distinctsService.recordDailyMembership({
        subjectHash: 'visitor-alpha',
        businessDate: wednesday,
      });

      // Also record another visitor active only on Tuesday
      await distinctsService.recordDailyMembership({
        subjectHash: 'visitor-beta',
        businessDate: tuesday,
      });

      // 1. Query daily active users (DAU) for the week
      const dauTrend = await distinctsService.getActiveUsersTrend({
        from: '2026-06-01T00:00:00Z',
        to: '2026-06-08T00:00:00Z',
        interval: 'day',
        asOfDate: '2026-06-08T00:00:00Z',
      });

      // Monday: 1 (alpha)
      // Tuesday: 2 (alpha + beta)
      // Wednesday: 1 (alpha)
      const mondayDau = dauTrend.points.find((p) =>
        p.bucketStart.startsWith('2026-06-01'),
      );
      const tuesdayDau = dauTrend.points.find((p) =>
        p.bucketStart.startsWith('2026-06-02'),
      );
      const wednesdayDau = dauTrend.points.find((p) =>
        p.bucketStart.startsWith('2026-06-03'),
      );

      expect(mondayDau?.value).toBe(1);
      expect(tuesdayDau?.value).toBe(2);
      expect(wednesdayDau?.value).toBe(1);

      // Simple sum of DAU across the week would be 1 + 2 + 1 = 4 (INCORRECT!)
      const dauSum =
        (mondayDau?.value ?? 0) +
        (tuesdayDau?.value ?? 0) +
        (wednesdayDau?.value ?? 0);
      expect(dauSum).toBe(4);

      // 2. Query weekly active users (WAU)
      const wauTrend = await distinctsService.getActiveUsersTrend({
        from: '2026-06-01T00:00:00Z',
        to: '2026-06-08T00:00:00Z',
        interval: 'week',
        asOfDate: '2026-06-08T00:00:00Z',
      });

      expect(wauTrend.points.length).toBe(1);
      // Correct WAU must be exactly 2 distinct visitors (alpha and beta), NOT 4!
      expect(wauTrend.points[0].value).toBe(2);
      expect(wauTrend.points[0].value).not.toBe(dauSum);
      expect(wauTrend.points[0].approximate).toBe(false);
    });

    it('labels metrics beyond 90-day retention horizon as unavailable', async () => {
      // Current as of date: Oct 1, 2026
      const asOfDate = new Date('2026-10-01T00:00:00Z');

      // Date from 120 days ago (Jan 1, 2026)
      const queryTrend = await distinctsService.getActiveUsersTrend({
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-07T00:00:00Z',
        interval: 'day',
        asOfDate,
      });

      expect(queryTrend.approximate).toBe(true);
      expect(queryTrend.points[0].coverage).toBe('unavailable');
      expect(queryTrend.points[0].value).toBeNull();
      expect(queryTrend.points[0].status).toBe('unavailable');
    });
  });

  describe('Converting Session Deduplication', () => {
    it('counts multiple orders in one session as a single converting session', () => {
      const orders = [
        { conversion_session_id: 'session-100' },
        { conversion_session_id: 'session-100' }, // Second order in same session
        { conversion_session_id: 'session-200' },
        { conversion_session_id: null }, // Untracked order
      ];

      const totalSessions = 50;

      const result = distinctsService.computeConversionRate(
        orders,
        totalSessions,
      );

      // Unique converting sessions = 2 (session-100 and session-200)
      expect(result.numeratorSum).toBe(2);
      expect(result.denominatorSum).toBe(50);
      expect(result.ratio).toBe(0.04); // 2 / 50 = 0.040000
    });

    it('returns null ratio when total sessions is zero', () => {
      const orders = [{ conversion_session_id: 'session-100' }];
      const result = distinctsService.computeConversionRate(orders, 0);

      expect(result.ratio).toBeNull();
      expect(result.denominatorSum).toBe(0);
    });
  });

  describe('Weighted Ratios (Avoiding Averaging Averages)', () => {
    it('correctly calculates weighted average across differing sample sizes', () => {
      // Day 1: 100 orders, 10,000 BDT revenue -> AOV = 100 BDT
      // Day 2: 10 orders, 2,000 BDT revenue -> AOV = 200 BDT
      const points = [
        { numerator: 10000, denominator: 100 },
        { numerator: 2000, denominator: 10 },
      ];

      const result = distinctsService.computeWeightedRatio(points);

      // Simple average of AOVs would be (100 + 200) / 2 = 150 (WRONG!)
      // Correct weighted average is (10,000 + 2,000) / (100 + 10) = 12,000 / 110 = 109.090909
      expect(result.numeratorSum).toBe(12000);
      expect(result.denominatorSum).toBe(110);
      expect(result.ratio).toBe(109.090909);
      expect(result.ratio).not.toBe(150);
    });

    it('returns null when total denominator is zero', () => {
      const points = [{ numerator: 0, denominator: 0 }];
      const result = distinctsService.computeWeightedRatio(points);
      expect(result.ratio).toBeNull();
    });
  });

  describe('Bounded Histograms / Distributions', () => {
    const lcpBoundaries = [0, 1000, 2500, 4000]; // [0-1000ms), [1000-2500ms), [2500-4000ms), [4000-inf)

    it('creates bounded histogram distribution with accurate quantiles', () => {
      // Measurements: 500, 800, 1500, 2000, 3500
      const measurements = [500, 800, 1500, 2000, 3500];
      const dist = distinctsService.createHistogram(
        measurements,
        lcpBoundaries,
        'ms',
      );

      expect(dist.count).toBe(5);
      expect(dist.sum).toBe(8300);
      expect(dist.buckets[0].count).toBe(2); // 500, 800
      expect(dist.buckets[1].count).toBe(2); // 1500, 2000
      expect(dist.buckets[2].count).toBe(1); // 3500
      expect(dist.p50).toBeDefined();
      expect(dist.p75).toBeDefined();
    });

    it('merges multiple daily histograms into composite distribution', () => {
      const day1 = distinctsService.createHistogram(
        [600, 1200],
        lcpBoundaries,
        'ms',
      );
      const day2 = distinctsService.createHistogram(
        [800, 2600],
        lcpBoundaries,
        'ms',
      );

      const merged = distinctsService.mergeHistograms([day1, day2]);

      expect(merged).not.toBeNull();
      expect(merged?.count).toBe(4);
      expect(merged?.sum).toBe(5200);

      // Bucket [0-1000): 600 (day1) + 800 (day2) = 2
      expect(merged?.buckets[0].count).toBe(2);
      // Bucket [1000-2500): 1200 (day1) = 1
      expect(merged?.buckets[1].count).toBe(1);
      // Bucket [2500-4000): 2600 (day2) = 1
      expect(merged?.buckets[2].count).toBe(1);

      expect(merged?.p50).toBeDefined();
      expect(merged?.p75).toBeDefined();
    });

    it('rejects merging histograms with incompatible bucket boundaries', () => {
      const dist1 = distinctsService.createHistogram(
        [500],
        [0, 1000, 2500],
        'ms',
      );
      const dist2 = distinctsService.createHistogram(
        [500],
        [0, 2000, 5000],
        'ms',
      );

      expect(() => distinctsService.mergeHistograms([dist1, dist2])).toThrow(
        'differing bucket boundary definitions',
      );
    });
  });
});
