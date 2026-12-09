import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OutboxHandlerRegistry } from '../../src/modules/operations/outbox/outbox-handler.registry.js';
import { OutboxDispatcherService } from '../../src/modules/operations/outbox/outbox-dispatcher.service.js';
import { OutboxWatchdogService } from '../../src/modules/operations/outbox/outbox-watchdog.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { OutboxRecord } from '../../src/modules/operations/outbox/outbox.types.js';

describe('OPS-001 — Outbox Dispatcher and Watchdog Unit Tests', () => {
  describe('OutboxHandlerRegistry', () => {
    let registry: OutboxHandlerRegistry;

    beforeEach(() => {
      registry = new OutboxHandlerRegistry();
    });

    it('registers and resolves exact topic match', () => {
      const handler = { handle: vi.fn() };
      registry.register('order.created', handler);

      expect(registry.getHandler('order.created')).toBe(handler);
      expect(registry.getHandler('order.updated')).toBeUndefined();
    });

    it('registers and resolves wildcard prefix pattern', () => {
      const handler = { handle: vi.fn() };
      registry.register('notification.*', handler);

      expect(registry.getHandler('notification.email')).toBe(handler);
      expect(registry.getHandler('notification.sms')).toBe(handler);
      expect(registry.getHandler('notification')).toBe(handler);
      expect(registry.getHandler('order.notification')).toBeUndefined();
    });

    it('prefers exact match over wildcard prefix', () => {
      const wildcardHandler = { handle: vi.fn() };
      const exactHandler = { handle: vi.fn() };

      registry.register('notification.*', wildcardHandler);
      registry.register('notification.sms', exactHandler);

      expect(registry.getHandler('notification.sms')).toBe(exactHandler);
      expect(registry.getHandler('notification.email')).toBe(wildcardHandler);
    });

    it('clears handlers on clear()', () => {
      registry.register('topic.test', { handle: vi.fn() });
      registry.clear();
      expect(registry.getHandler('topic.test')).toBeUndefined();
    });
  });

  describe('OutboxDispatcherService', () => {
    let mockClient: {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    let mockDatabaseService: Partial<DatabaseService>;
    let registry: OutboxHandlerRegistry;
    let dispatcher: OutboxDispatcherService;

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };
      mockDatabaseService = {
        getClient: vi.fn().mockResolvedValue(mockClient),
      };
      registry = new OutboxHandlerRegistry();
      dispatcher = new OutboxDispatcherService(
        mockDatabaseService as DatabaseService,
        registry,
      );
    });

    afterEach(() => {
      vi.clearAllMocks();
    });

    describe('computeBackoffMs', () => {
      it('calculates exponential backoff with jitter (base 5s, cap 300s)', () => {
        // Attempt 1: 5s * 2^0 = 5000ms (+ 0..1000ms jitter)
        const b1 = dispatcher.computeBackoffMs(1);
        expect(b1).toBeGreaterThanOrEqual(5000);
        expect(b1).toBeLessThan(6000);

        // Attempt 2: 5s * 2^1 = 10000ms (+ 0..1000ms jitter)
        const b2 = dispatcher.computeBackoffMs(2);
        expect(b2).toBeGreaterThanOrEqual(10000);
        expect(b2).toBeLessThan(11000);

        // Attempt 3: 5s * 2^2 = 20000ms (+ 0..1000ms jitter)
        const b3 = dispatcher.computeBackoffMs(3);
        expect(b3).toBeGreaterThanOrEqual(20000);
        expect(b3).toBeLessThan(21000);

        // Attempt 4: 5s * 2^3 = 40000ms (+ 0..1000ms jitter)
        const b4 = dispatcher.computeBackoffMs(4);
        expect(b4).toBeGreaterThanOrEqual(40000);
        expect(b4).toBeLessThan(41000);

        // Attempt 10: capped at 300s (300000ms + 0..1000ms jitter)
        const b10 = dispatcher.computeBackoffMs(10);
        expect(b10).toBeGreaterThanOrEqual(300000);
        expect(b10).toBeLessThan(301000);
      });
    });

    describe('claimBatch', () => {
      it('claims batch in short transaction with SKIP LOCKED', async () => {
        const dummyRow = {
          id: 'b6f5cfd9-1111-4777-9000-000000000001',
          event_key: 'evt-001',
          topic: 'order.placed',
          aggregate_type: 'order',
          aggregate_identity: 'ord-123',
          payload_version: 1,
          payload: { orderId: 'ord-123' },
          status: 'processing',
          attempt_count: 0,
          available_at: new Date(),
          lease_owner: dispatcher.getWorkerId(),
          lease_until: new Date(Date.now() + 30000),
          fencing_token: '1',
          completed_at: null,
          sanitized_error: null,
          created_at: new Date(),
        };

        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockResolvedValueOnce({ rows: [dummyRow] }) // CTE claim
          .mockResolvedValueOnce({}); // COMMIT

        const claimed = await dispatcher.claimBatch(10);

        expect(claimed).toHaveLength(1);
        expect(claimed[0]?.id).toBe(dummyRow.id);
        expect(claimed[0]?.fencingToken).toBe('1');
        expect(claimed[0]?.payload).toEqual({ orderId: 'ord-123' });

        expect(mockClient.query).toHaveBeenNthCalledWith(1, 'BEGIN;');
        expect(mockClient.query).toHaveBeenNthCalledWith(
          2,
          expect.stringContaining('FOR UPDATE SKIP LOCKED'),
          [10, dispatcher.getWorkerId(), 30],
        );
        expect(mockClient.query).toHaveBeenNthCalledWith(3, 'COMMIT;');
        expect(mockClient.release).toHaveBeenCalledTimes(1);
      });

      it('rolls back and releases client on claim error', async () => {
        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockRejectedValueOnce(new Error('Connection lost')); // Error

        await expect(dispatcher.claimBatch(10)).rejects.toThrow(
          'Connection lost',
        );
        expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK;');
        expect(mockClient.release).toHaveBeenCalledTimes(1);
      });
    });

    describe('dispatchBatch', () => {
      it('marks unregistered topic completed safely without blocking outbox', async () => {
        const record: OutboxRecord = {
          id: 'b6f5cfd9-1111-4777-9000-000000000002',
          eventKey: 'evt-002',
          topic: 'unregistered.topic',
          aggregateType: 'test',
          aggregateIdentity: 't-1',
          payloadVersion: 1,
          payload: {},
          status: 'processing',
          attemptCount: 0,
          availableAt: new Date(),
          leaseOwner: dispatcher.getWorkerId(),
          leaseUntil: new Date(),
          fencingToken: '1',
          completedAt: null,
          sanitizedError: null,
          createdAt: new Date(),
        };

        // claimBatch queries
        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockResolvedValueOnce({
            rows: [
              {
                id: record.id,
                event_key: record.eventKey,
                topic: record.topic,
                aggregate_type: record.aggregateType,
                aggregate_identity: record.aggregateIdentity,
                payload_version: 1,
                payload: record.payload,
                status: 'processing',
                attempt_count: 0,
                available_at: record.availableAt,
                lease_owner: record.leaseOwner,
                lease_until: record.leaseUntil,
                fencing_token: 1,
                completed_at: null,
                sanitized_error: null,
                created_at: record.createdAt,
              },
            ],
          }) // Claim
          .mockResolvedValueOnce({}) // COMMIT
          .mockResolvedValueOnce({ rowCount: 1 }); // markCompleted UPDATE

        const result = await dispatcher.dispatchBatch(5);

        expect(result.claimed).toBe(1);
        expect(result.succeeded).toBe(1);
        expect(result.retried).toBe(0);
        expect(result.failed).toBe(0);
      });

      it('executes registered handler and marks completed on success', async () => {
        const handlerMock = vi.fn().mockResolvedValue(undefined);
        registry.register('order.shipped', { handle: handlerMock });

        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockResolvedValueOnce({
            rows: [
              {
                id: 'evt-shipped',
                event_key: 'evt-key-shipped',
                topic: 'order.shipped',
                aggregate_type: 'order',
                aggregate_identity: 'ord-99',
                payload_version: 1,
                payload: { trackingNumber: 'TRK-100' },
                status: 'processing',
                attempt_count: 0,
                available_at: new Date(),
                lease_owner: dispatcher.getWorkerId(),
                lease_until: new Date(),
                fencing_token: '3',
                completed_at: null,
                sanitized_error: null,
                created_at: new Date(),
              },
            ],
          }) // Claim
          .mockResolvedValueOnce({}) // COMMIT
          .mockResolvedValueOnce({ rowCount: 1 }); // markCompleted UPDATE

        const result = await dispatcher.dispatchBatch(5);

        expect(handlerMock).toHaveBeenCalledTimes(1);
        expect(result.claimed).toBe(1);
        expect(result.succeeded).toBe(1);
      });

      it('retries with exponential backoff on transient failure (< 5 attempts)', async () => {
        const failingHandler = vi
          .fn()
          .mockRejectedValue(new Error('Downstream provider timeout'));
        registry.register('sms.send', { handle: failingHandler });

        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockResolvedValueOnce({
            rows: [
              {
                id: 'evt-sms-1',
                event_key: 'evt-key-sms',
                topic: 'sms.send',
                aggregate_type: 'notification',
                aggregate_identity: 'notif-1',
                payload_version: 1,
                payload: {},
                status: 'processing',
                attempt_count: 1, // Will become attempt 2
                available_at: new Date(),
                lease_owner: dispatcher.getWorkerId(),
                lease_until: new Date(),
                fencing_token: '5',
                completed_at: null,
                sanitized_error: null,
                created_at: new Date(),
              },
            ],
          }) // Claim
          .mockResolvedValueOnce({}) // COMMIT
          .mockResolvedValueOnce({ rowCount: 1 }); // markRetryWait UPDATE

        const result = await dispatcher.dispatchBatch(5);

        expect(result.claimed).toBe(1);
        expect(result.succeeded).toBe(0);
        expect(result.retried).toBe(1);
        expect(result.failed).toBe(0);

        // Verify markRetryWait query
        expect(mockClient.query).toHaveBeenLastCalledWith(
          expect.stringContaining("SET status = 'retry_wait'"),
          [
            'evt-sms-1',
            '5',
            2,
            expect.any(Number),
            'Downstream provider timeout',
          ],
        );
      });

      it('marks status failed when reaching max attempts (attempt 5)', async () => {
        const failingHandler = vi
          .fn()
          .mockRejectedValue(new Error('Fatal external error'));
        registry.register('push.send', { handle: failingHandler });

        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockResolvedValueOnce({
            rows: [
              {
                id: 'evt-push-1',
                event_key: 'evt-key-push',
                topic: 'push.send',
                aggregate_type: 'notification',
                aggregate_identity: 'notif-2',
                payload_version: 1,
                payload: {},
                status: 'processing',
                attempt_count: 4, // Will become attempt 5 = maxAttempts
                available_at: new Date(),
                lease_owner: dispatcher.getWorkerId(),
                lease_until: new Date(),
                fencing_token: '8',
                completed_at: null,
                sanitized_error: null,
                created_at: new Date(),
              },
            ],
          }) // Claim
          .mockResolvedValueOnce({}) // COMMIT
          .mockResolvedValueOnce({ rowCount: 1 }); // markFailed UPDATE

        const result = await dispatcher.dispatchBatch(5);

        expect(result.claimed).toBe(1);
        expect(result.succeeded).toBe(0);
        expect(result.retried).toBe(0);
        expect(result.failed).toBe(1);

        // Verify markFailed query
        expect(mockClient.query).toHaveBeenLastCalledWith(
          expect.stringContaining("SET status = 'failed'"),
          ['evt-push-1', '8', 5, 'Fatal external error'],
        );
      });

      it('discards late completed write if fencing token changed (zombie worker protection)', async () => {
        registry.register('task.slow', {
          handle: vi.fn().mockResolvedValue(undefined),
        });

        mockClient.query
          .mockResolvedValueOnce({}) // BEGIN
          .mockResolvedValueOnce({
            rows: [
              {
                id: 'evt-slow',
                event_key: 'evt-key-slow',
                topic: 'task.slow',
                aggregate_type: 'task',
                aggregate_identity: 'tsk-1',
                payload_version: 1,
                payload: {},
                status: 'processing',
                attempt_count: 0,
                available_at: new Date(),
                lease_owner: dispatcher.getWorkerId(),
                lease_until: new Date(),
                fencing_token: '1',
                completed_at: null,
                sanitized_error: null,
                created_at: new Date(),
              },
            ],
          }) // Claim
          .mockResolvedValueOnce({}) // COMMIT
          .mockResolvedValueOnce({ rowCount: 0 }); // markCompleted returned 0 because fencing token was bumped!

        const result = await dispatcher.dispatchBatch(5);

        expect(result.claimed).toBe(1);
        // Because fencing token was stolen, succeeded is 0
        expect(result.succeeded).toBe(0);
      });
    });
  });

  describe('OutboxWatchdogService', () => {
    let mockClient: {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    let mockDatabaseService: Partial<DatabaseService>;
    let mockDispatcherService: Partial<OutboxDispatcherService>;
    let watchdog: OutboxWatchdogService;

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };
      mockDatabaseService = {
        getClient: vi.fn().mockResolvedValue(mockClient),
      };
      mockDispatcherService = {
        getConfig: vi.fn().mockReturnValue({
          dispatcherIntervalSeconds: 15,
          watchdogIntervalSeconds: 60,
        }),
        dispatchBatch: vi.fn().mockResolvedValue({
          claimed: 0,
          succeeded: 0,
          retried: 0,
          failed: 0,
        }),
        wakeUp: vi.fn(),
      };
      watchdog = new OutboxWatchdogService(
        mockDatabaseService as DatabaseService,
        mockDispatcherService as OutboxDispatcherService,
      );
    });

    afterEach(() => {
      watchdog.stopTimers();
      vi.clearAllMocks();
    });

    it('recoverStaleLeases recovers expired processing leases with incremented fencing token', async () => {
      mockClient.query.mockResolvedValueOnce({
        rowCount: 3,
        rows: [{ id: '1' }, { id: '2' }, { id: '3' }],
      });

      const recovered = await watchdog.recoverStaleLeases();

      expect(recovered).toBe(3);
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining("SET status = 'retry_wait'"),
      );
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('fencing_token = fencing_token + 1'),
      );
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('lease_until < NOW()'),
      );
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('watchdogTick recovers stale leases and triggers dispatcher wakeUp if any recovered', async () => {
      mockClient.query.mockResolvedValueOnce({ rowCount: 2 });

      const res = await watchdog.watchdogTick();

      expect(res.recoveredLeases).toBe(2);
      expect(mockDispatcherService.wakeUp).toHaveBeenCalledTimes(1);
    });

    it('watchdogTick does not trigger wakeUp if 0 stale leases recovered', async () => {
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 });

      const res = await watchdog.watchdogTick();

      expect(res.recoveredLeases).toBe(0);
      expect(mockDispatcherService.wakeUp).not.toHaveBeenCalled();
    });

    it('starts and stops timers cleanly', () => {
      watchdog.startTimers();
      watchdog.stopTimers();
      // Should not throw or retain timers
    });
  });
});
