import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { JobHandlerRegistry } from '../../src/modules/operations/jobs/job-handler.registry.js';
import { WorkerLeaseService } from '../../src/modules/operations/jobs/worker-lease.service.js';
import { JobRunnerService } from '../../src/modules/operations/jobs/job-runner.service.js';
import { JobRecoveryService } from '../../src/modules/operations/jobs/job-recovery.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type {
  JobRunRecord,
  JobHandler,
  ExecutionConfigSnapshot,
} from '../../src/modules/operations/jobs/job.types.js';

describe('OPS-002 — Job Runner, Leases, and Recovery Unit Tests', () => {
  describe('JobHandlerRegistry', () => {
    let registry: JobHandlerRegistry;

    beforeEach(() => {
      registry = new JobHandlerRegistry();
    });

    it('registers and retrieves allowlisted job handler', () => {
      const handler: JobHandler = {
        handlerKey: 'sitemap_generator',
        executeChunk: vi.fn(),
      };
      registry.register(handler);

      expect(registry.isRegistered('sitemap_generator')).toBe(true);
      expect(registry.getHandler('sitemap_generator')).toBe(handler);
      expect(registry.getHandler('unknown_handler')).toBeUndefined();
    });

    it('throws error when registering handler without a key', () => {
      const handler: JobHandler = {
        handlerKey: '',
        executeChunk: vi.fn(),
      };
      expect(() => registry.register(handler)).toThrow(
        /Cannot register job handler without a valid handlerKey/,
      );
    });
  });

  describe('WorkerLeaseService', () => {
    let mockClient: {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    let mockDb: Partial<DatabaseService>;
    let leaseService: WorkerLeaseService;

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };
      mockDb = {
        getClient: vi.fn().mockResolvedValue(mockClient),
      };
      leaseService = new WorkerLeaseService(mockDb as DatabaseService);
    });

    afterEach(() => {
      vi.clearAllMocks();
    });

    it('acquires slot when slot is unowned', async () => {
      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({}) // INSERT ON CONFLICT
        .mockResolvedValueOnce({
          // SELECT FOR UPDATE
          rows: [
            {
              id: 'slot-1',
              owner_key: null,
              lease_until: null,
              fencing_token: 0,
            },
          ],
        })
        .mockResolvedValueOnce({
          // UPDATE RETURNING
          rows: [{ fencing_token: '1', lease_until: new Date() }],
        })
        .mockResolvedValueOnce({}); // COMMIT

      const res = await leaseService.acquireSlot('heavy', 1, 'worker-A', 30);

      expect(res.acquired).toBe(true);
      expect(res.fencingToken).toBe('1');
      expect(mockClient.query).toHaveBeenNthCalledWith(1, 'BEGIN;');
      expect(mockClient.query).toHaveBeenNthCalledWith(5, 'COMMIT;');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('yields (acquired: false) when slot is actively held by another worker', async () => {
      const activeFutureLease = new Date(Date.now() + 20_000);

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({}) // INSERT ON CONFLICT
        .mockResolvedValueOnce({
          // SELECT FOR UPDATE
          rows: [
            {
              id: 'slot-1',
              owner_key: 'worker-OTHER',
              lease_until: activeFutureLease,
              fencing_token: 5,
            },
          ],
        })
        .mockResolvedValueOnce({}); // COMMIT

      const res = await leaseService.acquireSlot('heavy', 1, 'worker-A', 30);

      expect(res.acquired).toBe(false);
      expect(res.fencingToken).toBeUndefined();
    });

    it('acquires slot when previously held lease is expired', async () => {
      const expiredPastLease = new Date(Date.now() - 5000);

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({}) // INSERT ON CONFLICT
        .mockResolvedValueOnce({
          // SELECT FOR UPDATE
          rows: [
            {
              id: 'slot-1',
              owner_key: 'worker-EXPIRED',
              lease_until: expiredPastLease,
              fencing_token: 5,
            },
          ],
        })
        .mockResolvedValueOnce({
          // UPDATE RETURNING
          rows: [{ fencing_token: '6', lease_until: new Date() }],
        })
        .mockResolvedValueOnce({}); // COMMIT

      const res = await leaseService.acquireSlot('heavy', 1, 'worker-A', 30);

      expect(res.acquired).toBe(true);
      expect(res.fencingToken).toBe('6');
    });

    it('renews held slot with matching fencing token', async () => {
      mockClient.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'slot-1' }],
      });

      const success = await leaseService.renewSlot(
        'heavy',
        1,
        'worker-A',
        30,
        '6',
      );
      expect(success).toBe(true);
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('fencing_token = $5'),
        [30, 'heavy', 1, 'worker-A', '6'],
      );
    });

    it('releases slot cleanly', async () => {
      mockClient.query.mockResolvedValueOnce({});

      await leaseService.releaseSlot('heavy', 1, 'worker-A');
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('SET owner_key = NULL'),
        ['heavy', 1, 'worker-A'],
      );
    });
  });

  describe('JobRunnerService', () => {
    let mockClient: {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    let mockDb: Partial<DatabaseService>;
    let registry: JobHandlerRegistry;
    let mockLeaseService: Partial<WorkerLeaseService>;
    let runner: JobRunnerService;

    const dummySnapshot: ExecutionConfigSnapshot = {
      schema_version: '1',
      config_revision: '1',
      job_key: 'backup_job',
      handler_key: 'backup_handler',
      cron_expression: '0 4 * * *',
      timezone: 'Asia/Dhaka',
      priority: 90,
      concurrency_group: 'heavy',
      timeout_seconds: 300,
      max_attempts: 3,
      batch_size: 100,
      catchup_policy: 'skip',
      parameters: {},
      retry_policy: {
        base_backoff_seconds: 5,
        max_backoff_seconds: 300,
        max_attempts: 3,
      },
      run_window: {
        timezone: 'Asia/Dhaka',
        start_hour: 3,
        end_hour: 7,
      },
    };

    const dummyRun: JobRunRecord = {
      id: 'run-uuid-001',
      scheduledJobId: 'job-uuid-001',
      occurrenceKey: '2026-10-25T04:00:00Z',
      configRevision: '1',
      executionConfigSnapshot: dummySnapshot,
      triggerType: 'schedule',
      requestedByStaffId: null,
      scheduledFor: new Date(),
      status: 'running',
      attemptCount: 1,
      leaseOwner: 'worker-1',
      leaseUntil: new Date(),
      fencingToken: '10',
      nextAttemptAt: null,
      checkpoint: { offset: 0 },
      processedCount: '0',
      skippedCount: '0',
      correlationId: 'corr-001',
      startedAt: new Date(),
      finishedAt: null,
      cancelRequestedAt: null,
      createdAt: new Date(),
    };

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };
      mockDb = {
        getClient: vi.fn().mockResolvedValue(mockClient),
      };
      registry = new JobHandlerRegistry();
      mockLeaseService = {
        acquireSlot: vi
          .fn()
          .mockResolvedValue({ acquired: true, fencingToken: '1' }),
        releaseSlot: vi.fn().mockResolvedValue(undefined),
      };
      runner = new JobRunnerService(
        mockDb as DatabaseService,
        registry,
        mockLeaseService as WorkerLeaseService,
      );
    });

    afterEach(() => {
      vi.clearAllMocks();
    });

    it('executes chunks to completion and marks succeeded', async () => {
      const handler: JobHandler<{ offset: number }> = {
        handlerKey: 'backup_handler',
        executeChunk: vi
          .fn()
          .mockResolvedValueOnce({
            processedCount: 100,
            skippedCount: 0,
            checkpoint: { offset: 100 },
            isFinished: false,
          })
          .mockResolvedValueOnce({
            processedCount: 50,
            skippedCount: 0,
            checkpoint: { offset: 150 },
            isFinished: true,
          }),
      };
      registry.register(handler);

      // Check cancellation queries, checkpoint queries, and finalization
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ cancel_requested_at: null }] }) // cancellation check 1
        .mockResolvedValueOnce({ rowCount: 1 }) // commitCheckpoint 1
        .mockResolvedValueOnce({ rows: [{ cancel_requested_at: null }] }) // cancellation check 2
        .mockResolvedValueOnce({ rowCount: 1 }) // commitCheckpoint 2
        .mockResolvedValueOnce({}) // finalizeSucceeded BEGIN
        .mockResolvedValueOnce({}) // UPDATE job_runs
        .mockResolvedValueOnce({}) // UPDATE job_attempts
        .mockResolvedValueOnce({}); // finalizeSucceeded COMMIT

      const result = await runner.executeRun(dummyRun, 'worker-1');

      expect(result.outcome).toBe('succeeded');
      expect(result.processedCount).toBe(150);
      expect(handler.executeChunk).toHaveBeenCalledTimes(2);
      expect(mockLeaseService.releaseSlot).toHaveBeenCalledWith(
        'heavy',
        1,
        'worker-1',
      );
    });

    it('stops at chunk boundary when cancellation is requested', async () => {
      const handler: JobHandler = {
        handlerKey: 'backup_handler',
        executeChunk: vi.fn(),
      };
      registry.register(handler);

      // Cancellation query returns cancel_requested_at timestamp
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ cancel_requested_at: new Date() }],
        }) // checkCancellationRequested
        .mockResolvedValueOnce({}) // finalizeCancelled BEGIN
        .mockResolvedValueOnce({}) // UPDATE job_runs
        .mockResolvedValueOnce({}) // UPDATE job_attempts
        .mockResolvedValueOnce({}); // COMMIT

      const result = await runner.executeRun(dummyRun, 'worker-1');

      expect(result.outcome).toBe('cancelled');
      expect(handler.executeChunk).not.toHaveBeenCalled();
      expect(mockLeaseService.releaseSlot).toHaveBeenCalledWith(
        'heavy',
        1,
        'worker-1',
      );
    });

    it('terminates immediately with lease_lost when fencing token check fails on checkpoint', async () => {
      const handler: JobHandler = {
        handlerKey: 'backup_handler',
        executeChunk: vi.fn().mockResolvedValue({
          processedCount: 50,
          skippedCount: 0,
          checkpoint: { offset: 50 },
          isFinished: false,
        }),
      };
      registry.register(handler);

      mockClient.query
        .mockResolvedValueOnce({ rows: [{ cancel_requested_at: null }] }) // checkCancellation
        .mockResolvedValueOnce({ rowCount: 0 }) // commitCheckpoint returns 0: fencing token was stolen!
        .mockResolvedValueOnce({}); // markAttemptLeaseLost

      const result = await runner.executeRun(dummyRun, 'worker-1');

      expect(result.outcome).toBe('lease_lost');
      expect(mockLeaseService.releaseSlot).toHaveBeenCalledWith(
        'heavy',
        1,
        'worker-1',
      );
    });

    it('retries with exponential backoff on transient error (< max_attempts)', async () => {
      const handler: JobHandler = {
        handlerKey: 'backup_handler',
        executeChunk: vi.fn().mockRejectedValue(new Error('Network partition')),
      };
      registry.register(handler);

      mockClient.query
        .mockResolvedValueOnce({ rows: [{ cancel_requested_at: null }] }) // checkCancellation
        .mockResolvedValueOnce({}) // finalizeFailed BEGIN
        .mockResolvedValueOnce({}) // UPDATE job_runs (retry_wait)
        .mockResolvedValueOnce({}) // UPDATE job_attempts (retryable_failure)
        .mockResolvedValueOnce({}); // COMMIT

      const result = await runner.executeRun(dummyRun, 'worker-1');

      expect(result.outcome).toBe('retryable_failure');
      expect(result.error).toBe('Network partition');
      expect(mockLeaseService.releaseSlot).toHaveBeenCalledWith(
        'heavy',
        1,
        'worker-1',
      );
    });

    it('marks permanent_failure when reaching max_attempts (attempt 3)', async () => {
      const exhaustedRun: JobRunRecord = {
        ...dummyRun,
        attemptCount: 3, // max_attempts = 3
      };

      const handler: JobHandler = {
        handlerKey: 'backup_handler',
        executeChunk: vi
          .fn()
          .mockRejectedValue(new Error('Storage out of disk')),
      };
      registry.register(handler);

      mockClient.query
        .mockResolvedValueOnce({ rows: [{ cancel_requested_at: null }] }) // checkCancellation
        .mockResolvedValueOnce({}) // finalizeFailed BEGIN
        .mockResolvedValueOnce({}) // UPDATE job_runs (failed)
        .mockResolvedValueOnce({}) // UPDATE job_attempts (permanent_failure)
        .mockResolvedValueOnce({}); // COMMIT

      const result = await runner.executeRun(exhaustedRun, 'worker-1');

      expect(result.outcome).toBe('permanent_failure');
      expect(result.error).toBe('Storage out of disk');
      expect(mockLeaseService.releaseSlot).toHaveBeenCalledWith(
        'heavy',
        1,
        'worker-1',
      );
    });

    it('safely marks permanent_failure without throwing when handler is unsupported', async () => {
      // No handler registered in registry for 'backup_handler'
      mockClient.query
        .mockResolvedValueOnce({}) // finalizeFailed BEGIN
        .mockResolvedValueOnce({}) // UPDATE job_runs (failed)
        .mockResolvedValueOnce({}) // UPDATE job_attempts (permanent_failure)
        .mockResolvedValueOnce({}); // COMMIT

      const result = await runner.executeRun(dummyRun, 'worker-1');

      expect(result.outcome).toBe('permanent_failure');
      expect(result.error).toContain('Unsupported or unregistered handler_key');
    });
  });

  describe('JobRecoveryService', () => {
    let mockClient: {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    let mockDb: Partial<DatabaseService>;
    let recoveryService: JobRecoveryService;

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };
      mockDb = {
        getClient: vi.fn().mockResolvedValue(mockClient),
      };
      recoveryService = new JobRecoveryService(mockDb as DatabaseService);
    });

    it('recovers expired job runs and clears expired slots', async () => {
      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          // SELECT expired runs
          rows: [
            { id: 'run-1', attempt_count: 1, max_attempts: 3 },
            { id: 'run-2', attempt_count: 3, max_attempts: 3 },
          ],
        })
        .mockResolvedValueOnce({}) // UPDATE job_attempts run-1 (lease_lost)
        .mockResolvedValueOnce({}) // UPDATE job_runs run-1 (retry_wait)
        .mockResolvedValueOnce({}) // UPDATE job_attempts run-2 (lease_lost)
        .mockResolvedValueOnce({}) // UPDATE job_runs run-2 (failed)
        .mockResolvedValueOnce({ rowCount: 1 }) // UPDATE worker_leases cleared
        .mockResolvedValueOnce({}); // COMMIT

      const summary = await recoveryService.recoverExpiredLeases();

      expect(summary.recoveredRuns).toBe(1);
      expect(summary.exhaustedRuns).toBe(1);
      expect(summary.clearedSlots).toBe(1);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });
  });
});
