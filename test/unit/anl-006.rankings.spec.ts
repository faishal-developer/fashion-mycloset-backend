import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RankingsService } from '../../src/modules/analytics/rankings.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('ANL-006: Separate Attention and Bestseller Ranking Snapshots (Unit)', () => {
  let rankingsService: RankingsService;
  let mockDb: any;

  beforeEach(() => {
    mockDb = {
      isConfigured: vi.fn().mockReturnValue(false),
      query: vi.fn(),
      getClient: vi.fn(),
      transaction: vi.fn(),
    };

    rankingsService = new RankingsService(mockDb);
    rankingsService.clearMemory();
  });

  describe('Trending Attention Scoring with Decay and Action Weights', () => {
    it('applies action weights (views 1, carts 3, checkouts 5) and 0.8 daily exponential decay', async () => {
      const asOfDate = new Date('2026-08-10T00:00:00Z');

      const prodA = 'prod-alpha-uuid';
      const prodB = 'prod-beta-uuid';

      rankingsService.seedMemoryProduct({ id: prodA, title: 'Product Alpha' });
      rankingsService.seedMemoryProduct({ id: prodB, title: 'Product Beta' });

      // Product A: 1 view on Day 0 (today)
      // Score = 1 view * 1 weight * 0.8^0 = 1.0
      rankingsService.seedMemoryTrendingEvent({
        productId: prodA,
        visitorHash: 'vis-1',
        actionType: 'product_view',
        occurredAt: new Date('2026-08-09T20:00:00Z'), // Day 0
      });

      // Product B: 1 checkout on Day 1 (yesterday)
      // Score = 1 checkout * 5 weight * 0.8^1 = 4.0
      rankingsService.seedMemoryTrendingEvent({
        productId: prodB,
        visitorHash: 'vis-2',
        actionType: 'checkout_start',
        occurredAt: new Date('2026-08-08T20:00:00Z'), // Day 1
      });

      const snapshot = await rankingsService.computeTrendingSnapshot(asOfDate);

      expect(snapshot).toHaveLength(2);

      // Product B should be rank 1 (score 4.0), Product A rank 2 (score 1.0)
      expect(snapshot[0].product_id).toBe(prodB);
      expect(snapshot[0].score).toBe(4.0);
      expect(snapshot[0].position).toBe(1);

      expect(snapshot[1].product_id).toBe(prodA);
      expect(snapshot[1].score).toBe(1.0);
      expect(snapshot[1].position).toBe(2);
    });

    it('enforces visitor action deduplication per product/day and excludes bot traffic', async () => {
      const asOfDate = new Date('2026-08-10T00:00:00Z');
      const prodA = 'prod-anti-bot-uuid';

      rankingsService.seedMemoryProduct({
        id: prodA,
        title: 'Anti-Bot Product',
      });

      // Same visitor views product 25 times on Day 0
      for (let i = 0; i < 25; i++) {
        rankingsService.seedMemoryTrendingEvent({
          productId: prodA,
          visitorHash: 'spammer-visitor-hash',
          actionType: 'product_view',
          occurredAt: new Date('2026-08-09T10:00:00Z'),
        });
      }

      // Automated bot traffic (isBot: true) should be completely ignored
      rankingsService.seedMemoryTrendingEvent({
        productId: prodA,
        visitorHash: 'google-bot-crawler',
        actionType: 'checkout_start',
        occurredAt: new Date('2026-08-09T11:00:00Z'),
        isBot: true,
      });

      const snapshot = await rankingsService.computeTrendingSnapshot(asOfDate);

      expect(snapshot).toHaveLength(1);
      // Deduped count is 1 view * 1 weight * 0.8^0 = 1.0 (NOT 25 or 25 + 5)
      expect(snapshot[0].score).toBe(1.0);
    });
  });

  describe('Bestseller Net Delivered Units Scoring', () => {
    it('computes 30-day delivered units net of returns, never yielding negative scores', async () => {
      const asOfDate = new Date('2026-08-10T00:00:00Z');

      const prodA = 'prod-silk-panjabi';
      const prodB = 'prod-linen-shirt';
      const prodC = 'prod-returned-all';

      rankingsService.seedMemoryProduct({ id: prodA, title: 'Silk Panjabi' });
      rankingsService.seedMemoryProduct({ id: prodB, title: 'Linen Shirt' });
      rankingsService.seedMemoryProduct({ id: prodC, title: 'All Returned' });

      // Product A: 25 delivered, 3 returned -> net 22
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodA,
        deliveredUnits: 25,
        returnedUnits: 3,
      });

      // Product B: 15 delivered, 1 returned -> net 14
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodB,
        deliveredUnits: 15,
        returnedUnits: 1,
      });

      // Product C: 5 delivered, 8 returned -> net 0 (capped at 0, not -3)
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodC,
        deliveredUnits: 5,
        returnedUnits: 8,
      });

      const snapshot =
        await rankingsService.computeBestsellerSnapshot(asOfDate);

      // Only positive net products are ranked
      expect(snapshot).toHaveLength(2);
      expect(snapshot[0].product_id).toBe(prodA);
      expect(snapshot[0].score).toBe(22);
      expect(snapshot[0].position).toBe(1);

      expect(snapshot[1].product_id).toBe(prodB);
      expect(snapshot[1].score).toBe(14);
      expect(snapshot[1].position).toBe(2);
    });
  });

  describe('Deterministic Tie-Breaking & Unique Positions', () => {
    it('breaks ties deterministically by secondary signal and product UUID', async () => {
      const asOfDate = new Date('2026-08-10T00:00:00Z');

      const prodX = 'prod-1111-uuid';
      const prodY = 'prod-2222-uuid';

      rankingsService.seedMemoryProduct({ id: prodX, title: 'Product 1111' });
      rankingsService.seedMemoryProduct({ id: prodY, title: 'Product 2222' });

      // Both products have net delivered units = 10
      // Prod X: 12 delivered - 2 returned = 10 net
      // Prod Y: 10 delivered - 0 returned = 10 net
      // Tie breaker 1: deliveredUnits DESC -> Prod X (12) beats Prod Y (10)
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodX,
        deliveredUnits: 12,
        returnedUnits: 2,
      });
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodY,
        deliveredUnits: 10,
        returnedUnits: 0,
      });

      const snapshot =
        await rankingsService.computeBestsellerSnapshot(asOfDate);

      expect(snapshot).toHaveLength(2);
      expect(snapshot[0].product_id).toBe(prodX);
      expect(snapshot[0].position).toBe(1);

      expect(snapshot[1].product_id).toBe(prodY);
      expect(snapshot[1].position).toBe(2);
    });
  });

  describe('Exclusion of Archived Products', () => {
    it('omits archived products from rankings despite historical attention', async () => {
      const asOfDate = new Date('2026-08-10T00:00:00Z');

      const prodPublished = 'prod-pub-uuid';
      const prodArchived = 'prod-arch-uuid';

      rankingsService.seedMemoryProduct({
        id: prodPublished,
        title: 'Active Product',
        status: 'published',
      });
      rankingsService.seedMemoryProduct({
        id: prodArchived,
        title: 'Archived Product',
        status: 'archived',
      });

      // Both receive views
      rankingsService.seedMemoryTrendingEvent({
        productId: prodPublished,
        visitorHash: 'vis-1',
        actionType: 'product_view',
        occurredAt: new Date('2026-08-09T12:00:00Z'),
      });
      rankingsService.seedMemoryTrendingEvent({
        productId: prodArchived,
        visitorHash: 'vis-2',
        actionType: 'checkout_start',
        occurredAt: new Date('2026-08-09T12:00:00Z'),
      });

      const snapshot = await rankingsService.computeTrendingSnapshot(asOfDate);

      // Only published product appears
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0].product_id).toBe(prodPublished);
    });
  });
});
