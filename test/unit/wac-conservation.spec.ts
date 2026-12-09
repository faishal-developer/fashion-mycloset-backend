import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ShipmentEventService } from '../../src/modules/fulfillment/shipment-event.service.js';
import { ShipmentBookingService } from '../../src/modules/fulfillment/shipment-booking.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
} from '../../src/modules/checkout/checkout.types.js';

describe('WAC Conservation & Terminal Remainder Allocation (Unit Tests)', () => {
  let eventService: ShipmentEventService;
  let bookingService: ShipmentBookingService;
  let etagService: ETagService;

  const staffAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000002',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: false,
    permissions: new Set(['delivery.manage', 'delivery.create', 'orders.manage']),
    hasPermission: () => true,
    hasAllPermissions: () => true,
  };

  const createOrderHelper = (
    orderId: string,
    orderItemId: string,
    productId: string,
    variantId: string,
    quantity: number,
  ) => {
    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: null,
      public_number: `ORD-${orderId.substring(0, 8)}`,
      placed_as_guest: true,
      fulfillment_status: 'unfulfilled',
      payment_status: 'paid',
      currency: 'BDT',
      subtotal_minor: 5000 * quantity,
      discount_minor: 0,
      delivery_minor: 6000,
      tax_minor: 0,
      payable_minor: 5000 * quantity + 6000,
      cost_basis_snapshot: [],
      placed_at: new Date().toISOString(),
      revision: 1n,
      updated_at: new Date().toISOString(),
    };

    const itemRecord: OrderItemRecord = {
      id: orderItemId,
      order_id: orderId,
      product_id: productId,
      variant_id: variantId,
      category_id: randomUUID(),
      line_number: 1,
      name_snapshot: 'Test Product Line',
      sku_snapshot: `SKU-${variantId.substring(0, 8)}`,
      options_snapshot: {},
      quantity,
      unit_price_minor: 5000,
      line_subtotal_minor: 5000 * quantity,
      discount_minor: 0,
      tax_minor: 0,
      line_total_minor: 5000 * quantity,
      unit_cost: null,
      returned_quantity: 0,
      created_at: new Date().toISOString(),
    };

    return { orderRecord, itemRecord };
  };

  beforeEach(() => {
    const mockDb = { isConfigured: () => false };
    const mockUow = {};
    etagService = new ETagService();
    const cursorService = new CursorService();
    bookingService = new ShipmentBookingService(
      mockDb as any,
      mockUow as any,
      etagService,
      cursorService,
    );
    eventService = new ShipmentEventService(
      mockDb as any,
      mockUow as any,
      etagService,
      cursorService,
      bookingService,
    );
    bookingService.clearMemoryStore();
    eventService.clearMemoryStore();
  });

  // Scenario A
  it('Scenario A: conserves 100 poisha total acquisition cost across sequential single-unit dispatches: 33 + 33 + 34 = 100', async () => {
    const variantId = randomUUID();
    const productId = randomUUID();

    eventService.seedMemoryBalance(variantId, 3, 3, '33.333333');
    const movements = (eventService as any).memoryMovements;
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId}`,
      kind: 'receive',
      sellableDelta: 3,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Batch acquisition',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    const frozenCosts: number[] = [];

    for (let step = 1; step <= 3; step++) {
      const orderId = randomUUID();
      const orderItemId = randomUUID();
      const shipmentId = randomUUID();

      const { orderRecord, itemRecord } = createOrderHelper(
        orderId,
        orderItemId,
        productId,
        variantId,
        1,
      );

      bookingService.seedMemoryOrder(orderRecord, [itemRecord]);
      eventService.seedMemoryReservation({
        orderItemId,
        variantId,
        quantity: 1,
        status: 'active',
      });

      const shipmentRecord = {
        id: shipmentId,
        order_id: orderId,
        courier: 'Pathao',
        merchant_account: 'clothmart',
        booking_key: `book-${shipmentId}`,
        tracking_number: `TRK-${step}`,
        status: 'booked' as const,
        delivery_cost_minor: 6000,
        cod_expected_minor: 0,
        shipped_at: null,
        delivered_at: null,
        delivery_cost_posted_at: null,
        revision: 1n,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      const shipmentItemRecord = {
        id: randomUUID(),
        shipment_id: shipmentId,
        order_item_id: orderItemId,
        quantity: 1,
        unit_cost: null,
        created_at: new Date().toISOString(),
      };

      bookingService.seedMemoryShipment(shipmentRecord, [shipmentItemRecord]);
      const etag = bookingService.computeShipmentETag(shipmentRecord);

      const dispatchRes = await eventService.recordShipmentEvent(
        shipmentId,
        etag,
        randomUUID(),
        {
          status: 'shipped',
          occurredAt: new Date().toISOString(),
          description: `Dispatch step ${step}`,
        },
        staffAdmin,
      );

      expect(dispatchRes.event.status).toBe('shipped');
      const updatedItems = bookingService.getMemoryShipmentItems(shipmentId);
      expect(updatedItems.length).toBe(1);
      const frozenUnitCostStr = updatedItems[0].unit_cost!;
      const recognizedCogsMinor = Math.round(Number(frozenUnitCostStr) * 1);
      frozenCosts.push(recognizedCogsMinor);
    }

    expect(frozenCosts[0]).toBe(33);
    expect(frozenCosts[1]).toBe(33);
    expect(frozenCosts[2]).toBe(34);

    const totalRecognizedCogs = frozenCosts.reduce((a, b) => a + b, 0);
    expect(totalRecognizedCogs).toBe(100);

    const finalBalance = eventService.getMemoryBalance(variantId);
    expect(finalBalance?.sellableOnHand).toBe(0);
  });

  // Scenario B
  it('Scenario B: terminal dispatch of multiple units absorbs remaining acquisition cost: 33 + 67 = 100 poisha', async () => {
    const variantId = randomUUID();
    const productId = randomUUID();

    // 3 units @ 33.333333 (100 poisha total)
    eventService.seedMemoryBalance(variantId, 3, 3, '33.333333');
    const movements = (eventService as any).memoryMovements;
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId}`,
      kind: 'receive',
      sellableDelta: 3,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Batch acquisition',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    // Step 1: Dispatch 1 unit (sellable drops from 3 to 2)
    const orderId1 = randomUUID();
    const orderItemId1 = randomUUID();
    const shipmentId1 = randomUUID();
    const { orderRecord: ord1, itemRecord: itm1 } = createOrderHelper(
      orderId1,
      orderItemId1,
      productId,
      variantId,
      1,
    );
    bookingService.seedMemoryOrder(ord1, [itm1]);
    eventService.seedMemoryReservation({
      orderItemId: orderItemId1,
      variantId,
      quantity: 1,
      status: 'active',
    });
    const shipRecord1 = {
      id: shipmentId1,
      order_id: orderId1,
      courier: 'Pathao',
      merchant_account: 'clothmart',
      booking_key: `book-${shipmentId1}`,
      tracking_number: 'TRK-B-1',
      status: 'booked' as const,
      delivery_cost_minor: 6000,
      cod_expected_minor: 0,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      revision: 1n,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bookingService.seedMemoryShipment(shipRecord1, [
      {
        id: randomUUID(),
        shipment_id: shipmentId1,
        order_item_id: orderItemId1,
        quantity: 1,
        unit_cost: null,
        created_at: new Date().toISOString(),
      },
    ]);
    const etag1 = bookingService.computeShipmentETag(shipRecord1);
    await eventService.recordShipmentEvent(
      shipmentId1,
      etag1,
      randomUUID(),
      { status: 'shipped', occurredAt: new Date().toISOString() },
      staffAdmin,
    );
    const shipItems1 = bookingService.getMemoryShipmentItems(shipmentId1);
    expect(shipItems1[0].unit_cost).toBe('33.333333');
    const cogs1 = Math.round(Number(shipItems1[0].unit_cost) * 1);
    expect(cogs1).toBe(33);

    // Step 2: Dispatch remaining 2 units in single shipment (sellable drops from 2 to 0)
    const orderId2 = randomUUID();
    const orderItemId2 = randomUUID();
    const shipmentId2 = randomUUID();
    const { orderRecord: ord2, itemRecord: itm2 } = createOrderHelper(
      orderId2,
      orderItemId2,
      productId,
      variantId,
      2,
    );
    bookingService.seedMemoryOrder(ord2, [itm2]);
    eventService.seedMemoryReservation({
      orderItemId: orderItemId2,
      variantId,
      quantity: 2,
      status: 'active',
    });
    const shipRecord2 = {
      id: shipmentId2,
      order_id: orderId2,
      courier: 'Steadfast',
      merchant_account: 'clothmart',
      booking_key: `book-${shipmentId2}`,
      tracking_number: 'TRK-B-2',
      status: 'booked' as const,
      delivery_cost_minor: 6000,
      cod_expected_minor: 0,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      revision: 1n,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bookingService.seedMemoryShipment(shipRecord2, [
      {
        id: randomUUID(),
        shipment_id: shipmentId2,
        order_item_id: orderItemId2,
        quantity: 2,
        unit_cost: null,
        created_at: new Date().toISOString(),
      },
    ]);
    const etag2 = bookingService.computeShipmentETag(shipRecord2);
    await eventService.recordShipmentEvent(
      shipmentId2,
      etag2,
      randomUUID(),
      { status: 'shipped', occurredAt: new Date().toISOString() },
      staffAdmin,
    );
    const shipItems2 = bookingService.getMemoryShipmentItems(shipmentId2);
    // Remaining cost = 100 - 33 = 67 poisha across 2 units = 33.500000 each
    expect(shipItems2[0].unit_cost).toBe('33.500000');
    const cogs2 = Math.round(Number(shipItems2[0].unit_cost) * 2);
    expect(cogs2).toBe(67);

    // Exact conservation: 33 + 67 = 100 poisha
    expect(cogs1 + cogs2).toBe(100);
    const finalBalance = eventService.getMemoryBalance(variantId);
    expect(finalBalance?.sellableOnHand).toBe(0);
  });

  // Scenario C
  it('Scenario C: damage transfer out of sellable inventory followed by sequential dispatch conserves acquisition value: 33 (damage) + 33 + 34 (dispatched) = 100 poisha', async () => {
    const variantId = randomUUID();
    const productId = randomUUID();

    // 1. Initial State: 3 units acquired for 100 poisha total (initial WAC = 33.333333 poisha)
    eventService.seedMemoryBalance(variantId, 3, 2, '33.333333');
    const movements = (eventService as any).memoryMovements;
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId}`,
      kind: 'receive',
      sellableDelta: 3,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Batch acquisition',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    // 2. Action: 1 unit transferred from sellable to damaged
    // Movement kind = 'adjust', sellableDelta = -1, damagedDelta = 1, unitCost = 33.333333
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `adjust:damage:${variantId}`,
      kind: 'adjust',
      sellableDelta: -1,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 1,
      unitCost: '33.333333',
      reason: 'Damaged in warehouse inspection',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    // Sellable on hand is now 2
    const bal = eventService.getMemoryBalance(variantId);
    if (bal) {
      bal.sellableOnHand = 2;
      bal.damagedQuantity = 1;
    }

    // 3. Sequential dispatch of remaining 2 units
    const frozenCosts: number[] = [];
    for (let step = 1; step <= 2; step++) {
      const orderId = randomUUID();
      const orderItemId = randomUUID();
      const shipmentId = randomUUID();

      const { orderRecord, itemRecord } = createOrderHelper(
        orderId,
        orderItemId,
        productId,
        variantId,
        1,
      );

      bookingService.seedMemoryOrder(orderRecord, [itemRecord]);
      eventService.seedMemoryReservation({
        orderItemId,
        variantId,
        quantity: 1,
        status: 'active',
      });

      const shipmentRecord = {
        id: shipmentId,
        order_id: orderId,
        courier: 'Pathao',
        merchant_account: 'clothmart',
        booking_key: `book-${shipmentId}`,
        tracking_number: `TRK-C-${step}`,
        status: 'booked' as const,
        delivery_cost_minor: 6000,
        cod_expected_minor: 0,
        shipped_at: null,
        delivered_at: null,
        delivery_cost_posted_at: null,
        revision: 1n,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      bookingService.seedMemoryShipment(shipmentRecord, [
        {
          id: randomUUID(),
          shipment_id: shipmentId,
          order_item_id: orderItemId,
          quantity: 1,
          unit_cost: null,
          created_at: new Date().toISOString(),
        },
      ]);
      const etag = bookingService.computeShipmentETag(shipmentRecord);

      await eventService.recordShipmentEvent(
        shipmentId,
        etag,
        randomUUID(),
        {
          status: 'shipped',
          occurredAt: new Date().toISOString(),
          description: `Dispatch step ${step}`,
        },
        staffAdmin,
      );

      const items = bookingService.getMemoryShipmentItems(shipmentId);
      const cogsMinor = Math.round(Number(items[0].unit_cost!) * 1);
      frozenCosts.push(cogsMinor);
    }

    // Step 1: 33 poisha
    expect(frozenCosts[0]).toBe(33);
    // Step 2 (terminal absorption): remaining sellable value = 100 - (33 damage + 33 step1) = 34 poisha!
    expect(frozenCosts[1]).toBe(34);

    // Total dispatched COGS = 67 poisha (NOT 100 poisha!)
    const totalDispatchedCogs = frozenCosts.reduce((a, b) => a + b, 0);
    expect(totalDispatchedCogs).toBe(67);

    // Damaged inventory value = 33 poisha
    const damagedValue = 33;

    // Total recognized inventory value = 67 + 33 = 100 poisha exactly!
    expect(totalDispatchedCogs + damagedValue).toBe(100);
    expect(eventService.getMemoryBalance(variantId)?.sellableOnHand).toBe(0);
  });

  // Scenario D
  it('Scenario D: negative adjustment (stock write-off) followed by terminal multi-unit dispatch conserves total value: 33 (write-off) + 67 (dispatched) = 100 poisha', async () => {
    const variantId = randomUUID();
    const productId = randomUUID();

    eventService.seedMemoryBalance(variantId, 3, 2, '33.333333');
    const movements = (eventService as any).memoryMovements;
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId}`,
      kind: 'receive',
      sellableDelta: 3,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Batch acquisition',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    // 1 unit shrinkage write-off
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `adjust:shrinkage:${variantId}`,
      kind: 'adjust',
      sellableDelta: -1,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Shrinkage audit deduction',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    const bal = eventService.getMemoryBalance(variantId);
    if (bal) bal.sellableOnHand = 2;

    // Dispatch remaining 2 units in a single shipment
    const orderId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();
    const { orderRecord, itemRecord } = createOrderHelper(
      orderId,
      orderItemId,
      productId,
      variantId,
      2,
    );
    bookingService.seedMemoryOrder(orderRecord, [itemRecord]);
    eventService.seedMemoryReservation({
      orderItemId,
      variantId,
      quantity: 2,
      status: 'active',
    });

    const shipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier: 'Pathao',
      merchant_account: 'clothmart',
      booking_key: `book-${shipmentId}`,
      tracking_number: 'TRK-D-1',
      status: 'booked' as const,
      delivery_cost_minor: 6000,
      cod_expected_minor: 0,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      revision: 1n,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    bookingService.seedMemoryShipment(shipmentRecord, [
      {
        id: randomUUID(),
        shipment_id: shipmentId,
        order_item_id: orderItemId,
        quantity: 2,
        unit_cost: null,
        created_at: new Date().toISOString(),
      },
    ]);
    const etag = bookingService.computeShipmentETag(shipmentRecord);

    await eventService.recordShipmentEvent(
      shipmentId,
      etag,
      randomUUID(),
      { status: 'shipped', occurredAt: new Date().toISOString() },
      staffAdmin,
    );

    const items = bookingService.getMemoryShipmentItems(shipmentId);
    // Remaining sellable cost = 100 - 33 = 67 poisha across 2 units = 33.500000 each
    expect(items[0].unit_cost).toBe('33.500000');
    const cogsDispatched = Math.round(Number(items[0].unit_cost) * 2);
    expect(cogsDispatched).toBe(67);
    expect(cogsDispatched + 33).toBe(100);
  });

  // Scenario E
  it('Scenario E: saleable return restock after stock reaches zero followed by re-dispatch maintains exact conservation', async () => {
    const variantId = randomUUID();
    const productId = randomUUID();

    // 1. Initial 3 units @ 33.333333 (100 poisha total) dispatched sequentially: 33 + 33 + 34 = 100
    eventService.seedMemoryBalance(variantId, 3, 3, '33.333333');
    const movements = (eventService as any).memoryMovements;
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId}`,
      kind: 'receive',
      sellableDelta: 3,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Batch acquisition',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    for (let step = 1; step <= 3; step++) {
      const orderId = randomUUID();
      const orderItemId = randomUUID();
      const shipmentId = randomUUID();
      const { orderRecord, itemRecord } = createOrderHelper(
        orderId,
        orderItemId,
        productId,
        variantId,
        1,
      );
      bookingService.seedMemoryOrder(orderRecord, [itemRecord]);
      eventService.seedMemoryReservation({
        orderItemId,
        variantId,
        quantity: 1,
        status: 'active',
      });
      const shipmentRecord = {
        id: shipmentId,
        order_id: orderId,
        courier: 'Pathao',
        merchant_account: 'clothmart',
        booking_key: `book-${shipmentId}`,
        tracking_number: `TRK-E-${step}`,
        status: 'booked' as const,
        delivery_cost_minor: 6000,
        cod_expected_minor: 0,
        shipped_at: null,
        delivered_at: null,
        delivery_cost_posted_at: null,
        revision: 1n,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      bookingService.seedMemoryShipment(shipmentRecord, [
        {
          id: randomUUID(),
          shipment_id: shipmentId,
          order_item_id: orderItemId,
          quantity: 1,
          unit_cost: null,
          created_at: new Date().toISOString(),
        },
      ]);
      const etag = bookingService.computeShipmentETag(shipmentRecord);
      await eventService.recordShipmentEvent(
        shipmentId,
        etag,
        randomUUID(),
        { status: 'shipped', occurredAt: new Date().toISOString() },
        staffAdmin,
      );
    }
    expect(eventService.getMemoryBalance(variantId)?.sellableOnHand).toBe(0);

    // 2. Action: Customer returns the terminal unit (34 poisha). Restocked to sellable on hand.
    movements.push({
      id: randomUUID(),
      variantId,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `restock:return:${variantId}`,
      kind: 'inspection',
      sellableDelta: 1,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '34.000000',
      reason: 'Restocked from customer return',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    const bal = eventService.getMemoryBalance(variantId);
    if (bal) {
      bal.sellableOnHand = 1;
      bal.weightedAverageCost = '34.000000';
    }

    // 3. New order dispatches this returned unit
    const reOrderId = randomUUID();
    const reOrderItemId = randomUUID();
    const reShipmentId = randomUUID();
    const { orderRecord: reOrd, itemRecord: reItm } = createOrderHelper(
      reOrderId,
      reOrderItemId,
      productId,
      variantId,
      1,
    );
    bookingService.seedMemoryOrder(reOrd, [reItm]);
    eventService.seedMemoryReservation({
      orderItemId: reOrderItemId,
      variantId,
      quantity: 1,
      status: 'active',
    });
    const reShipmentRecord = {
      id: reShipmentId,
      order_id: reOrderId,
      courier: 'Pathao',
      merchant_account: 'clothmart',
      booking_key: `book-${reShipmentId}`,
      tracking_number: 'TRK-E-RE',
      status: 'booked' as const,
      delivery_cost_minor: 6000,
      cod_expected_minor: 0,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      revision: 1n,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bookingService.seedMemoryShipment(reShipmentRecord, [
      {
        id: randomUUID(),
        shipment_id: reShipmentId,
        order_item_id: reOrderItemId,
        quantity: 1,
        unit_cost: null,
        created_at: new Date().toISOString(),
      },
    ]);
    const reETag = bookingService.computeShipmentETag(reShipmentRecord);
    await eventService.recordShipmentEvent(
      reShipmentId,
      reETag,
      randomUUID(),
      { status: 'shipped', occurredAt: new Date().toISOString() },
      staffAdmin,
    );
    const reItems = bookingService.getMemoryShipmentItems(reShipmentId);
    // Total inflow: 100 + 34 = 134 poisha. Prior outflows: 33 + 33 + 34 = 100 poisha.
    // Remaining unrecognized = 134 - 100 = 34 poisha!
    expect(reItems[0].unit_cost).toBe('34.000000');
    expect(eventService.getMemoryBalance(variantId)?.sellableOnHand).toBe(0);
  });

  // Scenario F
  it('Scenario F: multi-variant shipment in single transaction freezes exact terminal costs for both variants', async () => {
    const variantId1 = randomUUID();
    const variantId2 = randomUUID();
    const productId = randomUUID();

    // Variant 1: 3 units @ 33.333333 (100 poisha)
    eventService.seedMemoryBalance(variantId1, 3, 3, '33.333333');
    // Variant 2: 2 units @ 35.000000 (70 poisha)
    eventService.seedMemoryBalance(variantId2, 2, 2, '35.000000');

    const movements = (eventService as any).memoryMovements;
    movements.push({
      id: randomUUID(),
      variantId: variantId1,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId1}`,
      kind: 'receive',
      sellableDelta: 3,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '33.333333',
      reason: 'Batch acquisition 1',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    movements.push({
      id: randomUUID(),
      variantId: variantId2,
      reservationId: null,
      shipmentItemId: null,
      actorStaffId: staffAdmin.staffId,
      operationKey: `inflow:${variantId2}`,
      kind: 'receive',
      sellableDelta: 2,
      reservedDelta: 0,
      quarantineDelta: 0,
      damagedDelta: 0,
      unitCost: '35.000000',
      reason: 'Batch acquisition 2',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    const orderId = randomUUID();
    const orderItemId1 = randomUUID();
    const orderItemId2 = randomUUID();
    const shipmentId = randomUUID();

    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: randomUUID(),
      customer_id: null,
      public_number: 'ORD-MULTI-V',
      placed_as_guest: true,
      fulfillment_status: 'unfulfilled',
      payment_status: 'paid',
      currency: 'BDT',
      subtotal_minor: 20000,
      discount_minor: 0,
      delivery_minor: 6000,
      tax_minor: 0,
      payable_minor: 26000,
      cost_basis_snapshot: [],
      placed_at: new Date().toISOString(),
      revision: 1n,
      updated_at: new Date().toISOString(),
    };

    const itemRecord1: OrderItemRecord = {
      id: orderItemId1,
      order_id: orderId,
      product_id: productId,
      variant_id: variantId1,
      category_id: randomUUID(),
      line_number: 1,
      name_snapshot: 'Product Variant 1',
      sku_snapshot: 'SKU-V1',
      options_snapshot: {},
      quantity: 3,
      unit_price_minor: 5000,
      line_subtotal_minor: 15000,
      discount_minor: 0,
      tax_minor: 0,
      line_total_minor: 15000,
      unit_cost: null,
      returned_quantity: 0,
      created_at: new Date().toISOString(),
    };

    const itemRecord2: OrderItemRecord = {
      id: orderItemId2,
      order_id: orderId,
      product_id: productId,
      variant_id: variantId2,
      category_id: randomUUID(),
      line_number: 2,
      name_snapshot: 'Product Variant 2',
      sku_snapshot: 'SKU-V2',
      options_snapshot: {},
      quantity: 2,
      unit_price_minor: 2500,
      line_subtotal_minor: 5000,
      discount_minor: 0,
      tax_minor: 0,
      line_total_minor: 5000,
      unit_cost: null,
      returned_quantity: 0,
      created_at: new Date().toISOString(),
    };

    bookingService.seedMemoryOrder(orderRecord, [itemRecord1, itemRecord2]);
    eventService.seedMemoryReservation({
      orderItemId: orderItemId1,
      variantId: variantId1,
      quantity: 3,
      status: 'active',
    });
    eventService.seedMemoryReservation({
      orderItemId: orderItemId2,
      variantId: variantId2,
      quantity: 2,
      status: 'active',
    });

    const shipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier: 'Pathao',
      merchant_account: 'clothmart',
      booking_key: `book-${shipmentId}`,
      tracking_number: 'TRK-MULTI',
      status: 'booked' as const,
      delivery_cost_minor: 6000,
      cod_expected_minor: 0,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      revision: 1n,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const shipItemRecord1 = {
      id: randomUUID(),
      shipment_id: shipmentId,
      order_item_id: orderItemId1,
      quantity: 3,
      unit_cost: null,
      created_at: new Date().toISOString(),
    };
    const shipItemRecord2 = {
      id: randomUUID(),
      shipment_id: shipmentId,
      order_item_id: orderItemId2,
      quantity: 2,
      unit_cost: null,
      created_at: new Date().toISOString(),
    };

    bookingService.seedMemoryShipment(shipmentRecord, [
      shipItemRecord1,
      shipItemRecord2,
    ]);
    const etag = bookingService.computeShipmentETag(shipmentRecord);

    await eventService.recordShipmentEvent(
      shipmentId,
      etag,
      randomUUID(),
      { status: 'shipped', occurredAt: new Date().toISOString() },
      staffAdmin,
    );

    const items = bookingService.getMemoryShipmentItems(shipmentId);
    expect(items.length).toBe(2);

    // Variant 1: 100 poisha / 3 = 33.333333 -> 100 poisha total
    expect(items[0].unit_cost).toBe('33.333333');
    expect(Math.round(Number(items[0].unit_cost) * 3)).toBe(100);

    // Variant 2: 70 poisha / 2 = 35.000000 -> 70 poisha total
    expect(items[1].unit_cost).toBe('35.000000');
    expect(Math.round(Number(items[1].unit_cost) * 2)).toBe(70);

    expect(eventService.getMemoryBalance(variantId1)?.sellableOnHand).toBe(0);
    expect(eventService.getMemoryBalance(variantId2)?.sellableOnHand).toBe(0);
  });

  // Scenario G
  it('Scenario G: rejects dispatch without active reservation hold and enforces idempotency replay', async () => {
    const variantId = randomUUID();
    const productId = randomUUID();
    const orderId = randomUUID();
    const orderItemId = randomUUID();
    const shipmentId = randomUUID();

    eventService.seedMemoryBalance(variantId, 3, 3, '33.333333');
    const { orderRecord, itemRecord } = createOrderHelper(
      orderId,
      orderItemId,
      productId,
      variantId,
      1,
    );
    bookingService.seedMemoryOrder(orderRecord, [itemRecord]);

    const shipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier: 'Pathao',
      merchant_account: 'clothmart',
      booking_key: `book-${shipmentId}`,
      tracking_number: 'TRK-G',
      status: 'booked' as const,
      delivery_cost_minor: 6000,
      cod_expected_minor: 0,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      revision: 1n,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bookingService.seedMemoryShipment(shipmentRecord, [
      {
        id: randomUUID(),
        shipment_id: shipmentId,
        order_item_id: orderItemId,
        quantity: 1,
        unit_cost: null,
        created_at: new Date().toISOString(),
      },
    ]);
    const etag = bookingService.computeShipmentETag(shipmentRecord);

    // 1. Attempt dispatch without seeding active reservation -> Expect STOCK_UNAVAILABLE
    await expect(
      eventService.recordShipmentEvent(
        shipmentId,
        etag,
        'idem-key-g-fail',
        { status: 'shipped', occurredAt: new Date().toISOString() },
        staffAdmin,
      ),
    ).rejects.toThrow();

    // 2. Now seed active reservation and dispatch successfully
    eventService.seedMemoryReservation({
      orderItemId,
      variantId,
      quantity: 1,
      status: 'active',
    });
    const eventTime = new Date().toISOString();
    const dispatch1 = await eventService.recordShipmentEvent(
      shipmentId,
      etag,
      'idem-key-g-success',
      { status: 'shipped', occurredAt: eventTime },
      staffAdmin,
    );
    expect(dispatch1.isReplay).toBe(false);
    expect(dispatch1.event.status).toBe('shipped');

    // 3. Replay with identical idempotency key and payload -> isReplay: true, does not double decrement
    const dispatchReplay = await eventService.recordShipmentEvent(
      shipmentId,
      etag,
      'idem-key-g-success',
      { status: 'shipped', occurredAt: eventTime },
      staffAdmin,
    );
    expect(dispatchReplay.isReplay).toBe(true);
    expect(eventService.getMemoryBalance(variantId)?.sellableOnHand).toBe(2);
  });
});
