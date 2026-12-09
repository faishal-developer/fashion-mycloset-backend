import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { canonicalizeJson } from '../platform/command/canonical-digest.util.js';
import { ShipmentBookingService } from '../fulfillment/shipment-booking.service.js';
import { ReturnsService } from '../returns/returns.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { OrderRecord } from '../checkout/checkout.types.js';
import type { ReturnRecord, ReturnItemRecord } from '../returns/returns.types.js';
import type {
  OrderCreditRecord,
  OrderCreditItemRecord,
  OrderCreditInput,
  OrderCreditReversalInput,
  OrderCreditItemView,
  OrderCreditView,
  OrderCreditListQuery,
  OrderCreditResult,
  RefundRecord,
} from './finance.types.js';
import { derivePaymentStatus, type PaymentAttemptRecord } from './payments.types.js';

interface IdempotencyEntry {
  hash: string;
  result: OrderCreditResult;
}

@Injectable()
export class FinanceService {
  private readonly logger = new Logger(FinanceService.name);

  // In-memory data structures for non-Postgres test environments
  private readonly memoryCredits = new Map<string, OrderCreditRecord>();
  private readonly memoryCreditItems = new Map<string, OrderCreditItemRecord[]>();
  private readonly memoryIdempotency = new Map<string, IdempotencyEntry>();
  private readonly memoryPaymentAttempts = new Map<string, PaymentAttemptRecord>();
  private readonly memoryRefunds = new Map<string, RefundRecord>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly bookingService: ShipmentBookingService,
    private readonly returnsService: ReturnsService,
  ) { }

  /**
   * Resets in-memory stores for clean testing.
   */
  clearMemoryStore(): void {
    this.memoryCredits.clear();
    this.memoryCreditItems.clear();
    this.memoryIdempotency.clear();
    this.memoryPaymentAttempts.clear();
    this.memoryRefunds.clear();
  }

  /**
   * Seeds in-memory credit for tests.
   */
  seedMemoryCredit(credit: OrderCreditRecord, items: OrderCreditItemRecord[] = []): void {
    this.memoryCredits.set(credit.id, { ...credit });
    this.memoryCreditItems.set(credit.id, items.map((i) => ({ ...i })));
  }

  /**
   * Reads in-memory credit record by ID.
   */
  getMemoryCredit(creditId: string): OrderCreditRecord | undefined {
    return this.memoryCredits.get(creditId);
  }

  /**
   * Reads in-memory credit item records by credit ID.
   */
  getMemoryCreditItems(creditId: string): OrderCreditItemRecord[] {
    return this.memoryCreditItems.get(creditId) ?? [];
  }

  /**
   * Reads in-memory credit records for an order.
   */
  getMemoryCreditsByOrder(orderId: string): OrderCreditRecord[] {
    return Array.from(this.memoryCredits.values()).filter((c) => c.order_id === orderId);
  }

  /**
   * Seeds in-memory payment attempt for tests.
   */
  seedMemoryPaymentAttempt(attempt: PaymentAttemptRecord): void {
    this.memoryPaymentAttempts.set(attempt.id, { ...attempt });
  }

  /**
   * Reads in-memory payment attempt record by ID.
   */
  getMemoryPaymentAttempt(id: string): PaymentAttemptRecord | undefined {
    return this.memoryPaymentAttempts.get(id);
  }

  /**
   * Reads in-memory payment attempt records for an order.
   */
  getMemoryPaymentAttemptsByOrder(orderId: string): PaymentAttemptRecord[] {
    return Array.from(this.memoryPaymentAttempts.values()).filter((p) => p.order_id === orderId);
  }

  /**
   * Reads all in-memory payment attempts.
   */
  getAllMemoryPaymentAttempts(): PaymentAttemptRecord[] {
    return Array.from(this.memoryPaymentAttempts.values());
  }

  /**
   * Seeds in-memory refund for tests.
   */
  seedMemoryRefund(refund: RefundRecord): void {
    this.memoryRefunds.set(refund.id, { ...refund });
  }

  /**
   * Reads in-memory refund record by ID.
   */
  getMemoryRefund(id: string): RefundRecord | undefined {
    return this.memoryRefunds.get(id);
  }

  /**
   * Reads in-memory refund records for an order.
   */
  getMemoryRefundsByOrder(orderId: string): RefundRecord[] {
    return Array.from(this.memoryRefunds.values()).filter((r) => r.order_id === orderId);
  }

  /**
   * POST /api/v1/admin/orders/:orderId/credits
   * Creates an immutable economic sales and receivable credit on a delivered order.
   * Access: S:orders.refund + S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async createOrderCredit(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: OrderCreditInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<OrderCreditResult> {
    const sortedItems = input.items
      .slice()
      .sort((a, b) =>
        (a.orderItemId + (a.returnItemId ?? '')).localeCompare(
          b.orderItemId + (b.returnItemId ?? ''),
        ),
      );

    const canonicalPayload = canonicalizeJson({
      orderId,
      reason: input.reason,
      returnId: input.returnId ?? null,
      deliveryMinor: input.deliveryMinor ?? '0',
      items: sortedItems,
    });

    const requestHash = createHash('sha256')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    const scopedOperationKey = `${staffAuthority.staffId}:order.credit:${orderId}:${idempotencyKey}`;

    if (this.db.isConfigured()) {
      return this.executeCreateCreditDb(
        orderId,
        ifMatch,
        idempotencyKey,
        scopedOperationKey,
        requestHash,
        input,
        sortedItems,
        staffAuthority,
      );
    }

    return this.executeCreateCreditMemory(
      orderId,
      ifMatch,
      idempotencyKey,
      scopedOperationKey,
      requestHash,
      input,
      sortedItems,
      staffAuthority,
    );
  }

  /**
   * In-Memory implementation of createOrderCredit.
   */
  private async executeCreateCreditMemory(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: OrderCreditInput,
    sortedItems: OrderCreditInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<OrderCreditResult> {
    // 1. Idempotency Check
    const existing = this.memoryIdempotency.get(scopedOperationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          creditView: existing.result.creditView,
          etag: existing.result.etag,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency key was previously used with different order credit parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'A credit operation exists for this key with different items, reason, or order.',
          },
        ],
      });
    }

    // 2. Precondition & Order Lock
    const order = this.bookingService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
      });
    }

    const currentOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    this.etagService.validateIfMatch(ifMatch, currentOrderETag);

    // 3. Gather Delivered Revenue per Line and Delivery
    const allShipments = this.bookingService.getAllMemoryShipments();
    const deliveredShipments = allShipments.filter(
      (s) => s.order_id === orderId && s.status === 'delivered',
    );

    const deliveredMerchandiseMap = new Map<string, bigint>();
    const deliveredTaxMap = new Map<string, bigint>();
    const deliveredQtyMap = new Map<string, number>();
    let totalDeliveredDeliveryRevenue = 0n;

    for (const s of deliveredShipments) {
      const sItems = this.bookingService.getMemoryShipmentItems(s.id);
      for (const si of sItems) {
        const curQty = deliveredQtyMap.get(si.order_item_id) ?? 0;
        deliveredQtyMap.set(si.order_item_id, curQty + si.quantity);

        const curMerch = deliveredMerchandiseMap.get(si.order_item_id) ?? 0n;
        deliveredMerchandiseMap.set(
          si.order_item_id,
          curMerch + BigInt(si.merchandise_minor ?? '0'),
        );

        const curTax = deliveredTaxMap.get(si.order_item_id) ?? 0n;
        deliveredTaxMap.set(si.order_item_id, curTax + BigInt(si.tax_minor ?? '0'));

        totalDeliveredDeliveryRevenue += BigInt(si.delivery_revenue_minor ?? '0');
      }
    }

    // 4. Gather Prior Signed Economic Credits for Order
    const priorCredits = Array.from(this.memoryCredits.values()).filter(
      (c) => c.order_id === orderId,
    );

    const alreadyCreditedMerchMap = new Map<string, bigint>();
    const alreadyCreditedTaxMap = new Map<string, bigint>();
    const alreadyCreditedReturnQtyMap = new Map<string, number>();
    let alreadyCreditedDelivery = 0n;

    for (const c of priorCredits) {
      const sign = c.direction === 'credit' ? 1n : -1n;
      alreadyCreditedDelivery += sign * BigInt(c.delivery_minor);

      const cItems = this.memoryCreditItems.get(c.id) ?? [];
      for (const ci of cItems) {
        const curMerch = alreadyCreditedMerchMap.get(ci.order_item_id) ?? 0n;
        alreadyCreditedMerchMap.set(
          ci.order_item_id,
          curMerch + sign * BigInt(ci.merchandise_minor),
        );

        const curTax = alreadyCreditedTaxMap.get(ci.order_item_id) ?? 0n;
        alreadyCreditedTaxMap.set(
          ci.order_item_id,
          curTax + sign * BigInt(ci.tax_minor),
        );

        if (ci.return_item_id) {
          const curRQty = alreadyCreditedReturnQtyMap.get(ci.return_item_id) ?? 0;
          alreadyCreditedReturnQtyMap.set(
            ci.return_item_id,
            curRQty + (c.direction === 'credit' ? ci.quantity : -ci.quantity),
          );
        }
      }
    }

    // 5. Validate Return (if specified or needed)
    let returnRecord: ReturnRecord | undefined;
    let returnItems: ReturnItemRecord[] = [];
    if (input.returnId) {
      returnRecord = this.returnsService.getMemoryReturn(input.returnId);
      if (!returnRecord) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${input.returnId}`,
        });
      }
      if (returnRecord.order_id !== orderId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Return '${input.returnId}' does not belong to order '${orderId}'.`,
          details: [
            {
              field: 'returnId',
              code: 'RETURN_ORDER_MISMATCH',
              message: `Return belongs to order '${returnRecord.order_id}', not '${orderId}'.`,
            },
          ],
        });
      }

      // Legal state check: return must have been received/inspected
      const ILLEGAL_RETURN_STATES = new Set(['requested', 'approved', 'in_transit', 'rejected']);
      if (ILLEGAL_RETURN_STATES.has(returnRecord.status)) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot credit return in '${returnRecord.status}' state; physical receipt and inspection required.`,
          details: [
            {
              field: 'returnId',
              code: 'INVALID_RETURN_STATUS',
              message: `Return status is '${returnRecord.status}'. Inspection is required before credit.`,
            },
          ],
        });
      }

      returnItems = this.returnsService.getMemoryReturnItems(input.returnId);
    }

    // 6. Validate Each Line Item
    for (let idx = 0; idx < sortedItems.length; idx++) {
      const item = sortedItems[idx];

      // A. Check that order item had delivered quantities
      const deliveredQty = deliveredQtyMap.get(item.orderItemId) ?? 0;
      if (deliveredQty === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Order item '${item.orderItemId}' has no delivered quantities and cannot be credited.`,
          details: [
            {
              field: `items[${idx}].orderItemId`,
              code: 'LINE_NOT_DELIVERED',
              message: `No delivered shipment items found for order item '${item.orderItemId}'.`,
            },
          ],
        });
      }

      // B. Return-linked checks
      if (item.quantity > 0) {
        if (!input.returnId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `returnId is required when crediting returned items with quantity > 0.`,
            details: [
              {
                field: 'returnId',
                code: 'MISSING_RETURN_ID',
                message: 'returnId must be specified when any item has quantity > 0.',
              },
            ],
          });
        }

        const ri = returnItems.find((r) => r.id === item.returnItemId);
        if (!ri) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Return item '${item.returnItemId}' was not found on return '${input.returnId}'.`,
            details: [
              {
                field: `items[${idx}].returnItemId`,
                code: 'RETURN_ITEM_NOT_FOUND',
                message: `Return item '${item.returnItemId}' does not belong to return '${input.returnId}'.`,
              },
            ],
          });
        }

        if (ri.order_item_id !== item.orderItemId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Return item '${item.returnItemId}' belongs to a different order item than '${item.orderItemId}'.`,
            details: [
              {
                field: `items[${idx}].returnItemId`,
                code: 'RETURN_ITEM_MISMATCH',
                message: `Return item orderItemId mismatch.`,
              },
            ],
          });
        }

        // Inspected capacity check
        const inspectedQty = ri.sellable_quantity + ri.damaged_quantity;
        const priorCreditedRQty = alreadyCreditedReturnQtyMap.get(ri.id) ?? 0;
        const remainingRQty = inspectedQty - priorCreditedRQty;

        if (item.quantity > remainingRQty) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Credited quantity (${item.quantity}) exceeds remaining inspected quantity (${remainingRQty}) for return item '${ri.id}'.`,
            details: [
              {
                field: `items[${idx}].quantity`,
                code: 'QUANTITY_EXCEEDS_INSPECTED',
                message: `Cannot credit more than inspected return units (${inspectedQty} total, ${priorCreditedRQty} already credited).`,
              },
            ],
          });
        }
      }

      // C. Revenue capacity check (merchandise & tax)
      const lineDeliveredMerch = deliveredMerchandiseMap.get(item.orderItemId) ?? 0n;
      const linePriorMerch = alreadyCreditedMerchMap.get(item.orderItemId) ?? 0n;
      const lineRemainingMerch = lineDeliveredMerch - linePriorMerch;
      const itemMerch = BigInt(item.merchandiseMinor);

      if (itemMerch > lineRemainingMerch) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Credited merchandise (${item.merchandiseMinor}) exceeds remaining delivered recognized revenue (${lineRemainingMerch}) for order item '${item.orderItemId}'.`,
          details: [
            {
              field: `items[${idx}].merchandiseMinor`,
              code: 'EXCEEDS_DELIVERED_ELIGIBILITY',
              message: `Exceeds delivered merchandise limit (${lineRemainingMerch} remaining).`,
            },
          ],
        });
      }

      const lineDeliveredTax = deliveredTaxMap.get(item.orderItemId) ?? 0n;
      const linePriorTax = alreadyCreditedTaxMap.get(item.orderItemId) ?? 0n;
      const lineRemainingTax = lineDeliveredTax - linePriorTax;
      const itemTax = BigInt(item.taxMinor);

      if (itemTax > lineRemainingTax) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Credited tax (${item.taxMinor}) exceeds remaining delivered recognized tax (${lineRemainingTax}) for order item '${item.orderItemId}'.`,
          details: [
            {
              field: `items[${idx}].taxMinor`,
              code: 'EXCEEDS_DELIVERED_ELIGIBILITY',
              message: `Exceeds delivered tax limit (${lineRemainingTax} remaining).`,
            },
          ],
        });
      }

      // Deduct from running available for subsequent lines in this same request
      alreadyCreditedMerchMap.set(item.orderItemId, linePriorMerch + itemMerch);
      alreadyCreditedTaxMap.set(item.orderItemId, linePriorTax + itemTax);
      if (item.returnItemId) {
        alreadyCreditedReturnQtyMap.set(
          item.returnItemId,
          (alreadyCreditedReturnQtyMap.get(item.returnItemId) ?? 0) + item.quantity,
        );
      }
    }

    // 7. Validate Delivery Revenue Capacity
    const reqDelivery = BigInt(input.deliveryMinor ?? '0');
    const remainingDelivery = totalDeliveredDeliveryRevenue - alreadyCreditedDelivery;

    if (reqDelivery > remainingDelivery) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Credited delivery revenue (${input.deliveryMinor}) exceeds remaining recognized delivered delivery revenue (${remainingDelivery}).`,
        details: [
          {
            field: 'deliveryMinor',
            code: 'EXCEEDS_DELIVERED_DELIVERY',
            message: `Exceeds delivered delivery revenue limit (${remainingDelivery} remaining).`,
          },
        ],
      });
    }

    // 8. Create Order Credit & Credit Items
    const creditId = randomUUID();
    const now = new Date();

    const totalMerchandise = sortedItems.reduce(
      (sum, i) => sum + BigInt(i.merchandiseMinor),
      0n,
    );
    const totalTax = sortedItems.reduce((sum, i) => sum + BigInt(i.taxMinor), 0n);
    const totalDelivery = reqDelivery;
    const totalMinor = totalMerchandise + totalTax + totalDelivery;

    const creditRecord: OrderCreditRecord = {
      id: creditId,
      order_id: orderId,
      return_id: input.returnId ?? null,
      posted_by_staff_id: staffAuthority.staffId,
      idempotency_key: idempotencyKey,
      direction: 'credit',
      reversal_of_id: null,
      merchandise_minor: totalMerchandise.toString(),
      tax_minor: totalTax.toString(),
      delivery_minor: totalDelivery.toString(),
      total_minor: totalMinor.toString(),
      reason: input.reason,
      posted_at: now,
      created_at: now,
    };

    const creditItemRecords: OrderCreditItemRecord[] = sortedItems.map((item) => ({
      id: randomUUID(),
      credit_id: creditId,
      order_item_id: item.orderItemId,
      return_item_id: item.returnItemId ?? null,
      quantity: item.quantity,
      merchandise_minor: item.merchandiseMinor,
      tax_minor: item.taxMinor,
      created_at: now,
    }));

    this.memoryCredits.set(creditId, creditRecord);
    this.memoryCreditItems.set(creditId, creditItemRecords);

    if (input.returnId) {
      this.returnsService.seedMemoryCredit({
        id: creditId,
        return_id: input.returnId,
        direction: 'credit',
      });
    }

    // 9. Update Order Revision & Timestamp
    order.revision = BigInt(order.revision) + 1n;
    order.updated_at = now.toISOString();

    const newOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const creditView = this.buildOrderCreditView(creditRecord, creditItemRecords);

    const result: OrderCreditResult = {
      creditView,
      etag: newOrderETag,
      isReplay: false,
    };

    this.memoryIdempotency.set(scopedOperationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Database implementation of createOrderCredit.
   */
  private async executeCreateCreditDb(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: OrderCreditInput,
    sortedItems: OrderCreditInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<OrderCreditResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Idempotency Check
      const existing = this.memoryIdempotency.get(scopedOperationKey);
      if (existing) {
        if (existing.hash === requestHash) {
          return {
            creditView: existing.result.creditView,
            etag: existing.result.etag,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key was previously used with different order credit parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'A credit operation exists for this key with different items, reason, or order.',
            },
          ],
        });
      }

      // 2. Precondition & Order Lock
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
      const currentOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        BigInt(order.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentOrderETag);

      // 3. Gather Delivered Revenue per Line and Delivery
      const deliveredRes = await ctx.client.query<{
        order_item_id: string;
        delivered_quantity: number;
        delivered_merchandise_minor: string;
        delivered_tax_minor: string;
        delivered_delivery_minor: string;
      }>(
        `SELECT
           si.order_item_id,
           COALESCE(SUM(si.quantity), 0)::integer as delivered_quantity,
           COALESCE(SUM(si.merchandise_minor), 0)::bigint as delivered_merchandise_minor,
           COALESCE(SUM(si.tax_minor), 0)::bigint as delivered_tax_minor,
           COALESCE(SUM(si.delivery_revenue_minor), 0)::bigint as delivered_delivery_minor
         FROM shipment_items si
         JOIN shipments s ON s.id = si.shipment_id
         WHERE s.order_id = $1 AND s.status = 'delivered'
         GROUP BY si.order_item_id;`,
        [orderId],
      );

      const deliveredMerchandiseMap = new Map<string, bigint>();
      const deliveredTaxMap = new Map<string, bigint>();
      const deliveredQtyMap = new Map<string, number>();
      let totalDeliveredDeliveryRevenue = 0n;

      for (const row of deliveredRes.rows) {
        deliveredQtyMap.set(row.order_item_id, row.delivered_quantity);
        deliveredMerchandiseMap.set(
          row.order_item_id,
          BigInt(row.delivered_merchandise_minor),
        );
        deliveredTaxMap.set(row.order_item_id, BigInt(row.delivered_tax_minor));
        totalDeliveredDeliveryRevenue += BigInt(row.delivered_delivery_minor);
      }

      // 4. Gather Prior Signed Economic Credits for Order
      const priorCreditsRes = await ctx.client.query<{
        id: string;
        direction: string;
        delivery_minor: string;
      }>(
        `SELECT id, direction, delivery_minor
         FROM order_credits
         WHERE order_id = $1
         FOR UPDATE;`,
        [orderId],
      );

      const alreadyCreditedMerchMap = new Map<string, bigint>();
      const alreadyCreditedTaxMap = new Map<string, bigint>();
      const alreadyCreditedReturnQtyMap = new Map<string, number>();
      let alreadyCreditedDelivery = 0n;

      if (priorCreditsRes.rowCount && priorCreditsRes.rowCount > 0) {
        const creditIds = priorCreditsRes.rows.map((r) => r.id);
        const creditDirectionMap = new Map(
          priorCreditsRes.rows.map((r) => [r.id, r.direction]),
        );

        for (const c of priorCreditsRes.rows) {
          const sign = c.direction === 'credit' ? 1n : -1n;
          alreadyCreditedDelivery += sign * BigInt(c.delivery_minor);
        }

        const priorItemsRes = await ctx.client.query<{
          credit_id: string;
          order_item_id: string;
          return_item_id: string | null;
          quantity: number;
          merchandise_minor: string;
          tax_minor: string;
        }>(
          `SELECT credit_id, order_item_id, return_item_id, quantity, merchandise_minor, tax_minor
           FROM order_credit_items
           WHERE credit_id = ANY($1::uuid[]);`,
          [creditIds],
        );

        for (const ci of priorItemsRes.rows) {
          const dir = creditDirectionMap.get(ci.credit_id);
          const sign = dir === 'credit' ? 1n : -1n;

          const curMerch = alreadyCreditedMerchMap.get(ci.order_item_id) ?? 0n;
          alreadyCreditedMerchMap.set(
            ci.order_item_id,
            curMerch + sign * BigInt(ci.merchandise_minor),
          );

          const curTax = alreadyCreditedTaxMap.get(ci.order_item_id) ?? 0n;
          alreadyCreditedTaxMap.set(
            ci.order_item_id,
            curTax + sign * BigInt(ci.tax_minor),
          );

          if (ci.return_item_id) {
            const curRQty = alreadyCreditedReturnQtyMap.get(ci.return_item_id) ?? 0;
            alreadyCreditedReturnQtyMap.set(
              ci.return_item_id,
              curRQty + (dir === 'credit' ? ci.quantity : -ci.quantity),
            );
          }
        }
      }

      // 5. Validate Return (if specified)
      let returnRecord: ReturnRecord | undefined;
      let returnItems: ReturnItemRecord[] = [];
      if (input.returnId) {
        const returnRes = await ctx.client.query<ReturnRecord>(
          `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
          [input.returnId],
        );

        if (!returnRes.rowCount || returnRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Return not found with id: ${input.returnId}`,
          });
        }

        returnRecord = returnRes.rows[0];
        if (returnRecord.order_id !== orderId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Return '${input.returnId}' does not belong to order '${orderId}'.`,
            details: [
              {
                field: 'returnId',
                code: 'RETURN_ORDER_MISMATCH',
                message: `Return belongs to order '${returnRecord.order_id}', not '${orderId}'.`,
              },
            ],
          });
        }

        const ILLEGAL_RETURN_STATES = new Set(['requested', 'approved', 'in_transit', 'rejected']);
        if (ILLEGAL_RETURN_STATES.has(returnRecord.status)) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Cannot credit return in '${returnRecord.status}' state; physical receipt and inspection required.`,
            details: [
              {
                field: 'returnId',
                code: 'INVALID_RETURN_STATUS',
                message: `Return status is '${returnRecord.status}'. Inspection is required before credit.`,
              },
            ],
          });
        }

        const returnItemsRes = await ctx.client.query<ReturnItemRecord>(
          `SELECT * FROM return_items WHERE return_id = $1 FOR UPDATE;`,
          [input.returnId],
        );
        returnItems = returnItemsRes.rows;
      }

      // 6. Validate Each Line Item
      for (let idx = 0; idx < sortedItems.length; idx++) {
        const item = sortedItems[idx];

        // A. Delivered check
        const deliveredQty = deliveredQtyMap.get(item.orderItemId) ?? 0;
        if (deliveredQty === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Order item '${item.orderItemId}' has no delivered quantities and cannot be credited.`,
            details: [
              {
                field: `items[${idx}].orderItemId`,
                code: 'LINE_NOT_DELIVERED',
                message: `No delivered shipment items found for order item '${item.orderItemId}'.`,
              },
            ],
          });
        }

        // B. Return-linked checks
        if (item.quantity > 0) {
          if (!input.returnId) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `returnId is required when crediting returned items with quantity > 0.`,
              details: [
                {
                  field: 'returnId',
                  code: 'MISSING_RETURN_ID',
                  message: 'returnId must be specified when any item has quantity > 0.',
                },
              ],
            });
          }

          const ri = returnItems.find((r) => r.id === item.returnItemId);
          if (!ri) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Return item '${item.returnItemId}' was not found on return '${input.returnId}'.`,
              details: [
                {
                  field: `items[${idx}].returnItemId`,
                  code: 'RETURN_ITEM_NOT_FOUND',
                  message: `Return item '${item.returnItemId}' does not belong to return '${input.returnId}'.`,
                },
              ],
            });
          }

          if (ri.order_item_id !== item.orderItemId) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Return item '${item.returnItemId}' belongs to a different order item than '${item.orderItemId}'.`,
              details: [
                {
                  field: `items[${idx}].returnItemId`,
                  code: 'RETURN_ITEM_MISMATCH',
                  message: `Return item orderItemId mismatch.`,
                },
              ],
            });
          }

          const inspectedQty = ri.sellable_quantity + ri.damaged_quantity;
          const priorCreditedRQty = alreadyCreditedReturnQtyMap.get(ri.id) ?? 0;
          const remainingRQty = inspectedQty - priorCreditedRQty;

          if (item.quantity > remainingRQty) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Credited quantity (${item.quantity}) exceeds remaining inspected quantity (${remainingRQty}) for return item '${ri.id}'.`,
              details: [
                {
                  field: `items[${idx}].quantity`,
                  code: 'QUANTITY_EXCEEDS_INSPECTED',
                  message: `Cannot credit more than inspected return units (${inspectedQty} total, ${priorCreditedRQty} already credited).`,
                },
              ],
            });
          }
        }

        // C. Revenue capacity check
        const lineDeliveredMerch = deliveredMerchandiseMap.get(item.orderItemId) ?? 0n;
        const linePriorMerch = alreadyCreditedMerchMap.get(item.orderItemId) ?? 0n;
        const lineRemainingMerch = lineDeliveredMerch - linePriorMerch;
        const itemMerch = BigInt(item.merchandiseMinor);

        if (itemMerch > lineRemainingMerch) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Credited merchandise (${item.merchandiseMinor}) exceeds remaining delivered recognized revenue (${lineRemainingMerch}) for order item '${item.orderItemId}'.`,
            details: [
              {
                field: `items[${idx}].merchandiseMinor`,
                code: 'EXCEEDS_DELIVERED_ELIGIBILITY',
                message: `Exceeds delivered merchandise limit (${lineRemainingMerch} remaining).`,
              },
            ],
          });
        }

        const lineDeliveredTax = deliveredTaxMap.get(item.orderItemId) ?? 0n;
        const linePriorTax = alreadyCreditedTaxMap.get(item.orderItemId) ?? 0n;
        const lineRemainingTax = lineDeliveredTax - linePriorTax;
        const itemTax = BigInt(item.taxMinor);

        if (itemTax > lineRemainingTax) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Credited tax (${item.taxMinor}) exceeds remaining delivered recognized tax (${lineRemainingTax}) for order item '${item.orderItemId}'.`,
            details: [
              {
                field: `items[${idx}].taxMinor`,
                code: 'EXCEEDS_DELIVERED_ELIGIBILITY',
                message: `Exceeds delivered tax limit (${lineRemainingTax} remaining).`,
              },
            ],
          });
        }

        alreadyCreditedMerchMap.set(item.orderItemId, linePriorMerch + itemMerch);
        alreadyCreditedTaxMap.set(item.orderItemId, linePriorTax + itemTax);
        if (item.returnItemId) {
          alreadyCreditedReturnQtyMap.set(
            item.returnItemId,
            (alreadyCreditedReturnQtyMap.get(item.returnItemId) ?? 0) + item.quantity,
          );
        }
      }

      // 7. Validate Delivery Revenue Capacity
      const reqDelivery = BigInt(input.deliveryMinor ?? '0');
      const remainingDelivery = totalDeliveredDeliveryRevenue - alreadyCreditedDelivery;

      if (reqDelivery > remainingDelivery) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Credited delivery revenue (${input.deliveryMinor}) exceeds remaining recognized delivered delivery revenue (${remainingDelivery}).`,
          details: [
            {
              field: 'deliveryMinor',
              code: 'EXCEEDS_DELIVERED_DELIVERY',
              message: `Exceeds delivered delivery revenue limit (${remainingDelivery} remaining).`,
            },
          ],
        });
      }

      // 8. Create Credit and Credit Items
      const creditId = randomUUID();
      const totalMerchandise = sortedItems.reduce(
        (sum, i) => sum + BigInt(i.merchandiseMinor),
        0n,
      );
      const totalTax = sortedItems.reduce((sum, i) => sum + BigInt(i.taxMinor), 0n);
      const totalDelivery = reqDelivery;
      const totalMinor = totalMerchandise + totalTax + totalDelivery;

      const creditInsertRes = await ctx.client.query<OrderCreditRecord>(
        `INSERT INTO order_credits (
           id, order_id, return_id, posted_by_staff_id, idempotency_key,
           direction, reversal_of_id, merchandise_minor, tax_minor, delivery_minor,
           total_minor, reason, posted_at, created_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           'credit', NULL, $6, $7, $8,
           $9, $10, NOW(), NOW()
         )
         RETURNING *;`,
        [
          creditId,
          orderId,
          input.returnId ?? null,
          staffAuthority.staffId,
          idempotencyKey,
          totalMerchandise.toString(),
          totalTax.toString(),
          totalDelivery.toString(),
          totalMinor.toString(),
          input.reason,
        ],
      );

      const creditRecord = creditInsertRes.rows[0];
      const creditItemRecords: OrderCreditItemRecord[] = [];

      for (const item of sortedItems) {
        const itemInsertRes = await ctx.client.query<OrderCreditItemRecord>(
          `INSERT INTO order_credit_items (
             id, credit_id, order_item_id, return_item_id, quantity,
             merchandise_minor, tax_minor, created_at
           ) VALUES (
             gen_random_uuid(), $1, $2, $3, $4,
             $5, $6, NOW()
           )
           RETURNING *;`,
          [
            creditId,
            item.orderItemId,
            item.returnItemId ?? null,
            item.quantity,
            item.merchandiseMinor,
            item.taxMinor,
          ],
        );
        creditItemRecords.push(itemInsertRes.rows[0]);
      }

      // 9. Update Order Revision
      const orderUpdateRes = await ctx.client.query<OrderRecord>(
        `UPDATE orders
         SET revision = revision + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *;`,
        [orderId],
      );
      const updatedOrder = orderUpdateRes.rows[0];

      const newOrderETag = this.etagService.computeRevisionETag(
        'order',
        updatedOrder.id,
        BigInt(updatedOrder.revision),
      );

      const creditView = this.buildOrderCreditView(creditRecord, creditItemRecords);

      const result: OrderCreditResult = {
        creditView,
        etag: newOrderETag,
        isReplay: false,
      };

      this.memoryIdempotency.set(scopedOperationKey, {
        hash: requestHash,
        result,
      });

      return result;
    });
  }

  /**
   * GET /api/v1/admin/orders/:orderId/credits
   * Returns chronological keyset cursor paginated list of economic credits for an order.
   * Access: S:finance.view
   */
  async getOrderCredits(
    orderId: string,
    query: OrderCreditListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<OrderCreditView>> {
    const limit = query.limit ?? 20;

    if (this.db.isConfigured()) {
      return this.getOrderCreditsDb(orderId, query, limit);
    }
    return this.getOrderCreditsMemory(orderId, query, limit);
  }

  /**
   * In-Memory keyset cursor pagination for order credits.
   */
  private getOrderCreditsMemory(
    orderId: string,
    query: OrderCreditListQuery,
    limit: number,
  ): Page<OrderCreditView> {
    const order = this.bookingService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
      });
    }

    let credits = Array.from(this.memoryCredits.values()).filter(
      (c) => c.order_id === orderId,
    );

    // Sort by posted_at ASC, id ASC
    credits.sort((a, b) => {
      const timeDiff = new Date(a.posted_at).getTime() - new Date(b.posted_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'credits:asc',
      });
      const cursorTime = decoded.lastValue
        ? new Date(String(decoded.lastValue)).getTime()
        : null;
      const cursorId = decoded.lastId;

      credits = credits.filter((c) => {
        const cTime = new Date(c.posted_at).getTime();
        if (cursorTime === null) return true;
        if (cTime > cursorTime) return true;
        if (cTime === cursorTime && cursorId && c.id.localeCompare(cursorId) > 0) return true;
        return false;
      });
    }

    const hasMore = credits.length > limit;
    const pageSlice = credits.slice(0, limit);

    const views = pageSlice.map((c) => {
      const items = this.memoryCreditItems.get(c.id) ?? [];
      return this.buildOrderCreditView(c, items);
    });

    let nextCursor: string | null = null;
    if (hasMore && pageSlice.length > 0) {
      const last = pageSlice[pageSlice.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        lastId: last.id,
        lastValue: new Date(last.posted_at).toISOString(),
        sort: 'credits:asc',
      });
    }

    return {
      items: views,
      pageInfo: {
        hasNextPage: hasMore,
        hasPreviousPage: !!query.cursor,
        startCursor: pageSlice.length > 0 ? pageSlice[0].id : null,
        endCursor: nextCursor,
      },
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

  /**
   * Database keyset cursor pagination for order credits.
   */
  private async getOrderCreditsDb(
    orderId: string,
    query: OrderCreditListQuery,
    limit: number,
  ): Promise<Page<OrderCreditView>> {
    const orderRes = await this.db.query<{ id: string }>(
      `SELECT id FROM orders WHERE id = $1;`,
      [orderId],
    );
    if (!orderRes.rowCount || orderRes.rowCount === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
      });
    }

    const params: unknown[] = [orderId, limit + 1];
    let cursorClause = '';

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'credits:asc',
      });
      params.push(new Date(String(decoded.lastValue)), decoded.lastId);
      cursorClause = `AND (posted_at, id) > ($3, $4)`;
    }

    const creditsRes = await this.db.query<OrderCreditRecord>(
      `SELECT * FROM order_credits
       WHERE order_id = $1
       ${cursorClause}
       ORDER BY posted_at ASC, id ASC
       LIMIT $2;`,
      params,
    );

    const rows = creditsRes.rows;
    const hasMore = rows.length > limit;
    const pageSlice = rows.slice(0, limit);

    if (pageSlice.length === 0) {
      return {
        items: [],
        pageInfo: {
          hasNextPage: false,
          hasPreviousPage: !!query.cursor,
          startCursor: null,
          endCursor: null,
        },
        data: [],
        meta: {
          pagination: {
            limit,
            hasMore: false,
            nextCursor: null,
          },
        },
      };
    }

    const creditIds = pageSlice.map((r) => r.id);
    const itemsRes = await this.db.query<OrderCreditItemRecord>(
      `SELECT * FROM order_credit_items
       WHERE credit_id = ANY($1::uuid[])
       ORDER BY created_at ASC;`,
      [creditIds],
    );

    const itemsByCredit = new Map<string, OrderCreditItemRecord[]>();
    for (const item of itemsRes.rows) {
      const list = itemsByCredit.get(item.credit_id) ?? [];
      list.push(item);
      itemsByCredit.set(item.credit_id, list);
    }

    const views = pageSlice.map((c) =>
      this.buildOrderCreditView(c, itemsByCredit.get(c.id) ?? []),
    );

    let nextCursor: string | null = null;
    if (hasMore) {
      const last = pageSlice[pageSlice.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        lastId: last.id,
        lastValue: new Date(last.posted_at).toISOString(),
        sort: 'credits:asc',
      });
    }

    return {
      items: views,
      pageInfo: {
        hasNextPage: hasMore,
        hasPreviousPage: !!query.cursor,
        startCursor: pageSlice[0].id,
        endCursor: nextCursor,
      },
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

  /**
   * POST /api/v1/admin/credits/:creditId/reversal
   * Exactly reverses an existing positive economic credit with direction='reversal',
   * restoring delivered recognized revenue/credit eligibility without physical stock or cash impact.
   * Access: S:orders.refund + S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async reverseOrderCredit(
    creditId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: OrderCreditReversalInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<OrderCreditResult> {
    const canonicalPayload = canonicalizeJson({
      creditId,
      reason: input.reason,
    });

    const requestHash = createHash('sha256')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    const scopedOperationKey = `${staffAuthority.staffId}:credit.reversal:${creditId}:${idempotencyKey}`;

    if (this.db.isConfigured()) {
      return this.executeReverseOrderCreditDb(
        creditId,
        ifMatch,
        idempotencyKey,
        scopedOperationKey,
        requestHash,
        input,
        staffAuthority,
      );
    }

    return this.executeReverseOrderCreditMemory(
      creditId,
      ifMatch,
      idempotencyKey,
      scopedOperationKey,
      requestHash,
      input,
      staffAuthority,
    );
  }

  /**
   * In-Memory implementation of reverseOrderCredit.
   */
  private async executeReverseOrderCreditMemory(
      creditId: string,
      ifMatch: string,
      idempotencyKey: string,
      scopedOperationKey: string,
      requestHash: string,
      input: OrderCreditReversalInput,
      staffAuthority: EffectiveStaffAuthority,
    ): Promise<OrderCreditResult> {
    // 1. Idempotency Check
    const existing = this.memoryIdempotency.get(scopedOperationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          creditView: existing.result.creditView,
          etag: existing.result.etag,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency key was previously used with different credit reversal parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'A reversal operation exists for this key with a different payload or credit.',
          },
        ],
      });
    }

    // 2. Fetch Source Credit
    const sourceCredit = this.memoryCredits.get(creditId);
    if (!sourceCredit) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order credit not found with id: ${creditId}`,
        details: [
          {
            field: 'creditId',
            code: 'CREDIT_NOT_FOUND',
            message: `Order credit not found with id: ${creditId}`,
          },
        ],
      });
    }

    // 3. Direction Check: Must be 'credit'
    if (sourceCredit.direction !== 'credit') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot reverse a credit reversal; only original credits may be reversed.',
        details: [
          {
            field: 'creditId',
            code: 'INVALID_SOURCE_DIRECTION',
            message: `Credit '${creditId}' has direction '${sourceCredit.direction}' and cannot be reversed.`,
          },
        ],
      });
    }

    // 4. Single Reversal Check: Has this credit already been reversed?
    const existingReversal = Array.from(this.memoryCredits.values()).find(
      (c) => c.reversal_of_id === creditId,
    );
    if (existingReversal) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Order credit '${creditId}' has already been reversed by credit '${existingReversal.id}'.`,
        details: [
          {
            field: 'creditId',
            code: 'ALREADY_REVERSED',
            message: `Order credit '${creditId}' has already been reversed.`,
          },
        ],
      });
    }

    // 5. Refund Blocking Check: Are there active or succeeded refunds referencing this credit?
    const activeRefund = Array.from(this.memoryRefunds.values()).find(
      (r) =>
        r.order_credit_id === creditId &&
        !['failed', 'rejected', 'cancelled'].includes(r.status),
    );
    if (activeRefund) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
        message: `Order credit '${creditId}' cannot be reversed because it is referenced by active or succeeded refund '${activeRefund.id}' with status '${activeRefund.status}'.`,
        details: [
          {
            field: 'creditId',
            code: 'CREDIT_HAS_ACTIVE_REFUNDS',
            message: `Credit has active or succeeded refund '${activeRefund.id}'.`,
          },
        ],
      });
    }

    // 6. Fetch Parent Order & Validate ETag Precondition
    const order = this.bookingService.getMemoryOrder(sourceCredit.order_id);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${sourceCredit.order_id}`,
      });
    }

    const currentOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    this.etagService.validateIfMatch(ifMatch, currentOrderETag);

    // 7. Read Source Items
    const sourceItems = this.memoryCreditItems.get(creditId) ?? [];

    // 8. Create Reversal Credit & Reversal Items
    const reversalId = randomUUID();
    const now = new Date();

    const reversalRecord: OrderCreditRecord = {
      id: reversalId,
      order_id: sourceCredit.order_id,
      return_id: sourceCredit.return_id,
      posted_by_staff_id: staffAuthority.staffId,
      idempotency_key: idempotencyKey,
      direction: 'reversal',
      reversal_of_id: sourceCredit.id,
      merchandise_minor: sourceCredit.merchandise_minor,
      tax_minor: sourceCredit.tax_minor,
      delivery_minor: sourceCredit.delivery_minor,
      total_minor: sourceCredit.total_minor,
      sign: -1,
      reason: input.reason,
      posted_at: now,
      created_at: now,
    };

    const reversalItems: OrderCreditItemRecord[] = sourceItems.map((item) => ({
      id: randomUUID(),
      credit_id: reversalId,
      order_item_id: item.order_item_id,
      return_item_id: item.return_item_id,
      quantity: item.quantity,
      merchandise_minor: item.merchandise_minor,
      tax_minor: item.tax_minor,
      created_at: now,
    }));

    this.memoryCredits.set(reversalId, reversalRecord);
    this.memoryCreditItems.set(reversalId, reversalItems);

    if (sourceCredit.return_id) {
      this.returnsService.seedMemoryCredit({
        id: reversalId,
        return_id: sourceCredit.return_id,
        direction: 'reversal',
        reversal_of_id: sourceCredit.id,
      });
    }

    // 9. Recompute Parent Order Payment Status
    // D: Delivered revenue
    const allShipments = this.bookingService.getAllMemoryShipments();
    const deliveredShipments = allShipments.filter(
      (s) => s.order_id === order.id && s.status === 'delivered',
    );
    let D = 0n;
    for (const s of deliveredShipments) {
      const sItems = this.bookingService.getMemoryShipmentItems(s.id);
      for (const si of sItems) {
        const merch =
          BigInt(si.merchandise_minor ?? '0') -
          BigInt(si.discount_minor ?? '0');
        const tax = BigInt(si.tax_minor ?? '0');
        const deliv = BigInt(si.delivery_revenue_minor ?? '0');
        D += merch + tax + deliv;
      }
    }

    // E: Signed economic credits (now includes this reversal)
    const orderCredits = Array.from(this.memoryCredits.values()).filter(
      (c) => c.order_id === order.id,
    );
    let E = 0n;
    for (const c of orderCredits) {
      const sign = c.direction === 'credit' ? 1n : -1n;
      E += sign * BigInt(c.total_minor);
    }
    const S = D - E > 0n ? D - E : 0n;

    // C: Captured cash
    const payments = this.getMemoryPaymentAttemptsByOrder(order.id);
    let C = 0n;
    for (const p of payments) {
      if (p.status === 'captured' || p.status === 'partially_captured') {
        C += BigInt(p.captured_minor);
      }
    }

    // R: Succeeded refunds
    const refunds = this.getMemoryRefundsByOrder(order.id);
    let R = 0n;
    for (const r of refunds) {
      if (r.status === 'succeeded') {
        R += BigInt(r.total_minor);
      }
    }

    const N = C - R;
    const newPaymentStatus = derivePaymentStatus(D, S, N, R);

    // 10. Update Parent Order Revision and Payment Status
    order.revision = BigInt(order.revision) + 1n;
    order.payment_status = newPaymentStatus;
    order.updated_at = now.toISOString();

    const newOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const creditView = this.buildOrderCreditView(reversalRecord, reversalItems);

    const result: OrderCreditResult = {
      creditView,
      etag: newOrderETag,
      isReplay: false,
    };

    this.memoryIdempotency.set(scopedOperationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Database implementation of reverseOrderCredit.
   */
  private async executeReverseOrderCreditDb(
    creditId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: OrderCreditReversalInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<OrderCreditResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Idempotency Check
      const existing = this.memoryIdempotency.get(scopedOperationKey);
      if (existing) {
        if (existing.hash === requestHash) {
          return {
            creditView: existing.result.creditView,
            etag: existing.result.etag,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key was previously used with different credit reversal parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'A reversal operation exists for this key with a different payload or credit.',
            },
          ],
        });
      }

      // 2. Lock Source Credit FOR UPDATE
      const creditRes = await ctx.client.query<OrderCreditRecord>(
        `SELECT * FROM order_credits WHERE id = $1 FOR UPDATE;`,
        [creditId],
      );
      if (creditRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order credit not found with id: ${creditId}`,
          details: [
            {
              field: 'creditId',
              code: 'CREDIT_NOT_FOUND',
              message: `Order credit not found with id: ${creditId}`,
            },
          ],
        });
      }
      const sourceCredit = creditRes.rows[0];

      // 3. Direction Check: Must be 'credit'
      if (sourceCredit.direction !== 'credit') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cannot reverse a credit reversal; only original credits may be reversed.',
          details: [
            {
              field: 'creditId',
              code: 'INVALID_SOURCE_DIRECTION',
              message: `Credit '${creditId}' has direction '${sourceCredit.direction}' and cannot be reversed.`,
            },
          ],
        });
      }

      // 4. Single Reversal Check: Has this credit already been reversed?
      const alreadyReversedRes = await ctx.client.query<{ id: string }>(
        `SELECT id FROM order_credits WHERE reversal_of_id = $1 LIMIT 1;`,
        [creditId],
      );
      if ((alreadyReversedRes.rowCount ?? 0) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Order credit '${creditId}' has already been reversed by credit '${alreadyReversedRes.rows[0].id}'.`,
          details: [
            {
              field: 'creditId',
              code: 'ALREADY_REVERSED',
              message: `Order credit '${creditId}' has already been reversed.`,
            },
          ],
        });
      }

      // 5. Refund Blocking Check: Are there active or succeeded refunds referencing this credit?
      const activeRefundsRes = await ctx.client.query<{ id: string; status: string }>(
        `SELECT id, status FROM refunds
         WHERE order_credit_id = $1
           AND status NOT IN ('failed', 'rejected', 'cancelled')
         LIMIT 1;`,
        [creditId],
      );
      if ((activeRefundsRes.rowCount ?? 0) > 0) {
        const activeRefund = activeRefundsRes.rows[0];
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message: `Order credit '${creditId}' cannot be reversed because it is referenced by refund '${activeRefund.id}' with status '${activeRefund.status}'.`,
          details: [
            {
              field: 'creditId',
              code: 'CREDIT_HAS_ACTIVE_REFUNDS',
              message: `Credit has active or succeeded refund '${activeRefund.id}'.`,
            },
          ],
        });
      }

      // 6. Lock Parent Order FOR UPDATE & Validate ETag Precondition
      const orderRes = await ctx.client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [sourceCredit.order_id],
      );
      if (orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order not found with id: ${sourceCredit.order_id}`,
        });
      }
      const order = orderRes.rows[0];

      const currentOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        BigInt(order.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentOrderETag);

      // 7. Read Source Items
      const sourceItemsRes = await ctx.client.query<OrderCreditItemRecord>(
        `SELECT * FROM order_credit_items WHERE credit_id = $1 ORDER BY created_at ASC;`,
        [creditId],
      );
      const sourceItems = sourceItemsRes.rows;

      // 8. Insert Reversal Credit & Reversal Items
      const reversalId = randomUUID();
      const now = new Date();

      await ctx.client.query(
        `INSERT INTO order_credits (
           id, order_id, return_id, posted_by_staff_id, idempotency_key,
           direction, reversal_of_id, merchandise_minor, tax_minor, delivery_minor, total_minor,
           reason, posted_at, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14);`,
        [
          reversalId,
          sourceCredit.order_id,
          sourceCredit.return_id,
          staffAuthority.staffId,
          idempotencyKey,
          'reversal',
          sourceCredit.id,
          sourceCredit.merchandise_minor,
          sourceCredit.tax_minor,
          sourceCredit.delivery_minor,
          sourceCredit.total_minor,
          input.reason,
          now,
          now,
        ],
      );

      const reversalItems: OrderCreditItemRecord[] = [];
      for (const item of sourceItems) {
        const itemId = randomUUID();
        await ctx.client.query(
          `INSERT INTO order_credit_items (
             id, credit_id, order_item_id, return_item_id, quantity,
             merchandise_minor, tax_minor, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8);`,
          [
            itemId,
            reversalId,
            item.order_item_id,
            item.return_item_id,
            item.quantity,
            item.merchandise_minor,
            item.tax_minor,
            now,
          ],
        );
        reversalItems.push({
          id: itemId,
          credit_id: reversalId,
          order_item_id: item.order_item_id,
          return_item_id: item.return_item_id,
          quantity: item.quantity,
          merchandise_minor: item.merchandise_minor,
          tax_minor: item.tax_minor,
          created_at: now,
        });
      }

      // 9. Recompute Payment Status in DB
      const deliveredRes = await ctx.client.query<{
        merchandise: string;
        tax: string;
        delivery: string;
      }>(
        `SELECT coalesce(sum(si.merchandise_minor), 0)::text as merchandise,
                coalesce(sum(si.tax_minor), 0)::text as tax,
                coalesce(sum(si.delivery_revenue_minor), 0)::text as delivery
         FROM shipment_items si
         JOIN shipments s ON s.id = si.shipment_id
         WHERE s.order_id = $1 AND s.status = 'delivered';`,
        [order.id],
      );
      const D =
        BigInt(deliveredRes.rows[0]?.merchandise ?? '0') +
        BigInt(deliveredRes.rows[0]?.tax ?? '0') +
        BigInt(deliveredRes.rows[0]?.delivery ?? '0');

      const creditsRes = await ctx.client.query<{ total_credits: string }>(
        `SELECT coalesce(sum(
           CASE WHEN direction = 'credit' THEN total_minor ELSE -total_minor END
         ), 0)::text as total_credits
         FROM order_credits
         WHERE order_id = $1;`,
        [order.id],
      );
      const E = BigInt(creditsRes.rows[0]?.total_credits ?? '0');
      const S = D - E > 0n ? D - E : 0n;

      const paymentsRes = await ctx.client.query<{ total_captured: string }>(
        `SELECT coalesce(sum(captured_minor), 0)::text as total_captured
         FROM payment_attempts
         WHERE order_id = $1 AND status IN ('captured', 'partially_captured');`,
        [order.id],
      );
      const C = BigInt(paymentsRes.rows[0]?.total_captured ?? '0');

      const refundsRes = await ctx.client.query<{ total_refunded: string }>(
        `SELECT coalesce(sum(total_minor), 0)::text as total_refunded
         FROM refunds
         WHERE order_id = $1 AND status = 'succeeded';`,
        [order.id],
      );
      const R = BigInt(refundsRes.rows[0]?.total_refunded ?? '0');

      const N = C - R;
      const newPaymentStatus = derivePaymentStatus(D, S, N, R);

      // 10. Update Parent Order Revision and Payment Status
      const newRevision = BigInt(order.revision) + 1n;
      await ctx.client.query(
        `UPDATE orders
         SET revision = $1, payment_status = $2, updated_at = $3
         WHERE id = $4;`,
        [newRevision, newPaymentStatus, now, order.id],
      );

      const newOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        newRevision,
      );

      const reversalRecord: OrderCreditRecord = {
        id: reversalId,
        order_id: sourceCredit.order_id,
        return_id: sourceCredit.return_id,
        posted_by_staff_id: staffAuthority.staffId,
        idempotency_key: idempotencyKey,
        direction: 'reversal',
        reversal_of_id: sourceCredit.id,
        merchandise_minor: sourceCredit.merchandise_minor,
        tax_minor: sourceCredit.tax_minor,
        delivery_minor: sourceCredit.delivery_minor,
        total_minor: sourceCredit.total_minor,
        sign: -1,
        reason: input.reason,
        posted_at: now,
        created_at: now,
      };

      const creditView = this.buildOrderCreditView(reversalRecord, reversalItems);

      const result: OrderCreditResult = {
        creditView,
        etag: newOrderETag,
        isReplay: false,
      };

      this.memoryIdempotency.set(scopedOperationKey, {
        hash: requestHash,
        result,
      });

      return result;
    });
  }

  /**
   * Transforms OrderCreditRecord and item records into OrderCreditView.
   */
  private buildOrderCreditView(
    credit: OrderCreditRecord,
    items: OrderCreditItemRecord[],
  ): OrderCreditView {
    const itemViews: OrderCreditItemView[] = items.map((i) => ({
      id: i.id,
      creditId: i.credit_id,
      orderItemId: i.order_item_id,
      returnItemId: i.return_item_id,
      quantity: i.quantity,
      merchandiseMinor: i.merchandise_minor.toString(),
      taxMinor: i.tax_minor.toString(),
      createdAt: new Date(i.created_at).toISOString(),
    }));

    return {
      id: credit.id,
      orderId: credit.order_id,
      returnId: credit.return_id,
      direction: credit.direction,
      reversalOfId: credit.reversal_of_id,
      items: itemViews,
      merchandiseMinor: credit.merchandise_minor.toString(),
      taxMinor: credit.tax_minor.toString(),
      deliveryMinor: credit.delivery_minor.toString(),
      totalMinor: credit.total_minor.toString(),
      reason: credit.reason,
      postedAt: new Date(credit.posted_at).toISOString(),
      createdAt: new Date(credit.created_at).toISOString(),
    };
  }
}

