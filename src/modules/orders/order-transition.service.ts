import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { ReservationService } from '../inventory/reservation.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { CheckoutPlacementService } from '../checkout/checkout-placement.service.js';
import { OrderProjectionService } from './order-projection.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  OrderTransitionInput,
  OrderStatusEventView,
  OrderHistoryQuery,
  AdminOrderDetail,
} from './orders.types.js';
import type {
  OrderRecord,
  OrderStatusEventRecord,
} from '../checkout/checkout.types.js';

interface MemoryOperationRecord {
  orderId: string;
  nextStatus: string;
  reason: string;
  actorStaffId: string | null;
  occurredAt: string;
}

const DEFAULT_SYSTEM_STAFF_AUTHORITY: EffectiveStaffAuthority = {
  staffId: '00000000-0000-4000-8000-000000000000',
  userId: '00000000-0000-4000-8000-000000000000',
  roleCode: 'admin',
  staffStatus: 'active',
  userStatus: 'active',
  permissionRevision: 1,
  isSuperAdmin: true,
  isGovernance: false,
  permissions: new Set(['orders.manage', 'orders.view', 'finance.view']),
  hasPermission: () => true,
  hasAllPermissions: () => true,
};

@Injectable()
export class OrderTransitionService {
  private readonly logger = new Logger(OrderTransitionService.name);

  // In-memory operation tracking for idempotency replay and dispatch testing
  private readonly memoryOperations = new Map<string, MemoryOperationRecord>();
  private readonly memoryDispatchedOrders = new Set<string>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly cursorService: CursorService,
    private readonly etagService: ETagService,
    private readonly reservationService: ReservationService,
    private readonly pricingService: PricingService,
    private readonly placementService: CheckoutPlacementService,
    private readonly projectionService: OrderProjectionService,
  ) {}

  /**
   * Resets in-memory stores for testing.
   */
  public clearMemoryStores(): void {
    this.memoryOperations.clear();
    this.memoryDispatchedOrders.clear();
  }

  /**
   * Marks an in-memory order as dispatched to test post-dispatch cancellation blocking.
   */
  public markMemoryOrderDispatched(orderId: string): void {
    this.memoryDispatchedOrders.add(orderId);
  }

  /**
   * POST /api/v1/admin/orders/:orderId/transitions
   * Executes authoritative administrative lifecycle status transitions.
   * Access: S:orders.manage, M (If-Match ETag), K (Idempotency-Key).
   * Conforms to API SPECIFICATION.md § 11.1 & BACKEND-DECISIONS.md §§ 4, 9.
   */
  async transitionOrder(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: OrderTransitionInput,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ order: AdminOrderDetail; etag: string; isReplay: boolean }> {
    const isDb = this.db.isConfigured();
    const effectiveAuthority = staffAuthority ?? DEFAULT_SYSTEM_STAFF_AUTHORITY;

    // 1. Resolve Idempotency Replay First (ADR-007)
    const existingOperation = await this.findExistingOperation(
      idempotencyKey,
      isDb,
    );

    if (existingOperation) {
      if (
        existingOperation.nextStatus === input.nextStatus &&
        (existingOperation.reason === input.reason ||
          (!existingOperation.reason && !input.reason))
      ) {
        // Identical replay: Bypasses stale ETag check and returns saved order projection
        const projection = await this.projectionService.getAdminOrderDetail(
          orderId,
          effectiveAuthority,
        );
        return {
          order: projection.order,
          etag: projection.etag,
          isReplay: true,
        };
      }

      // Replaying same operation key with modified payload throws 409 IDEMPOTENCY_CONFLICT
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message:
          'A request with this idempotency key already exists with different payload.',
      });
    }

    if (isDb) {
      return this.executeTransitionInDatabase(
        orderId,
        ifMatch,
        idempotencyKey,
        input,
        effectiveAuthority,
      );
    }

    return this.executeTransitionInMemory(
      orderId,
      ifMatch,
      idempotencyKey,
      input,
      effectiveAuthority,
    );
  }

  /**
   * GET /api/v1/admin/orders/:orderId/history
   * Returns immutable order status transition history with keyset pagination.
   * Access: S:orders.view.
   */
  async getOrderHistory(
    orderId: string,
    query: OrderHistoryQuery,
  ): Promise<Page<OrderStatusEventView>> {
    const isDb = this.db.isConfigured();
    const limit = query.limit ?? 20;

    // Verify order exists
    await this.assertOrderExists(orderId, isDb);

    if (isDb) {
      return this.getOrderHistoryFromDatabase(orderId, query, limit);
    }

    return this.getOrderHistoryFromMemory(orderId, query, limit);
  }

  // =========================================================================
  // PostgreSQL Database Execution
  // =========================================================================

  private async executeTransitionInDatabase(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: OrderTransitionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ order: AdminOrderDetail; etag: string; isReplay: boolean }> {
    return this.uow.execute(async (ctx) => {
      // Step 1: Hierarchical lock order - Lock order row
      const orderRes = await ctx.client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );

      if (!orderRes.rowCount || orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }

      const order = orderRes.rows[0];

      // Step 2: Validate If-Match ETag against current order revision
      const currentETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        BigInt(order.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // Step 3: Validate state transition legality
      this.validateStatusTransition(order.fulfillment_status, input.nextStatus);

      // Step 4: Execute state-specific inventory & coupon logic
      const previousStatus = order.fulfillment_status;
      let cancelledAt: Date | null = order.cancelled_at
        ? new Date(order.cancelled_at)
        : null;

      if (input.nextStatus === 'confirmed') {
        // Reacquire expired hold if needed or clear hold expiry
        // Pass existing transaction client (ctx.client) to avoid deadlocking with nested UnitOfWork
        await this.reservationService.confirmOrderReservations(
          order.id,
          ctx.client,
        );
      } else if (input.nextStatus === 'cancelled') {
        // Verify pre-dispatch invariant
        const dispatchCheck = await ctx.client.query<{ count: string }>(
          `SELECT COUNT(*)::text as count FROM shipments
           WHERE order_id = $1 AND status IN ('shipped', 'out_for_delivery', 'delivered');`,
          [order.id],
        );

        const dispatchedCount = parseInt(
          dispatchCheck.rows[0]?.count ?? '0',
          10,
        );
        if (dispatchedCount > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message:
              'Order cannot be cancelled after dispatch. Return flows must be used.',
            details: [
              {
                field: 'orderId',
                code: 'CANCEL_DISPATCHED_ORDER_FORBIDDEN',
                message:
                  'Order has already dispatched and cannot be cancelled.',
              },
            ],
          });
        }

        // Release stock holds
        await this.reservationService.cancelOrderReservations(
          order.id,
          input.reason,
          staffAuthority.staffId,
          ctx.client,
        );

        // Release redeemed coupon claims and decrement coupon redemption count
        const claimRes = await ctx.client.query<{
          id: string;
          coupon_id: string;
        }>(
          `SELECT id, coupon_id FROM coupon_claims
           WHERE order_id = $1 AND status = 'redeemed'
           FOR UPDATE;`,
          [order.id],
        );

        for (const claim of claimRes.rows) {
          await ctx.client.query(
            `UPDATE coupon_claims
             SET status = 'released', released_at = NOW()
             WHERE id = $1;`,
            [claim.id],
          );

          await ctx.client.query(
            `UPDATE coupons
             SET redemption_count = GREATEST(0, redemption_count - 1),
                 updated_at = NOW()
             WHERE id = $1;`,
            [claim.coupon_id],
          );
        }

        cancelledAt = new Date();
      }

      // Step 5: Update orders table
      const newRevision = BigInt(order.revision) + 1n;
      await ctx.client.query(
        `UPDATE orders
         SET fulfillment_status = $1,
             cancelled_at = $2,
             revision = $3,
             updated_at = NOW()
         WHERE id = $4;`,
        [input.nextStatus, cancelledAt, newRevision, order.id],
      );

      // Step 6: Insert immutable order_status_events record
      const eventId = randomUUID();
      await ctx.client.query(
        `INSERT INTO order_status_events (
           id, order_id, dimension, previous_status, next_status, reason,
           actor_staff_id, operation_key, occurred_at, created_at
         ) VALUES ($1, $2, 'fulfillment', $3, $4, $5, $6, $7, NOW(), NOW());`,
        [
          eventId,
          order.id,
          previousStatus,
          input.nextStatus,
          input.reason,
          staffAuthority.staffId ?? null,
          idempotencyKey,
        ],
      );

      // Step 7: Record transactional audit & outbox events
      ctx.recordAudit({
        actorSnapshot: {
          type: 'staff',
          id: staffAuthority.staffId || 'system-staff',
          role: staffAuthority.roleCode || 'admin',
        },
        action: 'order.transition',
        resourceType: 'order',
        resourceIdentity: order.id,
        beforeRedacted: {
          fulfillmentStatus: previousStatus,
          revision: order.revision.toString(),
        },
        afterRedacted: {
          fulfillmentStatus: input.nextStatus,
          revision: newRevision.toString(),
          reason: input.reason,
        },
        reason: input.reason,
        correlationId: idempotencyKey,
      });

      ctx.recordOutbox({
        eventKey: `${idempotencyKey}:outbox`,
        topic: 'orders.transitioned',
        aggregateType: 'order',
        aggregateIdentity: order.id,
        payload: {
          orderId: order.id,
          publicNumber: order.public_number,
          previousStatus,
          nextStatus: input.nextStatus,
          reason: input.reason,
          actorStaffId: staffAuthority.staffId ?? null,
          operationKey: idempotencyKey,
          revision: newRevision.toString(),
        },
      });

      // Step 8: Return updated AdminOrderDetail projection
      const projection = await this.projectionService.getAdminOrderDetail(
        order.id,
        staffAuthority,
      );

      return {
        order: projection.order,
        etag: projection.etag,
        isReplay: false,
      };
    });
  }

  private async getOrderHistoryFromDatabase(
    orderId: string,
    query: OrderHistoryQuery,
    limit: number,
  ): Promise<Page<OrderStatusEventView>> {
    let lastOccurredAt: string | null = null;
    let lastId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'history:desc',
      });
      lastOccurredAt =
        decoded.lastValue !== null ? String(decoded.lastValue) : null;
      lastId = decoded.lastId;
    }

    const conditions: string[] = ['order_id = $1'];
    const params: unknown[] = [orderId];
    let pIdx = 2;

    if (lastOccurredAt && lastId) {
      conditions.push(
        `(occurred_at < $${pIdx} OR (occurred_at = $${pIdx} AND id < $${pIdx + 1}))`,
      );
      params.push(lastOccurredAt, lastId);
      pIdx += 2;
    }

    params.push(limit + 1);

    const sql = `
      SELECT id, order_id, dimension, previous_status, next_status, reason,
             actor_staff_id, operation_key, occurred_at
      FROM order_status_events
      WHERE ${conditions.join(' AND ')}
      ORDER BY occurred_at DESC, id DESC
      LIMIT $${pIdx};
    `;

    const res = await this.db.query<OrderStatusEventRecord>(sql, params);
    const hasMore = res.rows.length > limit;
    const records = hasMore ? res.rows.slice(0, limit) : res.rows;

    let nextCursor: string | null = null;
    if (hasMore && records.length > 0) {
      const last = records[records.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'history:desc',
        lastValue: new Date(last.occurred_at).toISOString(),
        lastId: last.id,
      });
    }

    const views: OrderStatusEventView[] = records.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      dimension: r.dimension,
      previousStatus: r.previous_status,
      nextStatus: r.next_status,
      reason: r.reason || '',
      occurredAt: new Date(r.occurred_at).toISOString(),
      actorStaffId: r.actor_staff_id,
    }));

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

  // =========================================================================
  // In-Memory Execution (Fallbacks & Unit Testing)
  // =========================================================================

  private async executeTransitionInMemory(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: OrderTransitionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ order: AdminOrderDetail; etag: string; isReplay: boolean }> {
    const order = this.placementService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    // Validate ETag
    const currentETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    this.etagService.validateIfMatch(ifMatch, currentETag);

    // Validate Status Transition
    this.validateStatusTransition(order.fulfillment_status, input.nextStatus);

    const previousStatus = order.fulfillment_status;

    // Execute state logic
    if (input.nextStatus === 'confirmed') {
      await this.reservationService.confirmOrderReservations(order.id);
    } else if (input.nextStatus === 'cancelled') {
      // Check if order was marked dispatched
      if (
        this.memoryDispatchedOrders.has(order.id) ||
        order.fulfillment_status === 'shipped' ||
        order.fulfillment_status === 'out_for_delivery' ||
        order.fulfillment_status === 'delivered'
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message:
            'Order cannot be cancelled after dispatch. Return flows must be used.',
          details: [
            {
              field: 'orderId',
              code: 'CANCEL_DISPATCHED_ORDER_FORBIDDEN',
              message: 'Order has already dispatched and cannot be cancelled.',
            },
          ],
        });
      }

      // Release stock holds
      await this.reservationService.cancelOrderReservations(
        order.id,
        input.reason,
        staffAuthority.staffId,
      );

      // Release coupon claims
      const discounts = this.placementService.getMemoryOrderDiscounts(order.id);
      for (const d of discounts) {
        if (d.coupon_claim_id) {
          await this.pricingService.releaseCoupon(
            d.coupon_claim_id,
            input.reason,
          );
        }
      }

      order.cancelled_at = new Date().toISOString();
    }

    // Mutate in-memory order record
    const newRevision = BigInt(order.revision) + 1n;
    order.fulfillment_status = input.nextStatus as any;
    order.revision = newRevision.toString();
    order.updated_at = new Date().toISOString();

    // Create and save event record
    const eventId = randomUUID();
    const eventRecord: OrderStatusEventRecord = {
      id: eventId,
      order_id: order.id,
      dimension: 'fulfillment',
      previous_status: previousStatus,
      next_status: input.nextStatus,
      reason: input.reason,
      actor_staff_id: staffAuthority.staffId ?? null,
      operation_key: idempotencyKey,
      occurred_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };

    this.placementService.appendMemoryOrderStatusEvent(order.id, eventRecord);

    // Save operation for idempotency tracking
    this.memoryOperations.set(idempotencyKey, {
      orderId: order.id,
      nextStatus: input.nextStatus,
      reason: input.reason,
      actorStaffId: staffAuthority.staffId ?? null,
      occurredAt: eventRecord.occurred_at,
    });

    // Return updated projection
    const projection = await this.projectionService.getAdminOrderDetail(
      order.id,
      staffAuthority,
    );

    return {
      order: projection.order,
      etag: projection.etag,
      isReplay: false,
    };
  }

  private getOrderHistoryFromMemory(
    orderId: string,
    query: OrderHistoryQuery,
    limit: number,
  ): Page<OrderStatusEventView> {
    const rawEvents = this.placementService.getMemoryOrderStatusEvents(orderId);

    // Sort descending by occurred_at, tie-breaker id descending
    const sorted = [...rawEvents].sort((a, b) => {
      const timeDiff =
        new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    let filtered = sorted;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'history:desc',
      });
      const lastOccurredAt =
        decoded.lastValue !== null
          ? new Date(String(decoded.lastValue)).getTime()
          : null;
      const lastId = decoded.lastId;

      filtered = sorted.filter((e) => {
        const itemTime = new Date(e.occurred_at).getTime();
        if (lastOccurredAt === null) return true;
        if (itemTime < lastOccurredAt) return true;
        if (itemTime === lastOccurredAt && e.id.localeCompare(lastId) < 0)
          return true;
        return false;
      });
    }

    const hasMore = filtered.length > limit;
    const records = hasMore ? filtered.slice(0, limit) : filtered;

    let nextCursor: string | null = null;
    if (hasMore && records.length > 0) {
      const last = records[records.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'history:desc',
        lastValue: new Date(last.occurred_at).toISOString(),
        lastId: last.id,
      });
    }

    const views: OrderStatusEventView[] = records.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      dimension: r.dimension,
      previousStatus: r.previous_status,
      nextStatus: r.next_status,
      reason: r.reason || '',
      occurredAt: new Date(r.occurred_at).toISOString(),
      actorStaffId: r.actor_staff_id,
    }));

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

  // =========================================================================
  // Shared Invariant Helpers
  // =========================================================================

  private validateStatusTransition(
    currentStatus: string,
    targetStatus: string,
  ): void {
    const allowedTransitions: Record<string, string[]> = {
      pending: ['confirmed', 'cancelled'],
      confirmed: ['processing', 'cancelled'],
      processing: ['packed', 'cancelled'],
      packed: ['cancelled'],
    };

    const allowed = allowedTransitions[currentStatus] ?? [];
    if (!allowed.includes(targetStatus)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cannot transition order from '${currentStatus}' to '${targetStatus}'.`,
        details: [
          {
            field: 'nextStatus',
            code: 'ILLEGAL_TRANSITION',
            message: `Allowed transitions from '${currentStatus}': ${allowed.length > 0 ? allowed.join(', ') : 'none'}.`,
          },
        ],
      });
    }
  }

  private async assertOrderExists(
    orderId: string,
    isDb: boolean,
  ): Promise<void> {
    if (isDb) {
      const res = await this.db.query<{ id: string }>(
        `SELECT id FROM orders WHERE id = $1;`,
        [orderId],
      );
      if (!res.rowCount || res.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }
      return;
    }

    const memoryOrder = this.placementService.getMemoryOrder(orderId);
    if (!memoryOrder) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }
  }

  private async findExistingOperation(
    operationKey: string,
    isDb: boolean,
  ): Promise<{ nextStatus: string; reason: string | null } | null> {
    if (isDb) {
      const res = await this.db.query<{
        next_status: string;
        reason: string | null;
      }>(
        `SELECT next_status, reason FROM order_status_events WHERE operation_key = $1;`,
        [operationKey],
      );
      if (res.rows.length > 0) {
        return {
          nextStatus: res.rows[0].next_status,
          reason: res.rows[0].reason,
        };
      }
      return null;
    }

    const op = this.memoryOperations.get(operationKey);
    if (op) {
      return {
        nextStatus: op.nextStatus,
        reason: op.reason,
      };
    }

    // Also scan memory order status events
    for (const order of this.placementService.getAllMemoryOrders()) {
      const events = this.placementService.getMemoryOrderStatusEvents(order.id);
      const matched = events.find((e) => e.operation_key === operationKey);
      if (matched) {
        return {
          nextStatus: matched.next_status,
          reason: matched.reason,
        };
      }
    }

    return null;
  }
}
