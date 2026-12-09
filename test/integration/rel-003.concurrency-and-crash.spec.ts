import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { ReservationService } from '../../src/modules/inventory/reservation.service.js';
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import { LastOwnerService } from '../../src/modules/identity/last-owner.service.js';
import { IdempotencyService } from '../../src/modules/platform/command/idempotency.service.js';
import { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { CouponRecord } from '../../src/modules/pricing/pricing.types.js';

describe('REL-003: Concurrency, Crash, and Financial Reconciliation Campaigns (Integration)', () => {
  let moduleRef: TestingModule;
  let reservationService: ReservationService;
  let pricingService: PricingService;
  let lastOwnerService: LastOwnerService;
  let idempotencyService: IdempotencyService;
  let uowService: UnitOfWorkService;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    await moduleRef.init();

    reservationService = moduleRef.get(ReservationService);
    pricingService = moduleRef.get(PricingService);
    lastOwnerService = moduleRef.get(LastOwnerService);
    idempotencyService = moduleRef.get(IdempotencyService);
    uowService = moduleRef.get(UnitOfWorkService);
  });

  afterAll(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
  });

  describe('1. Last-Unit Stock Reservation Race Condition', () => {
    it('serializes concurrent requests for the final available stock item: exactly 1 succeeds, 1 rejected with STOCK_UNAVAILABLE', async () => {
      reservationService.resetMemoryStore();

      const variantId = randomUUID();
      // Seed variant with exactly 1 sellable unit on hand, 0 reserved -> available = 1
      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 1,
        reservedQuantity: 0,
      });

      const order1Id = randomUUID();
      const order2Id = randomUUID();

      // Two concurrent checkout attempts competing for the same last 1 unit
      const attempt1 = reservationService.reserveOrderItems(order1Id, [
        { orderItemId: randomUUID(), variantId, quantity: 1 },
      ]);
      const attempt2 = reservationService.reserveOrderItems(order2Id, [
        { orderItemId: randomUUID(), variantId, quantity: 1 },
      ]);

      const [res1, res2] = await Promise.allSettled([attempt1, attempt2]);

      const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
      const rejected = [res1, res2].filter((r) => r.status === 'rejected');

      // Invariant: Exactly one reservation succeeds
      expect(fulfilled).toHaveLength(1);
      // Invariant: Exactly one reservation fails with STOCK_UNAVAILABLE
      expect(rejected).toHaveLength(1);

      const rejectedReason = (rejected[0] as PromiseRejectedResult).reason;
      expect(rejectedReason).toBeInstanceOf(DomainException);
      expect(rejectedReason.code).toBe('STOCK_UNAVAILABLE');

      // Invariant: Stock balance must never become negative
      const finalBalance = reservationService.getMemoryBalance(variantId);
      expect(finalBalance).toBeDefined();
      expect(finalBalance!.sellable_on_hand).toBe(1);
      expect(finalBalance!.reserved_quantity).toBe(1);
      // Available stock is now exactly 0
      expect(
        finalBalance!.sellable_on_hand - finalBalance!.reserved_quantity,
      ).toBe(0);
    });
  });

  describe('2. Single-Use Coupon Exhaustion Race Condition', () => {
    it('serializes concurrent coupon claims for a coupon with max_redemptions = 1: exactly 1 succeeds, 1 rejected', async () => {
      pricingService.resetMemoryStore();

      const couponId = randomUUID();
      const promotionId = randomUUID();
      const now = new Date();

      const coupon: CouponRecord = {
        id: couponId,
        promotion_id: promotionId,
        campaign_id: null,
        code: 'ONCEONLY',
        code_normalized: 'ONCEONLY',
        status: 'active',
        max_redemptions: 1,
        per_customer_limit: 1,
        customer_scope: 'all',
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      };

      pricingService.seedMemoryCoupon(coupon);

      const customer1Id = randomUUID();
      const customer2Id = randomUUID();
      const checkout1Id = randomUUID();
      const checkout2Id = randomUUID();

      // Two concurrent shoppers race to claim the single-use coupon
      const claimAttempt1 = pricingService.claimCoupon(
        couponId,
        customer1Id,
        checkout1Id,
      );
      const claimAttempt2 = pricingService.claimCoupon(
        couponId,
        customer2Id,
        checkout2Id,
      );

      const [c1, c2] = await Promise.allSettled([claimAttempt1, claimAttempt2]);

      const fulfilled = [c1, c2].filter((r) => r.status === 'fulfilled');
      const rejected = [c1, c2].filter((r) => r.status === 'rejected');

      // Invariant: Exactly one claim succeeds
      expect(fulfilled).toHaveLength(1);
      // Invariant: Second claim is rejected with COUPON_LIMIT_REACHED
      expect(rejected).toHaveLength(1);

      const rejectedReason = (rejected[0] as PromiseRejectedResult).reason;
      expect(rejectedReason).toBeInstanceOf(DomainException);
      expect(rejectedReason.code).toBe('COUPON_LIMIT_REACHED');
      expect(rejectedReason.message).toMatch(/usage limit.*reached/i);
    });
  });

  describe('3. Staff Governance & Sole Owner Protection Race', () => {
    it('prevents deactivating or disabling the sole active Super Admin', async () => {
      const soleSuperAdminId = randomUUID();

      // Mock database client returning exactly 1 active Super Admin
      const mockClient = {
        query: async (sql: string) => {
          if (
            sql.includes('staff_profiles') &&
            sql.includes('FOR UPDATE OF sp')
          ) {
            return {
              rows: [{ id: soleSuperAdminId, status: 'active' }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      } as any;

      // Attempting to deactivate the sole super admin must be strictly rejected
      await expect(
        lastOwnerService.assertCanDeactivateStaff(soleSuperAdminId, mockClient),
      ).rejects.toThrow(DomainException);

      try {
        await lastOwnerService.assertCanDeactivateStaff(
          soleSuperAdminId,
          mockClient,
        );
      } catch (err: any) {
        expect(err.code).toBe('RESOURCE_IN_USE');
        expect(err.message).toMatch(
          /cannot disable or delete the last active super admin/i,
        );
      }
    });
  });

  describe('4. Idempotency Replay & Conflict Invariants', () => {
    it('replays identical command without re-executing business side effects', async () => {
      let executionCount = 0;
      const idempotencyKey = randomUUID();
      const payload = { action: 'book_shipment', trackingCode: 'TRK-9901' };

      // Mock database service to emulate outbox store
      const outboxStore = new Map<string, any>();

      const mockDb = {
        isConfigured: () => true,
        query: async (sql: string, params: any[]) => {
          if (sql.includes('SELECT') && sql.includes('outbox_events')) {
            const row = outboxStore.get(params[0]);
            return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as DatabaseService;

      const mockUow = {
        execute: async (work: any) => {
          const ctx = {
            recordOutbox: (event: any) => {
              outboxStore.set(event.eventKey, {
                id: randomUUID(),
                event_key: event.eventKey,
                payload: event.payload,
                status: 'completed',
              });
            },
          };
          return work(ctx);
        },
      } as unknown as UnitOfWorkService;

      const service = new IdempotencyService(mockDb, mockUow);

      // 1. Initial execution
      const res1 = await service.executeCommand(
        {
          idempotencyKey,
          operation: 'shipments.book',
          payload,
          actor: { actorType: 'staff', actorId: 'stf_1' },
        },
        async () => {
          executionCount++;
          return { shipmentId: 'shp_001', status: 'booked' };
        },
      );

      expect(res1.isReplay).toBe(false);
      expect(res1.result).toEqual({ shipmentId: 'shp_001', status: 'booked' });
      expect(executionCount).toBe(1);

      // 2. Replay with identical key, payload, and actor
      const res2 = await service.executeCommand(
        {
          idempotencyKey,
          operation: 'shipments.book',
          payload,
          actor: { actorType: 'staff', actorId: 'stf_1' },
        },
        async () => {
          executionCount++;
          return { shipmentId: 'shp_002', status: 'booked' }; // Should NOT run
        },
      );

      expect(res2.isReplay).toBe(true);
      expect(res2.result).toEqual({ shipmentId: 'shp_001', status: 'booked' });
      expect(executionCount).toBe(1); // Handler was not re-executed

      // 3. Conflict: Same idempotencyKey with modified payload
      const conflictingPayload = {
        action: 'book_shipment',
        trackingCode: 'TRK-9902_DIFFERENT',
      };

      await expect(
        service.executeCommand(
          {
            idempotencyKey,
            operation: 'shipments.book',
            payload: conflictingPayload,
            actor: { actorType: 'staff', actorId: 'stf_1' },
          },
          async () => {
            return { shipmentId: 'shp_003' };
          },
        ),
      ).rejects.toThrow(DomainException);

      try {
        await service.executeCommand(
          {
            idempotencyKey,
            operation: 'shipments.book',
            payload: conflictingPayload,
            actor: { actorType: 'staff', actorId: 'stf_1' },
          },
          async () => ({}),
        );
      } catch (err: any) {
        expect(err.code).toBe('IDEMPOTENCY_CONFLICT');
      }
    });
  });

  describe('5. Transaction Rollback & Failure Containment', () => {
    it('aborts transaction and triggers ROLLBACK when domain handler throws an exception', async () => {
      let beginCalled = false;
      let commitCalled = false;
      let rollbackCalled = false;
      let clientReleased = false;

      const mockClient = {
        query: async (sql: string) => {
          if (sql.startsWith('BEGIN')) beginCalled = true;
          if (sql.startsWith('COMMIT')) commitCalled = true;
          if (sql.startsWith('ROLLBACK')) rollbackCalled = true;
          return { rows: [], rowCount: 0 };
        },
        release: () => {
          clientReleased = true;
        },
      };

      const mockDb = {
        getClient: async () => mockClient,
      } as unknown as DatabaseService;

      const uow = new UnitOfWorkService(mockDb);

      await expect(
        uow.execute(async () => {
          throw new Error(
            'Simulated process crash / failure during checkout write',
          );
        }),
      ).rejects.toThrow(
        'Simulated process crash / failure during checkout write',
      );

      expect(beginCalled).toBe(true);
      expect(commitCalled).toBe(false);
      expect(rollbackCalled).toBe(true);
      expect(clientReleased).toBe(true);
    });
  });
});
