import { Injectable, Logger } from '@nestjs/common';
import type pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { canonicalizeJson } from '../platform/command/canonical-digest.util.js';
import { ShipmentBookingService } from '../fulfillment/shipment-booking.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import {
  formatUnitCost,
  parseUnitCost,
  calculateWeightedAverageCost,
} from '../platform/finance/unit-cost.util.js';
import type {
  ReturnRecord,
  ReturnItemRecord,
  ReturnInput,
  ReturnTransitionInput,
  ReturnReceiptInput,
  ReturnReceiptResult,
  ReturnFinalizeInput,
  ReturnFinalizeResult,
  InspectionInput,
  ReturnInspectionResult,
  ReturnView,
  ReturnItemView,
  ReturnListQuery,
  ReturnCreationResult,
  ReturnTransitionResult,
} from './returns.types.js';

interface SourceShipmentItemInfo {
  id: string;
  shipmentId: string;
  orderId: string;
  orderItemId: string;
  variantId: string;
  quantity: number;
  shipmentStatus: string;
  unitCostMinor?: number | null;
}

interface IdempotencyEntry {
  hash: string;
  result:
  | ReturnCreationResult
  | ReturnTransitionResult
  | ReturnReceiptResult
  | ReturnFinalizeResult
  | ReturnInspectionResult;
}

export interface MemoryInventoryBalance {
  id: string;
  variant_id: string;
  sellable_on_hand: number;
  reserved_quantity: number;
  quarantine_quantity: number;
  damaged_quantity: number;
  weighted_average_cost: string;
  revision: bigint;
  created_at: Date;
  updated_at: Date;
}

export interface MemoryStockMovement {
  id: string;
  variant_id: string;
  shipment_item_id?: string | null;
  return_item_id?: string | null;
  operation_key: string;
  kind: string;
  sellable_delta: number;
  reserved_delta: number;
  quarantine_delta: number;
  damaged_delta: number;
  unit_cost: string;
  reason: string;
  occurred_at: string | Date;
  actor_staff_id?: string | null;
  created_at: Date;
}

@Injectable()
export class ReturnsService {
  private readonly logger = new Logger(ReturnsService.name);

  // In-memory data structures for non-Postgres test environments
  private readonly memoryReturns = new Map<string, ReturnRecord>();
  private readonly memoryReturnItems = new Map<string, ReturnItemRecord[]>();
  private readonly memoryIdempotency = new Map<string, IdempotencyEntry>();
  private readonly memoryCredits = new Map<
    string,
    Array<{
      id: string;
      return_id?: string | null;
      direction?: 'credit' | 'reversal';
      reversal_of_id?: string | null;
    }>
  >();
  private readonly memoryRefunds = new Map<string, Array<{ id: string; return_id?: string | null }>>();
  private readonly memoryStockMovements = new Map<string, MemoryStockMovement[]>();
  private readonly memoryInventoryBalances = new Map<string, MemoryInventoryBalance>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly bookingService: ShipmentBookingService,
  ) { }

  /**
   * Clears in-memory store (used for test teardown/setup).
   */
  clearMemoryStore(): void {
    this.memoryReturns.clear();
    this.memoryReturnItems.clear();
    this.memoryIdempotency.clear();
    this.memoryCredits.clear();
    this.memoryRefunds.clear();
    this.memoryStockMovements.clear();
    this.memoryInventoryBalances.clear();
  }

  /**
   * Seeds in-memory return (used in tests).
   */
  seedMemoryReturn(record: ReturnRecord, items: ReturnItemRecord[] = []): void {
    this.memoryReturns.set(record.id, { ...record });
    this.memoryReturnItems.set(record.id, items.map((i) => ({ ...i })));
  }

  /**
   * Seeds in-memory balance for a variant.
   */
  seedMemoryBalance(
    variantId: string,
    sellableOnHand = 0,
    quarantineQuantity = 0,
    damagedQuantity = 0,
    weightedAverageCost = '0.000000',
  ): void {
    const now = new Date();
    this.memoryInventoryBalances.set(variantId, {
      id: randomUUID(),
      variant_id: variantId,
      sellable_on_hand: sellableOnHand,
      reserved_quantity: 0,
      quarantine_quantity: quarantineQuantity,
      damaged_quantity: damagedQuantity,
      weighted_average_cost: weightedAverageCost,
      revision: 1n,
      created_at: now,
      updated_at: now,
    });
  }

  /**
   * Reads an in-memory balance for a variant.
   */
  getMemoryBalance(variantId: string): MemoryInventoryBalance | undefined {
    return this.memoryInventoryBalances.get(variantId);
  }

  /**
   * Reads in-memory stock movements for a variant.
   */
  getMemoryMovements(variantId: string): MemoryStockMovement[] {
    return this.memoryStockMovements.get(variantId) ?? [];
  }

  /**
   * Seeds in-memory credit referencing a return.
   */
  seedMemoryCredit(credit: {
    id: string;
    return_id?: string | null;
    direction?: 'credit' | 'reversal';
    reversal_of_id?: string | null;
  }): void {
    const list = this.memoryCredits.get(credit.return_id ?? '') ?? [];
    list.push({
      id: credit.id,
      return_id: credit.return_id,
      direction: credit.direction ?? 'credit',
      reversal_of_id: credit.reversal_of_id ?? null,
    });
    if (credit.return_id) {
      this.memoryCredits.set(credit.return_id, list);
    }
  }

  /**
   * Seeds in-memory refund referencing a return.
   */
  seedMemoryRefund(refund: { id: string; return_id?: string | null }): void {
    const list = this.memoryRefunds.get(refund.return_id ?? '') ?? [];
    list.push(refund);
    if (refund.return_id) {
      this.memoryRefunds.set(refund.return_id, list);
    }
  }

  /**
   * Gets in-memory return record by ID (for tests and cross-module inspection).
   */
  getMemoryReturn(returnId: string): ReturnRecord | undefined {
    return this.memoryReturns.get(returnId);
  }

  /**
   * Gets in-memory return items by return ID (for tests and cross-module inspection).
   */
  getMemoryReturnItems(returnId: string): ReturnItemRecord[] {
    return this.memoryReturnItems.get(returnId) ?? [];
  }

  /**
   * Computes a strong ETag for a Return aggregate.
   */
  computeReturnETag(returnRecord: ReturnRecord): string {
    const updatedAtIso = new Date(returnRecord.updated_at).toISOString();
    return this.etagService.computeStateETag('return', returnRecord.id, {
      id: returnRecord.id,
      orderId: returnRecord.order_id,
      status: returnRecord.status,
      kind: returnRecord.kind,
      reason: returnRecord.reason,
      replacementOrderId: returnRecord.replacement_order_id ?? null,
      updatedAt: updatedAtIso,
    });
  }

  /**
   * Validates that an exchange return can be linked to a replacement quote.
   * Conforms to API SPECIFICATION.md § 11.1 and task-backlog RET-004.
   */
  async validateReplacementQuoteLinkage(
    returnId: string,
    quoteCustomerId?: string | null,
    quoteSubject?: string | null,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<void> {
    if (this.db.isConfigured()) {
      const returnRes = await this.db.query<ReturnRecord & { order_customer_id: string | null }>(
        `SELECT r.*, o.customer_id as order_customer_id
         FROM returns r
         JOIN orders o ON o.id = r.order_id
         WHERE r.id = $1;`,
        [returnId],
      );

      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'RETURN_NOT_FOUND',
              message: `Return '${returnId}' was not found.`,
            },
          ],
        });
      }

      const returnRecord = returnRes.rows[0];

      if (returnRecord.kind !== 'exchange') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Replacement orders can only be linked to exchange returns; return kind is '${returnRecord.kind}'.`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'INVALID_RETURN_KIND',
              message: `Return is kind '${returnRecord.kind}', expected 'exchange'.`,
            },
          ],
        });
      }

      if (returnRecord.status === 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cannot link replacement order to a rejected return.`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'INVALID_RETURN_STATUS',
              message: `Return is in 'rejected' status.`,
            },
          ],
        });
      }

      if (returnRecord.status === 'closed') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cannot link replacement order to an already closed return.`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'INVALID_RETURN_STATUS',
              message: `Return is in 'closed' status.`,
            },
          ],
        });
      }

      if (returnRecord.replacement_order_id) {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: `Return already has a replacement order linked: ${returnRecord.replacement_order_id}`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'REPLACEMENT_ALREADY_LINKED',
              message: `Return already linked to replacement order '${returnRecord.replacement_order_id}'.`,
            },
          ],
        });
      }

      const originalCustomerId = returnRecord.order_customer_id ?? returnRecord.requested_by_customer_id;
      if (originalCustomerId) {
        if (!quoteCustomerId || quoteCustomerId !== originalCustomerId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Replacement quote customer does not match original order customer.`,
            details: [
              {
                field: 'customerId',
                code: 'CUSTOMER_MISMATCH',
                message: `Replacement order customer '${quoteCustomerId ?? ''}' does not match return customer '${originalCustomerId}'.`,
              },
            ],
          });
        }
      }
      return;
    }

    // In-memory validation
    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'RETURN_NOT_FOUND',
            message: `Return '${returnId}' was not found.`,
          },
        ],
      });
    }

    if (returnRecord.kind !== 'exchange') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Replacement orders can only be linked to exchange returns; return kind is '${returnRecord.kind}'.`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'INVALID_RETURN_KIND',
            message: `Return is kind '${returnRecord.kind}', expected 'exchange'.`,
          },
        ],
      });
    }

    if (returnRecord.status === 'rejected') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cannot link replacement order to a rejected return.`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'INVALID_RETURN_STATUS',
            message: `Return is in 'rejected' status.`,
          },
        ],
      });
    }

    if (returnRecord.status === 'closed') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cannot link replacement order to an already closed return.`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'INVALID_RETURN_STATUS',
            message: `Return is in 'closed' status.`,
          },
        ],
      });
    }

    if (returnRecord.replacement_order_id) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Return already has a replacement order linked: ${returnRecord.replacement_order_id}`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'REPLACEMENT_ALREADY_LINKED',
            message: `Return already linked to replacement order '${returnRecord.replacement_order_id}'.`,
          },
        ],
      });
    }

    const originalCustomerId = returnRecord.requested_by_customer_id;
    if (originalCustomerId) {
      if (!quoteCustomerId || quoteCustomerId !== originalCustomerId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Replacement quote customer does not match original order customer.`,
          details: [
            {
              field: 'customerId',
              code: 'CUSTOMER_MISMATCH',
              message: `Replacement order customer '${quoteCustomerId ?? ''}' does not match return customer '${originalCustomerId}'.`,
            },
          ],
        });
      }
    }
  }

  /**
   * Atomically links a replacement order to an exchange return.
   * Conforms to ERD checks (replacement_order_id <> order_id) and RET-004.
   */
  async linkReplacementOrder(
    returnId: string,
    replacementOrderId: string,
    client?: pg.PoolClient,
  ): Promise<void> {
    if (this.db.isConfigured() || client) {
      const returnRes = client
        ? await client.query<ReturnRecord>(
          `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
          [returnId],
        )
        : await this.db.query<ReturnRecord>(
          `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
          [returnId],
        );

      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
        });
      }

      const returnRecord = returnRes.rows[0];

      if (returnRecord.kind !== 'exchange') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Replacement orders can only be linked to exchange returns.`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'INVALID_RETURN_KIND',
              message: `Return is kind '${returnRecord.kind}'.`,
            },
          ],
        });
      }

      if (returnRecord.order_id === replacementOrderId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Replacement order cannot be the same order as the return original order.`,
          details: [
            {
              field: 'replacementOrderId',
              code: 'SELF_LINK_FORBIDDEN',
              message: 'replacement_order_id cannot equal order_id.',
            },
          ],
        });
      }

      if (returnRecord.replacement_order_id) {
        if (returnRecord.replacement_order_id === replacementOrderId) {
          // Idempotent re-link of the exact same replacement order
          return;
        }
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: `Return already has a replacement order linked: ${returnRecord.replacement_order_id}`,
          details: [
            {
              field: 'replacementForReturnId',
              code: 'REPLACEMENT_ALREADY_LINKED',
              message: `Return already linked to '${returnRecord.replacement_order_id}'.`,
            },
          ],
        });
      }

      if (client) {
        await client.query(
          `UPDATE returns SET replacement_order_id = $1, updated_at = NOW() WHERE id = $2;`,
          [replacementOrderId, returnId],
        );
      } else {
        await this.db.query(
          `UPDATE returns SET replacement_order_id = $1, updated_at = NOW() WHERE id = $2;`,
          [replacementOrderId, returnId],
        );
      }
      return;
    }

    // In-memory linkage
    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
      });
    }

    if (returnRecord.kind !== 'exchange') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Replacement orders can only be linked to exchange returns.`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'INVALID_RETURN_KIND',
            message: `Return is kind '${returnRecord.kind}'.`,
          },
        ],
      });
    }

    if (returnRecord.order_id === replacementOrderId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Replacement order cannot be the same order as the return original order.`,
        details: [
          {
            field: 'replacementOrderId',
            code: 'SELF_LINK_FORBIDDEN',
            message: 'replacement_order_id cannot equal order_id.',
          },
        ],
      });
    }

    if (returnRecord.replacement_order_id) {
      if (returnRecord.replacement_order_id === replacementOrderId) {
        return;
      }
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Return already has a replacement order linked: ${returnRecord.replacement_order_id}`,
        details: [
          {
            field: 'replacementForReturnId',
            code: 'REPLACEMENT_ALREADY_LINKED',
            message: `Return already linked to '${returnRecord.replacement_order_id}'.`,
          },
        ],
      });
    }

    returnRecord.replacement_order_id = replacementOrderId;
    returnRecord.updated_at = new Date();
  }

  /**
   * POST /api/v1/admin/orders/:orderId/returns
   * Creates a return request in 'requested' state under parent order ETag and idempotency key.
   * Access: S:orders.manage, M, K
   */
  async createReturn(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ReturnInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnCreationResult> {
    // 1. Compute canonical request hash for ADR-007 idempotency
    const sortedItems = input.items
      .slice()
      .sort((a, b) => a.shipmentItemId.localeCompare(b.shipmentItemId));

    const canonicalPayload = canonicalizeJson({
      orderId,
      kind: input.kind,
      reason: input.reason,
      items: sortedItems,
    });

    const requestHash = createHash('sha256')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    const scopedOperationKey = `${staffAuthority.staffId}:return.create:${orderId}:${idempotencyKey}`;

    // 2. Check Idempotency Replay / Conflict
    if (this.db.isConfigured()) {
      return this.executeCreateReturnDb(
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

    return this.executeCreateReturnMemory(
      orderId,
      ifMatch,
      scopedOperationKey,
      requestHash,
      input,
      sortedItems,
      staffAuthority,
    );
  }

  /**
   * In-Memory implementation of createReturn.
   */
  private async executeCreateReturnMemory(
    orderId: string,
    ifMatch: string,
    scopedOperationKey: string,
    requestHash: string,
    input: ReturnInput,
    sortedItems: ReturnInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnCreationResult> {
    const existing = this.memoryIdempotency.get(scopedOperationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          returnView: existing.result.returnView,
          etag: existing.result.etag,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency key was previously used with different return creation parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'A return exists for this key with different items, kind, or order.',
          },
        ],
      });
    }

    // 3. Parent Order Precondition & Lock
    const order = this.bookingService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
      });
    }

    if (order.fulfillment_status === 'cancelled') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot create return for a cancelled order.',
        details: [
          {
            field: 'orderId',
            code: 'ORDER_CANCELLED',
            message: 'Order fulfillment status is cancelled.',
          },
        ],
      });
    }

    const currentOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    this.etagService.validateIfMatch(ifMatch, currentOrderETag);

    // 4. Validate source shipment items and cumulative requested quantities
    const sourceItems = this.resolveSourceShipmentItemsMemory(orderId, sortedItems);
    this.validateReturnItemsConstraints(orderId, input.kind, sortedItems, sourceItems);

    // 5. Persist Return & Return Items
    const now = new Date();
    const returnId = randomUUID();

    const returnRecord: ReturnRecord = {
      id: returnId,
      order_id: orderId,
      requested_by_customer_id: order.customer_id ?? null,
      handled_by_staff_id: staffAuthority.staffId,
      replacement_order_id: null,
      kind: input.kind,
      status: 'requested',
      reason: input.reason,
      received_at: null,
      updated_at: now,
      created_at: now,
    };

    const returnItemRecords: ReturnItemRecord[] = sortedItems.map((item) => {
      const src = sourceItems.get(item.shipmentItemId)!;
      return {
        id: randomUUID(),
        return_id: returnId,
        order_item_id: src.orderItemId,
        shipment_item_id: item.shipmentItemId,
        requested_quantity: item.quantity,
        received_quantity: 0,
        sellable_quantity: 0,
        damaged_quantity: 0,
        waived_quantity: 0,
        disposition: 'pending',
        inspected_at: null,
        created_at: now,
      };
    });

    this.memoryReturns.set(returnId, returnRecord);
    this.memoryReturnItems.set(returnId, returnItemRecords);

    const etag = this.computeReturnETag(returnRecord);
    const returnView = this.buildReturnView(
      returnRecord,
      returnItemRecords,
      staffAuthority,
      sourceItems,
    );

    const result: ReturnCreationResult = {
      returnView,
      etag,
      isReplay: false,
    };

    this.memoryIdempotency.set(scopedOperationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Database implementation of createReturn.
   */
  private async executeCreateReturnDb(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: ReturnInput,
    sortedItems: ReturnInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnCreationResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Check idempotency in outbox / memory receipt
      const existing = this.memoryIdempotency.get(scopedOperationKey);
      if (existing) {
        if (existing.hash === requestHash) {
          return {
            returnView: existing.result.returnView,
            etag: existing.result.etag,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key was previously used with different return creation parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'A return exists for this key with different items, kind, or order.',
            },
          ],
        });
      }

      // 2. Lock parent order
      const orderRes = await ctx.client.query(
        `SELECT id, customer_id, fulfillment_status, revision FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );

      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order not found with id: ${orderId}`,
        });
      }

      const order = orderRes.rows[0];
      if (order.fulfillment_status === 'cancelled') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cannot create return for a cancelled order.',
          details: [
            {
              field: 'orderId',
              code: 'ORDER_CANCELLED',
              message: 'Order fulfillment status is cancelled.',
            },
          ],
        });
      }

      const currentOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        BigInt(order.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentOrderETag);

      // 3. Resolve source shipment items and lock them
      const sourceItems = await this.resolveSourceShipmentItemsDb(ctx.client, orderId, sortedItems);
      this.validateReturnItemsConstraints(orderId, input.kind, sortedItems, sourceItems);

      // 4. Insert return record
      const returnId = randomUUID();
      const insertReturnRes = await ctx.client.query<ReturnRecord>(
        `INSERT INTO returns (
          id, order_id, requested_by_customer_id, handled_by_staff_id, replacement_order_id,
          kind, status, reason, received_at, updated_at, created_at
        ) VALUES ($1, $2, $3, $4, NULL, $5, 'requested', $6, NULL, NOW(), NOW())
        RETURNING *;`,
        [
          returnId,
          orderId,
          order.customer_id ?? null,
          staffAuthority.staffId,
          input.kind,
          input.reason,
        ],
      );
      const returnRecord = insertReturnRes.rows[0];

      // 5. Insert return items
      const returnItemRecords: ReturnItemRecord[] = [];
      for (const item of sortedItems) {
        const src = sourceItems.get(item.shipmentItemId)!;
        const itemId = randomUUID();
        const insertItemRes = await ctx.client.query<ReturnItemRecord>(
          `INSERT INTO return_items (
            id, return_id, order_item_id, shipment_item_id, requested_quantity,
            received_quantity, sellable_quantity, damaged_quantity, waived_quantity,
            disposition, inspected_at, created_at
          ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, 0, 'pending', NULL, NOW())
          RETURNING *;`,
          [itemId, returnId, src.orderItemId, item.shipmentItemId, item.quantity],
        );
        returnItemRecords.push(insertItemRes.rows[0]);
      }

      const etag = this.computeReturnETag(returnRecord);
      const returnView = this.buildReturnView(
        returnRecord,
        returnItemRecords,
        staffAuthority,
        sourceItems,
      );

      const result: ReturnCreationResult = {
        returnView,
        etag,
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
   * POST /api/v1/admin/returns/:returnId/transitions
   * Transitions a return case along legal progression states.
   * Access: S:orders.manage, M
   */
  async transitionReturn(
    returnId: string,
    ifMatch: string,
    input: ReturnTransitionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnTransitionResult> {
    if (this.db.isConfigured()) {
      return this.executeTransitionReturnDb(returnId, ifMatch, input, staffAuthority);
    }
    return this.executeTransitionReturnMemory(returnId, ifMatch, input, staffAuthority);
  }

  /**
   * In-Memory implementation of transitionReturn.
   */
  private async executeTransitionReturnMemory(
    returnId: string,
    ifMatch: string,
    input: ReturnTransitionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnTransitionResult> {
    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
      });
    }

    const currentETag = this.computeReturnETag(returnRecord);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    const items = this.memoryReturnItems.get(returnId) ?? [];
    this.validateTransitionLegality(returnRecord, items, input.nextStatus);

    // Update state
    const now = new Date();
    returnRecord.status = input.nextStatus;
    returnRecord.reason = input.reason;
    returnRecord.updated_at = now;

    const newETag = this.computeReturnETag(returnRecord);
    const returnView = this.buildReturnView(returnRecord, items, staffAuthority);

    return {
      returnView,
      etag: newETag,
    };
  }

  /**
   * Database implementation of transitionReturn.
   */
  private async executeTransitionReturnDb(
    returnId: string,
    ifMatch: string,
    input: ReturnTransitionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnTransitionResult> {
    return this.uow.withTransaction(async (ctx) => {
      const returnRes = await ctx.client.query<ReturnRecord>(
        `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
        [returnId],
      );

      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
        });
      }

      const returnRecord = returnRes.rows[0];
      const currentETag = this.computeReturnETag(returnRecord);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      const itemsRes = await ctx.client.query<ReturnItemRecord>(
        `SELECT * FROM return_items WHERE return_id = $1 ORDER BY created_at ASC;`,
        [returnId],
      );
      const items = itemsRes.rows;

      await this.validateTransitionLegalityDb(ctx.client, returnRecord, items, input.nextStatus);

      const updateRes = await ctx.client.query<ReturnRecord>(
        `UPDATE returns SET status = $1, reason = $2, updated_at = NOW() WHERE id = $3 RETURNING *;`,
        [input.nextStatus, input.reason, returnId],
      );
      const updatedRecord = updateRes.rows[0];

      const newETag = this.computeReturnETag(updatedRecord);
      const returnView = this.buildReturnView(updatedRecord, items, staffAuthority);

      return {
        returnView,
        etag: newETag,
      };
    });
  }

  /**
   * POST /api/v1/admin/returns/:returnId/receipts
   * Records cumulative physical receipts into quarantine.
   * Increments alone enter quarantine at source shipment item unit cost.
   * Access: S:inventory.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and decisions § 3.
   */
  async recordReturnReceipt(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ReturnReceiptInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnReceiptResult> {
    const sortedItems = input.items
      .slice()
      .sort((a, b) => a.returnItemId.localeCompare(b.returnItemId));

    const canonicalPayload = canonicalizeJson({
      returnId,
      occurredAt: input.occurredAt,
      reason: input.reason,
      items: sortedItems,
    });

    const requestHash = createHash('sha256')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    const scopedOperationKey = `${staffAuthority.staffId}:return.receipt:${returnId}:${idempotencyKey}`;

    if (this.db.isConfigured()) {
      return this.executeRecordReceiptDb(
        returnId,
        ifMatch,
        idempotencyKey,
        scopedOperationKey,
        requestHash,
        input,
        sortedItems,
        staffAuthority,
      );
    }

    return this.executeRecordReceiptMemory(
      returnId,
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
   * In-Memory implementation of recordReturnReceipt.
   */
  private async executeRecordReceiptMemory(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: ReturnReceiptInput,
    sortedItems: ReturnReceiptInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnReceiptResult> {
    // 1. Idempotency Check
    const existing = this.memoryIdempotency.get(scopedOperationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          returnView: (existing.result as ReturnReceiptResult).returnView,
          etag: (existing.result as ReturnReceiptResult).etag,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency key was previously used with different return receipt parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'A receipt operation exists for this key with different items, timestamp, or return.',
          },
        ],
      });
    }

    // 2. Precondition & Lock Return
    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
      });
    }

    const currentETag = this.computeReturnETag(returnRecord);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    // 3. State Check: in_transit or received
    if (returnRecord.status !== 'in_transit' && returnRecord.status !== 'received') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot record physical receipt when return status is '${returnRecord.status}'. Allowed statuses are: in_transit, received.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: `Return must be in 'in_transit' or 'received' state to record physical receipts; current status is '${returnRecord.status}'.`,
          },
        ],
      });
    }

    // 4. Validate Items & Monotone Counters
    const items = this.memoryReturnItems.get(returnId) ?? [];
    const itemsMap = new Map<string, ReturnItemRecord>(items.map((i) => [i.id, i]));

    for (const item of sortedItems) {
      const current = itemsMap.get(item.returnItemId);
      if (!current) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Return item '${item.returnItemId}' does not belong to return '${returnId}'.`,
          details: [
            {
              field: 'items.returnItemId',
              code: 'ITEM_NOT_FOUND',
              message: `Return item '${item.returnItemId}' not found on this return.`,
            },
          ],
        });
      }

      if (item.receivedQuantity < current.received_quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Received quantity cannot decrease from previous value of ${current.received_quantity} to ${item.receivedQuantity}.`,
          details: [
            {
              field: 'items.receivedQuantity',
              code: 'DECREASING_COUNTER',
              message: `Cumulative received quantity must be monotone non-decreasing (current: ${current.received_quantity}, received: ${item.receivedQuantity}).`,
            },
          ],
        });
      }

      const maxAllowed = current.requested_quantity - current.waived_quantity;
      if (item.receivedQuantity > maxAllowed) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Received quantity ${item.receivedQuantity} exceeds maximum allowable ${maxAllowed} (requested: ${current.requested_quantity}, waived: ${current.waived_quantity}).`,
          details: [
            {
              field: 'items.receivedQuantity',
              code: 'EXCEEDS_REQUESTED_QUANTITY',
              message: `Received quantity cannot exceed requested quantity minus waived quantity.`,
            },
          ],
        });
      }
    }

    // 5. Calculate Deltas
    const deltas = sortedItems.map((item) => {
      const current = itemsMap.get(item.returnItemId)!;
      return {
        item,
        current,
        delta: item.receivedQuantity - current.received_quantity,
      };
    });

    const totalDelta = deltas.reduce((sum, d) => sum + d.delta, 0);

    // If totalDelta === 0, valid no-op under new key
    if (totalDelta === 0) {
      const returnView = this.buildReturnView(returnRecord, items, staffAuthority);
      const result: ReturnReceiptResult = {
        returnView,
        etag: currentETag,
        isReplay: false,
      };
      this.memoryIdempotency.set(scopedOperationKey, {
        hash: requestHash,
        result,
      });
      return result;
    }

    // 6. Apply positive deltas to quarantine
    const now = new Date();
    for (const { item, current, delta } of deltas) {
      if (delta <= 0) continue;

      // Find source shipment item for variantId and frozen unitCost
      const allShipments = this.bookingService.getAllMemoryShipments();
      let foundVariantId = '';
      let unitCostStr = '0.000000';

      for (const s of allShipments) {
        const sItems = this.bookingService.getMemoryShipmentItems(s.id);
        const match = sItems.find((si) => si.id === current.shipment_item_id);
        if (match) {
          const orderItems = this.bookingService.getMemoryOrderItems(s.order_id);
          const oi = orderItems.find((o) => o.id === match.order_item_id);
          foundVariantId = (match as any).variant_id ?? oi?.variant_id ?? '';
          if (match.unit_cost !== undefined && match.unit_cost !== null) {
            unitCostStr = formatUnitCost(parseUnitCost(String(match.unit_cost)));
          }
          break;
        }
      }

      // Record in-memory stock movement
      const movements = this.memoryStockMovements.get(foundVariantId) ?? [];
      movements.push({
        id: randomUUID(),
        variant_id: foundVariantId,
        shipment_item_id: current.shipment_item_id,
        return_item_id: current.id,
        operation_key: `${idempotencyKey}:${current.id}:${item.receivedQuantity}`,
        kind: 'return_receive',
        sellable_delta: 0,
        reserved_delta: 0,
        quarantine_delta: delta,
        damaged_delta: 0,
        unit_cost: unitCostStr,
        reason: input.reason,
        occurred_at: new Date(input.occurredAt),
        actor_staff_id: staffAuthority.staffId,
        created_at: now,
      });
      this.memoryStockMovements.set(foundVariantId, movements);

      // Update in-memory balance
      let balance = this.memoryInventoryBalances.get(foundVariantId);
      if (!balance) {
        balance = {
          id: randomUUID(),
          variant_id: foundVariantId,
          sellable_on_hand: 0,
          reserved_quantity: 0,
          quarantine_quantity: delta,
          damaged_quantity: 0,
          weighted_average_cost: unitCostStr,
          revision: 1n,
          created_at: now,
          updated_at: now,
        };
      } else {
        balance.quarantine_quantity += delta;
        balance.revision += 1n;
        balance.updated_at = now;
      }
      this.memoryInventoryBalances.set(foundVariantId, balance);

      // Update return item
      current.received_quantity = item.receivedQuantity;
      current.disposition = 'quarantine';
    }

    // 7. Update return status & received_at
    if (returnRecord.status === 'in_transit') {
      returnRecord.status = 'received';
      returnRecord.received_at = new Date(input.occurredAt);
    }
    // If already received, preserve initial received_at
    returnRecord.updated_at = now;

    const newETag = this.computeReturnETag(returnRecord);
    const returnView = this.buildReturnView(returnRecord, items, staffAuthority);

    const result: ReturnReceiptResult = {
      returnView,
      etag: newETag,
      isReplay: false,
    };

    this.memoryIdempotency.set(scopedOperationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Database implementation of recordReturnReceipt.
   */
  private async executeRecordReceiptDb(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: ReturnReceiptInput,
    sortedItems: ReturnReceiptInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnReceiptResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Idempotency Check
      const existing = this.memoryIdempotency.get(scopedOperationKey);
      if (existing) {
        if (existing.hash === requestHash) {
          return {
            returnView: (existing.result as ReturnReceiptResult).returnView,
            etag: (existing.result as ReturnReceiptResult).etag,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key was previously used with different return receipt parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'A receipt operation exists for this key with different items, timestamp, or return.',
            },
          ],
        });
      }

      // 2. Precondition & Lock Return
      const returnRes = await ctx.client.query<ReturnRecord>(
        `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
        [returnId],
      );

      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
        });
      }

      const returnRecord = returnRes.rows[0];
      const currentETag = this.computeReturnETag(returnRecord);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // 3. State Check
      if (returnRecord.status !== 'in_transit' && returnRecord.status !== 'received') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot record physical receipt when return status is '${returnRecord.status}'. Allowed statuses are: in_transit, received.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_TRANSITION',
              message: `Return must be in 'in_transit' or 'received' state to record physical receipts; current status is '${returnRecord.status}'.`,
            },
          ],
        });
      }

      // 4. Validate Items & Monotone Counters
      const itemsRes = await ctx.client.query<ReturnItemRecord>(
        `SELECT * FROM return_items WHERE return_id = $1 FOR UPDATE;`,
        [returnId],
      );
      const items = itemsRes.rows;
      const itemsMap = new Map<string, ReturnItemRecord>(items.map((i) => [i.id, i]));

      for (const item of sortedItems) {
        const current = itemsMap.get(item.returnItemId);
        if (!current) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Return item '${item.returnItemId}' does not belong to return '${returnId}'.`,
            details: [
              {
                field: 'items.returnItemId',
                code: 'ITEM_NOT_FOUND',
                message: `Return item '${item.returnItemId}' not found on this return.`,
              },
            ],
          });
        }

        if (item.receivedQuantity < current.received_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Received quantity cannot decrease from previous value of ${current.received_quantity} to ${item.receivedQuantity}.`,
            details: [
              {
                field: 'items.receivedQuantity',
                code: 'DECREASING_COUNTER',
                message: `Cumulative received quantity must be monotone non-decreasing (current: ${current.received_quantity}, received: ${item.receivedQuantity}).`,
              },
            ],
          });
        }

        const maxAllowed = current.requested_quantity - current.waived_quantity;
        if (item.receivedQuantity > maxAllowed) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Received quantity ${item.receivedQuantity} exceeds maximum allowable ${maxAllowed} (requested: ${current.requested_quantity}, waived: ${current.waived_quantity}).`,
            details: [
              {
                field: 'items.receivedQuantity',
                code: 'EXCEEDS_REQUESTED_QUANTITY',
                message: `Received quantity cannot exceed requested quantity minus waived quantity.`,
              },
            ],
          });
        }
      }

      // 5. Calculate Deltas
      const deltas = sortedItems.map((item) => {
        const current = itemsMap.get(item.returnItemId)!;
        return {
          item,
          current,
          delta: item.receivedQuantity - current.received_quantity,
        };
      });

      const totalDelta = deltas.reduce((sum, d) => sum + d.delta, 0);

      if (totalDelta === 0) {
        const returnView = this.buildReturnView(returnRecord, items, staffAuthority);
        const result: ReturnReceiptResult = {
          returnView,
          etag: currentETag,
          isReplay: false,
        };
        this.memoryIdempotency.set(scopedOperationKey, {
          hash: requestHash,
          result,
        });
        return result;
      }

      // 6. Apply positive deltas to quarantine & insert stock movements
      for (const { item, current, delta } of deltas) {
        if (delta <= 0) continue;

        const srcRes = await ctx.client.query<{
          variant_id: string;
          unit_cost: string | number;
        }>(
          `SELECT oi.variant_id, si.unit_cost
           FROM shipment_items si
           JOIN order_items oi ON oi.id = si.order_item_id
           WHERE si.id = $1;`,
          [current.shipment_item_id],
        );

        const variantId = srcRes.rows[0]?.variant_id;
        const rawUnitCost = srcRes.rows[0]?.unit_cost;
        const unitCostStr =
          rawUnitCost !== undefined && rawUnitCost !== null
            ? formatUnitCost(parseUnitCost(String(rawUnitCost)))
            : '0.000000';

        const operationKey = `${idempotencyKey}:${current.id}:${item.receivedQuantity}`;

        // Insert stock movement
        await ctx.client.query(
          `INSERT INTO stock_movements (
            id, variant_id, shipment_item_id, return_item_id, operation_key,
            kind, sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
            unit_cost, reason, occurred_at, actor_staff_id, created_at
          ) VALUES (
            gen_random_uuid(), $1, $2, $3, $4,
            'return_receive', 0, 0, $5, 0,
            $6, $7, $8, $9, NOW()
          );`,
          [
            variantId,
            current.shipment_item_id,
            current.id,
            operationKey,
            delta,
            unitCostStr,
            input.reason,
            new Date(input.occurredAt),
            staffAuthority.staffId,
          ],
        );

        // Update inventory balances
        await ctx.client.query(
          `INSERT INTO inventory_balances (
            id, variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
            damaged_quantity, weighted_average_cost, revision, created_at, updated_at
          ) VALUES (
            gen_random_uuid(), $1, 0, 0, $2, 0, $3, 1, NOW(), NOW()
          )
          ON CONFLICT (variant_id) DO UPDATE SET
            quarantine_quantity = inventory_balances.quarantine_quantity + EXCLUDED.quarantine_quantity,
            revision = inventory_balances.revision + 1,
            updated_at = NOW();`,
          [variantId, delta, unitCostStr],
        );

        // Update return item
        await ctx.client.query(
          `UPDATE return_items
           SET received_quantity = $1, disposition = 'quarantine'
           WHERE id = $2;`,
          [item.receivedQuantity, current.id],
        );

        current.received_quantity = item.receivedQuantity;
        current.disposition = 'quarantine';
      }

      // 7. Update return status & received_at
      let updatedReturn: ReturnRecord;
      if (returnRecord.status === 'in_transit') {
        const updateRes = await ctx.client.query<ReturnRecord>(
          `UPDATE returns
           SET status = 'received', received_at = $1, updated_at = NOW()
           WHERE id = $2
           RETURNING *;`,
          [new Date(input.occurredAt), returnId],
        );
        updatedReturn = updateRes.rows[0];
      } else {
        const updateRes = await ctx.client.query<ReturnRecord>(
          `UPDATE returns
           SET updated_at = NOW()
           WHERE id = $1
           RETURNING *;`,
          [returnId],
        );
        updatedReturn = updateRes.rows[0];
      }

      const newETag = this.computeReturnETag(updatedReturn);
      const returnView = this.buildReturnView(updatedReturn, items, staffAuthority);

      const result: ReturnReceiptResult = {
        returnView,
        etag: newETag,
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
   * POST /api/v1/admin/returns/:returnId/finalize-receipt
   * Records missing-parcel waivers in received state.
   * Zero stock effect (no movements, no balance mutations).
   * Access: S:orders.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and decisions § 3.
   */
  async finalizeReturnReceipt(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ReturnFinalizeInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnFinalizeResult> {
    const sortedItems = input.items
      .slice()
      .sort((a, b) => a.returnItemId.localeCompare(b.returnItemId));

    const canonicalPayload = canonicalizeJson({
      returnId,
      reason: input.reason,
      items: sortedItems,
    });

    const requestHash = createHash('sha256')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    const scopedOperationKey = `${staffAuthority.staffId}:return.finalize:${returnId}:${idempotencyKey}`;

    if (this.db.isConfigured()) {
      return this.executeFinalizeReceiptDb(
        returnId,
        ifMatch,
        idempotencyKey,
        scopedOperationKey,
        requestHash,
        input,
        sortedItems,
        staffAuthority,
      );
    }

    return this.executeFinalizeReceiptMemory(
      returnId,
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
   * In-Memory implementation of finalizeReturnReceipt.
   */
  private async executeFinalizeReceiptMemory(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: ReturnFinalizeInput,
    sortedItems: ReturnFinalizeInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnFinalizeResult> {
    // 1. Idempotency Check
    const existing = this.memoryIdempotency.get(scopedOperationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          returnView: (existing.result as ReturnFinalizeResult).returnView,
          etag: (existing.result as ReturnFinalizeResult).etag,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency key was previously used with different return finalize parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'A finalize operation exists for this key with different items, reason, or return.',
          },
        ],
      });
    }

    // 2. Precondition & Lock Return
    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
      });
    }

    const currentETag = this.computeReturnETag(returnRecord);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    // 3. State Check: strictly received
    if (returnRecord.status !== 'received') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Finalize-receipt (missing-parcel waiver) is permitted only in 'received' state; current status is '${returnRecord.status}'.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: `Waivers require 'received' return state. Current status is '${returnRecord.status}'.`,
          },
        ],
      });
    }

    // 4. Validate Items & Monotone Counters
    const items = this.memoryReturnItems.get(returnId) ?? [];
    const itemsMap = new Map<string, ReturnItemRecord>(items.map((i) => [i.id, i]));

    for (const item of sortedItems) {
      const current = itemsMap.get(item.returnItemId);
      if (!current) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Return item '${item.returnItemId}' does not belong to return '${returnId}'.`,
          details: [
            {
              field: 'items.returnItemId',
              code: 'ITEM_NOT_FOUND',
              message: `Return item '${item.returnItemId}' not found on this return.`,
            },
          ],
        });
      }

      if (item.waivedQuantity < current.waived_quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Waived quantity cannot decrease from previous value of ${current.waived_quantity} to ${item.waivedQuantity}.`,
          details: [
            {
              field: 'items.waivedQuantity',
              code: 'DECREASING_COUNTER',
              message: `Cumulative waived quantity must be monotone non-decreasing (current: ${current.waived_quantity}, new: ${item.waivedQuantity}).`,
            },
          ],
        });
      }

      if (current.received_quantity + item.waivedQuantity > current.requested_quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Received quantity (${current.received_quantity}) plus waived quantity (${item.waivedQuantity}) exceeds requested quantity (${current.requested_quantity}).`,
          details: [
            {
              field: 'items.waivedQuantity',
              code: 'EXCEEDS_REQUESTED_QUANTITY',
              message: `Received quantity plus waived quantity cannot exceed requested quantity.`,
            },
          ],
        });
      }
    }

    // 5. Update waived_quantity (Zero stock movements, zero balance impact)
    const now = new Date();
    for (const item of sortedItems) {
      const current = itemsMap.get(item.returnItemId)!;
      current.waived_quantity = item.waivedQuantity;
    }

    returnRecord.updated_at = now;

    const newETag = this.computeReturnETag(returnRecord);
    const returnView = this.buildReturnView(returnRecord, items, staffAuthority);

    const result: ReturnFinalizeResult = {
      returnView,
      etag: newETag,
      isReplay: false,
    };

    this.memoryIdempotency.set(scopedOperationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Database implementation of finalizeReturnReceipt.
   */
  private async executeFinalizeReceiptDb(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: ReturnFinalizeInput,
    sortedItems: ReturnFinalizeInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnFinalizeResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Idempotency Check
      const existing = this.memoryIdempotency.get(scopedOperationKey);
      if (existing) {
        if (existing.hash === requestHash) {
          return {
            returnView: (existing.result as ReturnFinalizeResult).returnView,
            etag: (existing.result as ReturnFinalizeResult).etag,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key was previously used with different return finalize parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'A finalize operation exists for this key with different items, reason, or return.',
            },
          ],
        });
      }

      // 2. Precondition & Lock Return
      const returnRes = await ctx.client.query<ReturnRecord>(
        `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
        [returnId],
      );

      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
        });
      }

      const returnRecord = returnRes.rows[0];
      const currentETag = this.computeReturnETag(returnRecord);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // 3. State Check
      if (returnRecord.status !== 'received') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Finalize-receipt (missing-parcel waiver) is permitted only in 'received' state; current status is '${returnRecord.status}'.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_TRANSITION',
              message: `Waivers require 'received' return state. Current status is '${returnRecord.status}'.`,
            },
          ],
        });
      }

      // 4. Validate Items & Monotone Counters
      const itemsRes = await ctx.client.query<ReturnItemRecord>(
        `SELECT * FROM return_items WHERE return_id = $1 FOR UPDATE;`,
        [returnId],
      );
      const items = itemsRes.rows;
      const itemsMap = new Map<string, ReturnItemRecord>(items.map((i) => [i.id, i]));

      for (const item of sortedItems) {
        const current = itemsMap.get(item.returnItemId);
        if (!current) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Return item '${item.returnItemId}' does not belong to return '${returnId}'.`,
            details: [
              {
                field: 'items.returnItemId',
                code: 'ITEM_NOT_FOUND',
                message: `Return item '${item.returnItemId}' not found on this return.`,
              },
            ],
          });
        }

        if (item.waivedQuantity < current.waived_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Waived quantity cannot decrease from previous value of ${current.waived_quantity} to ${item.waivedQuantity}.`,
            details: [
              {
                field: 'items.waivedQuantity',
                code: 'DECREASING_COUNTER',
                message: `Cumulative waived quantity must be monotone non-decreasing (current: ${current.waived_quantity}, new: ${item.waivedQuantity}).`,
              },
            ],
          });
        }

        if (current.received_quantity + item.waivedQuantity > current.requested_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Received quantity (${current.received_quantity}) plus waived quantity (${item.waivedQuantity}) exceeds requested quantity (${current.requested_quantity}).`,
            details: [
              {
                field: 'items.waivedQuantity',
                code: 'EXCEEDS_REQUESTED_QUANTITY',
                message: `Received quantity plus waived quantity cannot exceed requested quantity.`,
              },
            ],
          });
        }
      }

      // 5. Update waived_quantity in DB (Zero stock movements, zero balance impact)
      for (const item of sortedItems) {
        await ctx.client.query(
          `UPDATE return_items SET waived_quantity = $1 WHERE id = $2;`,
          [item.waivedQuantity, item.returnItemId],
        );
        const current = itemsMap.get(item.returnItemId)!;
        current.waived_quantity = item.waivedQuantity;
      }

      const updateRes = await ctx.client.query<ReturnRecord>(
        `UPDATE returns SET updated_at = NOW() WHERE id = $1 RETURNING *;`,
        [returnId],
      );
      const updatedReturn = updateRes.rows[0];

      const newETag = this.computeReturnETag(updatedReturn);
      const returnView = this.buildReturnView(updatedReturn, items, staffAuthority);

      const result: ReturnFinalizeResult = {
        returnView,
        etag: newETag,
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
   * POST /api/v1/admin/returns/:returnId/inspection
   * Records cumulative physical return inspection, adjusting quarantine, sellable, and damaged balances.
   * Access: S:inventory.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  async inspectReturn(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: InspectionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnInspectionResult> {
    const sortedItems = input.items
      .slice()
      .sort((a, b) => a.returnItemId.localeCompare(b.returnItemId));

    const canonicalPayload = canonicalizeJson({
      returnId,
      reason: input.reason,
      items: sortedItems,
    });

    const requestHash = createHash('sha256')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    const scopedOperationKey = `${staffAuthority.staffId}:return.inspect:${returnId}:${idempotencyKey}`;

    if (this.db.isConfigured()) {
      return this.executeInspectReturnDb(
        returnId,
        ifMatch,
        idempotencyKey,
        scopedOperationKey,
        requestHash,
        input,
        sortedItems,
        staffAuthority,
      );
    }

    return this.executeInspectReturnMemory(
      returnId,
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
   * In-Memory implementation of inspectReturn.
   */
  private async executeInspectReturnMemory(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: InspectionInput,
    sortedItems: InspectionInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnInspectionResult> {
    // 1. Idempotency Check
    const existing = this.memoryIdempotency.get(scopedOperationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          returnView: (existing.result as ReturnInspectionResult).returnView,
          etag: (existing.result as ReturnInspectionResult).etag,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency key was previously used with different return inspection parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'An inspection operation exists for this key with different items, reason, or return.',
          },
        ],
      });
    }

    // 2. Precondition & Lock Return
    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
      });
    }

    const currentETag = this.computeReturnETag(returnRecord);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    // 3. State Check: strictly received
    if (returnRecord.status !== 'received') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Inspection is permitted only in 'received' state; current status is '${returnRecord.status}'.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_TRANSITION',
            message: `Inspection requires 'received' return state. Current status is '${returnRecord.status}'.`,
          },
        ],
      });
    }

    // 4. Validate Items & Monotone Counters
    const items = this.memoryReturnItems.get(returnId) ?? [];
    const itemsMap = new Map<string, ReturnItemRecord>(items.map((i) => [i.id, i]));

    for (const item of sortedItems) {
      const current = itemsMap.get(item.returnItemId);
      if (!current) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Return item '${item.returnItemId}' does not belong to return '${returnId}'.`,
          details: [
            {
              field: 'items.returnItemId',
              code: 'ITEM_NOT_FOUND',
              message: `Return item '${item.returnItemId}' not found on this return.`,
            },
          ],
        });
      }

      if (item.sellableQuantity < current.sellable_quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Sellable quantity cannot decrease from previous value of ${current.sellable_quantity} to ${item.sellableQuantity}.`,
          details: [
            {
              field: 'items.sellableQuantity',
              code: 'DECREASING_COUNTER',
              message: `Cumulative sellable quantity must be monotone non-decreasing (current: ${current.sellable_quantity}, new: ${item.sellableQuantity}).`,
            },
          ],
        });
      }

      if (item.damagedQuantity < current.damaged_quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Damaged quantity cannot decrease from previous value of ${current.damaged_quantity} to ${item.damagedQuantity}.`,
          details: [
            {
              field: 'items.damagedQuantity',
              code: 'DECREASING_COUNTER',
              message: `Cumulative damaged quantity must be monotone non-decreasing (current: ${current.damaged_quantity}, new: ${item.damagedQuantity}).`,
            },
          ],
        });
      }

      if (item.sellableQuantity + item.damagedQuantity > current.received_quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Sellable quantity (${item.sellableQuantity}) plus damaged quantity (${item.damagedQuantity}) exceeds received quantity (${current.received_quantity}).`,
          details: [
            {
              field: 'items',
              code: 'EXCEEDS_RECEIVED_QUANTITY',
              message: `Total inspected quantity (${item.sellableQuantity + item.damagedQuantity}) cannot exceed received quantity (${current.received_quantity}).`,
            },
          ],
        });
      }
    }

    // 5. Calculate Deltas
    const deltas = sortedItems.map((item) => {
      const current = itemsMap.get(item.returnItemId)!;
      return {
        item,
        current,
        deltaSellable: item.sellableQuantity - current.sellable_quantity,
        deltaDamaged: item.damagedQuantity - current.damaged_quantity,
      };
    });

    const totalDeltaSellable = deltas.reduce((sum, d) => sum + d.deltaSellable, 0);
    const totalDeltaDamaged = deltas.reduce((sum, d) => sum + d.deltaDamaged, 0);

    // If both zero, valid no-op under new key
    if (totalDeltaSellable === 0 && totalDeltaDamaged === 0) {
      const returnView = this.buildReturnView(returnRecord, items, staffAuthority);
      const result: ReturnInspectionResult = {
        returnView,
        etag: currentETag,
        isReplay: false,
      };
      this.memoryIdempotency.set(scopedOperationKey, {
        hash: requestHash,
        result,
      });
      return result;
    }

    // 6. Apply positive deltas to inventory and stock movements
    const now = new Date();
    for (const { item, current, deltaSellable, deltaDamaged } of deltas) {
      if (deltaSellable === 0 && deltaDamaged === 0) continue;

      const totalItemDelta = deltaSellable + deltaDamaged;

      // Find source shipment item for variantId and frozen unitCost
      const allShipments = this.bookingService.getAllMemoryShipments();
      let foundVariantId = '';
      let unitCostStr = '0.000000';

      for (const s of allShipments) {
        const sItems = this.bookingService.getMemoryShipmentItems(s.id);
        const match = sItems.find((si) => si.id === current.shipment_item_id);
        if (match) {
          const orderItems = this.bookingService.getMemoryOrderItems(s.order_id);
          const oi = orderItems.find((o) => o.id === match.order_item_id);
          foundVariantId = (match as any).variant_id ?? oi?.variant_id ?? '';
          if (match.unit_cost !== undefined && match.unit_cost !== null) {
            unitCostStr = formatUnitCost(parseUnitCost(String(match.unit_cost)));
          }
          break;
        }
      }

      // Record in-memory stock movement
      const movements = this.memoryStockMovements.get(foundVariantId) ?? [];
      movements.push({
        id: randomUUID(),
        variant_id: foundVariantId,
        shipment_item_id: current.shipment_item_id,
        return_item_id: current.id,
        operation_key: `${idempotencyKey}:${current.id}:${item.sellableQuantity}:${item.damagedQuantity}`,
        kind: 'inspection',
        sellable_delta: deltaSellable,
        reserved_delta: 0,
        quarantine_delta: -totalItemDelta,
        damaged_delta: deltaDamaged,
        unit_cost: unitCostStr,
        reason: input.reason,
        occurred_at: now,
        actor_staff_id: staffAuthority.staffId,
        created_at: now,
      });
      this.memoryStockMovements.set(foundVariantId, movements);

      // Update in-memory inventory balance
      let balance = this.memoryInventoryBalances.get(foundVariantId);
      if (!balance) {
        balance = {
          id: randomUUID(),
          variant_id: foundVariantId,
          sellable_on_hand: deltaSellable,
          reserved_quantity: 0,
          quarantine_quantity: -totalItemDelta,
          damaged_quantity: deltaDamaged,
          weighted_average_cost: unitCostStr,
          revision: 1n,
          created_at: now,
          updated_at: now,
        };
      } else {
        balance.quarantine_quantity -= totalItemDelta;
        balance.damaged_quantity += deltaDamaged;

        if (deltaSellable > 0) {
          const newWac = calculateWeightedAverageCost(
            balance.sellable_on_hand,
            balance.weighted_average_cost,
            deltaSellable,
            unitCostStr,
          );
          balance.sellable_on_hand += deltaSellable;
          balance.weighted_average_cost = newWac;
        }

        balance.revision += 1n;
        balance.updated_at = now;
      }
      this.memoryInventoryBalances.set(foundVariantId, balance);

      // Update return item
      current.sellable_quantity = item.sellableQuantity;
      current.damaged_quantity = item.damagedQuantity;
      current.inspected_at = now;

      // Determine disposition
      if (current.sellable_quantity > 0 && current.damaged_quantity > 0) {
        current.disposition = 'mixed';
      } else if (current.sellable_quantity > 0) {
        current.disposition = 'sellable';
      } else if (current.damaged_quantity > 0) {
        current.disposition = 'damaged';
      } else if (current.received_quantity > 0) {
        current.disposition = 'quarantine';
      } else {
        current.disposition = 'pending';
      }
    }

    // 7. Check if full inspection is complete across ALL items of the return
    const allItems = this.memoryReturnItems.get(returnId) ?? [];
    const isFullyInspected =
      allItems.length > 0 &&
      allItems.every(
        (ri) =>
          ri.received_quantity + ri.waived_quantity === ri.requested_quantity &&
          ri.sellable_quantity + ri.damaged_quantity === ri.received_quantity,
      );

    if (isFullyInspected) {
      returnRecord.status = 'inspected';
    }

    returnRecord.updated_at = now;

    const newETag = this.computeReturnETag(returnRecord);
    const returnView = this.buildReturnView(returnRecord, allItems, staffAuthority);

    const result: ReturnInspectionResult = {
      returnView,
      etag: newETag,
      isReplay: false,
    };

    this.memoryIdempotency.set(scopedOperationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Database implementation of inspectReturn.
   */
  private async executeInspectReturnDb(
    returnId: string,
    ifMatch: string,
    idempotencyKey: string,
    scopedOperationKey: string,
    requestHash: string,
    input: InspectionInput,
    sortedItems: InspectionInput['items'],
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<ReturnInspectionResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Idempotency Check
      const existing = this.memoryIdempotency.get(scopedOperationKey);
      if (existing) {
        if (existing.hash === requestHash) {
          return {
            returnView: (existing.result as ReturnInspectionResult).returnView,
            etag: (existing.result as ReturnInspectionResult).etag,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key was previously used with different return inspection parameters.',
          details: [
            {
              field: 'idempotency-key',
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'An inspection operation exists for this key with different items, reason, or return.',
            },
          ],
        });
      }

      // 2. Precondition & Lock Return
      const returnRes = await ctx.client.query<ReturnRecord>(
        `SELECT * FROM returns WHERE id = $1 FOR UPDATE;`,
        [returnId],
      );

      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
        });
      }

      const returnRecord = returnRes.rows[0];
      const currentETag = this.computeReturnETag(returnRecord);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // 3. State Check
      if (returnRecord.status !== 'received') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Inspection is permitted only in 'received' state; current status is '${returnRecord.status}'.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_TRANSITION',
              message: `Inspection requires 'received' return state. Current status is '${returnRecord.status}'.`,
            },
          ],
        });
      }

      // 4. Validate Items & Monotone Counters
      const itemsRes = await ctx.client.query<ReturnItemRecord>(
        `SELECT * FROM return_items WHERE return_id = $1 FOR UPDATE;`,
        [returnId],
      );
      const items = itemsRes.rows;
      const itemsMap = new Map<string, ReturnItemRecord>(items.map((i) => [i.id, i]));

      for (const item of sortedItems) {
        const current = itemsMap.get(item.returnItemId);
        if (!current) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Return item '${item.returnItemId}' does not belong to return '${returnId}'.`,
            details: [
              {
                field: 'items.returnItemId',
                code: 'ITEM_NOT_FOUND',
                message: `Return item '${item.returnItemId}' not found on this return.`,
              },
            ],
          });
        }

        if (item.sellableQuantity < current.sellable_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Sellable quantity cannot decrease from previous value of ${current.sellable_quantity} to ${item.sellableQuantity}.`,
            details: [
              {
                field: 'items.sellableQuantity',
                code: 'DECREASING_COUNTER',
                message: `Cumulative sellable quantity must be monotone non-decreasing (current: ${current.sellable_quantity}, new: ${item.sellableQuantity}).`,
              },
            ],
          });
        }

        if (item.damagedQuantity < current.damaged_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Damaged quantity cannot decrease from previous value of ${current.damaged_quantity} to ${item.damagedQuantity}.`,
            details: [
              {
                field: 'items.damagedQuantity',
                code: 'DECREASING_COUNTER',
                message: `Cumulative damaged quantity must be monotone non-decreasing (current: ${current.damaged_quantity}, new: ${item.damagedQuantity}).`,
              },
            ],
          });
        }

        if (item.sellableQuantity + item.damagedQuantity > current.received_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Sellable quantity (${item.sellableQuantity}) plus damaged quantity (${item.damagedQuantity}) exceeds received quantity (${current.received_quantity}).`,
            details: [
              {
                field: 'items',
                code: 'EXCEEDS_RECEIVED_QUANTITY',
                message: `Total inspected quantity (${item.sellableQuantity + item.damagedQuantity}) cannot exceed received quantity (${current.received_quantity}).`,
              },
            ],
          });
        }
      }

      // 5. Calculate Deltas
      const deltas = sortedItems.map((item) => {
        const current = itemsMap.get(item.returnItemId)!;
        return {
          item,
          current,
          deltaSellable: item.sellableQuantity - current.sellable_quantity,
          deltaDamaged: item.damagedQuantity - current.damaged_quantity,
        };
      });

      const totalDeltaSellable = deltas.reduce((sum, d) => sum + d.deltaSellable, 0);
      const totalDeltaDamaged = deltas.reduce((sum, d) => sum + d.deltaDamaged, 0);

      // If both zero, valid no-op under new key
      if (totalDeltaSellable === 0 && totalDeltaDamaged === 0) {
        const returnView = this.buildReturnView(returnRecord, items, staffAuthority);
        const result: ReturnInspectionResult = {
          returnView,
          etag: currentETag,
          isReplay: false,
        };
        this.memoryIdempotency.set(scopedOperationKey, {
          hash: requestHash,
          result,
        });
        return result;
      }

      // 6. Apply positive deltas
      for (const { item, current, deltaSellable, deltaDamaged } of deltas) {
        if (deltaSellable === 0 && deltaDamaged === 0) continue;

        const totalItemDelta = deltaSellable + deltaDamaged;

        const srcRes = await ctx.client.query<{
          variant_id: string;
          unit_cost: string | number;
        }>(
          `SELECT oi.variant_id, si.unit_cost
           FROM shipment_items si
           JOIN order_items oi ON oi.id = si.order_item_id
           WHERE si.id = $1;`,
          [current.shipment_item_id],
        );

        const variantId = srcRes.rows[0]?.variant_id;
        const rawUnitCost = srcRes.rows[0]?.unit_cost;
        const unitCostStr =
          rawUnitCost !== undefined && rawUnitCost !== null
            ? formatUnitCost(parseUnitCost(String(rawUnitCost)))
            : '0.000000';

        const operationKey = `${idempotencyKey}:${current.id}:${item.sellableQuantity}:${item.damagedQuantity}`;

        // Insert stock movement
        await ctx.client.query(
          `INSERT INTO stock_movements (
            id, variant_id, shipment_item_id, return_item_id, operation_key,
            kind, sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
            unit_cost, reason, occurred_at, actor_staff_id, created_at
          ) VALUES (
            gen_random_uuid(), $1, $2, $3, $4,
            'inspection', $5, 0, $6, $7,
            $8, $9, NOW(), $10, NOW()
          );`,
          [
            variantId,
            current.shipment_item_id,
            current.id,
            operationKey,
            deltaSellable,
            -totalItemDelta,
            deltaDamaged,
            unitCostStr,
            input.reason,
            staffAuthority.staffId,
          ],
        );

        // Lock and update inventory balance
        const balanceRes = await ctx.client.query<{
          id: string;
          sellable_on_hand: number;
          weighted_average_cost: string;
        }>(
          `SELECT id, sellable_on_hand, weighted_average_cost
           FROM inventory_balances
           WHERE variant_id = $1 FOR UPDATE;`,
          [variantId],
        );

        if (balanceRes.rowCount && balanceRes.rowCount > 0) {
          const oldSellable = balanceRes.rows[0].sellable_on_hand;
          const oldWac = balanceRes.rows[0].weighted_average_cost;
          let newWac = oldWac;
          if (deltaSellable > 0) {
            newWac = calculateWeightedAverageCost(
              oldSellable,
              oldWac,
              deltaSellable,
              unitCostStr,
            );
          }

          await ctx.client.query(
            `UPDATE inventory_balances
             SET quarantine_quantity = quarantine_quantity - $1,
                 damaged_quantity = damaged_quantity + $2,
                 sellable_on_hand = sellable_on_hand + $3,
                 weighted_average_cost = $4,
                 revision = revision + 1,
                 updated_at = NOW()
             WHERE variant_id = $5;`,
            [totalItemDelta, deltaDamaged, deltaSellable, newWac, variantId],
          );
        } else {
          await ctx.client.query(
            `INSERT INTO inventory_balances (
              id, variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
              damaged_quantity, weighted_average_cost, revision, created_at, updated_at
            ) VALUES (
              gen_random_uuid(), $1, $2, 0, $3, $4, $5, 1, NOW(), NOW()
            );`,
            [variantId, deltaSellable, -totalItemDelta, deltaDamaged, unitCostStr],
          );
        }

        // Determine disposition
        let newDisposition = current.disposition;
        if (item.sellableQuantity > 0 && item.damagedQuantity > 0) {
          newDisposition = 'mixed';
        } else if (item.sellableQuantity > 0) {
          newDisposition = 'sellable';
        } else if (item.damagedQuantity > 0) {
          newDisposition = 'damaged';
        } else if (current.received_quantity > 0) {
          newDisposition = 'quarantine';
        } else {
          newDisposition = 'pending';
        }

        // Update return item
        await ctx.client.query(
          `UPDATE return_items
           SET sellable_quantity = $1,
               damaged_quantity = $2,
               disposition = $3,
               inspected_at = NOW()
           WHERE id = $4;`,
          [item.sellableQuantity, item.damagedQuantity, newDisposition, current.id],
        );

        current.sellable_quantity = item.sellableQuantity;
        current.damaged_quantity = item.damagedQuantity;
        current.disposition = newDisposition;
        current.inspected_at = new Date();
      }

      // 7. Check if full inspection is complete across all items
      const isFullyInspected =
        items.length > 0 &&
        items.every(
          (ri) =>
            ri.received_quantity + ri.waived_quantity === ri.requested_quantity &&
            ri.sellable_quantity + ri.damaged_quantity === ri.received_quantity,
        );

      let updatedReturn: ReturnRecord;
      if (isFullyInspected) {
        const updateRes = await ctx.client.query<ReturnRecord>(
          `UPDATE returns
           SET status = 'inspected', updated_at = NOW()
           WHERE id = $1
           RETURNING *;`,
          [returnId],
        );
        updatedReturn = updateRes.rows[0];
      } else {
        const updateRes = await ctx.client.query<ReturnRecord>(
          `UPDATE returns
           SET updated_at = NOW()
           WHERE id = $1
           RETURNING *;`,
          [returnId],
        );
        updatedReturn = updateRes.rows[0];
      }

      const newETag = this.computeReturnETag(updatedReturn);
      const returnView = this.buildReturnView(updatedReturn, items, staffAuthority);

      const result: ReturnInspectionResult = {
        returnView,
        etag: newETag,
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
   * GET /api/v1/admin/returns/:returnId
   * Reads return view with ETag header.
   * Access: S:orders.view
   */
  async getReturnById(
    returnId: string,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ returnView: ReturnView; etag: string }> {
    if (this.db.isConfigured()) {
      const returnRes = await this.db.query<ReturnRecord>(
        `SELECT * FROM returns WHERE id = $1;`,
        [returnId],
      );
      if (!returnRes.rowCount || returnRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Return not found with id: ${returnId}`,
        });
      }
      const returnRecord = returnRes.rows[0];
      const itemsRes = await this.db.query<ReturnItemRecord>(
        `SELECT * FROM return_items WHERE return_id = $1 ORDER BY created_at ASC;`,
        [returnId],
      );
      const etag = this.computeReturnETag(returnRecord);
      const returnView = this.buildReturnView(returnRecord, itemsRes.rows, staffAuthority);
      return { returnView, etag };
    }

    const returnRecord = this.memoryReturns.get(returnId);
    if (!returnRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Return not found with id: ${returnId}`,
      });
    }
    const items = this.memoryReturnItems.get(returnId) ?? [];
    const etag = this.computeReturnETag(returnRecord);
    const returnView = this.buildReturnView(returnRecord, items, staffAuthority);
    return { returnView, etag };
  }

  /**
   * GET /api/v1/admin/returns
   * Lists returns with keyset cursor pagination.
   * Access: S:orders.view
   */
  async listReturns(
    query: ReturnListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ReturnView>> {
    const limit = query.limit ?? 25;

    if (this.db.isConfigured()) {
      return this.listReturnsDb(query, limit, staffAuthority);
    }
    return this.listReturnsMemory(query, limit, staffAuthority);
  }

  /**
   * In-Memory keyset pagination for returns.
   */
  private listReturnsMemory(
    query: ReturnListQuery,
    limit: number,
    staffAuthority: EffectiveStaffAuthority,
  ): Page<ReturnView> {
    let returns = Array.from(this.memoryReturns.values());

    if (query.status) {
      returns = returns.filter((r) => r.status === query.status);
    }
    if (query.orderId) {
      returns = returns.filter((r) => r.order_id === query.orderId);
    }

    // Sort by created_at DESC, id DESC
    returns.sort((a, b) => {
      const timeDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'returns:desc',
      });
      const cursorTime = decoded.lastValue
        ? new Date(String(decoded.lastValue)).getTime()
        : null;
      const cursorId = decoded.lastId;

      returns = returns.filter((r) => {
        const rTime = new Date(r.created_at).getTime();
        if (cursorTime === null) return true;
        if (rTime < cursorTime) return true;
        if (rTime === cursorTime && cursorId && r.id.localeCompare(cursorId) < 0) return true;
        return false;
      });
    }

    const hasMore = returns.length > limit;
    const pagedRecords = returns.slice(0, limit);

    const items: ReturnView[] = pagedRecords.map((r) => {
      const rItems = this.memoryReturnItems.get(r.id) ?? [];
      return this.buildReturnView(r, rItems, staffAuthority);
    });

    let nextCursor: string | null = null;
    if (hasMore && pagedRecords.length > 0) {
      const last = pagedRecords[pagedRecords.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'returns:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
      });
    }

    return {
      items,
      pageInfo: {
        hasNextPage: hasMore,
        limit,
        hasMore,
        nextCursor,
      },
      data: items,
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
   * Database keyset pagination for returns.
   */
  private async listReturnsDb(
      query: ReturnListQuery,
      limit: number,
      staffAuthority: EffectiveStaffAuthority,
    ): Promise<Page<ReturnView>> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (query.status) {
      conditions.push(`status = $${paramIndex++}`);
      params.push(query.status);
    }
    if (query.orderId) {
      conditions.push(`order_id = $${paramIndex++}`);
      params.push(query.orderId);
    }

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'returns:desc',
      });
      const cursorTime = decoded.lastValue ? String(decoded.lastValue) : null;
      const cursorId = decoded.lastId;

      if (cursorTime && cursorId) {
        conditions.push(
          `(created_at < $${paramIndex}::timestamptz OR (created_at = $${paramIndex}::timestamptz AND id < $${paramIndex + 1}::uuid))`,
        );
        params.push(cursorTime, cursorId);
        paramIndex += 2;
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT * FROM returns
      ${whereClause}
      ORDER BY created_at DESC, id DESC
      LIMIT $${paramIndex};
    `;
    params.push(limit + 1);

    const res = await this.db.query<ReturnRecord>(sql, params);
    const rows = res.rows;
    const hasMore = rows.length > limit;
    const pagedRecords = rows.slice(0, limit);

    // Fetch return items for paged records
    const returnIds = pagedRecords.map((r) => r.id);
    const itemsMap = new Map<string, ReturnItemRecord[]>();

    if (returnIds.length > 0) {
      const itemsRes = await this.db.query<ReturnItemRecord>(
        `SELECT * FROM return_items WHERE return_id = ANY($1::uuid[]) ORDER BY created_at ASC;`,
        [returnIds],
      );
      for (const item of itemsRes.rows) {
        const list = itemsMap.get(item.return_id) ?? [];
        list.push(item);
        itemsMap.set(item.return_id, list);
      }
    }

    const items: ReturnView[] = pagedRecords.map((r) => {
      const rItems = itemsMap.get(r.id) ?? [];
      return this.buildReturnView(r, rItems, staffAuthority);
    });

    let nextCursor: string | null = null;
    if (hasMore && pagedRecords.length > 0) {
      const last = pagedRecords[pagedRecords.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'returns:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
      });
    }

    return {
      items,
      pageInfo: {
        hasNextPage: hasMore,
        limit,
        hasMore,
        nextCursor,
      },
      data: items,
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
   * Resolves and locks source shipment items from the database.
   */
  private async resolveSourceShipmentItemsDb(
      client: any,
      orderId: string,
      items: ReturnInput['items'],
    ): Promise<Map<string, SourceShipmentItemInfo>> {
    const shipmentItemIds = items.map((i) => i.shipmentItemId);
    const res = await client.query(
      `SELECT
        si.id,
        si.shipment_id,
        si.order_item_id,
        si.quantity,
        s.order_id,
        s.status as shipment_status
      FROM shipment_items si
      JOIN shipments s ON s.id = si.shipment_id
      WHERE si.id = ANY($1::uuid[])
      FOR UPDATE;`,
      [shipmentItemIds],
    );

    const map = new Map<string, SourceShipmentItemInfo>();
    for (const row of res.rows) {
      map.set(row.id, {
        id: row.id,
        shipmentId: row.shipment_id,
        orderId: row.order_id,
        orderItemId: row.order_item_id,
        variantId: '',
        quantity: row.quantity,
        shipmentStatus: row.shipment_status,
      });
    }

    // Check cumulative requested quantity across all non-rejected returns
    const activeReturnsRes = await client.query(
      `SELECT
        ri.shipment_item_id,
        COALESCE(SUM(ri.requested_quantity), 0)::integer as active_requested_qty
      FROM return_items ri
      JOIN returns r ON r.id = ri.return_id
      WHERE ri.shipment_item_id = ANY($1::uuid[])
        AND r.status <> 'rejected'
      GROUP BY ri.shipment_item_id;`,
      [shipmentItemIds],
    );

    const activeRequestedMap = new Map<string, number>();
    for (const row of activeReturnsRes.rows) {
      activeRequestedMap.set(row.shipment_item_id, row.active_requested_qty);
    }

    // Attach active requested quantities for validation
    for (const [id, info] of map.entries()) {
      const activeQty = activeRequestedMap.get(id) ?? 0;
      (info as any).activeRequestedQuantity = activeQty;
    }

    return map;
  }

  /**
   * Resolves source shipment items from in-memory stores.
   */
  private resolveSourceShipmentItemsMemory(
    orderId: string,
    items: ReturnInput['items'],
  ): Map<string, SourceShipmentItemInfo> {
    const map = new Map<string, SourceShipmentItemInfo>();
    const allShipments = this.bookingService.getAllMemoryShipments();

    for (const item of items) {
      let found = false;
      for (const s of allShipments) {
        const sItems = this.bookingService.getMemoryShipmentItems(s.id);
        const match = sItems.find((si) => si.id === item.shipmentItemId);
        if (match) {
          map.set(match.id, {
            id: match.id,
            shipmentId: s.id,
            orderId: s.order_id,
            orderItemId: match.order_item_id,
            variantId: (match as unknown as { variant_id?: string }).variant_id ?? '',
            quantity: match.quantity,
            shipmentStatus: s.status,
            unitCostMinor: match.unit_cost ? Number(match.unit_cost) : null,
          });
          found = true;
          break;
        }
      }
      if (!found) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Shipment item '${item.shipmentItemId}' was not found.`,
          details: [
            {
              field: 'shipmentItemId',
              code: 'NOT_FOUND',
              message: `Shipment item not found: ${item.shipmentItemId}`,
            },
          ],
        });
      }
    }

    // Calculate active requested quantities from memoryReturns
    const activeReturns = Array.from(this.memoryReturns.values()).filter(
      (r) => r.status !== 'rejected',
    );
    const activeRequestedMap = new Map<string, number>();

    for (const r of activeReturns) {
      const rItems = this.memoryReturnItems.get(r.id) ?? [];
      for (const ri of rItems) {
        const cur = activeRequestedMap.get(ri.shipment_item_id) ?? 0;
        activeRequestedMap.set(ri.shipment_item_id, cur + ri.requested_quantity);
      }
    }

    for (const [id, info] of map.entries()) {
      const activeQty = activeRequestedMap.get(id) ?? 0;
      (info as any).activeRequestedQuantity = activeQty;
    }

    return map;
  }

  /**
   * Validates business constraints on return items:
   * - Must belong to parent order
   * - Must be dispatched
   * - Must match return kind (failed_delivery vs return/exchange)
   * - Cumulative requested quantity cannot exceed source shipment quantity
   */
  private validateReturnItemsConstraints(
    orderId: string,
    kind: ReturnInput['kind'],
    requestedItems: ReturnInput['items'],
    sourceItems: Map<string, SourceShipmentItemInfo>,
  ): void {
    const DISPATCHED_STATUSES = new Set([
      'shipped',
      'out_for_delivery',
      'delivered',
      'failed_delivery',
      'returned',
    ]);

    for (const reqItem of requestedItems) {
      const src = sourceItems.get(reqItem.shipmentItemId);
      if (!src) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Shipment item '${reqItem.shipmentItemId}' does not exist.`,
          details: [
            {
              field: 'items.shipmentItemId',
              code: 'ITEM_NOT_FOUND',
              message: `Shipment item not found: ${reqItem.shipmentItemId}`,
            },
          ],
        });
      }

      // 1. Order Consistency
      if (src.orderId !== orderId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Shipment item '${reqItem.shipmentItemId}' does not belong to order '${orderId}'.`,
          details: [
            {
              field: 'shipmentItemId',
              code: 'ITEM_MISMATCH',
              message: `Shipment item belongs to order '${src.orderId}', not '${orderId}'.`,
            },
          ],
        });
      }

      // 2. Dispatched Status Check
      if (!DISPATCHED_STATUSES.has(src.shipmentStatus)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cannot create return for undispatched shipment in '${src.shipmentStatus}' status.`,
          details: [
            {
              field: 'shipmentItemId',
              code: 'SHIPMENT_NOT_DISPATCHED',
              message: `Source shipment is not in a dispatched state (current: ${src.shipmentStatus}).`,
            },
          ],
        });
      }

      // 3. Kind Consistency Check
      if (kind === 'failed_delivery') {
        if (src.shipmentStatus !== 'failed_delivery' && src.shipmentStatus !== 'returned') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Failed-delivery return requests are only permitted for shipments in 'failed_delivery' or 'returned' status.`,
            details: [
              {
                field: 'kind',
                code: 'INVALID_KIND_FOR_STATUS',
                message: `Source shipment is in '${src.shipmentStatus}' status, but kind is 'failed_delivery'.`,
              },
            ],
          });
        }
      } else {
        // kind === 'return' or kind === 'exchange'
        if (src.shipmentStatus !== 'delivered') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Customer return and exchange requests are only permitted for 'delivered' shipments.`,
            details: [
              {
                field: 'kind',
                code: 'INVALID_KIND_FOR_STATUS',
                message: `Source shipment is in '${src.shipmentStatus}' status, but kind is '${kind}'.`,
              },
            ],
          });
        }
      }

      // 4. Cumulative Requested Conservation
      const activeRequested = (src as any).activeRequestedQuantity ?? 0;
      const remainingEligible = src.quantity - activeRequested;

      if (reqItem.quantity > remainingEligible) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Requested quantity (${reqItem.quantity}) exceeds remaining returnable quantity (${remainingEligible}) for shipment item.`,
          details: [
            {
              field: 'quantity',
              code: 'QUANTITY_EXCEEDED',
              message: `Requested quantity (${reqItem.quantity}) exceeds eligible unreturned quantity (${remainingEligible}).`,
            },
          ],
        });
      }
    }
  }

  /**
   * Validates legal case transition progression in memory.
   */
  private validateTransitionLegality(
    returnRecord: ReturnRecord,
    items: ReturnItemRecord[],
    nextStatus: ReturnTransitionInput['nextStatus'],
  ): void {
    const cur = returnRecord.status;

    // Check terminal states
    if (cur === 'closed' || cur === 'rejected') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Return is in terminal state '${cur}' and cannot be transitioned.`,
      });
    }

    if (cur === 'received') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message:
          "Returns in 'received' state cannot be transitioned via /transitions. Physical receipts and waivers own progression.",
      });
    }

    // Graph checks:
    // requested -> approved | rejected
    // approved -> in_transit | rejected
    // in_transit -> rejected (before physical receipt/credit/payout)
    // inspected -> closed (after credits)

    if (cur === 'requested') {
      if (nextStatus !== 'approved' && nextStatus !== 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'requested' to '${nextStatus}'. Allowed: approved, rejected.`,
        });
      }
    } else if (cur === 'approved') {
      if (nextStatus !== 'in_transit' && nextStatus !== 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'approved' to '${nextStatus}'. Allowed: in_transit, rejected.`,
        });
      }
    } else if (cur === 'in_transit') {
      if (nextStatus !== 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'in_transit' to '${nextStatus}'. Receipt commands own progression to received.`,
        });
      }
    } else if (cur === 'inspected') {
      if (nextStatus !== 'closed') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'inspected' to '${nextStatus}'. Allowed: closed.`,
        });
      }
    }

    // Guard: rejection forbidden after physical receipt, economic credit, or cash payout
    if (nextStatus === 'rejected') {
      if (returnRecord.received_at !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after physical receipt has occurred.',
        });
      }

      const receivedUnits = items.reduce((sum, item) => sum + item.received_quantity, 0);
      if (receivedUnits > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after physical units have been received.',
        });
      }

      const credits = this.memoryCredits.get(returnRecord.id) ?? [];
      if (credits.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after economic credits have been posted.',
        });
      }

      const refunds = this.memoryRefunds.get(returnRecord.id) ?? [];
      if (refunds.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after refund records have been created.',
        });
      }
    }

    // Guard: closing requires required economic credits if delivered units were inspected
    if (nextStatus === 'closed') {
      if (cur !== 'inspected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from '${cur}' to 'closed'. Returns must be in 'inspected' status to be closed.`,
        });
      }

      // 1. Verify that all return items are completely received or waived, and all received units are inspected
      const isIncomplete = items.some(
        (i) =>
          i.received_quantity + i.waived_quantity !== i.requested_quantity ||
          i.sellable_quantity + i.damaged_quantity !== i.received_quantity,
      );
      if (isIncomplete) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot close return before all items are fully received/waived and inspected.',
        });
      }

      // 2. Economic credits check for delivered goods
      if (returnRecord.kind !== 'failed_delivery') {
        const acceptedUnits = items.reduce(
          (sum, i) => sum + i.sellable_quantity + i.damaged_quantity,
          0,
        );
        if (acceptedUnits > 0) {
          const credits = this.memoryCredits.get(returnRecord.id) ?? [];
          const reversedIds = new Set(
            credits
              .filter((c) => c.direction === 'reversal' && c.reversal_of_id)
              .map((c) => c.reversal_of_id),
          );
          const activeCredits = credits.filter(
            (c) => c.direction !== 'reversal' && !reversedIds.has(c.id),
          );
          if (activeCredits.length === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message: 'Cannot close return before required economic credits are posted.',
            });
          }
        }
      }

      // 3. For exchange returns: verify replacement order is linked
      if (returnRecord.kind === 'exchange') {
        if (!returnRecord.replacement_order_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: 'Cannot close exchange return without a linked replacement order.',
            details: [
              {
                field: 'replacementOrderId',
                code: 'REPLACEMENT_ORDER_REQUIRED',
                message: 'Exchange returns require a replacement order before closure.',
              },
            ],
          });
        }
      }
    }
  }

  /**
   * Validates legal case transition progression in database.
   */
  private async validateTransitionLegalityDb(
    client: any,
    returnRecord: ReturnRecord,
    items: ReturnItemRecord[],
    nextStatus: ReturnTransitionInput['nextStatus'],
  ): Promise<void> {
    const cur = returnRecord.status;

    if (cur === 'closed' || cur === 'rejected') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Return is in terminal state '${cur}' and cannot be transitioned.`,
      });
    }

    if (cur === 'received') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message:
          "Returns in 'received' state cannot be transitioned via /transitions. Physical receipts and waivers own progression.",
      });
    }

    if (cur === 'requested') {
      if (nextStatus !== 'approved' && nextStatus !== 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'requested' to '${nextStatus}'. Allowed: approved, rejected.`,
        });
      }
    } else if (cur === 'approved') {
      if (nextStatus !== 'in_transit' && nextStatus !== 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'approved' to '${nextStatus}'. Allowed: in_transit, rejected.`,
        });
      }
    } else if (cur === 'in_transit') {
      if (nextStatus !== 'rejected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'in_transit' to '${nextStatus}'. Receipt commands own progression to received.`,
        });
      }
    } else if (cur === 'inspected') {
      if (nextStatus !== 'closed') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from 'inspected' to '${nextStatus}'. Allowed: closed.`,
        });
      }
    }

    if (nextStatus === 'rejected') {
      if (returnRecord.received_at !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after physical receipt has occurred.',
        });
      }

      const receivedUnits = items.reduce((sum, item) => sum + item.received_quantity, 0);
      if (receivedUnits > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after physical units have been received.',
        });
      }

      const creditsCheck = await client.query(
        `SELECT COUNT(*)::integer as count FROM order_credits WHERE return_id = $1;`,
        [returnRecord.id],
      );
      if (parseInt(creditsCheck.rows[0]?.count ?? '0', 10) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after economic credits have been posted.',
        });
      }

      const refundsCheck = await client.query(
        `SELECT COUNT(*)::integer as count FROM refunds WHERE return_id = $1;`,
        [returnRecord.id],
      );
      if (parseInt(refundsCheck.rows[0]?.count ?? '0', 10) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot reject return after refund records have been created.',
        });
      }
    }

    if (nextStatus === 'closed') {
      if (cur !== 'inspected') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Cannot transition return from '${cur}' to 'closed'. Returns must be in 'inspected' status to be closed.`,
        });
      }

      // 1. Verify that all return items are completely received or waived, and all received units are inspected
      const isIncomplete = items.some(
        (i) =>
          i.received_quantity + i.waived_quantity !== i.requested_quantity ||
          i.sellable_quantity + i.damaged_quantity !== i.received_quantity,
      );
      if (isIncomplete) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Cannot close return before all items are fully received/waived and inspected.',
        });
      }

      // 2. Economic credits check for delivered goods
      if (returnRecord.kind !== 'failed_delivery') {
        const acceptedUnits = items.reduce(
          (sum, i) => sum + i.sellable_quantity + i.damaged_quantity,
          0,
        );
        if (acceptedUnits > 0) {
          const creditsCheck = await client.query(
            `SELECT COUNT(*)::integer as count FROM order_credits 
             WHERE return_id = $1 
               AND direction = 'credit'
               AND id NOT IN (
                 SELECT reversal_of_id FROM order_credits 
                 WHERE return_id = $1 AND direction = 'reversal' AND reversal_of_id IS NOT NULL
               );`,
            [returnRecord.id],
          );
          if (parseInt(creditsCheck.rows[0]?.count ?? '0', 10) === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message: 'Cannot close return before required economic credits are posted.',
            });
          }
        }
      }

      // 3. For exchange returns: verify replacement order is linked
      if (returnRecord.kind === 'exchange') {
        if (!returnRecord.replacement_order_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: 'Cannot close exchange return without a linked replacement order.',
            details: [
              {
                field: 'replacementOrderId',
                code: 'REPLACEMENT_ORDER_REQUIRED',
                message: 'Exchange returns require a replacement order before closure.',
              },
            ],
          });
        }
      }
    }
  }

  /**
   * Builds ReturnView from return record and items.
   */
  private buildReturnView(
    returnRecord: ReturnRecord,
    items: ReturnItemRecord[],
    staffAuthority: EffectiveStaffAuthority,
    sourceItems?: Map<string, SourceShipmentItemInfo>,
  ): ReturnView {
    const canViewFinance = staffAuthority.hasPermission('finance.view');

    const itemViews: ReturnItemView[] = items.map((item) => {
      const src = sourceItems?.get(item.shipment_item_id);
      return {
        id: item.id,
        returnId: item.return_id,
        orderItemId: item.order_item_id,
        shipmentItemId: item.shipment_item_id,
        requestedQuantity: item.requested_quantity,
        receivedQuantity: item.received_quantity,
        waivedQuantity: item.waived_quantity,
        sellableQuantity: item.sellable_quantity,
        damagedQuantity: item.damaged_quantity,
        disposition: item.disposition,
        inspectedAt: item.inspected_at ? new Date(item.inspected_at).toISOString() : null,
        createdAt: new Date(item.created_at).toISOString(),
        ...(canViewFinance && {
          unitCostMinor: src?.unitCostMinor ?? null,
        }),
      };
    });

    return {
      id: returnRecord.id,
      orderId: returnRecord.order_id,
      kind: returnRecord.kind,
      status: returnRecord.status,
      reason: returnRecord.reason,
      items: itemViews,
      receivedAt: returnRecord.received_at ? new Date(returnRecord.received_at).toISOString() : null,
      replacementOrderId: returnRecord.replacement_order_id,
      updatedAt: new Date(returnRecord.updated_at).toISOString(),
      createdAt: new Date(returnRecord.created_at).toISOString(),
    };
  }
}
