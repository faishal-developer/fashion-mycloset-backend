import { describe, it, expect, vi, beforeEach } from 'vitest';
import type pg from 'pg';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import type { IdempotencyService } from '../../src/modules/platform/command/idempotency.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('FND-007: ETagService (Unit Suite)', () => {
  let mockClient: {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
  let mockUowService: {
    execute: ReturnType<typeof vi.fn>;
  };
  let mockIdempotencyService: {
    executeCommand: ReturnType<typeof vi.fn>;
  };
  let etagService: ETagService;

  beforeEach(() => {
    mockClient = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }),
      release: vi.fn(),
    };
    mockUowService = {
      execute: vi.fn().mockImplementation(async (work) => {
        return work({
          client: mockClient as unknown as pg.PoolClient,
          correlationId: 'test-corr-id',
          recordAudit: vi.fn(),
          recordOutbox: vi.fn(),
        });
      }),
    };
    mockIdempotencyService = {
      executeCommand: vi.fn(),
    };

    etagService = new ETagService(
      mockUowService as unknown as UnitOfWorkService,
      mockIdempotencyService as unknown as IdempotencyService,
    );
  });

  describe('ETag Computation & Formatting', () => {
    it('computes a strong quoted SHA-256 ETag from aggregate revision', () => {
      const etag1 = etagService.computeRevisionETag('product', 'prod-101', 1);
      const etag2 = etagService.computeRevisionETag('product', 'prod-101', 1);
      const etagNext = etagService.computeRevisionETag(
        'product',
        'prod-101',
        2,
      );

      expect(etag1).toMatch(/^"[a-f0-9]{64}"$/);
      expect(etag1).toBe(etag2);
      expect(etag1).not.toBe(etagNext);
    });

    it('computes a deterministic strong ETag for revisionless tables from canonical state', () => {
      const stateA = { status: 'pending', amountMinor: 50000n, notes: null };
      const stateB = { notes: null, amountMinor: 50000n, status: 'pending' };
      const stateModified = {
        status: 'completed',
        amountMinor: 50000n,
        notes: null,
      };

      const etagA = etagService.computeStateETag(
        'order_credit',
        'cred-1',
        stateA,
      );
      const etagB = etagService.computeStateETag(
        'order_credit',
        'cred-1',
        stateB,
      );
      const etagMod = etagService.computeStateETag(
        'order_credit',
        'cred-1',
        stateModified,
      );

      // Deterministic despite differing key insertion order
      expect(etagA).toBe(etagB);
      expect(etagA).not.toBe(etagMod);
      expect(etagA).toMatch(/^"[a-f0-9]{64}"$/);
    });

    it('computeAggregateETag selects revision over state when revision is present', () => {
      const sourceWithBoth = {
        revision: 5,
        state: { irrelevant: 'field' },
      };
      const etag = etagService.computeAggregateETag(
        'cart',
        'cart-1',
        sourceWithBoth,
      );
      const expectedRevisionETag = etagService.computeRevisionETag(
        'cart',
        'cart-1',
        5,
      );

      expect(etag).toBe(expectedRevisionETag);
    });
  });

  describe('normalizeETag', () => {
    it('normalizes bare, quoted, and weak ETags correctly', () => {
      const bare =
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
      const quoted = `"${bare}"`;
      const weak = `W/"${bare}"`;
      const weakBare = `W/${bare}`;

      expect(etagService.normalizeETag(bare)).toBe(bare);
      expect(etagService.normalizeETag(quoted)).toBe(bare);
      expect(etagService.normalizeETag(weak)).toBe(bare);
      expect(etagService.normalizeETag(weakBare)).toBe(bare);
      expect(etagService.normalizeETag(undefined)).toBeNull();
      expect(etagService.normalizeETag('')).toBeNull();
    });
  });

  describe('validateIfMatch', () => {
    const currentETag =
      '"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"';

    it('throws 428 PRECONDITION_REQUIRED when If-Match header is missing or empty', () => {
      expect(() => etagService.validateIfMatch(undefined, currentETag)).toThrow(
        DomainException,
      );
      try {
        etagService.validateIfMatch(undefined, currentETag);
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED);
        expect(err.getStatus()).toBe(428);
      }

      expect(() => etagService.validateIfMatch('', currentETag)).toThrow(
        DomainException,
      );
      expect(() => etagService.validateIfMatch('   ', currentETag)).toThrow(
        DomainException,
      );
    });

    it('passes when If-Match header is wildcard *', () => {
      expect(() => etagService.validateIfMatch('*', currentETag)).not.toThrow();
    });

    it('passes when If-Match header matches current ETag with or without quotes or weak indicator', () => {
      expect(() =>
        etagService.validateIfMatch(currentETag, currentETag),
      ).not.toThrow();
      expect(() =>
        etagService.validateIfMatch(
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          currentETag,
        ),
      ).not.toThrow();
      expect(() =>
        etagService.validateIfMatch(
          'W/"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"',
          currentETag,
        ),
      ).not.toThrow();
    });

    it('throws 412 EDIT_CONFLICT when If-Match header is stale or does not match', () => {
      const staleETag =
        '"1111111111111111111111111111111111111111111111111111111111111111"';

      expect(() => etagService.validateIfMatch(staleETag, currentETag)).toThrow(
        DomainException,
      );
      try {
        etagService.validateIfMatch(staleETag, currentETag);
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.EDIT_CONFLICT);
        expect(err.getStatus()).toBe(412);
        expect(err.message).toContain(
          'The resource has been modified since it was loaded',
        );
      }
    });
  });

  describe('executeConditionalMutation', () => {
    it('executes mutation under row lock when If-Match matches and returns updated ETag', async () => {
      const currentRevision = 1;
      const currentETag = etagService.computeRevisionETag(
        'product',
        'p-1',
        currentRevision,
      );

      const lockAggregate = vi
        .fn()
        .mockResolvedValue({ revision: currentRevision });
      const mutate = vi
        .fn()
        .mockResolvedValue({ id: 'p-1', title: 'New Title' });
      const resolveUpdatedSource = vi.fn().mockReturnValue({ revision: 2 });

      const res = await etagService.executeConditionalMutation({
        aggregateType: 'product',
        aggregateId: 'p-1',
        ifMatchHeader: currentETag,
        lockAggregate,
        mutate,
        resolveUpdatedSource,
      });

      expect(res.isReplay).toBe(false);
      expect(res.result).toEqual({ id: 'p-1', title: 'New Title' });
      expect(res.etag).toBe(
        etagService.computeRevisionETag('product', 'p-1', 2),
      );

      expect(lockAggregate).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledTimes(1);
    });

    it('rejects with 412 EDIT_CONFLICT before executing mutation if locked aggregate has changed', async () => {
      const lockedRevision = 3; // database has revision 3
      const staleClientHeader = etagService.computeRevisionETag(
        'product',
        'p-1',
        2,
      ); // client sent revision 2

      const lockAggregate = vi
        .fn()
        .mockResolvedValue({ revision: lockedRevision });
      const mutate = vi.fn();
      const resolveUpdatedSource = vi.fn();

      await expect(
        etagService.executeConditionalMutation({
          aggregateType: 'product',
          aggregateId: 'p-1',
          ifMatchHeader: staleClientHeader,
          lockAggregate,
          mutate,
          resolveUpdatedSource,
        }),
      ).rejects.toThrow(DomainException);

      expect(mutate).not.toHaveBeenCalled();
    });

    it('for K+M commands, resolves identical replay first without evaluating stale If-Match ETag (API § 2.5)', async () => {
      const staleIfMatch =
        '"stale00000000000000000000000000000000000000000000000000000000000"';

      mockIdempotencyService.executeCommand.mockResolvedValueOnce({
        result: { orderId: 'ord-replay-1', saved: true },
        isReplay: true,
        eventKey: 'k-key-1',
      });

      const lockAggregate = vi.fn();
      const mutate = vi.fn();
      const resolveUpdatedSource = vi.fn();

      const res = await etagService.executeConditionalMutation({
        aggregateType: 'order',
        aggregateId: 'ord-1',
        ifMatchHeader: staleIfMatch, // Client provided an old ETag
        idempotencyKey: 'k-key-1',
        commandOptions: {
          idempotencyKey: 'k-key-1',
          operation: 'order.place',
          resourceId: 'ord-1',
          payload: { total: 100 },
          actor: { actorType: 'customer', actorId: 'cust-1' },
        },
        lockAggregate,
        mutate,
        resolveUpdatedSource,
      });

      expect(res.isReplay).toBe(true);
      expect(res.result).toEqual({ orderId: 'ord-replay-1', saved: true });
      // Neither row locking nor mutate was triggered because replay took precedence
      expect(lockAggregate).not.toHaveBeenCalled();
      expect(mutate).not.toHaveBeenCalled();
    });
  });
});
