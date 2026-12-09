import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppModule } from '../../src/app.module.js';
import { DistinctsService } from '../../src/modules/analytics/distincts.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('ANL-004: Correct Distincts, Weighted Ratios and Bounded Distributions (Integration)', () => {
  let moduleRef: TestingModule;
  let distinctsService: DistinctsService;
  let dbService: DatabaseService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    await moduleRef.init();

    distinctsService = moduleRef.get(DistinctsService);
    dbService = moduleRef.get(DatabaseService);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  beforeEach(() => {
    distinctsService.clearMemory();
  });

  describe('Multi-Day Identity Deduplication in Active Users', () => {
    it('verifies multi-day duplicate identities across calendar weeks and months', async () => {
      // User 1 active on 3 days across week 1
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-1',
        businessDate: '2026-07-06', // Monday
      });
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-1',
        businessDate: '2026-07-08', // Wednesday
      });
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-1',
        businessDate: '2026-07-10', // Friday
      });

      // User 2 active on Friday of week 1 and Monday of week 2
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-2',
        businessDate: '2026-07-10',
      });
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-2',
        businessDate: '2026-07-13', // Next Monday
      });

      // Query WAU for week 1 (July 6 - July 13)
      const week1Trend = await distinctsService.getActiveUsersTrend({
        from: '2026-07-06T00:00:00Z',
        to: '2026-07-13T00:00:00Z',
        interval: 'week',
        asOfDate: '2026-07-15T00:00:00Z',
      });

      // Week 1 distincts must be exactly 2 (usr-1 and usr-2)
      expect(week1Trend.points.length).toBe(1);
      expect(week1Trend.points[0].value).toBe(2);

      // Query DAU for that same week
      const dauTrend = await distinctsService.getActiveUsersTrend({
        from: '2026-07-06T00:00:00Z',
        to: '2026-07-13T00:00:00Z',
        interval: 'day',
        asOfDate: '2026-07-15T00:00:00Z',
      });

      // DAUs: Mon=1, Tue=0, Wed=1, Thu=0, Fri=2, Sat=0, Sun=0
      // Sum of DAU = 4 (which would be invalid to display as WAU)
      const dauSum = dauTrend.points.reduce(
        (acc, p) => acc + (p.value ?? 0),
        0,
      );
      expect(dauSum).toBe(4);
      expect(week1Trend.points[0].value).not.toBe(dauSum);
    });

    it('handles cross-month boundary cohort correctly without double counting in MAU', async () => {
      // User active on July 31 and August 1
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-cross-month',
        businessDate: '2026-07-31',
      });
      await distinctsService.recordDailyMembership({
        subjectHash: 'usr-cross-month',
        businessDate: '2026-08-01',
      });

      // Query July MAU
      const julyMau = await distinctsService.getActiveUsersTrend({
        from: '2026-07-01T00:00:00Z',
        to: '2026-08-01T00:00:00Z',
        interval: 'month',
        asOfDate: '2026-08-05T00:00:00Z',
      });

      // Query August MAU
      const augMau = await distinctsService.getActiveUsersTrend({
        from: '2026-08-01T00:00:00Z',
        to: '2026-09-01T00:00:00Z',
        interval: 'month',
        asOfDate: '2026-09-05T00:00:00Z',
      });

      // Exactly 1 user in July MAU and 1 user in August MAU
      expect(julyMau.points[0].value).toBe(1);
      expect(augMau.points[0].value).toBe(1);
    });
  });

  describe('Conversion Deduplication & Weighted Average Ratios', () => {
    it('accurately evaluates converting sessions when a user places multiple orders in one session', () => {
      const placedOrders = [
        { conversion_session_id: 'session-order-1' },
        { conversion_session_id: 'session-order-1' }, // Duplicate order in same session
        { conversion_session_id: 'session-order-1' }, // Third order in same session
        { conversion_session_id: 'session-order-2' },
      ];

      const conversionStats = distinctsService.computeConversionRate(
        placedOrders,
        100,
      );

      // Exactly 2 converting sessions out of 100 total sessions = 0.02 (2.0%)
      expect(conversionStats.numeratorSum).toBe(2);
      expect(conversionStats.denominatorSum).toBe(100);
      expect(conversionStats.ratio).toBe(0.02);
    });

    it('computes weighted averages preserving true ratios across multiple days', () => {
      // Day 1: 50 converting sessions / 1,000 sessions (5.0%)
      // Day 2: 10 converting sessions / 100 sessions (10.0%)
      const points = [
        { numerator: 50, denominator: 1000 },
        { numerator: 10, denominator: 100 },
      ];

      const combined = distinctsService.computeWeightedRatio(points);

      // Simple average of 5% and 10% is 7.5% (MATHEMATICALLY INCORRECT!)
      // True weighted ratio: (50 + 10) / (1000 + 100) = 60 / 1100 = 0.054545 (5.45%)
      expect(combined.ratio).toBe(0.054545);
      expect(combined.ratio).not.toBe(0.075);
    });
  });

  describe('Bounded Histogram Merging for Field Telemetry', () => {
    it('combines multi-day LCP web vitals histograms into an accurate composite percentile', () => {
      const bounds = [0, 1000, 2500, 4000];

      // Day 1: fast sessions
      const day1 = distinctsService.createHistogram(
        [400, 500, 600, 900],
        bounds,
        'ms',
      );
      // Day 2: slower sessions
      const day2 = distinctsService.createHistogram(
        [1500, 2200, 3100],
        bounds,
        'ms',
      );

      const merged = distinctsService.mergeHistograms([day1, day2]);

      expect(merged).toBeDefined();
      expect(merged?.count).toBe(7);
      expect(merged?.sum).toBe(9200);

      // Verify composite quantiles exist and are within bounds
      expect(merged?.p50).toBeGreaterThanOrEqual(0);
      expect(merged?.p75).toBeGreaterThanOrEqual(merged?.p50!);
      expect(merged?.p95).toBeGreaterThanOrEqual(merged?.p75!);
    });
  });
});
