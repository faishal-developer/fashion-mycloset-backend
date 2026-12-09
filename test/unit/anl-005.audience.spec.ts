import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AudienceService } from '../../src/modules/analytics/audience.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('ANL-005: Stable Monthly Audience Releases and Disclosure Controls (Unit)', () => {
  let audienceService: AudienceService;
  let mockDb: any;

  beforeEach(() => {
    mockDb = {
      isConfigured: vi.fn().mockReturnValue(false),
      query: vi.fn(),
      getClient: vi.fn(),
      transaction: vi.fn(),
    };

    audienceService = new AudienceService(mockDb);
    audienceService.clearMemory();
  });

  describe('Completed Months & Watermark Eligibility', () => {
    it('returns insufficient_data and null counts for legacy or rolling periods (e.g. this_month, last_30_days)', async () => {
      const res = await audienceService.getAudienceReport({
        dimension: 'area',
        period: 'last_30_days',
      });

      expect(res.coverage).toBe('insufficient_data');
      expect(res.reason).toBe('fixed_month_release_only');
      expect(res.groups).toHaveLength(0);
      expect(res.knownOrderCount).toBeNull();
      expect(res.unknownOrderCount).toBeNull();
    });

    it('rejects current or uncompleted months with fixed_month_release_only', async () => {
      // Month: May 2026. As of: May 15, 2026 (mid-month)
      const res = await audienceService.getAudienceReport(
        {
          dimension: 'area',
          month: '2026-05',
        },
        new Date('2026-05-15T12:00:00Z'),
      );

      expect(res.coverage).toBe('insufficient_data');
      expect(res.reason).toBe('fixed_month_release_only');
      expect(res.groups).toHaveLength(0);
    });

    it('rejects completed month before 96h watermark horizon with watermark_pending', async () => {
      // May 2026 ends on June 1 00:00:00 UTC. 96h later is June 5 00:00:00 UTC.
      // As of: June 2 12:00:00 UTC (only 36h after month end)
      const res = await audienceService.getAudienceReport(
        {
          dimension: 'area',
          month: '2026-05',
        },
        new Date('2026-06-02T12:00:00Z'),
      );

      expect(res.coverage).toBe('insufficient_data');
      expect(res.reason).toBe('watermark_pending');
      expect(res.knownOrderCount).toBeNull();
    });
  });

  describe('Disclosure Controls: Primary & Complementary Suppression', () => {
    it('applies primary suppression to cells under 10 and rounds visible cells down to tens', async () => {
      const month = '2026-04';
      // As of May 10, 2026 (past 96h)
      const asOfDate = new Date('2026-05-10T00:00:00Z');

      await audienceService.publishAudienceRelease({
        dimension: 'area',
        month,
        cells: [
          { key: 'BD-13', label: 'Dhaka', count: 47 },
          { key: 'BD-10', label: 'Chittagong', count: 28 },
          { key: 'BD-55', label: 'Sylhet', count: 18 },
        ],
        unknownCount: 15,
        asOfDate,
      });

      const report = await audienceService.getAudienceReport(
        { dimension: 'area', month },
        asOfDate,
      );

      expect(report.coverage).toBe('complete');
      expect(report.approximate).toBe(true);

      const dhaka = report.groups.find((g) => g.key === 'BD-13');
      const ctg = report.groups.find((g) => g.key === 'BD-10');
      const sylhet = report.groups.find((g) => g.key === 'BD-55');

      // Rounded down to tens: 47 -> 40, 28 -> 20, 18 -> 10
      expect(dhaka?.orderCount).toBe(40);
      expect(ctg?.orderCount).toBe(20);
      expect(sylhet?.orderCount).toBe(10);

      // Known total: 47 + 28 + 18 = 93 -> rounded down to 90
      expect(report.knownOrderCount).toBe(90);
      // Unknown total: 15 -> rounded down to 10
      expect(report.unknownOrderCount).toBe(10);
    });

    it('enforces complementary suppression when exactly one cell is below threshold to prevent differencing', async () => {
      const month = '2026-04';
      const asOfDate = new Date('2026-05-10T00:00:00Z');

      // Cell C has 5 orders (< 10, primary suppression)
      // Cell A has 55 orders
      // Cell B has 25 orders
      await audienceService.publishAudienceRelease({
        dimension: 'age_band',
        month,
        cells: [
          { key: '18-24', label: '18 to 24', count: 55 },
          { key: '25-34', label: '25 to 34', count: 25 },
          { key: '35-44', label: '35 to 44', count: 5 }, // Needs primary suppression!
        ],
        unknownCount: 20,
        asOfDate,
      });

      const report = await audienceService.getAudienceReport(
        { dimension: 'age_band', month },
        asOfDate,
      );

      const cellPrimary = report.groups.find((g) => g.key === '35-44');
      const cellComplementary = report.groups.find((g) => g.key === '25-34');
      const cellVisible = report.groups.find((g) => g.key === '18-24');

      // Primary suppressed
      expect(cellPrimary?.suppressed).toBe(true);
      expect(cellPrimary?.orderCount).toBeNull();

      // Complementary suppressed (the second lowest cell) to prevent differencing
      expect(cellComplementary?.suppressed).toBe(true);
      expect(cellComplementary?.orderCount).toBeNull();

      // The highest cell remains visible and rounded down to tens (55 -> 50)
      expect(cellVisible?.suppressed).toBe(false);
      expect(cellVisible?.orderCount).toBe(50);
      expect(report.suppressionApplied).toBe(true);
    });
  });

  describe('Audience Release Withdrawal', () => {
    it('withdraws an entire dimension/month release, setting coverage to unavailable with null counts', async () => {
      const month = '2026-03';
      const asOfDate = new Date('2026-04-10T00:00:00Z');

      await audienceService.publishAudienceRelease({
        dimension: 'gender',
        month,
        cells: [
          { key: 'female', label: 'Female', count: 120 },
          { key: 'male', label: 'Male', count: 90 },
        ],
        unknownCount: 10,
        asOfDate,
      });

      // Initially complete
      const initialReport = await audienceService.getAudienceReport(
        { dimension: 'gender', month },
        asOfDate,
      );
      expect(initialReport.coverage).toBe('complete');
      expect(initialReport.releaseId).toBeDefined();

      // Withdraw release
      await audienceService.withdrawAudienceRelease(
        'gender',
        month,
        'Voluntary user consent correction request',
      );

      // Query again after withdrawal
      const withdrawnReport = await audienceService.getAudienceReport(
        { dimension: 'gender', month },
        asOfDate,
      );

      expect(withdrawnReport.coverage).toBe('unavailable');
      expect(withdrawnReport.reason).toBe('release_withdrawn');
      expect(withdrawnReport.groups).toHaveLength(0);
      expect(withdrawnReport.knownOrderCount).toBeNull();
      expect(withdrawnReport.unknownOrderCount).toBeNull();
    });
  });
});
