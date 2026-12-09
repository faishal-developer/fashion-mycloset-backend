import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RollupService } from '../../src/modules/analytics/rollup.service.js';
import { DailyRollupJobHandler } from '../../src/modules/analytics/rollup.job-handler.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { JobExecutionContext } from '../../src/modules/operations/jobs/job.types.js';

describe('ANL-003: Verified Rollup Generations, Watermarks and Correction Rebuilds (Unit)', () => {
  let rollupService: RollupService;
  let mockDb: any;

  beforeEach(() => {
    // DatabaseService mock with isConfigured returning false to exercise in-memory engine
    mockDb = {
      isConfigured: vi.fn().mockReturnValue(false),
      query: vi.fn(),
      getClient: vi.fn(),
      transaction: vi.fn(),
    };

    rollupService = new RollupService(mockDb);
    rollupService.clearMemory();
  });

  describe('Watermarks and Finalization Rules', () => {
    it('evaluates behavioral window as provisional/partial before 96h (24h cohort + 72h lateness)', () => {
      // Window: Jan 1, 2026 00:00:00 to Jan 2, 2026 00:00:00 UTC
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // 48 hours after windowEnd (within the 96h horizon)
      const asOf48h = new Date('2026-01-04T00:00:00Z');

      const info = rollupService.inspectWatermark(
        'behavioral.events',
        windowStart,
        windowEnd,
        asOf48h,
      );

      expect(info.isEligibleToFinalize).toBe(false);
      // Finalization threshold must be windowEnd + 96h = Jan 6, 2026 00:00:00 UTC
      expect(info.finalizationThreshold.toISOString()).toBe(
        '2026-01-06T00:00:00.000Z',
      );
    });

    it('evaluates behavioral window as complete/finalized at or after 96h', () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // Exactly 96 hours after windowEnd
      const asOf96h = new Date('2026-01-06T00:00:00Z');

      const info = rollupService.inspectWatermark(
        'behavioral.events',
        windowStart,
        windowEnd,
        asOf96h,
      );

      expect(info.isEligibleToFinalize).toBe(true);
    });

    it('evaluates authoritative financial sources as eligible immediately once the window is closed (no 72h cutoff)', () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // Immediately when window closes
      const asOfClosed = new Date('2026-01-02T00:01:00Z');

      const orderInfo = rollupService.inspectWatermark(
        'order.placed',
        windowStart,
        windowEnd,
        asOfClosed,
      );
      const expenseInfo = rollupService.inspectWatermark(
        'financial.expenses',
        windowStart,
        windowEnd,
        asOfClosed,
      );

      expect(orderInfo.isEligibleToFinalize).toBe(true);
      expect(expenseInfo.isEligibleToFinalize).toBe(true);
      expect(orderInfo.finalizationThreshold.toISOString()).toBe(
        '2026-01-02T00:00:00.000Z',
      );
    });
  });

  describe('Separation of Authoritative Money vs Observed Events', () => {
    it('derives order counts and gross revenue exclusively from orders table', async () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // Seed authoritative orders
      rollupService.seedMemoryOrder({
        id: 'ord-001',
        total_minor: 125000, // 1,250 BDT
        created_at: new Date('2026-01-01T10:00:00Z'),
        campaign_id: 'summer_promo',
      });
      rollupService.seedMemoryOrder({
        id: 'ord-002',
        total_minor: 75000, // 750 BDT
        created_at: new Date('2026-01-01T15:30:00Z'),
        campaign_id: 'summer_promo',
      });

      const result = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
        asOfDate: new Date('2026-01-02T01:00:00Z'),
      });

      expect(result.sourceCount).toBe(2);
      expect(result.controlTotals.totalGrossMinor).toBe(200000);
      expect(result.batch.status).toBe('verified');
      expect(result.coverageStatus).toBe('complete');

      // Find global order count summary
      const countSummary = result.summaries.find(
        (s) => s.dimension_key === '__global__' && s.value_sum === 2,
      );
      expect(countSummary).toBeDefined();

      // Find global revenue summary
      const revSummary = result.summaries.find(
        (s) => s.dimension_key === '__global__' && s.value_sum === 200000,
      );
      expect(revSummary).toBeDefined();

      // Find campaign-attributed summaries
      const campaignRevSummary = result.summaries.find(
        (s) =>
          s.dimension_key.includes('summer_promo') && s.value_sum === 200000,
      );
      expect(campaignRevSummary).toBeDefined();
    });

    it('strictly prohibits browser events from contributing to revenue or orders', async () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // Seed legitimate pageview events
      rollupService.seedMemoryEvent({
        id: 'evt-001',
        event_type: 'page_view',
        occurred_at: new Date('2026-01-01T08:00:00Z'),
      });
      rollupService.seedMemoryEvent({
        id: 'evt-002',
        event_type: 'page_view',
        occurred_at: new Date('2026-01-01T09:00:00Z'),
      });

      // Attempt to seed prohibited spoofed purchase browser event
      rollupService.seedMemoryEvent({
        id: 'evt-spoofed-purchase',
        event_type: 'purchase',
        occurred_at: new Date('2026-01-01T09:30:00Z'),
        properties: { amountMinor: 999999 },
      });

      const result = await rollupService.executeRollup({
        sourceClass: 'behavioral.events',
        windowStart,
        windowEnd,
        asOfDate: new Date('2026-01-06T00:00:00Z'), // Past 96h
      });

      // Only the 2 pageviews should be counted; the purchase event is rejected/ignored
      expect(result.sourceCount).toBe(2);
      expect(result.controlTotals.pageviewCount).toBe(2);
    });
  });

  describe('Staged Generation Lifecycle, Atomic Replacement & Idempotency', () => {
    it('executes staged build -> published -> verified lifecycle with checksum reconciliation', async () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      rollupService.seedMemoryOrder({
        id: 'ord-101',
        total_minor: 50000,
        created_at: new Date('2026-01-01T12:00:00Z'),
      });

      const result = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
      });

      expect(result.batch.status).toBe('verified');
      expect(result.batch.generation).toBe(1);
      expect(result.batch.verified_at).toBeInstanceOf(Date);
      expect(result.outputChecksum).toMatch(/^[0-9a-f]{64}$/); // Valid SHA-256
      expect(result.batch.output_checksum).toBe(result.outputChecksum);
    });

    it('ensures rerun of the same window is idempotent and never increments totals twice', async () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      rollupService.seedMemoryOrder({
        id: 'ord-201',
        total_minor: 100000,
        created_at: new Date('2026-01-01T14:00:00Z'),
      });

      // First run
      const run1 = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
      });

      expect(run1.batch.generation).toBe(1);
      expect(run1.sourceCount).toBe(1);

      // Second run (rerun)
      const run2 = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
      });

      // Returns the existing verified batch idempotently without modifying values
      expect(run2.batch.id).toBe(run1.batch.id);
      expect(run2.batch.generation).toBe(1);
      expect(run2.sourceCount).toBe(1);

      // Confirm in-memory summary totals are unchanged
      const summaries = rollupService.getMemorySummaries();
      const countSummary = summaries.find(
        (s) =>
          s.metric_definition_id.includes('orders.count') ||
          s.dimension_key === '__global__',
      );
      expect(countSummary?.value_sum).toBe(1); // Still 1, NOT 2
    });
  });

  describe('Correction Rebuilds & Generation Progression', () => {
    it('increments generation, supersedes prior batch, and updates summaries upon late arrival rebuild', async () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // Initial state: 1 order
      rollupService.seedMemoryOrder({
        id: 'ord-initial',
        total_minor: 100000,
        created_at: new Date('2026-01-01T10:00:00Z'),
      });

      const initialResult = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
      });

      expect(initialResult.batch.generation).toBe(1);
      expect(initialResult.sourceCount).toBe(1);
      expect(initialResult.batch.status).toBe('verified');

      // A late-arriving order occurs in that same unpurged window
      rollupService.seedMemoryOrder({
        id: 'ord-late',
        total_minor: 150000,
        created_at: new Date('2026-01-01T23:50:00Z'),
      });

      // Trigger correction rebuild
      const rebuildResult = await rollupService.rebuildRollup(
        'order.placed',
        windowStart,
        windowEnd,
      );

      // Verify generation incremented
      expect(rebuildResult.batch.generation).toBe(2);
      expect(rebuildResult.sourceCount).toBe(2);
      expect(rebuildResult.controlTotals.totalGrossMinor).toBe(250000);
      expect(rebuildResult.batch.status).toBe('verified');

      // Check all batches in memory
      const batches = rollupService.getMemoryBatches();
      const gen1Batch = batches.find((b) => b.generation === 1);
      const gen2Batch = batches.find((b) => b.generation === 2);

      expect(gen1Batch?.status).toBe('superseded');
      expect(gen2Batch?.status).toBe('verified');

      // Verify metric summary revision updated
      const summaries = rollupService.getMemorySummaries();
      const globalRevSummary = summaries.find(
        (s) => s.dimension_key === '__global__' && s.value_sum === 250000,
      );
      expect(globalRevSummary).toBeDefined();
      expect(globalRevSummary?.revision).toBe(2);
      expect(globalRevSummary?.batch_id).toBe(gen2Batch?.id);
    });
  });

  describe('Authoritative Financial Expenses and Reversals', () => {
    it('aggregates posted expenses, applies reversals correctly, and omits draft expenses', async () => {
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // 1. Posted operating expense
      rollupService.seedMemoryExpense({
        id: 'exp-001',
        amount_minor: 50000,
        incurred_on: new Date('2026-01-01T09:00:00Z'),
        category: 'delivery',
        status: 'posted',
      });

      // 2. Draft expense (should NOT be recognized)
      rollupService.seedMemoryExpense({
        id: 'exp-002-draft',
        amount_minor: 100000,
        incurred_on: new Date('2026-01-01T11:00:00Z'),
        category: 'advertising',
        status: 'draft',
      });

      // 3. Reversed expense (should net out / adjust)
      rollupService.seedMemoryExpense({
        id: 'exp-003-reversed',
        amount_minor: 15000,
        incurred_on: new Date('2026-01-01T14:00:00Z'),
        category: 'delivery',
        status: 'reversed',
      });

      const result = await rollupService.executeRollup({
        sourceClass: 'financial.expenses',
        windowStart,
        windowEnd,
      });

      // Only posted and reversed are aggregated (draft is excluded): rowCount = 2
      expect(result.sourceCount).toBe(2);
      // Net delivery expense: 50,000 - 15,000 = 35,000 minor
      expect(result.controlTotals.totalExpenseMinor).toBe(35000);

      const summaries = result.summaries;
      const deliverySummary = summaries.find(
        (s) => s.dimension_key.includes('delivery') && s.value_sum === 35000,
      );
      expect(deliverySummary).toBeDefined();
    });
  });

  describe('DailyRollupJobHandler Integration', () => {
    it('processes sources sequentially and produces checkpoint progress', async () => {
      const jobHandler = new DailyRollupJobHandler(rollupService);

      const fakeContext: JobExecutionContext = {
        runId: 'job-run-123',
        jobKey: 'daily_rollup',
        handlerKey: 'daily_rollup',
        workerId: 'worker-1',
        correlationId: 'corr-1',
        fencingToken: 'fence-1',
        batchSize: 200,
        parameters: {
          windowStart: '2026-01-01T00:00:00Z',
          windowEnd: '2026-01-02T00:00:00Z',
        },
        checkpoint: {} as any,
        isCancellationRequested: () => false,
      };

      // Step 1: processes 'order.placed'
      const chunk1 = await jobHandler.executeChunk(fakeContext);
      expect(chunk1.isFinished).toBe(false);
      expect(chunk1.checkpoint.stepIndex).toBe(1);
      expect(chunk1.checkpoint.completedSources).toEqual(['order.placed']);

      // Step 2: processes 'financial.expenses'
      const chunk2 = await jobHandler.executeChunk({
        ...fakeContext,
        checkpoint: chunk1.checkpoint,
      });
      expect(chunk2.isFinished).toBe(false);
      expect(chunk2.checkpoint.stepIndex).toBe(2);
      expect(chunk2.checkpoint.completedSources).toEqual([
        'order.placed',
        'financial.expenses',
      ]);

      // Step 3: processes 'behavioral.events'
      const chunk3 = await jobHandler.executeChunk({
        ...fakeContext,
        checkpoint: chunk2.checkpoint,
      });
      expect(chunk3.isFinished).toBe(false);
      expect(chunk3.checkpoint.stepIndex).toBe(3);

      // Step 4: processes 'behavioral.sessions'
      const chunk4 = await jobHandler.executeChunk({
        ...fakeContext,
        checkpoint: chunk3.checkpoint,
      });
      expect(chunk4.isFinished).toBe(true);
      expect(chunk4.checkpoint.stepIndex).toBe(4);
      expect(chunk4.checkpoint.completedSources).toHaveLength(4);
    });

    it('respects cooperative cancellation before processing chunks', async () => {
      const jobHandler = new DailyRollupJobHandler(rollupService);

      const cancelContext: JobExecutionContext = {
        runId: 'job-run-cancel',
        jobKey: 'daily_rollup',
        handlerKey: 'daily_rollup',
        workerId: 'worker-1',
        correlationId: 'corr-cancel',
        fencingToken: 'fence-cancel',
        batchSize: 200,
        parameters: {},
        checkpoint: {} as any,
        isCancellationRequested: () => true, // Cancellation requested
      };

      const result = await jobHandler.executeChunk(cancelContext);
      expect(result.processedCount).toBe(0);
      expect(result.isFinished).toBe(false);
    });
  });
});
