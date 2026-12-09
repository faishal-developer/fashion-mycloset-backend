import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { divideHalfUp } from '../platform/finance/money.util.js';
import {
  parseUnitCost,
  formatUnitCost,
} from '../platform/finance/unit-cost.util.js';
import { ShipmentBookingService } from './shipment-booking.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
} from '../checkout/checkout.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  ShipmentRecord,
  ShipmentItemRecord,
  ShipmentStatus,
} from './shipment.types.js';
import type {
  ShipmentEventRecord,
  ShipmentEventInput,
  ShipmentEventView,
  ShipmentEventListQuery,
} from './shipment-event.types.js';

export interface MemoryInventoryBalance {
  variantId: string;
  sellableOnHand: number;
  reservedQuantity: number;
  quarantineQuantity: number;
  damagedQuantity: number;
  weightedAverageCost: string;
  revision: bigint;
}

export interface MemoryStockReservation {
  id: string;
  orderItemId: string;
  variantId: string;
  quantity: number;
  status: 'active' | 'consumed' | 'released' | 'expired';
  expiresAt: string | null;
  operationKey: string;
  releasedAt: string | null;
  consumedAt: string | null;
}

export interface MemoryStockMovement {
  id: string;
  variantId: string;
  reservationId: string | null;
  shipmentItemId: string | null;
  actorStaffId: string | null;
  operationKey: string;
  kind: string;
  sellableDelta: number;
  reservedDelta: number;
  quarantineDelta: number;
  damagedDelta: number;
  unitCost: string;
  reason: string;
  occurredAt: string;
  createdAt: string;
}

export interface MemoryOrderStatusEvent {
  id: string;
  orderId: string;
  dimension: 'fulfillment' | 'payment' | 'return';
  previousStatus: string | null;
  nextStatus: string;
  reason: string | null;
  actorStaffId: string | null;
  operationKey: string;
  occurredAt: string;
  createdAt: string;
}

interface StoredEventKey {
  shipmentId: string;
  status: ShipmentStatus;
  occurredAt: string;
  description: string | null;
  eventId: string;
}

@Injectable()
export class ShipmentEventService {
  private readonly logger = new Logger(ShipmentEventService.name);

  // In-memory fallback stores for testing & disconnected operation
  private readonly memoryEvents = new Map<string, ShipmentEventRecord[]>(); // shipmentId -> events[]
  private readonly memoryEventKeys = new Map<string, StoredEventKey>(); // eventKey -> StoredEventKey
  private readonly memoryBalances = new Map<string, MemoryInventoryBalance>(); // variantId -> balance
  private readonly memoryReservations = new Map<
    string,
    MemoryStockReservation[]
  >(); // orderItemId -> reservations[]
  private readonly memoryMovements: MemoryStockMovement[] = [];
  private readonly memoryOrderStatusEvents: MemoryOrderStatusEvent[] = [];

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly bookingService: ShipmentBookingService,
  ) {}

  /**
   * Resets in-memory stores (used in unit/integration test setup).
   */
  clearMemoryStore(): void {
    this.memoryEvents.clear();
    this.memoryEventKeys.clear();
    this.memoryBalances.clear();
    this.memoryReservations.clear();
    this.memoryMovements.length = 0;
    this.memoryOrderStatusEvents.length = 0;
  }

  getMemoryOrderStatusEvents(orderId?: string): MemoryOrderStatusEvent[] {
    if (orderId) {
      return this.memoryOrderStatusEvents.filter((e) => e.orderId === orderId);
    }
    return [...this.memoryOrderStatusEvents];
  }

  // =========================================================================
  // In-Memory Test Seeders & Inspectors
  // =========================================================================

  seedMemoryBalance(
    variantId: string,
    sellableOnHand: number,
    reservedQuantity: number,
    weightedAverageCost: string,
  ): void {
    this.memoryBalances.set(variantId, {
      variantId,
      sellableOnHand,
      reservedQuantity,
      quarantineQuantity: 0,
      damagedQuantity: 0,
      weightedAverageCost,
      revision: 1n,
    });
  }

  getMemoryBalance(variantId: string): MemoryInventoryBalance | undefined {
    return this.memoryBalances.get(variantId);
  }

  seedMemoryReservation(reservation: {
    id?: string;
    orderItemId: string;
    variantId: string;
    quantity: number;
    status?: 'active' | 'consumed' | 'released' | 'expired';
    expiresAt?: string | null;
    operationKey?: string;
  }): MemoryStockReservation {
    const record: MemoryStockReservation = {
      id: reservation.id ?? randomUUID(),
      orderItemId: reservation.orderItemId,
      variantId: reservation.variantId,
      quantity: reservation.quantity,
      status: reservation.status ?? 'active',
      expiresAt: reservation.expiresAt ?? null,
      operationKey:
        reservation.operationKey ?? `hold:${reservation.orderItemId}`,
      releasedAt: null,
      consumedAt: null,
    };

    const list = this.memoryReservations.get(reservation.orderItemId) ?? [];
    list.push(record);
    this.memoryReservations.set(reservation.orderItemId, list);
    return record;
  }

  getMemoryReservations(orderItemId: string): MemoryStockReservation[] {
    return this.memoryReservations.get(orderItemId) ?? [];
  }

  getMemoryMovements(): MemoryStockMovement[] {
    return [...this.memoryMovements];
  }

  getMemoryEvents(shipmentId: string): ShipmentEventRecord[] {
    return this.memoryEvents.get(shipmentId) ?? [];
  }

  // =========================================================================
  // 1. Record Shipment Event (POST /api/v1/admin/shipments/:shipmentId/events)
  // =========================================================================

  async recordShipmentEvent(
    shipmentId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentEventInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{
    event: ShipmentEventView;
    etag: string;
    isReplay: boolean;
  }> {
    if (this.db.isConfigured()) {
      return this.recordShipmentEventInDatabase(
        shipmentId,
        ifMatch,
        idempotencyKey,
        input,
        staffAuthority,
      );
    }

    return this.recordShipmentEventInMemory(
      shipmentId,
      ifMatch,
      idempotencyKey,
      input,
      staffAuthority,
    );
  }

  // =========================================================================
  // Database Implementation
  // =========================================================================

  private async recordShipmentEventInDatabase(
    shipmentId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentEventInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{
    event: ShipmentEventView;
    etag: string;
    isReplay: boolean;
  }> {
    return this.uow.execute(async (ctx) => {
      // Step 1: Idempotency Check on (shipment_id, event_key)
      const existingEventRes = await ctx.client.query<ShipmentEventRecord>(
        `SELECT * FROM shipment_events WHERE shipment_id = $1 AND event_key = $2;`,
        [shipmentId, idempotencyKey],
      );

      if (existingEventRes.rowCount && existingEventRes.rowCount > 0) {
        const existingEvent = existingEventRes.rows[0];
        const sameStatus = existingEvent.status === input.status;
        const sameOccurred =
          new Date(existingEvent.occurred_at).getTime() ===
          new Date(input.occurredAt).getTime();
        const sameDesc =
          (existingEvent.description ?? null) ===
          (input.description?.trim() ?? null);

        if (sameStatus && sameOccurred && sameDesc) {
          // Replay with identical payload
          const shipmentRes = await ctx.client.query<ShipmentRecord>(
            `SELECT * FROM shipments WHERE id = $1;`,
            [shipmentId],
          );
          const shipment = shipmentRes.rows[0];
          const etag = this.bookingService.computeShipmentETag(shipment);
          return {
            event: this.mapEventToView(existingEvent),
            etag,
            isReplay: true,
          };
        }

        // Idempotency conflict
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'A shipment event already exists for this idempotency key with different parameters.',
          details: [
            {
              field: 'idempotencyKey',
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'Cannot reuse idempotency key with different event parameters.',
            },
          ],
        });
      }

      // Step 2: Fetch shipment (read first to obtain order_id)
      const initialShipmentRes = await ctx.client.query<ShipmentRecord>(
        `SELECT * FROM shipments WHERE id = $1;`,
        [shipmentId],
      );

      if (!initialShipmentRes.rowCount || initialShipmentRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Shipment not found with id: ${shipmentId}`,
        });
      }

      const initialShipment = initialShipmentRes.rows[0];
      const orderId = initialShipment.order_id;

      // Step 3: Canonical Deadlock-Free Lock Hierarchy
      // Lock Order: orders -> order_items (UUID order) -> shipments -> shipment_items (UUID order)
      // -> inventory_balances (variant UUID order) -> stock_reservations (UUID order)
      const orderRes = await ctx.client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );
      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Parent order not found with id: ${orderId}`,
        });
      }
      const order = orderRes.rows[0];

      const orderItemsRes = await ctx.client.query<OrderItemRecord>(
        `SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC FOR UPDATE;`,
        [orderId],
      );
      const orderItemsMap = new Map<string, OrderItemRecord>();
      for (const oi of orderItemsRes.rows) {
        orderItemsMap.set(oi.id, oi);
      }

      const lockedShipmentRes = await ctx.client.query<ShipmentRecord>(
        `SELECT * FROM shipments WHERE id = $1 FOR UPDATE;`,
        [shipmentId],
      );
      const shipment = lockedShipmentRes.rows[0];

      const shipmentItemsRes = await ctx.client.query<ShipmentItemRecord>(
        `SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC FOR UPDATE;`,
        [shipmentId],
      );
      const shipmentItems = shipmentItemsRes.rows;

      // Step 4: Validate If-Match Precondition against Current Shipment ETag
      const currentShipmentETag =
        this.bookingService.computeShipmentETag(shipment);
      this.etagService.validateIfMatch(ifMatch, currentShipmentETag);

      // Step 5: Validate Status Transition
      const transition = this.validateShipmentStatusTransition(
        shipment.status,
        input.status,
        shipment.delivered_at,
        input.occurredAt,
      );

      const nowIso = new Date().toISOString();
      const occurredAtIso = new Date(input.occurredAt).toISOString();

      // Step 6: Dispatch Specific Logic (status === 'shipped')
      if (input.status === 'shipped' && !transition.isLateFact) {
        // Collect all variant IDs involved in this shipment
        const variantIdsSet = new Set<string>();
        for (const item of shipmentItems) {
          const oi = orderItemsMap.get(item.order_item_id);
          if (oi) {
            variantIdsSet.add(oi.variant_id);
          }
        }
        const sortedVariantIds = Array.from(variantIdsSet).sort();

        // Lock inventory balances in variant UUID order
        const balancesRes = await ctx.client.query<any>(
          `SELECT * FROM inventory_balances WHERE variant_id = ANY($1) ORDER BY variant_id ASC FOR UPDATE;`,
          [sortedVariantIds],
        );
        const balancesMap = new Map<string, any>();
        for (const b of balancesRes.rows) {
          balancesMap.set(b.variant_id, b);
        }

        // Lock active stock reservations in UUID order
        const orderItemIds = shipmentItems.map((i) => i.order_item_id);
        const reservationsRes = await ctx.client.query<any>(
          `SELECT * FROM stock_reservations
           WHERE order_item_id = ANY($1) AND status = 'active'
           ORDER BY id ASC FOR UPDATE;`,
          [orderItemIds],
        );
        const reservationsByItem = new Map<string, any[]>();
        for (const r of reservationsRes.rows) {
          const list = reservationsByItem.get(r.order_item_id) ?? [];
          list.push(r);
          reservationsByItem.set(r.order_item_id, list);
        }

        // For each shipment item: freeze unit_cost, consume reservations, update stock balances
        for (const item of shipmentItems) {
          const oi = orderItemsMap.get(item.order_item_id);
          if (!oi) {
            throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
              message: `Order item ${item.order_item_id} not found.`,
            });
          }

          const balance = balancesMap.get(oi.variant_id);
          if (!balance) {
            throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
              message: `Inventory balance not found for variant ${oi.variant_id}.`,
            });
          }

          // Freeze unit cost from current sellable weighted-average cost (formatted with 6 decimals)
          let frozenUnitCost = formatUnitCost(
            parseUnitCost(String(balance.weighted_average_cost)),
          );

          // Task E: Terminal dispatch unit absorbs actual remaining unrecognized acquisition cost
          // when sellable_on_hand drops to 0 across any sequence of prior partial dispatches
          if (balance.sellable_on_hand - item.quantity === 0 && item.quantity > 0) {
            const movementCostRes = await ctx.client.query<{
              total_inflow_minor: string;
              total_outflow_minor: string;
            }>(
              `SELECT 
                 COALESCE(SUM(CASE WHEN sellable_delta > 0 THEN ROUND(sellable_delta * unit_cost) ELSE 0 END), 0)::bigint as total_inflow_minor,
                 COALESCE(SUM(CASE WHEN sellable_delta < 0 THEN ROUND(ABS(sellable_delta) * unit_cost) ELSE 0 END), 0)::bigint as total_outflow_minor
               FROM stock_movements
               WHERE variant_id = $1;`,
              [oi.variant_id],
            );

            const totalInflow = BigInt(movementCostRes.rows[0]?.total_inflow_minor ?? '0');
            const totalOutflow = BigInt(movementCostRes.rows[0]?.total_outflow_minor ?? '0');
            const remainingCostMinor = totalInflow - totalOutflow;

            if (remainingCostMinor > 0n) {
              const costScaled = divideHalfUp(
                remainingCostMinor * 1000000n,
                BigInt(item.quantity),
              );
              frozenUnitCost = formatUnitCost(costScaled);
            } else {
              const balanceCostScaled = parseUnitCost(
                String(balance.weighted_average_cost),
              );
              const totalRemainingScaled =
                BigInt(balance.sellable_on_hand) * balanceCostScaled;
              const costScaled = divideHalfUp(
                totalRemainingScaled,
                BigInt(item.quantity),
              );
              frozenUnitCost = formatUnitCost(costScaled);
            }
          }

          await ctx.client.query(
            `UPDATE shipment_items
             SET unit_cost = $1
             WHERE id = $2;`,
            [frozenUnitCost, item.id],
          );

          // Find confirmed active hold
          const itemHolds = reservationsByItem.get(item.order_item_id) ?? [];
          const totalReserved = itemHolds.reduce(
            (sum, h) => sum + h.quantity,
            0,
          );

          if (totalReserved < item.quantity) {
            throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
              message: `Insufficient active reservations for line item ${item.order_item_id}. Required ${item.quantity}, held ${totalReserved}.`,
              details: [
                {
                  field: 'reservation',
                  code: 'RESERVATION_INSUFFICIENT',
                  message:
                    'Confirmed hold ownership required for shipment dispatch.',
                },
              ],
            });
          }

          // Consume hold(s) for this line item
          let needed = item.quantity;
          for (const hold of itemHolds) {
            if (needed <= 0) break;
            if (hold.quantity <= 0) continue;

            if (hold.quantity <= needed) {
              // Full consumption of this hold record
              await ctx.client.query(
                `UPDATE stock_reservations
                 SET status = 'consumed',
                     consumed_at = NOW(),
                     updated_at = NOW()
                 WHERE id = $1;`,
                [hold.id],
              );

              // Record outbound stock movement
              await ctx.client.query(
                `INSERT INTO stock_movements (
                  variant_id, reservation_id, shipment_item_id, actor_staff_id,
                  operation_key, kind, sellable_delta, reserved_delta,
                  quarantine_delta, damaged_delta, unit_cost, reason,
                  occurred_at, created_at
                ) VALUES ($1, $2, $3, $4, $5, 'ship', -$6::integer, -$6::integer, 0, 0, $7, 'Shipment dispatch', NOW(), NOW());`,
                [
                  oi.variant_id,
                  hold.id,
                  item.id,
                  staffAuthority.staffId || null,
                  `${idempotencyKey}:stock:${item.id}:${hold.id}`,
                  hold.quantity,
                  frozenUnitCost,
                ],
              );

              needed -= hold.quantity;
            } else {
              // Partial split consumption
              const remainder = hold.quantity - needed;

              await ctx.client.query(
                `UPDATE stock_reservations
                 SET quantity = $1,
                     status = 'consumed',
                     consumed_at = NOW(),
                     updated_at = NOW()
                 WHERE id = $2;`,
                [needed, hold.id],
              );

              const remainderKey = `${hold.operation_key}:remainder:${randomUUID()}`;
              await ctx.client.query(
                `INSERT INTO stock_reservations (
                  order_item_id, variant_id, quantity, status, expires_at,
                  operation_key, updated_at, created_at
                ) VALUES ($1, $2, $3, 'active', $4, $5, NOW(), NOW());`,
                [
                  hold.order_item_id,
                  hold.variant_id,
                  remainder,
                  hold.expires_at,
                  remainderKey,
                ],
              );

              await ctx.client.query(
                `INSERT INTO stock_movements (
                  variant_id, reservation_id, shipment_item_id, actor_staff_id,
                  operation_key, kind, sellable_delta, reserved_delta,
                  quarantine_delta, damaged_delta, unit_cost, reason,
                  occurred_at, created_at
                ) VALUES ($1, $2, $3, $4, $5, 'ship', -$6::integer, -$6::integer, 0, 0, $7, 'Shipment dispatch', NOW(), NOW());`,
                [
                  oi.variant_id,
                  hold.id,
                  item.id,
                  staffAuthority.staffId || null,
                  `${idempotencyKey}:stock:${item.id}:${hold.id}`,
                  needed,
                  frozenUnitCost,
                ],
              );

              needed = 0;
            }
          }

          // Decrement sellable_on_hand and reserved_quantity in inventory_balances
          await ctx.client.query(
            `UPDATE inventory_balances
             SET sellable_on_hand = sellable_on_hand - $1,
                 reserved_quantity = reserved_quantity - $1,
                 revision = revision + 1,
                 updated_at = NOW()
             WHERE variant_id = $2;`,
            [item.quantity, oi.variant_id],
          );
          balance.sellable_on_hand -= item.quantity;
        }
      }

      // Step 7: Update Shipment Fields
      let updatedShipment: ShipmentRecord;
      if (!transition.isLateFact) {
        let deliveryCostPostedAt = shipment.delivery_cost_posted_at;
        let shippedAt = shipment.shipped_at;
        let deliveredAt = shipment.delivered_at;

        if (input.status === 'shipped') {
          shippedAt = occurredAtIso;
          if (!deliveryCostPostedAt) {
            deliveryCostPostedAt = occurredAtIso;
          }
        } else if (input.status === 'delivered') {
          deliveredAt = occurredAtIso;
        }

        const updatedShipmentRes = await ctx.client.query(
          `UPDATE shipments
           SET status = $1,
               shipped_at = $2,
               delivered_at = $3,
               delivery_cost_posted_at = $4,
               updated_at = NOW()
           WHERE id = $5
           RETURNING *;`,
          [
            input.status,
            shippedAt,
            deliveredAt,
            deliveryCostPostedAt,
            shipmentId,
          ],
        );
        updatedShipment = updatedShipmentRes.rows[0];
      } else {
        // Late fact preservation: do NOT mutate status or delivered_at
        const updatedShipmentRes = await ctx.client.query(
          `UPDATE shipments
           SET updated_at = NOW()
           WHERE id = $1
           RETURNING *;`,
          [shipmentId],
        );
        updatedShipment = updatedShipmentRes.rows[0];
      }

      // Step 8: Insert Shipment Event
      const eventRes = await ctx.client.query(
        `INSERT INTO shipment_events (
          shipment_id, event_key, status, description, occurred_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, NOW())
        RETURNING *;`,
        [
          shipmentId,
          idempotencyKey,
          input.status,
          input.description?.trim() ?? null,
          occurredAtIso,
        ],
      );
      const createdEvent = eventRes.rows[0];

      // Step 9: Recompute Parent Order Fulfillment Status & Revision
      await this.updateParentOrderProjectionInDb(
        ctx,
        order,
        input.status,
        idempotencyKey,
        staffAuthority,
      );

      // Step 10: Record Audit & Outbox
      ctx.recordAudit({
        actorSnapshot: {
          type: 'staff',
          id: staffAuthority.staffId || 'system-staff',
          role: staffAuthority.roleCode || 'admin',
        },
        action:
          input.status === 'shipped' ? 'shipment.dispatch' : 'shipment.event',
        resourceType: 'shipment',
        resourceIdentity: shipmentId,
        beforeRedacted: {
          status: shipment.status,
          deliveryCostPostedAt: shipment.delivery_cost_posted_at,
          shippedAt: shipment.shipped_at,
        },
        afterRedacted: {
          status: updatedShipment.status,
          deliveryCostPostedAt: updatedShipment.delivery_cost_posted_at,
          shippedAt: updatedShipment.shipped_at,
          eventKey: idempotencyKey,
          occurredAt: input.occurredAt,
        },
        correlationId: idempotencyKey,
      });

      ctx.recordOutbox({
        eventKey: `${idempotencyKey}:${input.status}`,
        topic:
          input.status === 'shipped'
            ? 'shipments.dispatched'
            : 'shipments.event_recorded',
        aggregateType: 'shipment',
        aggregateIdentity: shipmentId,
        payload: {
          shipmentId,
          orderId,
          status: input.status,
          eventKey: idempotencyKey,
          occurredAt: input.occurredAt,
        },
      });

      const newShipmentETag =
        this.bookingService.computeShipmentETag(updatedShipment);

      return {
        event: this.mapEventToView(createdEvent),
        etag: newShipmentETag,
        isReplay: false,
      };
    });
  }

  private async updateParentOrderProjectionInDb(
    ctx: any,
    order: OrderRecord,
    eventStatus: ShipmentStatus,
    eventKey: string,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<void> {
    // Total ordered units across all order items
    const orderItemsRes = await ctx.client.query(
      `SELECT COALESCE(SUM(quantity), 0)::text as total FROM order_items WHERE order_id = $1;`,
      [order.id],
    );
    const totalOrderedUnits = parseInt(orderItemsRes.rows[0]?.total ?? '0', 10);

    // Group shipments by status and collect delivered timestamps
    const shipmentsSummaryRes = await ctx.client.query(
      `SELECT 
         s.id as shipment_id,
         s.status as shipment_status,
         s.delivered_at as shipment_delivered_at,
         COALESCE(SUM(si.quantity), 0)::text as total_quantity
       FROM shipments s
       LEFT JOIN shipment_items si ON si.shipment_id = s.id
       WHERE s.order_id = $1 AND s.status != 'cancelled'
       GROUP BY s.id, s.status, s.delivered_at;`,
      [order.id],
    );

    let totalDeliveredUnits = 0;
    let totalOutForDeliveryUnits = 0;
    let totalShippedUnits = 0;
    let totalFailedUnits = 0;
    let totalReturnedUnits = 0;
    let maxDeliveredAt: string | null = null;

    for (const row of shipmentsSummaryRes.rows) {
      const qty = parseInt(row.total_quantity, 10);
      switch (row.shipment_status) {
        case 'delivered':
          totalDeliveredUnits += qty;
          if (row.shipment_delivered_at) {
            const rowDeliveredTime = new Date(
              row.shipment_delivered_at,
            ).toISOString();
            if (
              !maxDeliveredAt ||
              new Date(rowDeliveredTime).getTime() >
                new Date(maxDeliveredAt).getTime()
            ) {
              maxDeliveredAt = rowDeliveredTime;
            }
          }
          break;
        case 'out_for_delivery':
          totalOutForDeliveryUnits += qty;
          break;
        case 'shipped':
          totalShippedUnits += qty;
          break;
        case 'failed_delivery':
          totalFailedUnits += qty;
          break;
        case 'returned':
          totalReturnedUnits += qty;
          break;
      }
    }

    const totalDispatchedUnits =
      totalDeliveredUnits +
      totalOutForDeliveryUnits +
      totalShippedUnits +
      totalFailedUnits +
      totalReturnedUnits;

    const unshippedRemainder = totalOrderedUnits - totalDispatchedUnits;

    let nextFulfillmentStatus = order.fulfillment_status;
    let nextDeliveredAt: string | null = null;

    if (totalOrderedUnits > 0 && totalDeliveredUnits >= totalOrderedUnits) {
      // 100% of all ordered units delivered
      nextFulfillmentStatus = 'delivered';
      nextDeliveredAt = maxDeliveredAt ?? new Date().toISOString();
    } else if (
      totalOrderedUnits > 0 &&
      totalFailedUnits + totalReturnedUnits >= totalOrderedUnits
    ) {
      // 100% of all ordered units failed/returned
      nextFulfillmentStatus = 'failed_delivery';
      nextDeliveredAt = null;
    } else if (
      unshippedRemainder <= 0 &&
      totalOutForDeliveryUnits >= totalOrderedUnits
    ) {
      // All units out for delivery with no unshipped remainder
      nextFulfillmentStatus = 'out_for_delivery';
      nextDeliveredAt = null;
    } else if (unshippedRemainder <= 0) {
      // All units dispatched, but mixed states
      nextFulfillmentStatus = 'shipped';
      nextDeliveredAt = null;
    } else if (totalDispatchedUnits > 0) {
      // Partial dispatch with unshipped units remaining
      nextFulfillmentStatus = 'processing';
      nextDeliveredAt = null;
    }

    const statusChanged = nextFulfillmentStatus !== order.fulfillment_status;
    const deliveredAtChanged = (order.delivered_at ?? null) !== nextDeliveredAt;

    if (statusChanged || deliveredAtChanged) {
      await ctx.client.query(
        `UPDATE orders
         SET fulfillment_status = $1,
             delivered_at = $2,
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $3;`,
        [nextFulfillmentStatus, nextDeliveredAt, order.id],
      );

      if (statusChanged) {
        await ctx.client.query(
          `INSERT INTO order_status_events (
            order_id, dimension, previous_status, next_status, reason,
            actor_staff_id, operation_key, occurred_at, created_at
          ) VALUES ($1, 'fulfillment', $2, $3, $4, $5, $6, NOW(), NOW());`,
          [
            order.id,
            order.fulfillment_status,
            nextFulfillmentStatus,
            `Shipment status event: ${eventStatus}`,
            staffAuthority.staffId || null,
            `${eventKey}:order-status`,
          ],
        );
      }
    } else {
      // Always increment revision on order for shipment event
      await ctx.client.query(
        `UPDATE orders
         SET revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1;`,
        [order.id],
      );
    }
  }

  // =========================================================================
  // In-Memory Implementation
  // =========================================================================

  private async recordShipmentEventInMemory(
    shipmentId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentEventInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{
    event: ShipmentEventView;
    etag: string;
    isReplay: boolean;
  }> {
    // Step 1: Idempotency Check
    const storedKey = this.memoryEventKeys.get(idempotencyKey);
    if (storedKey) {
      if (storedKey.shipmentId === shipmentId) {
        const sameStatus = storedKey.status === input.status;
        const sameOccurred =
          new Date(storedKey.occurredAt).getTime() ===
          new Date(input.occurredAt).getTime();
        const sameDesc =
          (storedKey.description ?? null) ===
          (input.description?.trim() ?? null);

        if (sameStatus && sameOccurred && sameDesc) {
          const shipment = this.bookingService.getMemoryShipment(shipmentId);
          if (!shipment) {
            throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
              message: `Shipment not found with id: ${shipmentId}`,
            });
          }
          const events = this.memoryEvents.get(shipmentId) ?? [];
          const existingEvent = events.find((e) => e.id === storedKey.eventId);
          const etag = this.bookingService.computeShipmentETag(shipment);
          return {
            event: this.mapEventToView(existingEvent!),
            etag,
            isReplay: true,
          };
        }
      }

      // Idempotency Conflict
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message:
          'A shipment event already exists for this idempotency key with different parameters.',
        details: [
          {
            field: 'idempotencyKey',
            code: 'IDEMPOTENCY_CONFLICT',
            message:
              'Cannot reuse idempotency key with different event parameters.',
          },
        ],
      });
    }

    // Step 2: Fetch Shipment
    const shipment = this.bookingService.getMemoryShipment(shipmentId);
    if (!shipment) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    // Step 3: Concurrency check (If-Match)
    const currentShipmentETag =
      this.bookingService.computeShipmentETag(shipment);
    this.etagService.validateIfMatch(ifMatch, currentShipmentETag);

    // Step 4: Status Transition Validation
    const transition = this.validateShipmentStatusTransition(
      shipment.status,
      input.status,
      shipment.delivered_at,
      input.occurredAt,
    );

    const shipmentItems =
      this.bookingService.getMemoryShipmentItems(shipmentId);
    const order = this.bookingService.getMemoryOrder(shipment.order_id);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Parent order not found with id: ${shipment.order_id}`,
      });
    }

    const orderItems = this.bookingService.getMemoryOrderItems(order.id);
    const orderItemsMap = new Map<string, OrderItemRecord>();
    for (const oi of orderItems) {
      orderItemsMap.set(oi.id, oi);
    }

    const nowIso = new Date().toISOString();
    const occurredAtIso = new Date(input.occurredAt).toISOString();

    // Step 5: Dispatch processing (status === 'shipped')
    if (input.status === 'shipped' && !transition.isLateFact) {
      for (const item of shipmentItems) {
        const oi = orderItemsMap.get(item.order_item_id);
        if (!oi) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Order item ${item.order_item_id} not found.`,
          });
        }

        const balance = this.memoryBalances.get(oi.variant_id);
        if (!balance) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Inventory balance not found for variant ${oi.variant_id}.`,
          });
        }

        // Freeze unit_cost
        let frozenUnitCost = formatUnitCost(
          parseUnitCost(String(balance.weightedAverageCost)),
        );

        // Terminal dispatch unit absorbs actual remaining unrecognized acquisition cost
        if (balance.sellableOnHand - item.quantity === 0 && item.quantity > 0) {
          const movements = this.memoryMovements.filter(
            (m) => m.variantId === oi.variant_id,
          );
          let totalInflowMinor = 0n;
          let totalOutflowMinor = 0n;
          for (const m of movements) {
            const mCostScaled = parseUnitCost(String(m.unitCost));
            if (m.sellableDelta > 0) {
              const deltaBig = BigInt(m.sellableDelta);
              totalInflowMinor += divideHalfUp(
                deltaBig * mCostScaled,
                1000000n,
              );
            } else if (m.sellableDelta < 0) {
              const absDeltaBig = BigInt(Math.abs(m.sellableDelta));
              totalOutflowMinor += divideHalfUp(
                absDeltaBig * mCostScaled,
                1000000n,
              );
            }
          }
          const remainingCostMinor = totalInflowMinor - totalOutflowMinor;
          if (remainingCostMinor > 0n) {
            const costScaled = divideHalfUp(
              remainingCostMinor * 1000000n,
              BigInt(item.quantity),
            );
            frozenUnitCost = formatUnitCost(costScaled);
          } else {
            const balanceCostScaled = parseUnitCost(
              String(balance.weightedAverageCost),
            );
            const totalRemainingScaled =
              BigInt(balance.sellableOnHand) * balanceCostScaled;
            const costScaled = divideHalfUp(
              totalRemainingScaled,
              BigInt(item.quantity),
            );
            frozenUnitCost = formatUnitCost(costScaled);
          }
        }

        item.unit_cost = frozenUnitCost;

        // Verify active reservations
        const holds = this.memoryReservations.get(item.order_item_id) ?? [];
        const activeHolds = holds.filter((h) => h.status === 'active');
        const totalReserved = activeHolds.reduce(
          (sum, h) => sum + h.quantity,
          0,
        );

        if (totalReserved < item.quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Insufficient active reservations for line item ${item.order_item_id}. Required ${item.quantity}, held ${totalReserved}.`,
            details: [
              {
                field: 'reservation',
                code: 'RESERVATION_INSUFFICIENT',
                message:
                  'Confirmed hold ownership required for shipment dispatch.',
              },
            ],
          });
        }

        // Consume hold(s)
        let needed = item.quantity;
        for (const hold of activeHolds) {
          if (needed <= 0) break;

          if (hold.quantity <= needed) {
            hold.status = 'consumed';
            hold.consumedAt = nowIso;

            this.memoryMovements.push({
              id: randomUUID(),
              variantId: oi.variant_id,
              reservationId: hold.id,
              shipmentItemId: item.id,
              actorStaffId: staffAuthority.staffId || null,
              operationKey: `${idempotencyKey}:stock:${item.id}:${hold.id}`,
              kind: 'ship',
              sellableDelta: -hold.quantity,
              reservedDelta: -hold.quantity,
              quarantineDelta: 0,
              damagedDelta: 0,
              unitCost: frozenUnitCost,
              reason: 'Shipment dispatch',
              occurredAt: occurredAtIso,
              createdAt: nowIso,
            });

            needed -= hold.quantity;
          } else {
            // Split hold
            const remainder = hold.quantity - needed;
            hold.quantity = needed;
            hold.status = 'consumed';
            hold.consumedAt = nowIso;

            const remainderHold: MemoryStockReservation = {
              id: randomUUID(),
              orderItemId: hold.orderItemId,
              variantId: hold.variantId,
              quantity: remainder,
              status: 'active',
              expiresAt: hold.expiresAt,
              operationKey: `${hold.operationKey}:remainder:${randomUUID()}`,
              releasedAt: null,
              consumedAt: null,
            };
            holds.push(remainderHold);

            this.memoryMovements.push({
              id: randomUUID(),
              variantId: oi.variant_id,
              reservationId: hold.id,
              shipmentItemId: item.id,
              actorStaffId: staffAuthority.staffId || null,
              operationKey: `${idempotencyKey}:stock:${item.id}:${hold.id}`,
              kind: 'ship',
              sellableDelta: -needed,
              reservedDelta: -needed,
              quarantineDelta: 0,
              damagedDelta: 0,
              unitCost: frozenUnitCost,
              reason: 'Shipment dispatch',
              occurredAt: occurredAtIso,
              createdAt: nowIso,
            });

            needed = 0;
          }
        }

        // Decrement balance
        balance.sellableOnHand -= item.quantity;
        balance.reservedQuantity -= item.quantity;
        balance.revision += 1n;
      }
    }

    // Step 6: Update Shipment Status & Timestamps
    if (!transition.isLateFact) {
      shipment.status = input.status;
      shipment.updated_at = nowIso;
      if (input.status === 'shipped') {
        shipment.shipped_at = occurredAtIso;
        if (!shipment.delivery_cost_posted_at) {
          shipment.delivery_cost_posted_at = occurredAtIso;
        }
      } else if (input.status === 'delivered') {
        shipment.delivered_at = occurredAtIso;
      }
    } else {
      shipment.updated_at = nowIso;
    }

    // Step 7: Create Event Record
    const eventId = randomUUID();
    const eventRecord: ShipmentEventRecord = {
      id: eventId,
      shipment_id: shipmentId,
      event_key: idempotencyKey,
      status: input.status,
      description: input.description?.trim() ?? null,
      occurred_at: occurredAtIso,
      created_at: nowIso,
    };

    const eventsList = this.memoryEvents.get(shipmentId) ?? [];
    eventsList.push(eventRecord);
    this.memoryEvents.set(shipmentId, eventsList);

    this.memoryEventKeys.set(idempotencyKey, {
      shipmentId,
      status: input.status,
      occurredAt: occurredAtIso,
      description: input.description?.trim() ?? null,
      eventId,
    });

    // Step 8: Update Parent Order Projection & Revision
    this.updateParentOrderProjectionInMemory(
      order,
      input.status,
      idempotencyKey,
      staffAuthority,
    );

    const newShipmentETag = this.bookingService.computeShipmentETag(shipment);

    return {
      event: this.mapEventToView(eventRecord),
      etag: newShipmentETag,
      isReplay: false,
    };
  }

  private updateParentOrderProjectionInMemory(
    order: OrderRecord,
    eventStatus: ShipmentStatus,
    eventKey: string,
    staffAuthority: EffectiveStaffAuthority,
  ): void {
    const orderItems = this.bookingService.getMemoryOrderItems(order.id);
    const totalOrderedUnits = orderItems.reduce(
      (sum, oi) => sum + oi.quantity,
      0,
    );

    const allShipments = this.bookingService
      .getAllMemoryShipments()
      .filter((s) => s.order_id === order.id && s.status !== 'cancelled');

    let totalDeliveredUnits = 0;
    let totalOutForDeliveryUnits = 0;
    let totalShippedUnits = 0;
    let totalFailedUnits = 0;
    let totalReturnedUnits = 0;
    let maxDeliveredAt: string | null = null;

    for (const s of allShipments) {
      const items = this.bookingService.getMemoryShipmentItems(s.id);
      const qty = items.reduce((sum, i) => sum + i.quantity, 0);

      switch (s.status) {
        case 'delivered':
          totalDeliveredUnits += qty;
          if (s.delivered_at) {
            const sDeliveredTime = new Date(s.delivered_at).toISOString();
            if (
              !maxDeliveredAt ||
              new Date(sDeliveredTime).getTime() >
                new Date(maxDeliveredAt).getTime()
            ) {
              maxDeliveredAt = sDeliveredTime;
            }
          }
          break;
        case 'out_for_delivery':
          totalOutForDeliveryUnits += qty;
          break;
        case 'shipped':
          totalShippedUnits += qty;
          break;
        case 'failed_delivery':
          totalFailedUnits += qty;
          break;
        case 'returned':
          totalReturnedUnits += qty;
          break;
      }
    }

    const totalDispatchedUnits =
      totalDeliveredUnits +
      totalOutForDeliveryUnits +
      totalShippedUnits +
      totalFailedUnits +
      totalReturnedUnits;

    const unshippedRemainder = totalOrderedUnits - totalDispatchedUnits;

    let nextFulfillmentStatus = order.fulfillment_status;
    let nextDeliveredAt: string | null = null;

    if (totalOrderedUnits > 0 && totalDeliveredUnits >= totalOrderedUnits) {
      nextFulfillmentStatus = 'delivered';
      nextDeliveredAt = maxDeliveredAt ?? new Date().toISOString();
    } else if (
      totalOrderedUnits > 0 &&
      totalFailedUnits + totalReturnedUnits >= totalOrderedUnits
    ) {
      nextFulfillmentStatus = 'failed_delivery';
      nextDeliveredAt = null;
    } else if (
      unshippedRemainder <= 0 &&
      totalOutForDeliveryUnits >= totalOrderedUnits
    ) {
      nextFulfillmentStatus = 'out_for_delivery';
      nextDeliveredAt = null;
    } else if (unshippedRemainder <= 0) {
      nextFulfillmentStatus = 'shipped';
      nextDeliveredAt = null;
    } else if (totalDispatchedUnits > 0) {
      nextFulfillmentStatus = 'processing';
      nextDeliveredAt = null;
    }

    const statusChanged = nextFulfillmentStatus !== order.fulfillment_status;
    const deliveredAtChanged = (order.delivered_at ?? null) !== nextDeliveredAt;

    if (statusChanged || deliveredAtChanged) {
      const prevStatus = order.fulfillment_status;
      order.fulfillment_status = nextFulfillmentStatus;
      order.delivered_at = nextDeliveredAt;
      order.revision = (BigInt(order.revision) + 1n).toString();
      order.updated_at = new Date().toISOString();

      if (statusChanged) {
        this.memoryOrderStatusEvents.push({
          id: randomUUID(),
          orderId: order.id,
          dimension: 'fulfillment',
          previousStatus: prevStatus,
          nextStatus: nextFulfillmentStatus,
          reason: `Shipment status event: ${eventStatus}`,
          actorStaffId: staffAuthority.staffId || null,
          operationKey: `${eventKey}:order-status`,
          occurredAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
        });
      }
    } else {
      order.revision = (BigInt(order.revision) + 1n).toString();
      order.updated_at = new Date().toISOString();
    }
  }

  // =========================================================================
  // 2. List Shipment Events (GET /api/v1/admin/shipments/:shipmentId/events)
  // =========================================================================

  async listShipmentEvents(
    shipmentId: string,
    query: ShipmentEventListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentEventView>> {
    if (this.db.isConfigured()) {
      return this.listShipmentEventsFromDatabase(
        shipmentId,
        query,
        staffAuthority,
      );
    }

    return this.listShipmentEventsFromMemory(shipmentId, query, staffAuthority);
  }

  private async listShipmentEventsFromDatabase(
    shipmentId: string,
    query: ShipmentEventListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentEventView>> {
    // 1. Verify shipment exists
    const shipmentCheck = await this.db.query(
      `SELECT id FROM shipments WHERE id = $1;`,
      [shipmentId],
    );
    if (!shipmentCheck.rowCount || shipmentCheck.rowCount === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    const limit = query.limit ?? 20;
    const sortOrder = query.sortOrder ?? 'desc';
    const params: any[] = [shipmentId];

    let cursorFilter = '';
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: `occurred_at:${sortOrder}`,
      });
      const targetTime = decoded.lastValue as string;
      const targetId = decoded.lastId;

      if (sortOrder === 'desc') {
        params.push(targetTime, targetId);
        cursorFilter = ` AND (occurred_at, id) < ($${params.length - 1}, $${params.length})`;
      } else {
        params.push(targetTime, targetId);
        cursorFilter = ` AND (occurred_at, id) > ($${params.length - 1}, $${params.length})`;
      }
    }

    params.push(limit + 1);
    const sql = `
      SELECT * FROM shipment_events
      WHERE shipment_id = $1 ${cursorFilter}
      ORDER BY occurred_at ${sortOrder.toUpperCase()}, id ${sortOrder.toUpperCase()}
      LIMIT $${params.length};
    `;

    const res = await this.db.query<ShipmentEventRecord>(sql, params);
    const rows = res.rows;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: `occurred_at:${sortOrder}`,
        lastValue: new Date(lastRow.occurred_at).toISOString(),
        lastId: lastRow.id,
      });
    }

    return {
      data: pageRows.map((r) => this.mapEventToView(r)),
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private async listShipmentEventsFromMemory(
    shipmentId: string,
    query: ShipmentEventListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentEventView>> {
    const shipment = this.bookingService.getMemoryShipment(shipmentId);
    if (!shipment) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    const events = this.memoryEvents.get(shipmentId) ?? [];
    const sortOrder = query.sortOrder ?? 'desc';
    const limit = query.limit ?? 20;

    const sorted = [...events].sort((a, b) => {
      const tA = new Date(a.occurred_at).getTime();
      const tB = new Date(b.occurred_at).getTime();
      if (tA !== tB) {
        return sortOrder === 'desc' ? tB - tA : tA - tB;
      }
      return sortOrder === 'desc'
        ? b.id.localeCompare(a.id)
        : a.id.localeCompare(b.id);
    });

    let filtered = sorted;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: `occurred_at:${sortOrder}`,
      });

      const targetTime = new Date(decoded.lastValue as string).getTime();
      const targetId = decoded.lastId;

      filtered = sorted.filter((e) => {
        const eTime = new Date(e.occurred_at).getTime();
        if (sortOrder === 'desc') {
          if (eTime < targetTime) return true;
          if (eTime === targetTime) return e.id.localeCompare(targetId) < 0;
          return false;
        } else {
          if (eTime > targetTime) return true;
          if (eTime === targetTime) return e.id.localeCompare(targetId) > 0;
          return false;
        }
      });
    }

    const hasMore = filtered.length > limit;
    const pageRows = hasMore ? filtered.slice(0, limit) : filtered;

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: `occurred_at:${sortOrder}`,
        lastValue: new Date(lastRow.occurred_at).toISOString(),
        lastId: lastRow.id,
      });
    }

    return {
      data: pageRows.map((r) => this.mapEventToView(r)),
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  // =========================================================================
  // Transition Validation & Mapping
  // =========================================================================

  private validateShipmentStatusTransition(
    currentStatus: ShipmentStatus,
    targetStatus: ShipmentStatus,
    shipmentDeliveredAt?: string | Date | null,
    eventOccurredAt?: string,
  ): { isLateFact: boolean } {
    if (currentStatus === targetStatus) {
      if (targetStatus === 'shipped') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Shipment is already dispatched.',
          details: [
            {
              field: 'status',
              code: 'SHIPMENT_ALREADY_DISPATCHED',
              message: 'Second dispatch cannot deduct stock twice.',
            },
          ],
        });
      }
      if (targetStatus === 'delivered') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Shipment is already delivered.',
          details: [
            {
              field: 'status',
              code: 'SHIPMENT_ALREADY_DELIVERED',
              message:
                'Cannot re-record delivery for an already delivered shipment.',
            },
          ],
        });
      }
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Shipment is already in status '${currentStatus}'.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: `Shipment is already in status '${currentStatus}'.`,
          },
        ],
      });
    }

    // Historical milestone scan on delivered shipment (late fact preservation)
    if (currentStatus === 'delivered') {
      const earlierMilestones: ShipmentStatus[] = [
        'shipped',
        'out_for_delivery',
        'failed_delivery',
      ];
      if (earlierMilestones.includes(targetStatus)) {
        if (
          shipmentDeliveredAt &&
          eventOccurredAt &&
          new Date(eventOccurredAt).getTime() <=
            new Date(shipmentDeliveredAt).getTime()
        ) {
          return { isLateFact: true };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message:
            'Cannot record historical milestone with occurredAt after shipment delivery timestamp.',
          details: [
            {
              field: 'occurredAt',
              code: 'INVALID_TRANSITION',
              message:
                'Historical courier scans must precede actual delivery time.',
            },
          ],
        });
      }
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot transition shipment from 'delivered' to '${targetStatus}'.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: 'Delivered is a terminal state.',
          },
        ],
      });
    }

    if (currentStatus === 'returned' || currentStatus === 'cancelled') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot transition shipment from '${currentStatus}' to '${targetStatus}'.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: `${currentStatus} is a terminal state.`,
          },
        ],
      });
    }

    if (targetStatus === 'shipped') {
      if (currentStatus !== 'booked' && currentStatus !== 'pending') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot dispatch shipment in status '${currentStatus}'. Must be 'booked' or 'pending'.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_TRANSITION',
              message: `Cannot transition from '${currentStatus}' to 'shipped'.`,
            },
          ],
        });
      }
      return { isLateFact: false };
    }

    // Generic shipment transition rules
    const allowedTransitions: Record<ShipmentStatus, ShipmentStatus[]> = {
      pending: ['booked', 'shipped', 'cancelled'],
      booked: ['shipped', 'cancelled'],
      shipped: ['out_for_delivery', 'delivered', 'failed_delivery'],
      out_for_delivery: ['delivered', 'failed_delivery'],
      delivered: [], // Terminal
      failed_delivery: ['out_for_delivery', 'returned'],
      returned: [], // Terminal
      cancelled: [], // Terminal
    };

    const allowed = allowedTransitions[currentStatus] ?? [];
    if (!allowed.includes(targetStatus)) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot transition shipment from '${currentStatus}' to '${targetStatus}'.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: `Allowed transitions from '${currentStatus}': ${allowed.join(', ') || 'none (terminal state)'}.`,
          },
        ],
      });
    }

    return { isLateFact: false };
  }

  private mapEventToView(record: ShipmentEventRecord): ShipmentEventView {
    return {
      id: record.id,
      shipmentId: record.shipment_id,
      eventKey: record.event_key,
      status: record.status,
      description: record.description,
      occurredAt: new Date(record.occurred_at).toISOString(),
      createdAt: new Date(record.created_at).toISOString(),
    };
  }
}
