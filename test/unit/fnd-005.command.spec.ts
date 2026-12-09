import { describe, it, expect, vi, beforeEach } from 'vitest';
import type pg from 'pg';
import { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import { IdempotencyService } from '../../src/modules/platform/command/idempotency.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type {
  ActorScope,
  CommandOptions,
} from '../../src/modules/platform/command/command-receipt.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('FND-005: UnitOfWorkService and IdempotencyService (Unit Suite)', () => {
  let mockClient: {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
  let mockDbService: {
    getClient: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    isConfigured: ReturnType<typeof vi.fn>;
  };
  let uowService: UnitOfWorkService;
  let idempotencyService: IdempotencyService;

  beforeEach(() => {
    mockClient = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }),
      release: vi.fn(),
    };
    mockDbService = {
      getClient: vi
        .fn()
        .mockResolvedValue(mockClient as unknown as pg.PoolClient),
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
      isConfigured: vi.fn().mockReturnValue(true),
    };

    uowService = new UnitOfWorkService(
      mockDbService as unknown as DatabaseService,
    );
    idempotencyService = new IdempotencyService(
      mockDbService as unknown as DatabaseService,
      uowService,
    );
  });

  describe('UnitOfWorkService', () => {
    it('executes business work and commits transaction with flushed audit and outbox events', async () => {
      const result = await uowService.execute(async (ctx) => {
        await ctx.client.query('UPDATE accounts SET balance = balance - 100;');
        ctx.recordAudit({
          action: 'balance.debit',
          resourceType: 'account',
          resourceIdentity: 'acc-123',
          actorSnapshot: { user: 'tester' },
          correlationId: ctx.correlationId,
        });
        ctx.recordOutbox({
          eventKey: 'outbox-key-1',
          topic: 'account.debited',
          aggregateType: 'account',
          aggregateIdentity: 'acc-123',
          payload: { amount: 100 },
        });
        return { success: true };
      });

      expect(result).toEqual({ success: true });

      // Verifies SQL sequence: BEGIN -> business query -> INSERT audit -> INSERT outbox -> COMMIT
      const sqlQueries = mockClient.query.mock.calls.map((call) => call[0]);
      expect(sqlQueries[0]).toBe('BEGIN');
      expect(sqlQueries[1]).toBe(
        'UPDATE accounts SET balance = balance - 100;',
      );
      expect(sqlQueries[2]).toContain('INSERT INTO audit_events');
      expect(sqlQueries[3]).toContain('INSERT INTO outbox_events');
      expect(sqlQueries[4]).toBe('COMMIT;');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('rolls back entire transaction and releases client if domain work throws', async () => {
      await expect(
        uowService.execute(async (ctx) => {
          await ctx.client.query(
            'UPDATE accounts SET balance = balance - 100;',
          );
          ctx.recordAudit({
            action: 'balance.debit',
            resourceType: 'account',
            resourceIdentity: 'acc-123',
            actorSnapshot: {},
            correlationId: ctx.correlationId,
          });
          throw new Error('Insufficient funds');
        }),
      ).rejects.toThrow('Insufficient funds');

      const sqlQueries = mockClient.query.mock.calls.map((call) => call[0]);
      expect(sqlQueries[0]).toBe('BEGIN');
      expect(sqlQueries[1]).toBe(
        'UPDATE accounts SET balance = balance - 100;',
      );
      expect(sqlQueries[2]).toBe('ROLLBACK;');
      // Audit and outbox must NOT be flushed on error
      expect(
        sqlQueries.some((q) => q.includes('INSERT INTO audit_events')),
      ).toBe(false);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('rolls back transaction if audit event flush fails (mid-transaction failure)', async () => {
      mockClient.query.mockImplementation(async (sql: string) => {
        if (
          typeof sql === 'string' &&
          sql.includes('INSERT INTO audit_events')
        ) {
          throw new Error('audit_events foreign key violation');
        }
        return { rows: [], rowCount: 1 };
      });

      await expect(
        uowService.execute(async (ctx) => {
          await ctx.client.query('INSERT INTO orders (id) VALUES (1);');
          ctx.recordAudit({
            action: 'order.create',
            resourceType: 'order',
            resourceIdentity: 'order-1',
            actorSnapshot: {},
            correlationId: ctx.correlationId,
          });
          return { id: 1 };
        }),
      ).rejects.toThrow('audit_events foreign key violation');

      const sqlQueries = mockClient.query.mock.calls.map((call) => call[0]);
      expect(sqlQueries[sqlQueries.length - 1]).toBe('ROLLBACK;');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('rolls back transaction if outbox event flush fails', async () => {
      mockClient.query.mockImplementation(async (sql: string) => {
        if (
          typeof sql === 'string' &&
          sql.includes('INSERT INTO outbox_events')
        ) {
          throw new Error('outbox_events duplicate key error');
        }
        return { rows: [], rowCount: 1 };
      });

      await expect(
        uowService.execute(async (ctx) => {
          ctx.recordOutbox({
            eventKey: 'dup-key',
            topic: 'order.created',
            aggregateType: 'order',
            aggregateIdentity: '1',
            payload: {},
          });
          return { done: true };
        }),
      ).rejects.toThrow('outbox_events duplicate key error');

      const sqlQueries = mockClient.query.mock.calls.map((call) => call[0]);
      expect(sqlQueries[sqlQueries.length - 1]).toBe('ROLLBACK;');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('IdempotencyService', () => {
    const actor: ActorScope = {
      actorType: 'customer',
      actorId: 'c25e0bc0-7e44-4861-bf28-dfb798cf0c01',
    };

    it('executes directly without outbox receipt when no idempotencyKey is provided', async () => {
      const options: CommandOptions = {
        operation: 'cart.add_item',
        resourceId: 'cart-1',
        payload: { sku: 'SHIRT-M', qty: 1 },
        actor,
      };

      const result = await idempotencyService.executeCommand(
        options,
        async () => {
          return { itemId: 'item-1' };
        },
      );

      expect(result.isReplay).toBe(false);
      expect(result.result).toEqual({ itemId: 'item-1' });
      expect(result.eventKey).toBeUndefined();
    });

    it('executes and records outbox receipt when idempotencyKey is new', async () => {
      const options: CommandOptions = {
        idempotencyKey: 'idem-key-100',
        operation: 'order.place',
        resourceId: 'ord-100',
        payload: { totalMinor: 25000n, items: ['SKU-1'] },
        actor,
      };

      const commandResult = await idempotencyService.executeCommand(
        options,
        async () => {
          return { orderId: 'ord-100', status: 'created' };
        },
      );

      expect(commandResult.isReplay).toBe(false);
      expect(commandResult.eventKey).toBe('idem-key-100');
      expect(commandResult.result).toEqual({
        orderId: 'ord-100',
        status: 'created',
      });
      expect(commandResult.receipt).toBeDefined();
      expect(commandResult.receipt?.operation).toBe('order.place');
      expect(commandResult.receipt?.payloadVersion).toBe(1);

      // Verify outbox was queued with _receipt embedded in payload
      const outboxInsertCall = mockClient.query.mock.calls.find((call) =>
        call[0]?.includes('INSERT INTO outbox_events'),
      );
      expect(outboxInsertCall).toBeDefined();
      if (!outboxInsertCall) {
        throw new Error('Outbox insert call not found');
      }
      const params = outboxInsertCall[1] as string[];
      expect(params[0]).toBe('idem-key-100');
      const savedPayload = JSON.parse(params[5]);
      expect(savedPayload.savedResult).toEqual({
        orderId: 'ord-100',
        status: 'created',
      });
      expect(savedPayload._receipt).toBeDefined();
      expect(savedPayload._receipt.operation).toBe('order.place');
    });

    it('returns saved result on identical replay (same key, same payload, same actor)', async () => {
      const options: CommandOptions = {
        idempotencyKey: 'idem-key-100',
        operation: 'order.place',
        resourceId: 'ord-100',
        payload: { totalMinor: 25000n, items: ['SKU-1'] },
        actor,
      };

      // Mock existing record in outbox_events with matching receipt
      const requestHash = (
        await import('../../src/modules/platform/command/canonical-digest.util.js')
      ).computeRequestHash(options.payload);
      const actorScopeHash = (
        await import('../../src/modules/platform/command/canonical-digest.util.js')
      ).computeActorScopeHash(actor);

      mockDbService.query.mockResolvedValueOnce({
        rows: [
          {
            id: 'outbox-uuid-1',
            event_key: 'idem-key-100',
            payload: {
              savedResult: { orderId: 'ord-100', status: 'created' },
              _receipt: {
                operation: 'order.place',
                requestHash,
                resourceId: 'ord-100',
                actorScopeHash,
                payloadVersion: 1,
              },
            },
            status: 'completed',
          },
        ],
        rowCount: 1,
      });

      const handler = vi.fn();
      const replayResult = await idempotencyService.executeCommand(
        options,
        handler,
      );

      expect(replayResult.isReplay).toBe(true);
      expect(replayResult.eventKey).toBe('idem-key-100');
      expect(replayResult.result).toEqual({
        orderId: 'ord-100',
        status: 'created',
      });
      // Handler must NOT be executed on identical replay
      expect(handler).not.toHaveBeenCalled();
    });

    it('throws 409 IDEMPOTENCY_CONFLICT when same key is submitted with differing payload', async () => {
      const options: CommandOptions = {
        idempotencyKey: 'idem-key-100',
        operation: 'order.place',
        resourceId: 'ord-100',
        payload: { totalMinor: 99999n, items: ['DIFFERENT-SKU'] },
        actor,
      };

      const otherRequestHash =
        '1111111111111111111111111111111111111111111111111111111111111111';
      const actorScopeHash = (
        await import('../../src/modules/platform/command/canonical-digest.util.js')
      ).computeActorScopeHash(actor);

      mockDbService.query.mockResolvedValueOnce({
        rows: [
          {
            id: 'outbox-uuid-1',
            event_key: 'idem-key-100',
            payload: {
              savedResult: { orderId: 'ord-100' },
              _receipt: {
                operation: 'order.place',
                requestHash: otherRequestHash,
                resourceId: 'ord-100',
                actorScopeHash,
                payloadVersion: 1,
              },
            },
            status: 'completed',
          },
        ],
        rowCount: 1,
      });

      const promise = idempotencyService.executeCommand(
        options,
        async () => ({}),
      );

      await expect(promise).rejects.toThrow(DomainException);
      await expect(promise).rejects.toThrow(
        /Idempotency conflict: key already used with differing command payload/,
      );
    });

    it('throws 409 IDEMPOTENCY_CONFLICT when same key is submitted by a different actor (actor crossover)', async () => {
      const options: CommandOptions = {
        idempotencyKey: 'idem-key-100',
        operation: 'order.place',
        resourceId: 'ord-100',
        payload: { totalMinor: 25000n },
        actor,
      };

      const requestHash = (
        await import('../../src/modules/platform/command/canonical-digest.util.js')
      ).computeRequestHash(options.payload);
      const differentActorScopeHash =
        '2222222222222222222222222222222222222222222222222222222222222222';

      mockDbService.query.mockResolvedValueOnce({
        rows: [
          {
            id: 'outbox-uuid-1',
            event_key: 'idem-key-100',
            payload: {
              savedResult: { orderId: 'ord-100' },
              _receipt: {
                operation: 'order.place',
                requestHash,
                resourceId: 'ord-100',
                actorScopeHash: differentActorScopeHash,
                payloadVersion: 1,
              },
            },
            status: 'completed',
          },
        ],
        rowCount: 1,
      });

      const promise = idempotencyService.executeCommand(
        options,
        async () => ({}),
      );

      await expect(promise).rejects.toThrow(DomainException);
      await expect(promise).rejects.toThrow(
        /Idempotency conflict: key already used with differing actor scope/,
      );
    });

    it('preserves RequestReceipt after payload pruning to support durable retry verification', () => {
      const rawPayload = {
        savedResult: {
          heavyDataArray: Array.from({ length: 100 }, () => 'large data'),
        },
        _receipt: {
          operation: 'export.create',
          requestHash:
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          resourceId: 'exp-1',
          actorScopeHash:
            'f4b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b899',
          payloadVersion: 1 as const,
        },
      };

      const pruned = idempotencyService.pruneOutboxPayload(rawPayload);

      expect(pruned.savedResult).toBeNull();
      expect(pruned._receipt).toEqual(rawPayload._receipt);
      expect(pruned._prunedAt).toBeDefined();
    });
  });
});
