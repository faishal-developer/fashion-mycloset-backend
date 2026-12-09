import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { ReservationService } from '../../src/modules/inventory/reservation.service.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';
import { RESERVATION_CONSTANTS } from '../../src/modules/inventory/reservation.constants.js';

describe('INV-002: Stock Reservation Expiry, Reacquisition and Split Consumption Service', () => {
  let app: NestFastifyApplication;
  let reservationService: ReservationService;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    reservationService = app.get(ReservationService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    reservationService.resetMemoryStore();
  });

  describe('1. Order Placement Stock Reservations (reserveOrderItems)', () => {
    it('successfully reserves single item with 24h default TTL and increments reserved_quantity', async () => {
      const variantId = randomUUID();
      const orderId = randomUUID();
      const orderItemId = randomUUID();

      // Seed variant balance: 50 sellable, 0 reserved
      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 50,
        reservedQuantity: 0,
        weightedAverageCost: '150.000000',
      });

      const before = Date.now();
      const reservations = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 5 },
      ]);
      const after = Date.now();

      expect(reservations).toHaveLength(1);
      const res = reservations[0];
      expect(res.order_item_id).toBe(orderItemId);
      expect(res.variant_id).toBe(variantId);
      expect(res.quantity).toBe(5);
      expect(res.status).toBe('active');
      expect(res.expires_at).not.toBeNull();

      // Verify expiration is ~24 hours from now
      const expiryMs = res.expires_at!.getTime();
      const expectedExpiryMin =
        before + RESERVATION_CONSTANTS.PENDING_RESERVATION_TTL_MS;
      const expectedExpiryMax =
        after + RESERVATION_CONSTANTS.PENDING_RESERVATION_TTL_MS;
      expect(expiryMs).toBeGreaterThanOrEqual(expectedExpiryMin);
      expect(expiryMs).toBeLessThanOrEqual(expectedExpiryMax);

      // Verify balance mutation: reserved_quantity increased by 5, sellable_on_hand untouched
      const bal = reservationService.getMemoryBalance(variantId);
      expect(bal).toBeDefined();
      expect(bal!.sellable_on_hand).toBe(50);
      expect(bal!.reserved_quantity).toBe(5);

      // Verify 'reserve' stock movement recorded
      const movements = reservationService.getMemoryMovements(variantId);
      expect(movements).toHaveLength(1);
      expect(movements[0].kind).toBe('reserve');
      expect(movements[0].reserved_delta).toBe(5);
      expect(movements[0].sellable_delta).toBe(0);
      expect(movements[0].unit_cost).toBe('150.000000');
    });

    it('successfully reserves multi-SKU items in sorted UUID order', async () => {
      const orderId = randomUUID();
      const vidA = '22222222-2222-4000-8000-000000000002';
      const vidB = '11111111-1111-4000-8000-000000000001';
      const itemA = randomUUID();
      const itemB = randomUUID();

      reservationService.seedMemoryBalance({
        variantId: vidA,
        sellableOnHand: 20,
        reservedQuantity: 2,
      });
      reservationService.seedMemoryBalance({
        variantId: vidB,
        sellableOnHand: 15,
        reservedQuantity: 0,
      });

      // Pass in reverse order to ensure sorted lock hierarchy
      const reservations = await reservationService.reserveOrderItems(orderId, [
        { orderItemId: itemA, variantId: vidA, quantity: 3 },
        { orderItemId: itemB, variantId: vidB, quantity: 4 },
      ]);

      expect(reservations).toHaveLength(2);
      expect(reservationService.getMemoryBalance(vidA)!.reserved_quantity).toBe(
        5,
      );
      expect(reservationService.getMemoryBalance(vidB)!.reserved_quantity).toBe(
        4,
      );
    });

    it('rejects reservation with 409 STOCK_UNAVAILABLE when requested quantity exceeds available stock', async () => {
      const variantId = randomUUID();
      const orderId = randomUUID();
      const orderItemId = randomUUID();

      // Seed 10 sellable, 8 already reserved => only 2 available
      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 10,
        reservedQuantity: 8,
      });

      // Attempt to reserve 3 (exceeds available 2)
      await expect(
        reservationService.reserveOrderItems(orderId, [
          { orderItemId, variantId, quantity: 3 },
        ]),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE,
      });

      // Assert balance is unchanged
      const bal = reservationService.getMemoryBalance(variantId);
      expect(bal!.reserved_quantity).toBe(8);
      expect(reservationService.getMemoryMovements(variantId)).toHaveLength(0);
    });

    it('rejects entire multi-SKU reservation if any single variant is out of stock', async () => {
      const orderId = randomUUID();
      const vidAvailable = randomUUID();
      const vidOutOfStock = randomUUID();

      reservationService.seedMemoryBalance({
        variantId: vidAvailable,
        sellableOnHand: 20,
        reservedQuantity: 0,
      });
      reservationService.seedMemoryBalance({
        variantId: vidOutOfStock,
        sellableOnHand: 5,
        reservedQuantity: 5, // 0 available
      });

      await expect(
        reservationService.reserveOrderItems(orderId, [
          { orderItemId: randomUUID(), variantId: vidAvailable, quantity: 2 },
          { orderItemId: randomUUID(), variantId: vidOutOfStock, quantity: 1 },
        ]),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE,
      });

      // Ensure neither variant was reserved
      expect(
        reservationService.getMemoryBalance(vidAvailable)!.reserved_quantity,
      ).toBe(0);
      expect(
        reservationService.getMemoryBalance(vidOutOfStock)!.reserved_quantity,
      ).toBe(5);
    });

    it('rejects reservation when variant balance does not exist (404 NOT_FOUND)', async () => {
      const nonExistentId = randomUUID();
      await expect(
        reservationService.reserveOrderItems(randomUUID(), [
          { orderItemId: randomUUID(), variantId: nonExistentId, quantity: 1 },
        ]),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.NOT_FOUND,
      });
    });

    it('returns empty array when items list is empty', async () => {
      const result = await reservationService.reserveOrderItems(
        randomUUID(),
        [],
      );
      expect(result).toEqual([]);
    });
  });

  describe('2. Order Confirmation & Hold Reacquisition (confirmOrderReservations)', () => {
    it('clears expires_at on active holds so confirmed holds never silently expire', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 20,
        reservedQuantity: 0,
      });

      // Place initial hold with 24h expiry
      const [res] = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 2 },
      ]);
      expect(res.expires_at).not.toBeNull();

      // Confirm order holds
      const confirmed =
        await reservationService.confirmOrderReservations(orderId);
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0].id).toBe(res.id);
      expect(confirmed[0].status).toBe('active');
      expect(confirmed[0].expires_at).toBeNull(); // Cleared on confirmation!

      // Verify in memory store
      const stored = reservationService.getMemoryReservation(res.id);
      expect(stored!.expires_at).toBeNull();
    });

    it('reacquires hold when reservation was expired but stock is still available', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();

      // Balance: 10 sellable, 0 reserved (hold had expired and was released)
      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 10,
        reservedQuantity: 0,
      });

      // Place hold with past expiry date
      const pastExpiry = new Date(Date.now() - 3600 * 1000);
      const [res] = await reservationService.reserveOrderItems(
        orderId,
        [{ orderItemId, variantId, quantity: 3 }],
        pastExpiry,
      );

      // Run lazy/watchdog sweep to expire the hold
      const expiredCount =
        await reservationService.expireOverdueReservations(10);
      expect(expiredCount).toBe(1);

      // Verify hold is expired and balance released
      const expiredRes = reservationService.getMemoryReservation(res.id);
      expect(expiredRes!.status).toBe('expired');
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(0);

      // Confirm order: should reacquire the 3 units from available pool
      const confirmed =
        await reservationService.confirmOrderReservations(orderId);
      expect(confirmed).toHaveLength(1);
      const reacquired = confirmed[0];
      expect(reacquired.status).toBe('active');
      expect(reacquired.expires_at).toBeNull();
      expect(reacquired.quantity).toBe(3);

      // Verify reserved_quantity is restored to 3
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(3);
    });

    it('fails with 409 STOCK_UNAVAILABLE when reacquiring an expired hold and stock is no longer available', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 5,
        reservedQuantity: 0,
      });

      // Expired hold of 5
      const pastExpiry = new Date(Date.now() - 3600 * 1000);
      const [res] = await reservationService.reserveOrderItems(
        orderId,
        [{ orderItemId, variantId, quantity: 5 }],
        pastExpiry,
      );
      await reservationService.expireOverdueReservations(10);

      // Another order now consumed or reserved all 5 units
      const bal = reservationService.getMemoryBalance(variantId)!;
      bal.reserved_quantity = 5; // 0 available!

      // Confirming the first order should now fail with 409 STOCK_UNAVAILABLE
      await expect(
        reservationService.confirmOrderReservations(orderId),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE,
      });
    });
  });

  describe('3. Shipment Dispatch & Split Consumption (consumeReservation)', () => {
    it('fully consumes reservation on single full shipment dispatch', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();
      const shipmentItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 10,
        reservedQuantity: 0,
        weightedAverageCost: '120.000000',
      });

      const [res] = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 4 },
      ]);

      expect(
        reservationService.getMemoryBalance(variantId)!.sellable_on_hand,
      ).toBe(10);
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(4);

      // Dispatch 4 units (full consumption)
      const consumed = await reservationService.consumeReservation({
        reservationId: res.id,
        shipmentItemId,
        quantityToConsume: 4,
        frozenUnitCost: '120.000000',
        operationKey: `disp:${shipmentItemId}`,
      });

      expect(consumed.status).toBe('consumed');
      expect(consumed.quantity).toBe(4);
      expect(consumed.consumed_at).not.toBeNull();

      // Deducted from both sellable_on_hand and reserved_quantity
      const bal = reservationService.getMemoryBalance(variantId)!;
      expect(bal.sellable_on_hand).toBe(6); // 10 - 4
      expect(bal.reserved_quantity).toBe(0); // 4 - 4

      // Outbound 'ship' movement recorded
      const movements = reservationService.getMemoryMovements(variantId);
      const shipMov = movements.find((m) => m.kind === 'ship');
      expect(shipMov).toBeDefined();
      expect(shipMov!.sellable_delta).toBe(-4);
      expect(shipMov!.reserved_delta).toBe(-4);
      expect(shipMov!.unit_cost).toBe('120.000000');
    });

    it('correctly splits reservation on partial shipment dispatch and retains active remainder', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();
      const shipmentItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 20,
        reservedQuantity: 0,
        weightedAverageCost: '85.500000',
      });

      // Reserved 10 units
      const [res] = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 10 },
      ]);

      // Dispatch 3 units (partial shipment)
      const consumed = await reservationService.consumeReservation({
        reservationId: res.id,
        shipmentItemId,
        quantityToConsume: 3,
        frozenUnitCost: '85.500000',
        operationKey: `disp:split:${shipmentItemId}`,
      });

      // Consumed record represents the 3 units dispatched
      expect(consumed.status).toBe('consumed');
      expect(consumed.quantity).toBe(3);

      // Remainder record must exist for the remaining 7 units in 'active' status
      const allOrderRes =
        await reservationService.getReservationsForOrder(orderId);
      expect(allOrderRes).toHaveLength(2);

      const activeRemainder = allOrderRes.find((r) => r.status === 'active');
      expect(activeRemainder).toBeDefined();
      expect(activeRemainder!.quantity).toBe(7);
      expect(activeRemainder!.order_item_id).toBe(orderItemId);
      expect(activeRemainder!.variant_id).toBe(variantId);

      // Balances deducted by 3
      const bal = reservationService.getMemoryBalance(variantId)!;
      expect(bal.sellable_on_hand).toBe(17); // 20 - 3
      expect(bal.reserved_quantity).toBe(7); // 10 - 3
    });

    it('rejects consumption when quantityToConsume exceeds reserved quantity (422 VALIDATION_FAILED)', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 10,
        reservedQuantity: 0,
      });

      const [res] = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 2 },
      ]);

      await expect(
        reservationService.consumeReservation({
          reservationId: res.id,
          shipmentItemId: randomUUID(),
          quantityToConsume: 5, // Exceeds 2
          frozenUnitCost: '100.000000',
          operationKey: 'disp:over',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.VALIDATION_FAILED,
      });
    });

    it('rejects consumption with non-positive quantity (422 VALIDATION_FAILED)', async () => {
      await expect(
        reservationService.consumeReservation({
          reservationId: randomUUID(),
          shipmentItemId: randomUUID(),
          quantityToConsume: 0,
          frozenUnitCost: '100.000000',
          operationKey: 'disp:zero',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.VALIDATION_FAILED,
      });
    });

    it('rejects consumption when reservation is not found (404 NOT_FOUND)', async () => {
      await expect(
        reservationService.consumeReservation({
          reservationId: randomUUID(),
          shipmentItemId: randomUUID(),
          quantityToConsume: 1,
          frozenUnitCost: '100.000000',
          operationKey: 'disp:missing',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.NOT_FOUND,
      });
    });

    it('rejects consumption on non-active reservation (INVALID_TRANSITION)', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 10,
        reservedQuantity: 0,
      });

      const [res] = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 2 },
      ]);

      // Consume once
      await reservationService.consumeReservation({
        reservationId: res.id,
        shipmentItemId: randomUUID(),
        quantityToConsume: 2,
        frozenUnitCost: '100.000000',
        operationKey: 'disp:first',
      });

      // Attempt to consume again
      await expect(
        reservationService.consumeReservation({
          reservationId: res.id,
          shipmentItemId: randomUUID(),
          quantityToConsume: 1,
          frozenUnitCost: '100.000000',
          operationKey: 'disp:second',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.INVALID_TRANSITION,
      });
    });
  });

  describe('4. Order Cancellation Prior to Shipment (cancelOrderReservations)', () => {
    it('releases all active holds, decrements reserved_quantity, and records release movement', async () => {
      const orderId = randomUUID();
      const variantId = randomUUID();
      const orderItemId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 15,
        reservedQuantity: 0,
      });

      const [res] = await reservationService.reserveOrderItems(orderId, [
        { orderItemId, variantId, quantity: 4 },
      ]);
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(4);

      // Cancel order
      await reservationService.cancelOrderReservations(
        orderId,
        'Customer changed mind before confirmation',
      );

      // Verify hold status updated to 'released'
      const cancelled = reservationService.getMemoryReservation(res.id);
      expect(cancelled!.status).toBe('released');
      expect(cancelled!.released_at).not.toBeNull();

      // Verify reserved_quantity restored
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(0);

      // Verify 'release' stock movement
      const movements = reservationService.getMemoryMovements(variantId);
      const relMov = movements.find((m) => m.kind === 'release');
      expect(relMov).toBeDefined();
      expect(relMov!.reserved_delta).toBe(-4);
      expect(relMov!.reason).toBe('Customer changed mind before confirmation');
    });

    it('is a safe no-op when order has no active holds', async () => {
      const nonExistentOrderId = randomUUID();
      await expect(
        reservationService.cancelOrderReservations(
          nonExistentOrderId,
          'No-op cancel',
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('5. Expiry Sweeps: Lazy & Watchdog (expireReservationsForVariants & expireOverdueReservations)', () => {
    it('lazy expiry releases overdue holds for given variants and leaves unexpired holds active', async () => {
      const orderA = randomUUID();
      const orderB = randomUUID();
      const variantId = randomUUID();

      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 20,
        reservedQuantity: 0,
      });

      // Hold A: expired 2 hours ago
      const pastExpiry = new Date(Date.now() - 7200 * 1000);
      const [resA] = await reservationService.reserveOrderItems(
        orderA,
        [{ orderItemId: randomUUID(), variantId, quantity: 3 }],
        pastExpiry,
      );

      // Hold B: unexpired (+24h)
      const [resB] = await reservationService.reserveOrderItems(orderB, [
        { orderItemId: randomUUID(), variantId, quantity: 5 },
      ]);

      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(8);

      // Trigger lazy expiry for this variant
      const count = await reservationService.expireReservationsForVariants([
        variantId,
      ]);
      expect(count).toBe(1);

      // Hold A is expired
      expect(reservationService.getMemoryReservation(resA.id)!.status).toBe(
        'expired',
      );
      // Hold B is still active
      expect(reservationService.getMemoryReservation(resB.id)!.status).toBe(
        'active',
      );

      // Reserved quantity decremented by 3 => 5 remaining
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(5);

      // Movement recorded for release
      const movements = reservationService.getMemoryMovements(variantId);
      const rel = movements.find((m) => m.kind === 'release');
      expect(rel).toBeDefined();
      expect(rel!.reserved_delta).toBe(-3);
    });

    it('watchdog sweep respects batch limit and leaves confirmed holds untouched', async () => {
      const variantId = randomUUID();
      reservationService.seedMemoryBalance({
        variantId,
        sellableOnHand: 50,
        reservedQuantity: 0,
      });

      const pastExpiry = new Date(Date.now() - 3600 * 1000);

      // Create 5 overdue holds
      for (let i = 0; i < 5; i++) {
        await reservationService.reserveOrderItems(
          randomUUID(),
          [{ orderItemId: randomUUID(), variantId, quantity: 1 }],
          pastExpiry,
        );
      }

      // Create 1 confirmed hold (expires_at = null)
      const confirmedOrder = randomUUID();
      const [confRes] = await reservationService.reserveOrderItems(
        confirmedOrder,
        [{ orderItemId: randomUUID(), variantId, quantity: 2 }],
        pastExpiry,
      );
      await reservationService.confirmOrderReservations(confirmedOrder);
      expect(
        reservationService.getMemoryReservation(confRes.id)!.expires_at,
      ).toBeNull();

      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(7); // 5 + 2

      // Watchdog batch limit = 3
      const swept = await reservationService.expireOverdueReservations(3);
      expect(swept).toBe(3);

      // Reserved balance should now be 7 - 3 = 4
      expect(
        reservationService.getMemoryBalance(variantId)!.reserved_quantity,
      ).toBe(4);

      // Confirmed hold must still be active
      expect(reservationService.getMemoryReservation(confRes.id)!.status).toBe(
        'active',
      );
    });
  });

  describe('6. Order Reservations Query (getReservationsForOrder)', () => {
    it('returns all reservations associated with an order', async () => {
      const orderId = randomUUID();
      const vid1 = randomUUID();
      const vid2 = randomUUID();

      reservationService.seedMemoryBalance({
        variantId: vid1,
        sellableOnHand: 10,
        reservedQuantity: 0,
      });
      reservationService.seedMemoryBalance({
        variantId: vid2,
        sellableOnHand: 10,
        reservedQuantity: 0,
      });

      const resList = await reservationService.reserveOrderItems(orderId, [
        { orderItemId: randomUUID(), variantId: vid1, quantity: 2 },
        { orderItemId: randomUUID(), variantId: vid2, quantity: 1 },
      ]);

      const queried = await reservationService.getReservationsForOrder(orderId);
      expect(queried).toHaveLength(2);
      expect(queried.map((q) => q.id)).toEqual(resList.map((r) => r.id));
    });
  });
});
