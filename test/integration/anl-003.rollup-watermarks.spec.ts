import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { RollupService } from '../../src/modules/analytics/rollup.service.js';
import { DailyRollupJobHandler } from '../../src/modules/analytics/rollup.job-handler.js';
import { JobHandlerRegistry } from '../../src/modules/operations/jobs/job-handler.registry.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { JobExecutionContext } from '../../src/modules/operations/jobs/job.types.js';

describe('ANL-003: Verified Rollup Generations, Watermarks and Correction Rebuilds (Integration)', () => {
  let moduleRef: TestingModule;
  let rollupService: RollupService;
  let jobHandlerRegistry: JobHandlerRegistry;
  let dbService: DatabaseService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    await moduleRef.init();

    rollupService = moduleRef.get(RollupService);
    jobHandlerRegistry = moduleRef.get(JobHandlerRegistry);
    dbService = moduleRef.get(DatabaseService);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  beforeEach(() => {
    rollupService.clearMemory();
  });

  describe('Handler Registration & Registry Wiring', () => {
    it('automatically registers daily_rollup with JobHandlerRegistry on module initialization', () => {
      expect(jobHandlerRegistry.isRegistered('daily_rollup')).toBe(true);

      const handler = jobHandlerRegistry.getHandler('daily_rollup');
      expect(handler).toBeDefined();
      expect(handler?.handlerKey).toBe('daily_rollup');
      expect(handler?.version).toBe('1.0.0');
    });
  });

  describe('PG Crash / Failure and Retry Recovery', () => {
    it('marks batch as failed if error occurs during building, and recovers cleanly on retry', async () => {
      const windowStart = new Date('2026-02-01T00:00:00Z');
      const windowEnd = new Date('2026-02-02T00:00:00Z');

      // Seed valid source data
      rollupService.seedMemoryOrder({
        id: randomUUID(),
        total_minor: 150000,
        created_at: new Date('2026-02-01T12:00:00Z'),
      });

      // Simulate a transient crash during extraction by temporarily injecting a throwing function
      const originalAggregate = (rollupService as any).aggregateSource.bind(
        rollupService,
      );
      (rollupService as any).aggregateSource = vi
        .fn()
        .mockRejectedValueOnce(
          new Error(
            'PG_CONNECTION_TIMEOUT: Database pool connection timed out during extraction',
          ),
        );

      // Attempt rollup - should fail and catch error
      await expect(
        rollupService.executeRollup({
          sourceClass: 'order.placed',
          windowStart,
          windowEnd,
        }),
      ).rejects.toThrow('PG_CONNECTION_TIMEOUT');

      // Verify the staged batch was marked 'failed'
      const batches = rollupService.getMemoryBatches();
      expect(batches.length).toBe(1);
      expect(batches[0].status).toBe('failed');
      expect(batches[0].checkpoint.error).toContain('PG_CONNECTION_TIMEOUT');

      // Verify no published summaries exist for this failed batch
      const summaries = rollupService.getMemorySummaries();
      expect(summaries.length).toBe(0);

      // Restore aggregator
      (rollupService as any).aggregateSource = originalAggregate;

      // Retry the execution - should recover cleanly and generate generation 2
      const retryResult = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
        forceRebuild: true,
      });

      expect(retryResult.batch.status).toBe('verified');
      expect(retryResult.batch.generation).toBe(2);
      expect(retryResult.sourceCount).toBe(1);
      expect(retryResult.summaries.length).toBeGreaterThan(0);
      expect(retryResult.outputChecksum).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('Behavioral Watermark & Lateness Lifecycle (72h lateness + 24h cohort)', () => {
    it('transitions behavioral coverage from partial to complete after 96h horizon', async () => {
      const windowStart = new Date('2026-03-01T00:00:00Z');
      const windowEnd = new Date('2026-03-02T00:00:00Z');

      // Seed behavioral pageviews
      rollupService.seedMemoryEvent({
        id: randomUUID(),
        event_type: 'page_view',
        occurred_at: new Date('2026-03-01T14:00:00Z'),
      });

      // 1. Run at T + 12 hours (within 96h horizon) -> provisional / partial
      const provisionalDate = new Date('2026-03-02T12:00:00Z');
      const provisionalResult = await rollupService.executeRollup({
        sourceClass: 'behavioral.events',
        windowStart,
        windowEnd,
        asOfDate: provisionalDate,
      });

      expect(provisionalResult.coverageStatus).toBe('partial');
      expect(provisionalResult.batch.status).toBe('verified');
      expect(provisionalResult.summaries[0].coverage_status).toBe('partial');

      // 2. Run at T + 97 hours (past 96h horizon) -> finalized / complete
      const finalizedDate = new Date('2026-03-06T01:00:00Z');
      const finalizedResult = await rollupService.rebuildRollup(
        'behavioral.events',
        windowStart,
        windowEnd,
        { asOfDate: finalizedDate },
      );

      expect(finalizedResult.coverageStatus).toBe('complete');
      expect(finalizedResult.batch.status).toBe('verified');
      expect(finalizedResult.summaries[0].coverage_status).toBe('complete');
      expect(finalizedResult.batch.generation).toBe(2);
    });
  });

  describe('Authoritative Financial Corrections & Reversals', () => {
    it('applies financial refunds/reversals regardless of behavioral 72h lateness cutoff', async () => {
      // Historical window 30 days ago
      const windowStart = new Date('2026-01-01T00:00:00Z');
      const windowEnd = new Date('2026-01-02T00:00:00Z');

      // Original posted expense
      rollupService.seedMemoryExpense({
        id: 'exp-hist-01',
        amount_minor: 80000,
        incurred_on: new Date('2026-01-01T10:00:00Z'),
        category: 'advertising',
        status: 'posted',
      });

      const initialResult = await rollupService.executeRollup({
        sourceClass: 'financial.expenses',
        windowStart,
        windowEnd,
        asOfDate: new Date('2026-01-02T01:00:00Z'),
      });

      expect(initialResult.controlTotals.totalExpenseMinor).toBe(80000);
      expect(initialResult.batch.generation).toBe(1);

      // Financial correction occurs 30 days later (far beyond 72 hours!)
      const correctionDate = new Date('2026-02-01T15:00:00Z');
      rollupService.seedMemoryExpense({
        id: 'exp-hist-02-reversal',
        amount_minor: 30000,
        incurred_on: new Date('2026-01-01T10:00:00Z'),
        category: 'advertising',
        status: 'reversed',
      });

      const correctedResult = await rollupService.rebuildRollup(
        'financial.expenses',
        windowStart,
        windowEnd,
        { asOfDate: correctionDate },
      );

      // Financial correction is recognized: 80,000 - 30,000 = 50,000 minor
      expect(correctedResult.sourceCount).toBe(2);
      expect(correctedResult.controlTotals.totalExpenseMinor).toBe(50000);
      expect(correctedResult.batch.generation).toBe(2);
      expect(correctedResult.batch.status).toBe('verified');
      expect(correctedResult.coverageStatus).toBe('complete');
    });
  });

  describe('Control Totals and Output Checksum Reconciliation', () => {
    it('produces identical deterministic SHA-256 output checksum for identical data', async () => {
      const windowStart = new Date('2026-04-01T00:00:00Z');
      const windowEnd = new Date('2026-04-02T00:00:00Z');

      rollupService.seedMemoryOrder({
        id: 'ord-chk-1',
        total_minor: 250000,
        created_at: new Date('2026-04-01T10:00:00Z'),
      });

      const res1 = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
      });

      const res2 = await rollupService.executeRollup({
        sourceClass: 'order.placed',
        windowStart,
        windowEnd,
        forceRebuild: true,
      });

      // Output checksum of the generated summaries must match exactly
      expect(res1.outputChecksum).toBe(res2.outputChecksum);
      expect(res1.outputChecksum).toHaveLength(64);
    });
  });

  describe('Full Nightly Execution via DailyRollupJobHandler', () => {
    it('executes multi-source daily rollup through JobHandler chunks until finished', async () => {
      const handler = jobHandlerRegistry.getHandler(
        'daily_rollup',
      ) as DailyRollupJobHandler;
      expect(handler).toBeDefined();

      const context: JobExecutionContext = {
        runId: randomUUID(),
        jobKey: 'daily_rollup',
        handlerKey: 'daily_rollup',
        workerId: 'worker-integration-1',
        correlationId: randomUUID(),
        fencingToken: 'fence-token-1',
        batchSize: 200,
        parameters: {
          windowStart: '2026-05-01T00:00:00Z',
          windowEnd: '2026-05-02T00:00:00Z',
        },
        checkpoint: {} as any,
        isCancellationRequested: () => false,
      };

      // Seed data across multiple sources
      rollupService.seedMemoryOrder({
        id: randomUUID(),
        total_minor: 120000,
        created_at: new Date('2026-05-01T11:00:00Z'),
      });
      rollupService.seedMemoryExpense({
        id: randomUUID(),
        amount_minor: 40000,
        incurred_on: new Date('2026-05-01T09:00:00Z'),
        status: 'posted',
      });
      rollupService.seedMemoryEvent({
        id: randomUUID(),
        event_type: 'page_view',
        occurred_at: new Date('2026-05-01T15:00:00Z'),
      });
      rollupService.seedMemorySession({
        id: randomUUID(),
        started_at: new Date('2026-05-01T14:30:00Z'),
      });

      // Run until isFinished
      let currentCheckpoint = context.checkpoint;
      let totalProcessed = 0;
      let iterations = 0;
      let finished = false;

      while (!finished && iterations < 10) {
        iterations++;
        const chunkRes = await handler.executeChunk({
          ...context,
          checkpoint: currentCheckpoint,
        });
        totalProcessed += chunkRes.processedCount;
        currentCheckpoint = chunkRes.checkpoint;
        finished = chunkRes.isFinished;
      }

      expect(finished).toBe(true);
      expect(iterations).toBe(4); // 4 default sources
      expect(currentCheckpoint.completedSources).toEqual([
        'order.placed',
        'financial.expenses',
        'behavioral.events',
        'behavioral.sessions',
      ]);
      expect(totalProcessed).toBe(4); // 1 order + 1 expense + 1 event + 1 session
    });
  });
});
