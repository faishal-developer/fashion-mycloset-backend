import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  OpsCache002Service,
  CacheInvalidationOutboxHandler,
} from '../../src/modules/operations/cache-002.service.js';
import { OpsCache001Service } from '../../src/modules/operations/cache-001.service.js';
import { Ops007Service } from '../../src/modules/operations/ops-007.service.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('OpsCache002Service (Unit)', () => {
  let cache001Service: OpsCache001Service;
  let cache002Service: OpsCache002Service;
  let mockDb: any;
  let mockOps007Service: any;

  beforeEach(() => {
    cache001Service = new OpsCache001Service();
    mockDb = {
      isConfigured: () => false,
      query: vi.fn().mockResolvedValue({ rows: [] }),
    };
    mockOps007Service = {
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
    };

    cache002Service = new OpsCache002Service(
      cache001Service,
      mockDb,
      mockOps007Service,
    );
  });

  describe('Generational Fencing (Technical §6.3)', () => {
    it('initializes generation at gen_1 and advances monotonically', () => {
      const gen1 = cache002Service.getCurrentGeneration('product', 'prod_123');
      expect(gen1).toBe('gen_1');

      const gen2 = cache002Service.advanceGeneration('product', 'prod_123');
      expect(gen2).toBe('gen_2');

      const current = cache002Service.getCurrentGeneration(
        'product',
        'prod_123',
      );
      expect(current).toBe('gen_2');
    });

    it('identifies stale rebuild generations to prevent overwriting newly published content', () => {
      cache002Service.advanceGeneration('product', 'prod_abc'); // advances to gen_2

      // gen_1 is now stale
      expect(
        cache002Service.isGenerationCurrent('product', 'prod_abc', 'gen_1'),
      ).toBe(false);
      // gen_2 is current
      expect(
        cache002Service.isGenerationCurrent('product', 'prod_abc', 'gen_2'),
      ).toBe(true);
      // gen_3 is fresh
      expect(
        cache002Service.isGenerationCurrent('product', 'prod_abc', 'gen_3'),
      ).toBe(true);
    });
  });

  describe('Scoped Invalidation API (POST /admin/cache/invalidations)', () => {
    it('successfully invalidates entity scope and advances generation', async () => {
      // Warm up cache item
      await cache001Service.getOrSet(
        'b2c:v1:bn:product:p1:gen_1',
        'C60',
        async () => ({
          name: 'Product 1',
        }),
      );

      const actor = { staffId: 'staff-1', role: 'admin' };
      const op = await cache002Service.invalidateScoped(
        {
          scope: 'product',
          resourceId: 'p1',
          reason: 'Price update after promotion end',
        },
        actor,
        'idemp-key-1',
      );

      expect(op.operationId).toBeDefined();
      expect(op.status).toBe('completed');
      expect(op.scope).toBe('product');
      expect(op.resourceId).toBe('p1');
      expect(op.propagationLagMs).toBeLessThan(30000); // <=30s target
      expect(cache002Service.getCurrentGeneration('product', 'p1')).toBe(
        'gen_2',
      );
      expect(mockOps007Service.recordAuditEvent).toHaveBeenCalled();
    });

    it('successfully invalidates non-entity scope (campaign) without resourceId', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      const op = await cache002Service.invalidateScoped(
        {
          scope: 'campaign',
          reason: 'Eid campaign launch',
        },
        actor,
      );

      expect(op.status).toBe('completed');
      expect(op.scope).toBe('campaign');
      expect(cache002Service.getCurrentGeneration('campaign')).toBe('gen_2');
    });

    it('throws VALIDATION_FAILED when scope is unsupported', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      await expect(
        cache002Service.invalidateScoped(
          {
            scope: 'invalid_scope' as any,
            reason: 'Test',
          },
          actor,
        ),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.VALIDATION_FAILED,
      });
    });

    it('throws VALIDATION_FAILED when reason is missing or empty', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      await expect(
        cache002Service.invalidateScoped(
          {
            scope: 'product',
            resourceId: 'p1',
            reason: '   ',
          },
          actor,
        ),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.VALIDATION_FAILED,
      });
    });

    it('throws VALIDATION_FAILED when entity scope is missing resourceId', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      await expect(
        cache002Service.invalidateScoped(
          {
            scope: 'product',
            reason: 'Missing resource ID',
          },
          actor,
        ),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.VALIDATION_FAILED,
      });
    });
  });

  describe('Idempotency & Replay Protection (API §14.3)', () => {
    it('replays identical operation when same idempotency key is submitted with same payload', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      const input = {
        scope: 'category' as const,
        resourceId: 'cat_men',
        reason: 'Taxonomy update',
      };

      const op1 = await cache002Service.invalidateScoped(
        input,
        actor,
        'idem-receipt-100',
      );
      const op2 = await cache002Service.invalidateScoped(
        input,
        actor,
        'idem-receipt-100',
      );

      expect(op1.operationId).toBe(op2.operationId);
      expect(op1.propagatedAt).toBe(op2.propagatedAt);
    });

    it('throws CONFLICT when idempotency key is reused with divergent payload', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      await cache002Service.invalidateScoped(
        { scope: 'category', resourceId: 'cat_1', reason: 'Update 1' },
        actor,
        'idem-conflict-key',
      );

      await expect(
        cache002Service.invalidateScoped(
          {
            scope: 'category',
            resourceId: 'cat_2',
            reason: 'Divergent payload',
          },
          actor,
          'idem-conflict-key',
        ),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.CONFLICT,
      });
    });
  });

  describe('Operation Retrieval (OperationView)', () => {
    it('returns OperationView for valid operationId', async () => {
      const actor = { staffId: 'staff-1', role: 'admin' };
      const op = await cache002Service.invalidateScoped(
        { scope: 'content', reason: 'Terms of Service revision' },
        actor,
      );

      const view = cache002Service.getOperation(op.operationId);
      expect(view.id).toBe(op.operationId);
      expect(view.kind).toBe('cache_invalidation');
      expect(view.status).toBe('completed');
      expect(view.progress).toBeDefined();
    });

    it('throws NOT_FOUND for unknown operationId', () => {
      expect(() =>
        cache002Service.getOperation('non-existent-op'),
      ).toThrowError();
    });
  });

  describe('Outbox Invalidation Handler', () => {
    it('handles cache.invalidated outbox record and clears designated namespace', async () => {
      const handler = new CacheInvalidationOutboxHandler(cache001Service);
      const clearSpy = vi.spyOn(cache001Service, 'clearNamespace');

      await handler.handle({
        id: 'evt-1',
        eventKey: 'cache_inv_evt-1',
        topic: 'cache.invalidated',
        aggregateType: 'cache',
        aggregateIdentity: 'product',
        payloadVersion: 1,
        payload: {
          operationId: 'op-1',
          scope: 'product',
          resourceId: 'prod_9',
          newGeneration: 'gen_2',
        },
        status: 'pending',
        attemptCount: 0,
        availableAt: new Date(),
        leaseOwner: null,
        leaseUntil: null,
        fencingToken: 't-1',
        completedAt: null,
        sanitizedError: null,
        createdAt: new Date(),
      });

      expect(clearSpy).toHaveBeenCalledWith('product');
    });
  });

  describe('Diagnostics Filtering', () => {
    it('filters diagnostics by namespace when requested', async () => {
      await cache001Service.getOrSet(
        'b2c:v1:bn:product:p1:gen_1',
        'C60',
        async () => ({ id: 1 }),
      );
      await cache001Service.getOrSet(
        'b2c:v1:bn:content:c1:gen_1',
        'C300',
        async () => ({ id: 2 }),
      );

      const diagProduct = cache002Service.getDiagnostics('product');
      expect(diagProduct.namespaces['product']).toBeDefined();
      expect(diagProduct.namespaces['content']).toBeUndefined();

      const diagAll = cache002Service.getDiagnostics();
      expect(diagAll.namespaces['product']).toBeDefined();
      expect(diagAll.namespaces['content']).toBeDefined();
    });
  });
});
