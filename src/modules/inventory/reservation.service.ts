import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { RESERVATION_CONSTANTS } from './reservation.constants.js';
import type {
  ReserveItemInput,
  ConsumeReservationInput,
  StockReservationRecord,
} from './reservation.types.js';
import type {
  InventoryBalanceRecord,
  StockMovementRecord,
} from './inventory.types.js';
import {
  formatUnitCost,
  parseUnitCost,
} from '../platform/finance/unit-cost.util.js';

@Injectable()
export class ReservationService {
  private readonly logger = new Logger(ReservationService.name);

  // In-memory fallback stores for test isolation without database daemon
  private readonly memoryReservations = new Map<
    string,
    StockReservationRecord
  >();
  private readonly memoryBalances = new Map<string, InventoryBalanceRecord>();
  private readonly memoryMovements = new Map<string, StockMovementRecord[]>();
  private readonly memoryOrderItems = new Map<
    string,
    { orderId: string; variantId: string; quantity: number }
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
  ) {}

  /**
   * Resets in-memory stores for testing.
   */
  resetMemoryStore(): void {
    this.memoryReservations.clear();
    this.memoryBalances.clear();
    this.memoryMovements.clear();
    this.memoryOrderItems.clear();
  }

  /**
   * Seeds in-memory balance for unit testing.
   */
  seedMemoryBalance(balance: {
    variantId: string;
    sellableOnHand: number;
    reservedQuantity: number;
    weightedAverageCost?: string;
  }): void {
    const now = new Date();
    this.memoryBalances.set(balance.variantId, {
      id: randomUUID(),
      variant_id: balance.variantId,
      sellable_on_hand: balance.sellableOnHand,
      reserved_quantity: balance.reservedQuantity,
      quarantine_quantity: 0,
      damaged_quantity: 0,
      weighted_average_cost: balance.weightedAverageCost ?? '100.000000',
      revision: 1n,
      created_at: now,
      updated_at: now,
    });
  }

  /**
   * Seeds in-memory order item.
   */
  seedMemoryOrderItem(
    orderItemId: string,
    orderId: string,
    variantId: string,
    quantity: number,
  ): void {
    this.memoryOrderItems.set(orderItemId, { orderId, variantId, quantity });
  }

  getMemoryBalance(variantId: string): InventoryBalanceRecord | undefined {
    return this.memoryBalances.get(variantId);
  }

  getMemoryMovements(variantId: string): StockMovementRecord[] {
    return this.memoryMovements.get(variantId) ?? [];
  }

  getMemoryReservation(id: string): StockReservationRecord | undefined {
    return this.memoryReservations.get(id);
  }

  /**
   * 1. Reserve Order Items (Order Placement)
   * Locks variant balances in sorted UUID order.
   * Enforces available stock >= quantity.
   * Creates 24h pending reservation ('active') and 'reserve' movement.
   */
  async reserveOrderItems(
    orderId: string,
    items: ReserveItemInput[],
    expiresAt?: Date,
    operationKeyPrefix?: string,
  ): Promise<StockReservationRecord[]> {
    if (!items || items.length === 0) {
      return [];
    }

    // Default expiration: +24 hours for pending COD checkout
    const effectiveExpiry =
      expiresAt ??
      new Date(Date.now() + RESERVATION_CONSTANTS.PENDING_RESERVATION_TTL_MS);

    // Canonical sorted variant order to prevent deadlocks (Root lock order)
    const sortedVariantIds = [...new Set(items.map((i) => i.variantId))].sort();

    // Group required quantities per variant
    const requiredPerVariant = new Map<string, number>();
    for (const item of items) {
      const cur = requiredPerVariant.get(item.variantId) ?? 0;
      requiredPerVariant.set(item.variantId, cur + item.quantity);
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // Step 1: Lock order row if present
        if (orderId) {
          await ctx.client.query(
            `SELECT id FROM orders WHERE id = $1 FOR UPDATE`,
            [orderId],
          );
        }

        // Step 2: Lock balance rows in canonical sorted order
        const balanceMap = new Map<string, InventoryBalanceRecord>();
        for (const vid of sortedVariantIds) {
          const res = await ctx.client.query<InventoryBalanceRecord>(
            `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
            [vid],
          );
          if (!res.rowCount || res.rowCount === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
              message: `Inventory balance for variant '${vid}' not found.`,
            });
          }
          balanceMap.set(vid, res.rows[0]);
        }

        // Step 3: Validate available capacity for all variants
        for (const [vid, needed] of requiredPerVariant.entries()) {
          const bal = balanceMap.get(vid)!;
          const available = bal.sellable_on_hand - bal.reserved_quantity;
          if (available < needed) {
            throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
              message: `Insufficient stock for variant '${vid}': requested ${needed}, available ${available}.`,
              details: [
                {
                  field: 'quantity',
                  code: 'STOCK_UNAVAILABLE',
                  message: `Available quantity (${available}) is less than required (${needed})`,
                },
              ],
            });
          }
        }

        // Step 4: Increment reserved_quantity on balances
        for (const [vid, needed] of requiredPerVariant.entries()) {
          await ctx.client.query(
            `UPDATE inventory_balances
             SET reserved_quantity = reserved_quantity + $1,
                 revision = revision + 1,
                 updated_at = NOW()
             WHERE variant_id = $2`,
            [needed, vid],
          );
        }

        // Step 5: Insert stock_reservations and append 'reserve' stock_movements
        const createdReservations: StockReservationRecord[] = [];
        for (const item of items) {
          const opKey = `${operationKeyPrefix ?? 'res'}:${orderId}:${item.orderItemId}:${randomUUID()}`;
          const resRes = await ctx.client.query<StockReservationRecord>(
            `INSERT INTO stock_reservations (
              order_item_id, variant_id, quantity, status, expires_at,
              operation_key, updated_at, created_at
            ) VALUES ($1, $2, $3, 'active', $4, $5, NOW(), NOW())
            RETURNING *`,
            [
              item.orderItemId,
              item.variantId,
              item.quantity,
              effectiveExpiry,
              opKey,
            ],
          );

          const record = resRes.rows[0];
          createdReservations.push(record);

          const bal = balanceMap.get(item.variantId)!;
          await ctx.client.query(
            `INSERT INTO stock_movements (
              variant_id, reservation_id, operation_key, kind,
              sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
              unit_cost, reason, occurred_at, created_at
            ) VALUES ($1, $2, $3, 'reserve', 0, $4, 0, 0, $5, 'Order placement hold', NOW(), NOW())`,
            [
              item.variantId,
              record.id,
              `${opKey}:mov`,
              item.quantity,
              bal.weighted_average_cost,
            ],
          );

          ctx.recordAudit({
            actorSnapshot: ctx.actor
              ? { type: ctx.actor.actorType, id: ctx.actor.actorId }
              : { type: 'system', id: 'system' },
            action: 'inventory.reserved',
            resourceType: 'stock_reservation',
            resourceIdentity: record.id,
            afterRedacted: {
              orderItemId: item.orderItemId,
              variantId: item.variantId,
              quantity: item.quantity,
              expiresAt: effectiveExpiry.toISOString(),
            },
            reason: 'Order placement reservation',
            correlationId: opKey,
          });
        }

        return createdReservations;
      });
    }

    // In-memory fallback
    return this.reserveOrderItemsInMemory(
      orderId,
      items,
      effectiveExpiry,
      operationKeyPrefix,
      sortedVariantIds,
      requiredPerVariant,
    );
  }

  /**
   * 2. Confirm Order Holds (Order Confirmation)
   * Clears expires_at on active holds (confirmed holds never expire).
   * Reacquires expired holds if stock is available, or fails with 409 STOCK_UNAVAILABLE.
   * Accepts an optional external `client` to participate in an existing UnitOfWork transaction,
   * avoiding deadlock when orders row is already locked.
   */
  async confirmOrderReservations(
    orderId: string,
    externalClient?: pg.PoolClient,
  ): Promise<StockReservationRecord[]> {
    if (this.db.isConfigured()) {
      const executeInClient = async (client: pg.PoolClient) => {
        // Lock order row if not already locked
        await client.query(
          `SELECT id FROM orders WHERE id = $1 FOR UPDATE`,
          [orderId],
        );

        // Fetch all reservations for this order's items
        const resQuery = `
          SELECT r.*
          FROM stock_reservations r
          JOIN order_items oi ON oi.id = r.order_item_id
          WHERE oi.order_id = $1
          ORDER BY r.created_at ASC
        `;
        const resList = await client.query<StockReservationRecord>(
          resQuery,
          [orderId],
        );

        const updatedReservations: StockReservationRecord[] = [];

        for (const res of resList.rows) {
          if (res.status === 'active') {
            // Case A: Still active hold -> Clear expires_at
            const updated = await client.query<StockReservationRecord>(
              `UPDATE stock_reservations
               SET expires_at = NULL,
                   updated_at = NOW()
               WHERE id = $1 AND status = 'active'
               RETURNING *`,
              [res.id],
            );
            if (updated.rowCount && updated.rowCount > 0) {
              updatedReservations.push(updated.rows[0]);
            }
          } else if (res.status === 'expired' || res.status === 'released') {
            // Case B: Hold expired/released -> Reacquire from available stock
            const balRes = await client.query<InventoryBalanceRecord>(
              `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
              [res.variant_id],
            );
            const bal = balRes.rows[0];
            const available = bal.sellable_on_hand - bal.reserved_quantity;

            if (available < res.quantity) {
              throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
                message: `Cannot confirm order: variant '${res.variant_id}' has insufficient stock to reacquire expired hold. Required: ${res.quantity}, Available: ${available}.`,
                details: [
                  {
                    field: 'variantId',
                    code: 'STOCK_UNAVAILABLE',
                    message: 'Out of stock for confirmation reacquisition',
                  },
                ],
              });
            }

            // Reacquire stock
            await client.query(
              `UPDATE inventory_balances
               SET reserved_quantity = reserved_quantity + $1,
                   revision = revision + 1,
                   updated_at = NOW()
               WHERE variant_id = $2`,
              [res.quantity, res.variant_id],
            );

            const opKey = `reacq:${orderId}:${res.order_item_id}:${randomUUID()}`;
            const reacquiredRes =
              await client.query<StockReservationRecord>(
                `INSERT INTO stock_reservations (
                order_item_id, variant_id, quantity, status, expires_at,
                operation_key, updated_at, created_at
              ) VALUES ($1, $2, $3, 'active', NULL, $4, NOW(), NOW())
              RETURNING *`,
                [res.order_item_id, res.variant_id, res.quantity, opKey],
              );

            const reacquired = reacquiredRes.rows[0];
            updatedReservations.push(reacquired);

            await client.query(
              `INSERT INTO stock_movements (
                variant_id, reservation_id, operation_key, kind,
                sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
                unit_cost, reason, occurred_at, created_at
              ) VALUES ($1, $2, $3, 'reserve', 0, $4, 0, 0, $5, 'Confirmation reacquisition hold', NOW(), NOW())`,
              [
                res.variant_id,
                reacquired.id,
                `${opKey}:mov`,
                res.quantity,
                bal.weighted_average_cost,
              ],
            );
          }
        }

        return updatedReservations;
      };

      if (externalClient) {
        return executeInClient(externalClient);
      }

      return this.uow.execute(async (ctx) => {
        return executeInClient(ctx.client);
      });
    }

    // In-memory fallback
    return this.confirmOrderReservationsInMemory(orderId);
  }

  /**
   * 3. Cancel Order Holds (Order Cancellation)
   * Releases all active holds, decrements reserved_quantity, writes 'release' movements.
   * Accepts an optional external `client` to participate in an existing UnitOfWork transaction,
   * avoiding deadlock when orders row is already locked.
   */
  async cancelOrderReservations(
    orderId: string,
    reason: string,
    actorStaffId?: string,
    externalClient?: pg.PoolClient,
  ): Promise<void> {
    if (this.db.isConfigured()) {
      const executeInClient = async (client: pg.PoolClient) => {
        // Lock order row
        await client.query(
          `SELECT id FROM orders WHERE id = $1 FOR UPDATE`,
          [orderId],
        );

        // Find active reservations
        const activeRes = await client.query<StockReservationRecord>(
          `SELECT r.*
           FROM stock_reservations r
           JOIN order_items oi ON oi.id = r.order_item_id
           WHERE oi.order_id = $1 AND r.status = 'active'`,
          [orderId],
        );

        // Sort variant IDs to avoid deadlock
        const vids = [
          ...new Set(activeRes.rows.map((r) => r.variant_id)),
        ].sort();
        for (const vid of vids) {
          await client.query(
            `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
            [vid],
          );
        }

        for (const res of activeRes.rows) {
          const updateRes = await client.query(
            `UPDATE stock_reservations
             SET status = 'released',
                 released_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1 AND status = 'active'`,
            [res.id],
          );

          if (updateRes.rowCount && updateRes.rowCount > 0) {
            await client.query(
              `UPDATE inventory_balances
               SET reserved_quantity = reserved_quantity - $1,
                   revision = revision + 1,
                   updated_at = NOW()
               WHERE variant_id = $2`,
              [res.quantity, res.variant_id],
            );

            const opKey = `rel:${orderId}:${res.id}:${randomUUID()}`;
            await client.query(
              `INSERT INTO stock_movements (
                variant_id, reservation_id, actor_staff_id, operation_key, kind,
                sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
                unit_cost, reason, occurred_at, created_at
              ) VALUES ($1, $2, $3, $4, 'release', 0, -$5, 0, 0, 0, $6, NOW(), NOW())`,
              [
                res.variant_id,
                res.id,
                actorStaffId ?? null,
                opKey,
                res.quantity,
                reason || 'Order cancelled prior to shipment',
              ],
            );
          }
        }
      };

      if (externalClient) {
        await executeInClient(externalClient);
        return;
      }

      await this.uow.execute(async (ctx) => {
        await executeInClient(ctx.client);
      });
      return;
    }

    // In-memory fallback
    this.cancelOrderReservationsInMemory(orderId, reason, actorStaffId);
  }

  /**
   * 4. Consume Reservation (Shipment Dispatch)
   * Supports split consumption and remainder holds.
   * Transitions consumed quantity to 'consumed', leaves remainder 'active'.
   * Deducts quantity from sellable_on_hand and reserved_quantity.
   * Writes 'ship' stock movement with frozen unit cost.
   */
  async consumeReservation(
    params: ConsumeReservationInput,
  ): Promise<StockReservationRecord> {
    const {
      reservationId,
      shipmentItemId,
      quantityToConsume,
      frozenUnitCost,
      operationKey,
      actorStaffId,
    } = params;

    if (quantityToConsume <= 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'quantityToConsume must be greater than zero',
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // Lock reservation row
        const resQuery = await ctx.client.query<StockReservationRecord>(
          `SELECT * FROM stock_reservations WHERE id = $1 FOR UPDATE`,
          [reservationId],
        );

        if (!resQuery.rowCount || resQuery.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Reservation '${reservationId}' not found.`,
          });
        }

        const res = resQuery.rows[0];
        if (res.status !== 'active') {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Cannot consume reservation in status '${res.status}'. Only active holds can be consumed.`,
          });
        }

        if (quantityToConsume > res.quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `quantityToConsume (${quantityToConsume}) exceeds reserved quantity (${res.quantity}).`,
          });
        }

        // Lock inventory balance row
        await ctx.client.query(
          `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
          [res.variant_id],
        );

        let consumedRecord: StockReservationRecord;

        if (quantityToConsume === res.quantity) {
          // Full consumption: Mark current record 'consumed'
          const updateRes = await ctx.client.query<StockReservationRecord>(
            `UPDATE stock_reservations
             SET status = 'consumed',
                 consumed_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [reservationId],
          );
          consumedRecord = updateRes.rows[0];
        } else {
          // Split consumption:
          // Update existing hold to consumed with quantityToConsume
          const remainder = res.quantity - quantityToConsume;

          const updateRes = await ctx.client.query<StockReservationRecord>(
            `UPDATE stock_reservations
             SET quantity = $1,
                 status = 'consumed',
                 consumed_at = NOW(),
                 updated_at = NOW()
             WHERE id = $2
             RETURNING *`,
            [quantityToConsume, reservationId],
          );
          consumedRecord = updateRes.rows[0];

          // Create new active remainder reservation
          const remainderKey = `${res.operation_key}:remainder:${randomUUID()}`;
          await ctx.client.query(
            `INSERT INTO stock_reservations (
              order_item_id, variant_id, quantity, status, expires_at,
              operation_key, updated_at, created_at
            ) VALUES ($1, $2, $3, 'active', $4, $5, NOW(), NOW())`,
            [
              res.order_item_id,
              res.variant_id,
              remainder,
              res.expires_at,
              remainderKey,
            ],
          );
        }

        // Deduct from both sellable_on_hand and reserved_quantity
        await ctx.client.query(
          `UPDATE inventory_balances
           SET sellable_on_hand = sellable_on_hand - $1,
               reserved_quantity = reserved_quantity - $1,
               revision = revision + 1,
               updated_at = NOW()
           WHERE variant_id = $2`,
          [quantityToConsume, res.variant_id],
        );

        // Record outbound 'ship' movement
        await ctx.client.query(
          `INSERT INTO stock_movements (
            variant_id, reservation_id, shipment_item_id, actor_staff_id,
            operation_key, kind, sellable_delta, reserved_delta,
            quarantine_delta, damaged_delta, unit_cost, reason,
            occurred_at, created_at
          ) VALUES ($1, $2, $3, $4, $5, 'ship', -$6, -$6, 0, 0, $7, 'Shipment dispatch', NOW(), NOW())`,
          [
            res.variant_id,
            consumedRecord.id,
            shipmentItemId,
            actorStaffId ?? null,
            operationKey,
            quantityToConsume,
            frozenUnitCost,
          ],
        );

        return consumedRecord;
      });
    }

    // In-memory fallback
    return this.consumeReservationInMemory(params);
  }

  /**
   * 5. Lazy Expiry for Specific Variants
   * Reconciles expired reservations for given variant IDs before reading availability.
   */
  async expireReservationsForVariants(variantIds: string[]): Promise<number> {
    if (!variantIds || variantIds.length === 0) {
      return 0;
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        const query = `
          SELECT *
          FROM stock_reservations
          WHERE variant_id = ANY($1)
            AND status = 'active'
            AND expires_at IS NOT NULL
            AND expires_at < NOW()
          ORDER BY id ASC
          FOR UPDATE
        `;
        const res = await ctx.client.query<StockReservationRecord>(query, [
          variantIds,
        ]);
        let expiredCount = 0;

        for (const r of res.rows) {
          const updateRes = await ctx.client.query(
            `UPDATE stock_reservations
             SET status = 'expired',
                 released_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1 AND status = 'active'`,
            [r.id],
          );

          if (updateRes.rowCount && updateRes.rowCount > 0) {
            await ctx.client.query(
              `UPDATE inventory_balances
               SET reserved_quantity = reserved_quantity - $1,
                   revision = revision + 1,
                   updated_at = NOW()
               WHERE variant_id = $2`,
              [r.quantity, r.variant_id],
            );

            await ctx.client.query(
              `INSERT INTO stock_movements (
                variant_id, reservation_id, operation_key, kind,
                sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
                unit_cost, reason, occurred_at, created_at
              ) VALUES ($1, $2, $3, 'release', 0, -$4, 0, 0, 0, '24-hour pending hold expired (lazy)', NOW(), NOW())`,
              [
                r.variant_id,
                r.id,
                `exp:lazy:${r.id}:${randomUUID()}`,
                r.quantity,
              ],
            );

            expiredCount++;
          }
        }

        return expiredCount;
      });
    }

    // In-memory fallback
    return this.expireReservationsForVariantsInMemory(variantIds);
  }

  /**
   * 6. Watchdog / Background Sweep
   * Sweeps up to batchLimit (<= 200) overdue active reservations.
   */
  async expireOverdueReservations(batchLimit = 200): Promise<number> {
    const limit = Math.min(
      batchLimit,
      RESERVATION_CONSTANTS.MAX_EXPIRY_BATCH_SIZE,
    );

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        const query = `
          SELECT *
          FROM stock_reservations
          WHERE status = 'active'
            AND expires_at IS NOT NULL
            AND expires_at < NOW()
          ORDER BY expires_at ASC
          LIMIT $1
          FOR UPDATE SKIP LOCKED
        `;
        const res = await ctx.client.query<StockReservationRecord>(query, [
          limit,
        ]);
        let expiredCount = 0;

        for (const r of res.rows) {
          const updateRes = await ctx.client.query(
            `UPDATE stock_reservations
             SET status = 'expired',
                 released_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1 AND status = 'active'`,
            [r.id],
          );

          if (updateRes.rowCount && updateRes.rowCount > 0) {
            await ctx.client.query(
              `UPDATE inventory_balances
               SET reserved_quantity = reserved_quantity - $1,
                   revision = revision + 1,
                   updated_at = NOW()
               WHERE variant_id = $2`,
              [r.quantity, r.variant_id],
            );

            await ctx.client.query(
              `INSERT INTO stock_movements (
                variant_id, reservation_id, operation_key, kind,
                sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
                unit_cost, reason, occurred_at, created_at
              ) VALUES ($1, $2, $3, 'release', 0, -$4, 0, 0, 0, '24-hour pending hold expired (watchdog)', NOW(), NOW())`,
              [
                r.variant_id,
                r.id,
                `exp:watchdog:${r.id}:${randomUUID()}`,
                r.quantity,
              ],
            );

            expiredCount++;
          }
        }

        return expiredCount;
      });
    }

    // In-memory fallback
    return this.expireOverdueReservationsInMemory(limit);
  }

  /**
   * 7. Query Reservations for Order
   */
  async getReservationsForOrder(
    orderId: string,
  ): Promise<StockReservationRecord[]> {
    if (this.db.isConfigured()) {
      const query = `
        SELECT r.*
        FROM stock_reservations r
        JOIN order_items oi ON oi.id = r.order_item_id
        WHERE oi.order_id = $1
        ORDER BY r.created_at ASC
      `;
      const res = await this.db.query<StockReservationRecord>(query, [orderId]);
      return res.rows;
    }

    // In-memory fallback
    const result: StockReservationRecord[] = [];
    for (const r of this.memoryReservations.values()) {
      const oi = this.memoryOrderItems.get(r.order_item_id);
      if (oi && oi.orderId === orderId) {
        result.push(r);
      }
    }
    return result.sort(
      (a, b) => a.created_at.getTime() - b.created_at.getTime(),
    );
  }

  // ==========================================
  // In-Memory Test Helpers
  // ==========================================

  private reserveOrderItemsInMemory(
    orderId: string,
    items: ReserveItemInput[],
    effectiveExpiry: Date,
    operationKeyPrefix: string | undefined,
    sortedVariantIds: string[],
    requiredPerVariant: Map<string, number>,
  ): StockReservationRecord[] {
    // Validate capacity
    for (const [vid, needed] of requiredPerVariant.entries()) {
      const bal = this.memoryBalances.get(vid);
      if (!bal) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Inventory balance for variant '${vid}' not found.`,
        });
      }
      const available = bal.sellable_on_hand - bal.reserved_quantity;
      if (available < needed) {
        throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
          message: `Insufficient stock for variant '${vid}': requested ${needed}, available ${available}.`,
          details: [
            {
              field: 'quantity',
              code: 'STOCK_UNAVAILABLE',
              message: `Available quantity (${available}) is less than required (${needed})`,
            },
          ],
        });
      }
    }

    // Mutate balances
    for (const [vid, needed] of requiredPerVariant.entries()) {
      const bal = this.memoryBalances.get(vid)!;
      bal.reserved_quantity += needed;
      bal.revision = BigInt(bal.revision) + 1n;
      bal.updated_at = new Date();
    }

    const created: StockReservationRecord[] = [];
    for (const item of items) {
      const opKey = `${operationKeyPrefix ?? 'res'}:${orderId}:${item.orderItemId}:${randomUUID()}`;
      const rec: StockReservationRecord = {
        id: randomUUID(),
        order_item_id: item.orderItemId,
        variant_id: item.variantId,
        quantity: item.quantity,
        status: 'active',
        expires_at: effectiveExpiry,
        operation_key: opKey,
        released_at: null,
        consumed_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      };
      this.memoryReservations.set(rec.id, rec);
      this.memoryOrderItems.set(item.orderItemId, {
        orderId,
        variantId: item.variantId,
        quantity: item.quantity,
      });
      created.push(rec);

      const bal = this.memoryBalances.get(item.variantId)!;
      const movList = this.memoryMovements.get(item.variantId) ?? [];
      movList.unshift({
        id: randomUUID(),
        variant_id: item.variantId,
        reservation_id: rec.id,
        shipment_item_id: null,
        return_item_id: null,
        reversal_of_id: null,
        actor_staff_id: null,
        operation_key: `${opKey}:mov`,
        kind: 'reserve',
        sellable_delta: 0,
        reserved_delta: item.quantity,
        quarantine_delta: 0,
        damaged_delta: 0,
        unit_cost: bal.weighted_average_cost,
        reason: 'Order placement hold',
        occurred_at: new Date(),
        created_at: new Date(),
      });
      this.memoryMovements.set(item.variantId, movList);
    }

    return created;
  }

  private confirmOrderReservationsInMemory(
    orderId: string,
  ): StockReservationRecord[] {
    const records = Array.from(this.memoryReservations.values()).filter((r) => {
      const oi = this.memoryOrderItems.get(r.order_item_id);
      return oi && oi.orderId === orderId;
    });

    const updated: StockReservationRecord[] = [];
    for (const res of records) {
      if (res.status === 'active') {
        res.expires_at = null;
        res.updated_at = new Date();
        updated.push(res);
      } else if (res.status === 'expired' || res.status === 'released') {
        const bal = this.memoryBalances.get(res.variant_id);
        if (!bal) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: 'Balance not found',
          });
        }
        const available = bal.sellable_on_hand - bal.reserved_quantity;
        if (available < res.quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Cannot confirm order: variant '${res.variant_id}' has insufficient stock to reacquire expired hold. Required: ${res.quantity}, Available: ${available}.`,
          });
        }

        bal.reserved_quantity += res.quantity;
        bal.revision = BigInt(bal.revision) + 1n;
        bal.updated_at = new Date();

        const reacquired: StockReservationRecord = {
          id: randomUUID(),
          order_item_id: res.order_item_id,
          variant_id: res.variant_id,
          quantity: res.quantity,
          status: 'active',
          expires_at: null,
          operation_key: `reacq:${orderId}:${res.order_item_id}:${randomUUID()}`,
          released_at: null,
          consumed_at: null,
          updated_at: new Date(),
          created_at: new Date(),
        };
        this.memoryReservations.set(reacquired.id, reacquired);
        updated.push(reacquired);
      }
    }

    return updated;
  }

  private cancelOrderReservationsInMemory(
    orderId: string,
    reason: string,
    actorStaffId?: string,
  ): void {
    const records = Array.from(this.memoryReservations.values()).filter((r) => {
      const oi = this.memoryOrderItems.get(r.order_item_id);
      return oi && oi.orderId === orderId && r.status === 'active';
    });

    for (const res of records) {
      res.status = 'released';
      res.released_at = new Date();
      res.updated_at = new Date();

      const bal = this.memoryBalances.get(res.variant_id);
      if (bal) {
        bal.reserved_quantity -= res.quantity;
        bal.revision = BigInt(bal.revision) + 1n;
        bal.updated_at = new Date();
      }

      const movList = this.memoryMovements.get(res.variant_id) ?? [];
      movList.unshift({
        id: randomUUID(),
        variant_id: res.variant_id,
        reservation_id: res.id,
        shipment_item_id: null,
        return_item_id: null,
        reversal_of_id: null,
        actor_staff_id: actorStaffId ?? null,
        operation_key: `rel:${orderId}:${res.id}:${randomUUID()}`,
        kind: 'release',
        sellable_delta: 0,
        reserved_delta: -res.quantity,
        quarantine_delta: 0,
        damaged_delta: 0,
        unit_cost: '0.000000',
        reason: reason || 'Order cancelled prior to shipment',
        occurred_at: new Date(),
        created_at: new Date(),
      });
      this.memoryMovements.set(res.variant_id, movList);
    }
  }

  private consumeReservationInMemory(
    params: ConsumeReservationInput,
  ): StockReservationRecord {
    const res = this.memoryReservations.get(params.reservationId);
    if (!res) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Reservation '${params.reservationId}' not found.`,
      });
    }

    if (res.status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot consume reservation in status '${res.status}'. Only active holds can be consumed.`,
      });
    }

    if (params.quantityToConsume > res.quantity) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `quantityToConsume (${params.quantityToConsume}) exceeds reserved quantity (${res.quantity}).`,
      });
    }

    const bal = this.memoryBalances.get(res.variant_id);
    if (bal) {
      bal.sellable_on_hand -= params.quantityToConsume;
      bal.reserved_quantity -= params.quantityToConsume;
      bal.revision = BigInt(bal.revision) + 1n;
      bal.updated_at = new Date();
    }

    let consumedRecord: StockReservationRecord;
    if (params.quantityToConsume === res.quantity) {
      res.status = 'consumed';
      res.consumed_at = new Date();
      res.updated_at = new Date();
      consumedRecord = res;
    } else {
      const remainder = res.quantity - params.quantityToConsume;
      res.quantity = params.quantityToConsume;
      res.status = 'consumed';
      res.consumed_at = new Date();
      res.updated_at = new Date();
      consumedRecord = res;

      const remainderRecord: StockReservationRecord = {
        id: randomUUID(),
        order_item_id: res.order_item_id,
        variant_id: res.variant_id,
        quantity: remainder,
        status: 'active',
        expires_at: res.expires_at,
        operation_key: `${res.operation_key}:rem:${randomUUID()}`,
        released_at: null,
        consumed_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      };
      this.memoryReservations.set(remainderRecord.id, remainderRecord);
    }

    const movList = this.memoryMovements.get(res.variant_id) ?? [];
    movList.unshift({
      id: randomUUID(),
      variant_id: res.variant_id,
      reservation_id: consumedRecord.id,
      shipment_item_id: params.shipmentItemId,
      return_item_id: null,
      reversal_of_id: null,
      actor_staff_id: params.actorStaffId ?? null,
      operation_key: params.operationKey,
      kind: 'ship',
      sellable_delta: -params.quantityToConsume,
      reserved_delta: -params.quantityToConsume,
      quarantine_delta: 0,
      damaged_delta: 0,
      unit_cost: formatUnitCost(parseUnitCost(params.frozenUnitCost)),
      reason: 'Shipment dispatch',
      occurred_at: new Date(),
      created_at: new Date(),
    });
    this.memoryMovements.set(res.variant_id, movList);

    return consumedRecord;
  }

  private expireReservationsForVariantsInMemory(variantIds: string[]): number {
    const vSet = new Set(variantIds);
    const now = Date.now();
    let count = 0;

    for (const r of this.memoryReservations.values()) {
      if (
        vSet.has(r.variant_id) &&
        r.status === 'active' &&
        r.expires_at !== null &&
        r.expires_at.getTime() < now
      ) {
        r.status = 'expired';
        r.released_at = new Date();
        r.updated_at = new Date();

        const bal = this.memoryBalances.get(r.variant_id);
        if (bal) {
          bal.reserved_quantity -= r.quantity;
          bal.revision = BigInt(bal.revision) + 1n;
          bal.updated_at = new Date();
        }

        const movList = this.memoryMovements.get(r.variant_id) ?? [];
        movList.unshift({
          id: randomUUID(),
          variant_id: r.variant_id,
          reservation_id: r.id,
          shipment_item_id: null,
          return_item_id: null,
          reversal_of_id: null,
          actor_staff_id: null,
          operation_key: `exp:lazy:${r.id}:${randomUUID()}`,
          kind: 'release',
          sellable_delta: 0,
          reserved_delta: -r.quantity,
          quarantine_delta: 0,
          damaged_delta: 0,
          unit_cost: '0.000000',
          reason: '24-hour pending hold expired (lazy)',
          occurred_at: new Date(),
          created_at: new Date(),
        });
        this.memoryMovements.set(r.variant_id, movList);

        count++;
      }
    }
    return count;
  }

  private expireOverdueReservationsInMemory(limit: number): number {
    const now = Date.now();
    let count = 0;

    for (const r of this.memoryReservations.values()) {
      if (count >= limit) break;
      if (
        r.status === 'active' &&
        r.expires_at !== null &&
        r.expires_at.getTime() < now
      ) {
        r.status = 'expired';
        r.released_at = new Date();
        r.updated_at = new Date();

        const bal = this.memoryBalances.get(r.variant_id);
        if (bal) {
          bal.reserved_quantity -= r.quantity;
          bal.revision = BigInt(bal.revision) + 1n;
          bal.updated_at = new Date();
        }

        const movList = this.memoryMovements.get(r.variant_id) ?? [];
        movList.unshift({
          id: randomUUID(),
          variant_id: r.variant_id,
          reservation_id: r.id,
          shipment_item_id: null,
          return_item_id: null,
          reversal_of_id: null,
          actor_staff_id: null,
          operation_key: `exp:watchdog:${r.id}:${randomUUID()}`,
          kind: 'release',
          sellable_delta: 0,
          reserved_delta: -r.quantity,
          quarantine_delta: 0,
          damaged_delta: 0,
          unit_cost: '0.000000',
          reason: '24-hour pending hold expired (watchdog)',
          occurred_at: new Date(),
          created_at: new Date(),
        });
        this.memoryMovements.set(r.variant_id, movList);

        count++;
      }
    }
    return count;
  }
}
