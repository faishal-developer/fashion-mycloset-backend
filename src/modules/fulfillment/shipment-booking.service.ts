import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { allocateLargestRemainder } from '../platform/finance/allocation.util.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
} from '../checkout/checkout.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  ShipmentRecord,
  ShipmentItemRecord,
  ShipmentInput,
  ShipmentPatch,
  ShipmentView,
  ShipmentItemView,
  ShipmentListQuery,
} from './shipment.types.js';

interface MemoryBookingRecord {
  orderId: string;
  courier: string;
  merchantAccount: string;
  deliveryCostMinor: string;
  items: Array<{ orderItemId: string; quantity: number }>;
  shipmentId: string;
}

@Injectable()
export class ShipmentBookingService {
  private readonly logger = new Logger(ShipmentBookingService.name);

  // In-memory fallback stores for testing & disconnected operation
  private readonly memoryShipments = new Map<string, ShipmentRecord>();
  private readonly memoryShipmentItems = new Map<
    string,
    ShipmentItemRecord[]
  >();
  private readonly memoryBookings = new Map<string, MemoryBookingRecord>(); // bookingKey -> MemoryBookingRecord
  private readonly memoryOrders = new Map<string, OrderRecord>();
  private readonly memoryOrderItems = new Map<string, OrderItemRecord[]>();
  private readonly memoryAdjustments = new Map<
    string,
    Array<{ deltaMinor: string }>
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Resets in-memory stores (used in unit/integration test setup).
   */
  clearMemoryStore(): void {
    this.memoryShipments.clear();
    this.memoryShipmentItems.clear();
    this.memoryBookings.clear();
    this.memoryOrders.clear();
    this.memoryOrderItems.clear();
    this.memoryAdjustments.clear();
  }

  /**
   * Records an in-memory cost adjustment delta for effective cost calculation.
   */
  recordMemoryAdjustment(shipmentId: string, deltaMinor: string): void {
    const list = this.memoryAdjustments.get(shipmentId) ?? [];
    list.push({ deltaMinor });
    this.memoryAdjustments.set(shipmentId, list);
  }

  /**
   * Seeds in-memory order for testing.
   */
  seedMemoryOrder(order: OrderRecord, items: OrderItemRecord[]): void {
    this.memoryOrders.set(order.id, { ...order });
    this.memoryOrderItems.set(
      order.id,
      items.map((i) => ({ ...i })),
    );
  }

  /**
   * Gets in-memory order record.
   */
  getMemoryOrder(orderId: string): OrderRecord | undefined {
    return this.memoryOrders.get(orderId);
  }

  /**
   * Gets in-memory order items.
   */
  getMemoryOrderItems(orderId: string): OrderItemRecord[] {
    return this.memoryOrderItems.get(orderId) ?? [];
  }

  /**
   * Seeds in-memory shipment for testing.
   */
  seedMemoryShipment(
    shipment: ShipmentRecord,
    items: ShipmentItemRecord[],
  ): void {
    this.memoryShipments.set(shipment.id, { ...shipment });
    this.memoryShipmentItems.set(
      shipment.id,
      items.map((i) => ({ ...i })),
    );
    this.memoryBookings.set(shipment.booking_key, {
      orderId: shipment.order_id,
      courier: shipment.courier,
      merchantAccount: shipment.merchant_account,
      deliveryCostMinor: shipment.delivery_cost_minor,
      items: items.map((i) => ({
        orderItemId: i.order_item_id,
        quantity: i.quantity,
      })),
      shipmentId: shipment.id,
    });
  }

  /**
   * Gets in-memory shipment record.
   */
  getMemoryShipment(shipmentId: string): ShipmentRecord | undefined {
    return this.memoryShipments.get(shipmentId);
  }

  /**
   * Gets all in-memory shipment records.
   */
  getAllMemoryShipments(): ShipmentRecord[] {
    return Array.from(this.memoryShipments.values());
  }

  /**
   * Gets in-memory shipment items.
   */
  getMemoryShipmentItems(shipmentId: string): ShipmentItemRecord[] {
    return this.memoryShipmentItems.get(shipmentId) ?? [];
  }

  /**
   * 1. Book Manual Shipment
   * POST /api/v1/admin/orders/:orderId/shipments
   * Access: S:delivery.create
   */
  async bookShipment(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string; isReplay: boolean }> {
    if (this.db.isConfigured()) {
      return this.bookShipmentInDatabase(
        orderId,
        ifMatch,
        idempotencyKey,
        input,
        staffAuthority,
      );
    }

    return this.bookShipmentInMemory(
      orderId,
      ifMatch,
      idempotencyKey,
      input,
      staffAuthority,
    );
  }

  /**
   * 2. List Shipments
   * GET /api/v1/admin/shipments
   * Access: S:delivery.view
   */
  async getShipments(
    query: ShipmentListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentView>> {
    const limit = query.limit ?? 20;

    if (this.db.isConfigured()) {
      return this.getShipmentsFromDatabase(query, limit, staffAuthority);
    }

    return this.getShipmentsFromMemory(query, limit, staffAuthority);
  }

  /**
   * 3. Get Shipment by ID
   * GET /api/v1/admin/shipments/:shipmentId
   * Access: S:delivery.view
   */
  async getShipmentById(
    shipmentId: string,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string }> {
    if (this.db.isConfigured()) {
      return this.getShipmentByIdFromDatabase(shipmentId, staffAuthority);
    }

    return this.getShipmentByIdFromMemory(shipmentId, staffAuthority);
  }

  /**
   * 4. PATCH Shipment
   * PATCH /api/v1/admin/shipments/:shipmentId
   * Access: S:delivery.edit (and S:finance.manage if deliveryCostMinor is present)
   */
  async patchShipment(
    shipmentId: string,
    ifMatch: string,
    patch: ShipmentPatch,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string }> {
    if (this.db.isConfigured()) {
      return this.patchShipmentInDatabase(
        shipmentId,
        ifMatch,
        patch,
        staffAuthority,
      );
    }

    return this.patchShipmentInMemory(
      shipmentId,
      ifMatch,
      patch,
      staffAuthority,
    );
  }

  // =========================================================================
  // Database Execution Implementations
  // =========================================================================

  private async bookShipmentInDatabase(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string; isReplay: boolean }> {
    return this.uow.execute(async (ctx) => {
      // Step 1: ADR-007 Idempotency Check on booking_key
      const existingRes = await ctx.client.query<ShipmentRecord>(
        `SELECT * FROM shipments WHERE booking_key = $1 FOR UPDATE;`,
        [idempotencyKey],
      );

      if (existingRes.rowCount && existingRes.rowCount > 0) {
        const existing = existingRes.rows[0];
        const existingItemsRes = await ctx.client.query<ShipmentItemRecord>(
          `SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC;`,
          [existing.id],
        );

        // Verify identical payload
        const merchantAccount = input.merchantAccount ?? 'manual';
        const deliveryCostMinor = input.deliveryCostMinor ?? '0';

        const isSameOrder = existing.order_id === orderId;
        const isSameCourier = existing.courier === input.courier;
        const isSameMerchantAccount =
          existing.merchant_account === merchantAccount;
        const isSameDeliveryCost =
          existing.delivery_cost_minor === deliveryCostMinor;

        const sortedExistingItems = [...existingItemsRes.rows]
          .map((i) => ({ orderItemId: i.order_item_id, quantity: i.quantity }))
          .sort((a, b) => a.orderItemId.localeCompare(b.orderItemId));

        const sortedInputItems = [...input.items]
          .map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity }))
          .sort((a, b) => a.orderItemId.localeCompare(b.orderItemId));

        const isSameItems =
          sortedExistingItems.length === sortedInputItems.length &&
          sortedExistingItems.every(
            (item, idx) =>
              item.orderItemId === sortedInputItems[idx].orderItemId &&
              item.quantity === sortedInputItems[idx].quantity,
          );

        if (
          isSameOrder &&
          isSameCourier &&
          isSameMerchantAccount &&
          isSameDeliveryCost &&
          isSameItems
        ) {
          const view = await this.buildShipmentViewFromDb(
            existing,
            existingItemsRes.rows,
            staffAuthority,
            ctx.client,
          );
          const etag = this.computeShipmentETag(existing);
          return { shipment: view, etag, isReplay: true };
        }

        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'Idempotency key was previously used with different shipment booking parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'A shipment exists for this key with different items, courier, or order.',
            },
          ],
        });
      }

      // Step 2: Canonical Lock Ordering - Lock parent order
      const orderRes = await ctx.client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );

      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order not found with id: ${orderId}`,
        });
      }

      const order = orderRes.rows[0];

      // Step 3: Validate If-Match against current order revision
      const currentOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        BigInt(order.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentOrderETag);

      // Step 4: Validate Order Status
      if (order.fulfillment_status === 'cancelled') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cannot book shipment for a cancelled order.',
          details: [
            {
              field: 'fulfillmentStatus',
              code: 'ORDER_CANCELLED',
              message: 'Order is cancelled.',
            },
          ],
        });
      }

      if (order.fulfillment_status === 'pending') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Cannot book shipment for a pending order. Order must be confirmed first.',
          details: [
            {
              field: 'fulfillmentStatus',
              code: 'ORDER_NOT_CONFIRMED',
              message: 'Order must be confirmed before shipment booking.',
            },
          ],
        });
      }

      // Step 5: Lock all order items in ascending UUID order
      const orderItemsRes = await ctx.client.query<OrderItemRecord>(
        `SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC FOR UPDATE;`,
        [orderId],
      );

      const orderItemsMap = new Map<string, OrderItemRecord>();
      for (const oi of orderItemsRes.rows) {
        orderItemsMap.set(oi.id, oi);
      }

      // Step 6: Lock active existing shipments & shipment items
      const activeShipmentItemsRes = await ctx.client.query<ShipmentItemRecord>(
        `SELECT si.*
         FROM shipment_items si
         JOIN shipments s ON s.id = si.shipment_id
         WHERE s.order_id = $1 AND s.status != 'cancelled'
         ORDER BY si.id ASC
         FOR UPDATE;`,
        [orderId],
      );

      // Group previously allocated quantities and amounts
      const allocatedQtyPerItem = new Map<string, number>();
      const allocatedMerchandisePerItem = new Map<string, bigint>();
      const allocatedDiscountPerItem = new Map<string, bigint>();
      const allocatedTaxPerItem = new Map<string, bigint>();
      let totalAllocatedDeliveryRevenue = 0n;
      let totalPreviouslyAllocatedUnits = 0;

      for (const si of activeShipmentItemsRes.rows) {
        allocatedQtyPerItem.set(
          si.order_item_id,
          (allocatedQtyPerItem.get(si.order_item_id) ?? 0) + si.quantity,
        );
        allocatedMerchandisePerItem.set(
          si.order_item_id,
          (allocatedMerchandisePerItem.get(si.order_item_id) ?? 0n) +
            BigInt(si.merchandise_minor),
        );
        allocatedDiscountPerItem.set(
          si.order_item_id,
          (allocatedDiscountPerItem.get(si.order_item_id) ?? 0n) +
            BigInt(si.discount_minor),
        );
        allocatedTaxPerItem.set(
          si.order_item_id,
          (allocatedTaxPerItem.get(si.order_item_id) ?? 0n) +
            BigInt(si.tax_minor),
        );
        totalAllocatedDeliveryRevenue += BigInt(si.delivery_revenue_minor);
        totalPreviouslyAllocatedUnits += si.quantity;
      }

      // Total ordered units across entire order
      const totalOrderedUnits = orderItemsRes.rows.reduce(
        (acc, oi) => acc + oi.quantity,
        0,
      );
      const remainingUnshippedUnits =
        totalOrderedUnits - totalPreviouslyAllocatedUnits;

      const orderDeliveryMinor = BigInt(
        (order as any).delivery_charge_minor ??
          (order as any).delivery_minor ??
          '0',
      );
      const remainingDeliveryRevenue =
        orderDeliveryMinor - totalAllocatedDeliveryRevenue;

      // Step 7: Check Quantity Eligibility and Calculate Allocations
      const requestedTotalUnits = input.items.reduce(
        (acc, item) => acc + item.quantity,
        0,
      );

      if (requestedTotalUnits > remainingUnshippedUnits) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Total requested shipment units exceed remaining unshipped order units.',
          details: [
            {
              field: 'items',
              code: 'QUANTITY_EXCEEDED',
              message: `Requested ${requestedTotalUnits} units, but only ${remainingUnshippedUnits} remain unshipped.`,
            },
          ],
        });
      }

      // Compute total delivery revenue to allocate to this shipment
      let shipmentDeliveryRevenue = 0n;
      if (requestedTotalUnits === remainingUnshippedUnits) {
        // Final shipment takes the entire remaining delivery revenue
        shipmentDeliveryRevenue = remainingDeliveryRevenue;
      } else if (remainingUnshippedUnits > 0) {
        // Proportional share across remaining units
        shipmentDeliveryRevenue =
          (remainingDeliveryRevenue * BigInt(requestedTotalUnits)) /
          BigInt(remainingUnshippedUnits);
      }

      // Distribute shipmentDeliveryRevenue across the shipment items using allocateLargestRemainder
      const deliveryAllocationResults = allocateLargestRemainder(
        shipmentDeliveryRevenue.toString(),
        input.items.map((item, idx) => {
          const oi = orderItemsMap.get(item.orderItemId);
          return {
            id: item.orderItemId,
            lineNumber: oi?.line_number ?? idx + 1,
            ordinal: idx + 1,
            baseAmount: '0',
            quantity: item.quantity,
          };
        }),
      );

      const deliveryRevenueMap = new Map<string, string>();
      for (const res of deliveryAllocationResults) {
        deliveryRevenueMap.set(res.id, res.allocatedMinor);
      }

      // Process line allocations
      interface ComputedItemAllocation {
        orderItemId: string;
        quantity: number;
        merchandiseMinor: string;
        discountMinor: string;
        taxMinor: string;
        deliveryRevenueMinor: string;
      }

      const computedItems: ComputedItemAllocation[] = [];

      for (const item of input.items) {
        const oi = orderItemsMap.get(item.orderItemId);
        if (!oi) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Order item '${item.orderItemId}' does not belong to order '${orderId}'.`,
            details: [
              {
                field: 'orderItemId',
                code: 'INVALID_ORDER_ITEM',
                message: 'Item not found in order.',
              },
            ],
          });
        }

        const prevAllocatedQty = allocatedQtyPerItem.get(item.orderItemId) ?? 0;
        const remainingQty = oi.quantity - prevAllocatedQty;

        if (item.quantity > remainingQty) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Requested quantity for item '${item.orderItemId}' exceeds eligible unshipped quantity.`,
            details: [
              {
                field: 'quantity',
                code: 'QUANTITY_EXCEEDED',
                message: `Requested ${item.quantity}, remaining eligible ${remainingQty}.`,
              },
            ],
          });
        }

        const prevMerchandise =
          allocatedMerchandisePerItem.get(item.orderItemId) ?? 0n;
        const prevDiscount =
          allocatedDiscountPerItem.get(item.orderItemId) ?? 0n;
        const prevTax = allocatedTaxPerItem.get(item.orderItemId) ?? 0n;

        const remainingMerchandise =
          BigInt(oi.line_subtotal_minor) - prevMerchandise;
        const remainingDiscount = BigInt(oi.discount_minor) - prevDiscount;
        const remainingTax = BigInt(oi.tax_minor) - prevTax;

        let merchandiseMinor: string;
        let discountMinor: string;
        let taxMinor: string;

        if (item.quantity === remainingQty) {
          // Final line allocation takes exact remaining amounts
          merchandiseMinor = remainingMerchandise.toString();
          discountMinor = remainingDiscount.toString();
          taxMinor = remainingTax.toString();
        } else {
          // Proportional allocation
          merchandiseMinor = (
            (BigInt(oi.line_subtotal_minor) * BigInt(item.quantity)) /
            BigInt(oi.quantity)
          ).toString();
          discountMinor = (
            (BigInt(oi.discount_minor) * BigInt(item.quantity)) /
            BigInt(oi.quantity)
          ).toString();
          taxMinor = (
            (BigInt(oi.tax_minor) * BigInt(item.quantity)) /
            BigInt(oi.quantity)
          ).toString();
        }

        const deliveryRevenueMinor =
          deliveryRevenueMap.get(item.orderItemId) ?? '0';

        computedItems.push({
          orderItemId: item.orderItemId,
          quantity: item.quantity,
          merchandiseMinor,
          discountMinor,
          taxMinor,
          deliveryRevenueMinor,
        });
      }

      // Step 8: Validate Tracking Number Uniqueness if provided
      const merchantAccount = input.merchantAccount ?? 'manual';
      if (input.trackingNumber) {
        const trackingCheck = await ctx.client.query<{ count: string }>(
          `SELECT COUNT(*)::text as count FROM shipments
           WHERE courier = $1 AND merchant_account = $2 AND tracking_number = $3;`,
          [input.courier, merchantAccount, input.trackingNumber],
        );

        if (parseInt(trackingCheck.rows[0]?.count ?? '0', 10) > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
            message:
              'Tracking number is already in use for this courier and merchant account.',
            details: [
              {
                field: 'trackingNumber',
                code: 'TRACKING_NUMBER_IN_USE',
                message:
                  'A shipment already exists with this courier, merchant account, and tracking number.',
              },
            ],
          });
        }
      }

      // Step 9: Derive codExpectedMinor if not provided
      let codExpectedMinor: string;
      if (input.codExpectedMinor !== undefined) {
        codExpectedMinor = input.codExpectedMinor;
      } else {
        if (order.payment_status === 'paid') {
          codExpectedMinor = '0';
        } else {
          // Sum payable for this shipment = sum(merchandise - discount + tax + delivery_revenue)
          let shipmentPayable = 0n;
          for (const item of computedItems) {
            shipmentPayable +=
              BigInt(item.merchandiseMinor) -
              BigInt(item.discountMinor) +
              BigInt(item.taxMinor) +
              BigInt(item.deliveryRevenueMinor);
          }
          codExpectedMinor = shipmentPayable.toString();
        }
      }

      // Step 10: Insert Shipment Record
      const shipmentId = randomUUID();
      const deliveryCostMinor = input.deliveryCostMinor ?? '0';

      const insertShipmentSql = `
        INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key, tracking_number,
          status, delivery_cost_minor, cod_expected_minor, shipped_at, delivered_at,
          delivery_cost_posted_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'booked', $7, $8, NULL, NULL, NULL, NOW(), NOW()
        ) RETURNING *;
      `;

      const shipmentRes = await ctx.client.query<ShipmentRecord>(
        insertShipmentSql,
        [
          shipmentId,
          orderId,
          input.courier,
          merchantAccount,
          idempotencyKey,
          input.trackingNumber ?? null,
          deliveryCostMinor,
          codExpectedMinor,
        ],
      );

      const createdShipment = shipmentRes.rows[0];

      // Step 11: Insert Shipment Items
      const createdItems: ShipmentItemRecord[] = [];
      for (const item of computedItems) {
        const itemId = randomUUID();
        const insertItemSql = `
          INSERT INTO shipment_items (
            id, shipment_id, order_item_id, quantity, unit_cost,
            merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor, created_at
          ) VALUES (
            $1, $2, $3, $4, NULL, $5, $6, $7, $8, NOW()
          ) RETURNING *;
        `;

        const itemRes = await ctx.client.query<ShipmentItemRecord>(
          insertItemSql,
          [
            itemId,
            shipmentId,
            item.orderItemId,
            item.quantity,
            item.merchandiseMinor,
            item.discountMinor,
            item.taxMinor,
            item.deliveryRevenueMinor,
          ],
        );
        createdItems.push(itemRes.rows[0]);
      }

      // Step 12: Bump Parent Order Revision
      const newOrderRevision = BigInt(order.revision) + 1n;
      await ctx.client.query(
        `UPDATE orders SET revision = $1, updated_at = NOW() WHERE id = $2;`,
        [newOrderRevision, order.id],
      );

      // Step 13: Transactional Audit Log & Outbox Event
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ orderId, input, idempotencyKey }))
        .digest('hex');

      ctx.recordAudit({
        actorSnapshot: {
          type: 'staff',
          id: staffAuthority.staffId || 'system-staff',
          role: staffAuthority.roleCode || 'admin',
        },
        action: 'shipment.book',
        resourceType: 'shipment',
        resourceIdentity: shipmentId,
        afterRedacted: {
          orderId,
          courier: input.courier,
          trackingNumber: input.trackingNumber ?? null,
          itemsCount: input.items.length,
          totalUnits: requestedTotalUnits,
          deliveryCostMinor,
          codExpectedMinor,
        },
        correlationId: idempotencyKey,
      });

      ctx.recordOutbox({
        eventKey: `${idempotencyKey}:booked`,
        topic: 'shipments.booked',
        aggregateType: 'shipment',
        aggregateIdentity: shipmentId,
        payload: {
          shipmentId,
          orderId,
          courier: input.courier,
          trackingNumber: input.trackingNumber ?? null,
          status: 'booked',
          items: createdItems.map((i) => ({
            shipmentItemId: i.id,
            orderItemId: i.order_item_id,
            quantity: i.quantity,
          })),
          requestReceipt: {
            operation: 'shipment.book',
            requestHash,
            resourceId: shipmentId,
            actorScopeHash: createHash('sha256')
              .update(staffAuthority.staffId || 'staff')
              .digest('hex'),
          },
        },
      });

      // Step 14: Build ShipmentView & ETag
      const view = await this.buildShipmentViewFromDb(
        createdShipment,
        createdItems,
        staffAuthority,
        ctx.client,
      );
      const etag = this.computeShipmentETag(createdShipment);

      return {
        shipment: view,
        etag,
        isReplay: false,
      };
    });
  }

  private async getShipmentsFromDatabase(
    query: ShipmentListQuery,
    limit: number,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentView>> {
    let lastCreatedAt: string | null = null;
    let lastId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'shipments:desc',
      });
      lastCreatedAt =
        decoded.lastValue !== null ? String(decoded.lastValue) : null;
      lastId = decoded.lastId;
    }

    const conditions: string[] = ['1=1'];
    const params: unknown[] = [];
    let pIdx = 1;

    if (query.orderId) {
      conditions.push(`order_id = $${pIdx++}`);
      params.push(query.orderId);
    }

    if (query.status) {
      conditions.push(`status = $${pIdx++}`);
      params.push(query.status);
    }

    if (query.courier) {
      conditions.push(`courier = $${pIdx++}`);
      params.push(query.courier);
    }

    if (lastCreatedAt && lastId) {
      conditions.push(
        `(created_at < $${pIdx} OR (created_at = $${pIdx} AND id < $${pIdx + 1}))`,
      );
      params.push(lastCreatedAt, lastId);
      pIdx += 2;
    }

    params.push(limit + 1);

    const sql = `
      SELECT * FROM shipments
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${pIdx};
    `;

    const res = await this.db.query<ShipmentRecord>(sql, params);
    const hasMore = res.rows.length > limit;
    const records = hasMore ? res.rows.slice(0, limit) : res.rows;

    let nextCursor: string | null = null;
    if (hasMore && records.length > 0) {
      const last = records[records.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'shipments:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
      });
    }

    const views: ShipmentView[] = [];
    for (const rec of records) {
      const itemsRes = await this.db.query<ShipmentItemRecord>(
        `SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC;`,
        [rec.id],
      );
      const view = await this.buildShipmentViewFromDb(
        rec,
        itemsRes.rows,
        staffAuthority,
      );
      views.push(view);
    }

    return {
      data: views,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private async getShipmentByIdFromDatabase(
    shipmentId: string,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string }> {
    const res = await this.db.query<ShipmentRecord>(
      `SELECT * FROM shipments WHERE id = $1;`,
      [shipmentId],
    );

    if (!res.rowCount || res.rowCount === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    const shipment = res.rows[0];
    const itemsRes = await this.db.query<ShipmentItemRecord>(
      `SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC;`,
      [shipmentId],
    );

    const view = await this.buildShipmentViewFromDb(
      shipment,
      itemsRes.rows,
      staffAuthority,
    );
    const etag = this.computeShipmentETag(shipment);

    return { shipment: view, etag };
  }

  private async patchShipmentInDatabase(
    shipmentId: string,
    ifMatch: string,
    patch: ShipmentPatch,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string }> {
    return this.uow.execute(async (ctx) => {
      // Step 1: Lock shipment row
      const shipmentRes = await ctx.client.query<ShipmentRecord>(
        `SELECT * FROM shipments WHERE id = $1 FOR UPDATE;`,
        [shipmentId],
      );

      if (!shipmentRes.rowCount || shipmentRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Shipment not found with id: ${shipmentId}`,
        });
      }

      const shipment = shipmentRes.rows[0];

      // Step 2: Validate If-Match against current shipment ETag
      const currentETag = this.computeShipmentETag(shipment);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // Step 3: Validate deliveryCostMinor constraints
      if (patch.deliveryCostMinor !== undefined) {
        if (!staffAuthority.hasPermission('finance.manage')) {
          throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
            message:
              'Editing shipment delivery cost requires finance.manage permission.',
            details: [
              {
                field: 'deliveryCostMinor',
                code: 'PERMISSION_DENIED',
                message: 'Requires finance.manage authority.',
              },
            ],
          });
        }

        if (shipment.delivery_cost_posted_at !== null) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'deliveryCostMinor cannot be modified after delivery cost has posted. Use /cost-adjustments.',
            details: [
              {
                field: 'deliveryCostMinor',
                code: 'DELIVERY_COST_ALREADY_POSTED',
                message:
                  'Posted delivery costs are immutable; use append-only cost adjustments.',
              },
            ],
          });
        }
      }

      // Step 4: Validate courier and merchantAccount immutability post-dispatch
      const isDispatched =
        shipment.status !== 'pending' && shipment.status !== 'booked';
      if (isDispatched) {
        if (patch.courier !== undefined && patch.courier !== shipment.courier) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'courier cannot be changed after shipment dispatch.',
            details: [
              {
                field: 'courier',
                code: 'DISPATCHED_SHIPMENT_IMMUTABLE',
                message: 'Dispatched shipments cannot modify courier.',
              },
            ],
          });
        }

        if (
          patch.merchantAccount !== undefined &&
          patch.merchantAccount !== shipment.merchant_account
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'merchantAccount cannot be changed after shipment dispatch.',
            details: [
              {
                field: 'merchantAccount',
                code: 'DISPATCHED_SHIPMENT_IMMUTABLE',
                message: 'Dispatched shipments cannot modify merchantAccount.',
              },
            ],
          });
        }
      }

      // Step 5: Check unique tracking number if updating trackingNumber or courier
      const targetCourier = patch.courier ?? shipment.courier;
      const targetMerchant = patch.merchantAccount ?? shipment.merchant_account;
      const targetTracking =
        patch.trackingNumber !== undefined
          ? patch.trackingNumber
          : shipment.tracking_number;

      if (targetTracking) {
        const trackingCheck = await ctx.client.query<{ count: string }>(
          `SELECT COUNT(*)::text as count FROM shipments
           WHERE courier = $1 AND merchant_account = $2 AND tracking_number = $3 AND id != $4;`,
          [targetCourier, targetMerchant, targetTracking, shipmentId],
        );

        if (parseInt(trackingCheck.rows[0]?.count ?? '0', 10) > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
            message:
              'Tracking number is already in use for this courier and merchant account.',
            details: [
              {
                field: 'trackingNumber',
                code: 'TRACKING_NUMBER_IN_USE',
                message:
                  'A shipment already exists with this courier, merchant account, and tracking number.',
              },
            ],
          });
        }
      }

      // Step 6: Update shipment record
      const updatedCourier = patch.courier ?? shipment.courier;
      const updatedMerchant =
        patch.merchantAccount ?? shipment.merchant_account;
      const updatedTracking =
        patch.trackingNumber !== undefined
          ? patch.trackingNumber
          : shipment.tracking_number;
      const updatedCost =
        patch.deliveryCostMinor ?? shipment.delivery_cost_minor;

      const updateSql = `
        UPDATE shipments
        SET courier = $1,
            merchant_account = $2,
            tracking_number = $3,
            delivery_cost_minor = $4,
            updated_at = NOW()
        WHERE id = $5
        RETURNING *;
      `;

      const updateRes = await ctx.client.query<ShipmentRecord>(updateSql, [
        updatedCourier,
        updatedMerchant,
        updatedTracking,
        updatedCost,
        shipmentId,
      ]);

      const updatedShipment = updateRes.rows[0];

      // Step 7: Record Audit Log & Outbox
      ctx.recordAudit({
        actorSnapshot: {
          type: 'staff',
          id: staffAuthority.staffId || 'system-staff',
          role: staffAuthority.roleCode || 'admin',
        },
        action: 'shipment.patch',
        resourceType: 'shipment',
        resourceIdentity: shipmentId,
        beforeRedacted: {
          courier: shipment.courier,
          merchantAccount: shipment.merchant_account,
          trackingNumber: shipment.tracking_number,
          deliveryCostMinor: shipment.delivery_cost_minor,
        },
        afterRedacted: {
          courier: updatedCourier,
          merchantAccount: updatedMerchant,
          trackingNumber: updatedTracking,
          deliveryCostMinor: updatedCost,
          reason: patch.reason,
        },
        reason: patch.reason,
        correlationId: `${shipmentId}:patch:${Date.now()}`,
      });

      ctx.recordOutbox({
        eventKey: `${shipmentId}:${randomUUID()}`,
        topic: 'shipments.patched',
        aggregateType: 'shipment',
        aggregateIdentity: shipmentId,
        payload: {
          shipmentId,
          orderId: shipment.order_id,
          courier: updatedCourier,
          trackingNumber: updatedTracking,
          deliveryCostMinor: updatedCost,
          reason: patch.reason,
          actorStaffId: staffAuthority.staffId ?? null,
        },
      });

      const itemsRes = await ctx.client.query<ShipmentItemRecord>(
        `SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC;`,
        [shipmentId],
      );

      const view = await this.buildShipmentViewFromDb(
        updatedShipment,
        itemsRes.rows,
        staffAuthority,
        ctx.client,
      );
      const etag = this.computeShipmentETag(updatedShipment);

      return { shipment: view, etag };
    });
  }

  // =========================================================================
  // In-Memory Execution Implementations (Fast & Standalone Unit Testing)
  // =========================================================================

  private async bookShipmentInMemory(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ shipment: ShipmentView; etag: string; isReplay: boolean }> {
    // 1. Check Idempotency Replay
    const existingBooking = this.memoryBookings.get(idempotencyKey);
    if (existingBooking) {
      const merchantAccount = input.merchantAccount ?? 'manual';
      const deliveryCostMinor = input.deliveryCostMinor ?? '0';

      const isSameOrder = existingBooking.orderId === orderId;
      const isSameCourier = existingBooking.courier === input.courier;
      const isSameMerchantAccount =
        existingBooking.merchantAccount === merchantAccount;
      const isSameDeliveryCost =
        existingBooking.deliveryCostMinor === deliveryCostMinor;

      const sortedExisting = [...existingBooking.items].sort((a, b) =>
        a.orderItemId.localeCompare(b.orderItemId),
      );
      const sortedInput = [...input.items].sort((a, b) =>
        a.orderItemId.localeCompare(b.orderItemId),
      );

      const isSameItems =
        sortedExisting.length === sortedInput.length &&
        sortedExisting.every(
          (item, idx) =>
            item.orderItemId === sortedInput[idx].orderItemId &&
            item.quantity === sortedInput[idx].quantity,
        );

      if (
        isSameOrder &&
        isSameCourier &&
        isSameMerchantAccount &&
        isSameDeliveryCost &&
        isSameItems
      ) {
        const shipment = this.memoryShipments.get(existingBooking.shipmentId)!;
        const items =
          this.memoryShipmentItems.get(existingBooking.shipmentId) ?? [];
        const view = this.buildShipmentViewFromMemory(
          shipment,
          items,
          staffAuthority,
        );
        const etag = this.computeShipmentETag(shipment);
        return { shipment: view, etag, isReplay: true };
      }

      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message:
          'Idempotency key was previously used with different shipment booking parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message:
              'A shipment exists for this key with different items, courier, or order.',
          },
        ],
      });
    }

    // 2. Fetch parent order
    const order = this.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
      });
    }

    // 3. Check If-Match against parent order revision
    const currentOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    this.etagService.validateIfMatch(ifMatch, currentOrderETag);

    // 4. Validate Order Status
    if (order.fulfillment_status === 'cancelled') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot book shipment for a cancelled order.',
        details: [
          {
            field: 'fulfillmentStatus',
            code: 'ORDER_CANCELLED',
            message: 'Order is cancelled.',
          },
        ],
      });
    }

    if (order.fulfillment_status === 'pending') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Cannot book shipment for a pending order. Order must be confirmed first.',
        details: [
          {
            field: 'fulfillmentStatus',
            code: 'ORDER_NOT_CONFIRMED',
            message: 'Order must be confirmed before shipment booking.',
          },
        ],
      });
    }

    // 5. Fetch order items
    const orderItems = this.getMemoryOrderItems(orderId);
    const orderItemsMap = new Map<string, OrderItemRecord>();
    for (const oi of orderItems) {
      orderItemsMap.set(oi.id, oi);
    }

    // 6. Active prior shipment items for this order
    const activeShipmentItems: ShipmentItemRecord[] = [];
    for (const s of this.memoryShipments.values()) {
      if (s.order_id === orderId && s.status !== 'cancelled') {
        const sItems = this.memoryShipmentItems.get(s.id) ?? [];
        activeShipmentItems.push(...sItems);
      }
    }

    const allocatedQtyPerItem = new Map<string, number>();
    const allocatedMerchandisePerItem = new Map<string, bigint>();
    const allocatedDiscountPerItem = new Map<string, bigint>();
    const allocatedTaxPerItem = new Map<string, bigint>();
    let totalAllocatedDeliveryRevenue = 0n;
    let totalPreviouslyAllocatedUnits = 0;

    for (const si of activeShipmentItems) {
      allocatedQtyPerItem.set(
        si.order_item_id,
        (allocatedQtyPerItem.get(si.order_item_id) ?? 0) + si.quantity,
      );
      allocatedMerchandisePerItem.set(
        si.order_item_id,
        (allocatedMerchandisePerItem.get(si.order_item_id) ?? 0n) +
          BigInt(si.merchandise_minor),
      );
      allocatedDiscountPerItem.set(
        si.order_item_id,
        (allocatedDiscountPerItem.get(si.order_item_id) ?? 0n) +
          BigInt(si.discount_minor),
      );
      allocatedTaxPerItem.set(
        si.order_item_id,
        (allocatedTaxPerItem.get(si.order_item_id) ?? 0n) +
          BigInt(si.tax_minor),
      );
      totalAllocatedDeliveryRevenue += BigInt(si.delivery_revenue_minor);
      totalPreviouslyAllocatedUnits += si.quantity;
    }

    const totalOrderedUnits = orderItems.reduce(
      (acc, oi) => acc + oi.quantity,
      0,
    );
    const remainingUnshippedUnits =
      totalOrderedUnits - totalPreviouslyAllocatedUnits;

    const orderDeliveryMinor = BigInt(
      (order as any).delivery_charge_minor ??
        (order as any).delivery_minor ??
        '0',
    );
    const remainingDeliveryRevenue =
      orderDeliveryMinor - totalAllocatedDeliveryRevenue;

    const requestedTotalUnits = input.items.reduce(
      (acc, item) => acc + item.quantity,
      0,
    );

    if (requestedTotalUnits > remainingUnshippedUnits) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Total requested shipment units exceed remaining unshipped order units.',
        details: [
          {
            field: 'items',
            code: 'QUANTITY_EXCEEDED',
            message: `Requested ${requestedTotalUnits} units, but only ${remainingUnshippedUnits} remain unshipped.`,
          },
        ],
      });
    }

    let shipmentDeliveryRevenue = 0n;
    if (requestedTotalUnits === remainingUnshippedUnits) {
      shipmentDeliveryRevenue = remainingDeliveryRevenue;
    } else if (remainingUnshippedUnits > 0) {
      shipmentDeliveryRevenue =
        (remainingDeliveryRevenue * BigInt(requestedTotalUnits)) /
        BigInt(remainingUnshippedUnits);
    }

    const deliveryAllocationResults = allocateLargestRemainder(
      shipmentDeliveryRevenue.toString(),
      input.items.map((item, idx) => {
        const oi = orderItemsMap.get(item.orderItemId);
        return {
          id: item.orderItemId,
          lineNumber: oi?.line_number ?? idx + 1,
          ordinal: idx + 1,
          baseAmount: '0',
          quantity: item.quantity,
        };
      }),
    );

    const deliveryRevenueMap = new Map<string, string>();
    for (const res of deliveryAllocationResults) {
      deliveryRevenueMap.set(res.id, res.allocatedMinor);
    }

    const computedItems: Array<{
      orderItemId: string;
      quantity: number;
      merchandiseMinor: string;
      discountMinor: string;
      taxMinor: string;
      deliveryRevenueMinor: string;
    }> = [];

    for (const item of input.items) {
      const oi = orderItemsMap.get(item.orderItemId);
      if (!oi) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Order item '${item.orderItemId}' does not belong to order '${orderId}'.`,
          details: [
            {
              field: 'orderItemId',
              code: 'INVALID_ORDER_ITEM',
              message: 'Item not found in order.',
            },
          ],
        });
      }

      const prevAllocatedQty = allocatedQtyPerItem.get(item.orderItemId) ?? 0;
      const remainingQty = oi.quantity - prevAllocatedQty;

      if (item.quantity > remainingQty) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Requested quantity for item '${item.orderItemId}' exceeds eligible unshipped quantity.`,
          details: [
            {
              field: 'quantity',
              code: 'QUANTITY_EXCEEDED',
              message: `Requested ${item.quantity}, remaining eligible ${remainingQty}.`,
            },
          ],
        });
      }

      const prevMerchandise =
        allocatedMerchandisePerItem.get(item.orderItemId) ?? 0n;
      const prevDiscount = allocatedDiscountPerItem.get(item.orderItemId) ?? 0n;
      const prevTax = allocatedTaxPerItem.get(item.orderItemId) ?? 0n;

      const rawSubtotal =
        (oi as any).line_subtotal_minor ?? (oi as any).total_minor ?? '0';
      const remainingMerchandise = BigInt(rawSubtotal) - prevMerchandise;
      const remainingDiscount = BigInt(oi.discount_minor ?? '0') - prevDiscount;
      const remainingTax = BigInt(oi.tax_minor ?? '0') - prevTax;

      let merchandiseMinor: string;
      let discountMinor: string;
      let taxMinor: string;

      if (item.quantity === remainingQty) {
        merchandiseMinor = remainingMerchandise.toString();
        discountMinor = remainingDiscount.toString();
        taxMinor = remainingTax.toString();
      } else {
        merchandiseMinor = (
          (BigInt(rawSubtotal) * BigInt(item.quantity)) /
          BigInt(oi.quantity)
        ).toString();
        discountMinor = (
          (BigInt(oi.discount_minor ?? '0') * BigInt(item.quantity)) /
          BigInt(oi.quantity)
        ).toString();
        taxMinor = (
          (BigInt(oi.tax_minor ?? '0') * BigInt(item.quantity)) /
          BigInt(oi.quantity)
        ).toString();
      }

      const deliveryRevenueMinor =
        deliveryRevenueMap.get(item.orderItemId) ?? '0';

      computedItems.push({
        orderItemId: item.orderItemId,
        quantity: item.quantity,
        merchandiseMinor,
        discountMinor,
        taxMinor,
        deliveryRevenueMinor,
      });
    }

    const merchantAccount = input.merchantAccount ?? 'manual';
    if (input.trackingNumber) {
      for (const s of this.memoryShipments.values()) {
        if (
          s.courier === input.courier &&
          s.merchant_account === merchantAccount &&
          s.tracking_number === input.trackingNumber
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
            message:
              'Tracking number is already in use for this courier and merchant account.',
            details: [
              {
                field: 'trackingNumber',
                code: 'TRACKING_NUMBER_IN_USE',
                message:
                  'A shipment already exists with this courier, merchant account, and tracking number.',
              },
            ],
          });
        }
      }
    }

    let codExpectedMinor: string;
    if (input.codExpectedMinor !== undefined) {
      codExpectedMinor = input.codExpectedMinor;
    } else {
      if (order.payment_status === 'paid') {
        codExpectedMinor = '0';
      } else {
        let shipmentPayable = 0n;
        for (const item of computedItems) {
          shipmentPayable +=
            BigInt(item.merchandiseMinor) -
            BigInt(item.discountMinor) +
            BigInt(item.taxMinor) +
            BigInt(item.deliveryRevenueMinor);
        }
        codExpectedMinor = shipmentPayable.toString();
      }
    }

    const shipmentId = randomUUID();
    const deliveryCostMinor = input.deliveryCostMinor ?? '0';
    const nowIso = new Date().toISOString();

    const shipmentRecord: ShipmentRecord = {
      id: shipmentId,
      order_id: orderId,
      courier: input.courier,
      merchant_account: merchantAccount,
      booking_key: idempotencyKey,
      tracking_number: input.trackingNumber ?? null,
      status: 'booked',
      delivery_cost_minor: deliveryCostMinor,
      cod_expected_minor: codExpectedMinor,
      shipped_at: null,
      delivered_at: null,
      delivery_cost_posted_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const itemRecords: ShipmentItemRecord[] = computedItems.map((item) => ({
      id: randomUUID(),
      shipment_id: shipmentId,
      order_item_id: item.orderItemId,
      quantity: item.quantity,
      unit_cost: null,
      merchandise_minor: item.merchandiseMinor,
      discount_minor: item.discountMinor,
      tax_minor: item.taxMinor,
      delivery_revenue_minor: item.deliveryRevenueMinor,
      created_at: nowIso,
    }));

    // Save in memory
    this.memoryShipments.set(shipmentId, shipmentRecord);
    this.memoryShipmentItems.set(shipmentId, itemRecords);
    this.memoryBookings.set(idempotencyKey, {
      orderId,
      courier: input.courier,
      merchantAccount,
      deliveryCostMinor,
      items: input.items.map((i) => ({ ...i })),
      shipmentId,
    });

    // Bump parent order revision in memory
    order.revision = (BigInt(order.revision) + 1n).toString();
    order.updated_at = nowIso;

    const view = this.buildShipmentViewFromMemory(
      shipmentRecord,
      itemRecords,
      staffAuthority,
    );
    const etag = this.computeShipmentETag(shipmentRecord);

    return {
      shipment: view,
      etag,
      isReplay: false,
    };
  }

  private getShipmentsFromMemory(
    query: ShipmentListQuery,
    limit: number,
    staffAuthority: EffectiveStaffAuthority,
  ): Page<ShipmentView> {
    let list = Array.from(this.memoryShipments.values());

    if (query.orderId) {
      list = list.filter((s) => s.order_id === query.orderId);
    }
    if (query.status) {
      list = list.filter((s) => s.status === query.status);
    }
    if (query.courier) {
      list = list.filter((s) => s.courier === query.courier);
    }

    list.sort((a, b) => {
      const timeA = new Date(a.created_at).getTime();
      const timeB = new Date(b.created_at).getTime();
      if (timeB !== timeA) return timeB - timeA;
      return b.id.localeCompare(a.id);
    });

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'shipments:desc',
      });
      const cursorTime = decoded.lastValue
        ? new Date(String(decoded.lastValue)).getTime()
        : null;
      const cursorId = decoded.lastId;

      if (cursorTime !== null && cursorId) {
        list = list.filter((s) => {
          const sTime = new Date(s.created_at).getTime();
          if (sTime < cursorTime) return true;
          if (sTime === cursorTime && s.id < cursorId) return true;
          return false;
        });
      }
    }

    const hasMore = list.length > limit;
    const records = hasMore ? list.slice(0, limit) : list;

    let nextCursor: string | null = null;
    if (hasMore && records.length > 0) {
      const last = records[records.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'shipments:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
      });
    }

    const views = records.map((s) => {
      const items = this.memoryShipmentItems.get(s.id) ?? [];
      return this.buildShipmentViewFromMemory(s, items, staffAuthority);
    });

    return {
      data: views,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private getShipmentByIdFromMemory(
    shipmentId: string,
    staffAuthority: EffectiveStaffAuthority,
  ): { shipment: ShipmentView; etag: string } {
    const shipment = this.memoryShipments.get(shipmentId);
    if (!shipment) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    const items = this.memoryShipmentItems.get(shipmentId) ?? [];
    const view = this.buildShipmentViewFromMemory(
      shipment,
      items,
      staffAuthority,
    );
    const etag = this.computeShipmentETag(shipment);

    return { shipment: view, etag };
  }

  private patchShipmentInMemory(
    shipmentId: string,
    ifMatch: string,
    patch: ShipmentPatch,
    staffAuthority: EffectiveStaffAuthority,
  ): { shipment: ShipmentView; etag: string } {
    const shipment = this.memoryShipments.get(shipmentId);
    if (!shipment) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    // Validate If-Match
    const currentETag = this.computeShipmentETag(shipment);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    // Validate deliveryCostMinor constraints
    if (patch.deliveryCostMinor !== undefined) {
      if (!staffAuthority.hasPermission('finance.manage')) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Editing shipment delivery cost requires finance.manage permission.',
          details: [
            {
              field: 'deliveryCostMinor',
              code: 'PERMISSION_DENIED',
              message: 'Requires finance.manage authority.',
            },
          ],
        });
      }

      if (shipment.delivery_cost_posted_at !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'deliveryCostMinor cannot be modified after delivery cost has posted. Use /cost-adjustments.',
          details: [
            {
              field: 'deliveryCostMinor',
              code: 'DELIVERY_COST_ALREADY_POSTED',
              message:
                'Posted delivery costs are immutable; use append-only cost adjustments.',
            },
          ],
        });
      }
    }

    // Validate courier and merchantAccount immutability post-dispatch
    const isDispatched =
      shipment.status !== 'pending' && shipment.status !== 'booked';
    if (isDispatched) {
      if (patch.courier !== undefined && patch.courier !== shipment.courier) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'courier cannot be changed after shipment dispatch.',
          details: [
            {
              field: 'courier',
              code: 'DISPATCHED_SHIPMENT_IMMUTABLE',
              message: 'Dispatched shipments cannot modify courier.',
            },
          ],
        });
      }

      if (
        patch.merchantAccount !== undefined &&
        patch.merchantAccount !== shipment.merchant_account
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'merchantAccount cannot be changed after shipment dispatch.',
          details: [
            {
              field: 'merchantAccount',
              code: 'DISPATCHED_SHIPMENT_IMMUTABLE',
              message: 'Dispatched shipments cannot modify merchantAccount.',
            },
          ],
        });
      }
    }

    // Check unique tracking number
    const targetCourier = patch.courier ?? shipment.courier;
    const targetMerchant = patch.merchantAccount ?? shipment.merchant_account;
    const targetTracking =
      patch.trackingNumber !== undefined
        ? patch.trackingNumber
        : shipment.tracking_number;

    if (targetTracking) {
      for (const s of this.memoryShipments.values()) {
        if (
          s.id !== shipmentId &&
          s.courier === targetCourier &&
          s.merchant_account === targetMerchant &&
          s.tracking_number === targetTracking
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
            message:
              'Tracking number is already in use for this courier and merchant account.',
            details: [
              {
                field: 'trackingNumber',
                code: 'TRACKING_NUMBER_IN_USE',
                message:
                  'A shipment already exists with this courier, merchant account, and tracking number.',
              },
            ],
          });
        }
      }
    }

    // Update in-memory record
    if (patch.courier !== undefined) shipment.courier = patch.courier;
    if (patch.merchantAccount !== undefined)
      shipment.merchant_account = patch.merchantAccount;
    if (patch.trackingNumber !== undefined)
      shipment.tracking_number = patch.trackingNumber;
    if (patch.deliveryCostMinor !== undefined)
      shipment.delivery_cost_minor = patch.deliveryCostMinor;
    shipment.updated_at = new Date().toISOString();

    const items = this.memoryShipmentItems.get(shipmentId) ?? [];
    const view = this.buildShipmentViewFromMemory(
      shipment,
      items,
      staffAuthority,
    );
    const etag = this.computeShipmentETag(shipment);

    return { shipment: view, etag };
  }

  // =========================================================================
  // Projection & ETag Helper Methods
  // =========================================================================

  public computeShipmentETag(shipment: ShipmentRecord): string {
    const updatedAtIso = new Date(shipment.updated_at).toISOString();
    return this.etagService.computeStateETag('shipment', shipment.id, {
      id: shipment.id,
      status: shipment.status,
      deliveryCostMinor: shipment.delivery_cost_minor,
      trackingNumber: shipment.tracking_number,
      updatedAt: updatedAtIso,
    });
  }

  private async buildShipmentViewFromDb(
    shipment: ShipmentRecord,
    items: ShipmentItemRecord[],
    staffAuthority: EffectiveStaffAuthority,
    client?: any,
  ): Promise<ShipmentView> {
    const canViewFinance = staffAuthority.hasPermission('finance.view');

    // Fetch order items to enrich skuSnapshot / nameSnapshot
    const orderItemIds = items.map((i) => i.order_item_id);
    const orderItemsMap = new Map<string, OrderItemRecord>();

    if (orderItemIds.length > 0) {
      const runner = client ?? this.db;
      const oiRes = await (runner as DatabaseService).query<OrderItemRecord>(
        `SELECT * FROM order_items WHERE id = ANY($1);`,
        [orderItemIds],
      );
      for (const oi of oiRes.rows) {
        orderItemsMap.set(oi.id, oi);
      }
    }

    const itemViews: ShipmentItemView[] = items.map((i) => {
      const oi = orderItemsMap.get(i.order_item_id);
      return {
        id: i.id,
        shipmentId: i.shipment_id,
        orderItemId: i.order_item_id,
        quantity: i.quantity,
        merchandiseMinor: i.merchandise_minor,
        discountMinor: i.discount_minor,
        taxMinor: i.tax_minor,
        deliveryRevenueMinor: i.delivery_revenue_minor,
        unitCost: canViewFinance
          ? i.unit_cost !== null
            ? String(i.unit_cost)
            : null
          : null,
        skuSnapshot: oi?.sku_snapshot,
        nameSnapshot: oi?.name_snapshot,
      };
    });

    const runner = client ?? this.db;
    let totalAdjustmentDelta = 0n;
    const adjRes = await (runner as DatabaseService).query(
      `SELECT COALESCE(SUM(delta_minor), 0) AS total_delta FROM shipment_cost_adjustments WHERE shipment_id = $1;`,
      [shipment.id],
    );
    if (adjRes.rowCount && adjRes.rowCount > 0) {
      totalAdjustmentDelta = BigInt(adjRes.rows[0]?.total_delta ?? '0');
    }
    const effectiveDeliveryCostMinor = (
      BigInt(shipment.delivery_cost_minor) + totalAdjustmentDelta
    ).toString(10);

    return {
      id: shipment.id,
      orderId: shipment.order_id,
      courier: shipment.courier,
      merchantAccount: shipment.merchant_account,
      bookingKey: shipment.booking_key,
      trackingNumber: shipment.tracking_number,
      status: shipment.status,
      deliveryCostMinor: shipment.delivery_cost_minor,
      effectiveDeliveryCostMinor,
      deliveryCostPostedAt: shipment.delivery_cost_posted_at
        ? new Date(shipment.delivery_cost_posted_at).toISOString()
        : null,
      codExpectedMinor: shipment.cod_expected_minor,
      shippedAt: shipment.shipped_at
        ? new Date(shipment.shipped_at).toISOString()
        : null,
      deliveredAt: shipment.delivered_at
        ? new Date(shipment.delivered_at).toISOString()
        : null,
      items: itemViews,
      createdAt: new Date(shipment.created_at).toISOString(),
      updatedAt: new Date(shipment.updated_at).toISOString(),
    };
  }

  private buildShipmentViewFromMemory(
    shipment: ShipmentRecord,
    items: ShipmentItemRecord[],
    staffAuthority: EffectiveStaffAuthority,
  ): ShipmentView {
    const canViewFinance = staffAuthority.hasPermission('finance.view');
    const orderItems = this.getMemoryOrderItems(shipment.order_id);
    const orderItemsMap = new Map<string, OrderItemRecord>();
    for (const oi of orderItems) {
      orderItemsMap.set(oi.id, oi);
    }

    const itemViews: ShipmentItemView[] = items.map((i) => {
      const oi = orderItemsMap.get(i.order_item_id);
      return {
        id: i.id,
        shipmentId: i.shipment_id,
        orderItemId: i.order_item_id,
        quantity: i.quantity,
        merchandiseMinor: i.merchandise_minor,
        discountMinor: i.discount_minor,
        taxMinor: i.tax_minor,
        deliveryRevenueMinor: i.delivery_revenue_minor,
        unitCost: canViewFinance
          ? i.unit_cost !== null
            ? String(i.unit_cost)
            : null
          : null,
        skuSnapshot: oi?.sku_snapshot,
        nameSnapshot: oi?.name_snapshot,
      };
    });

    const adjustments = this.memoryAdjustments.get(shipment.id) ?? [];
    let totalAdjustmentDelta = 0n;
    for (const a of adjustments) {
      totalAdjustmentDelta += BigInt(a.deltaMinor);
    }
    const effectiveDeliveryCostMinor = (
      BigInt(shipment.delivery_cost_minor) + totalAdjustmentDelta
    ).toString(10);

    return {
      id: shipment.id,
      orderId: shipment.order_id,
      courier: shipment.courier,
      merchantAccount: shipment.merchant_account,
      bookingKey: shipment.booking_key,
      trackingNumber: shipment.tracking_number,
      status: shipment.status,
      deliveryCostMinor: shipment.delivery_cost_minor,
      effectiveDeliveryCostMinor,
      deliveryCostPostedAt: shipment.delivery_cost_posted_at
        ? new Date(shipment.delivery_cost_posted_at).toISOString()
        : null,
      codExpectedMinor: shipment.cod_expected_minor,
      shippedAt: shipment.shipped_at
        ? new Date(shipment.shipped_at).toISOString()
        : null,
      deliveredAt: shipment.delivered_at
        ? new Date(shipment.delivered_at).toISOString()
        : null,
      items: itemViews,
      createdAt: new Date(shipment.created_at).toISOString(),
      updatedAt: new Date(shipment.updated_at).toISOString(),
    };
  }
}
