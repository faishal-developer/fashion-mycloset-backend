import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { canonicalizeJson } from '../platform/command/canonical-digest.util.js';
import { ShipmentBookingService } from '../fulfillment/shipment-booking.service.js';
import { FinanceService } from './finance.service.js';
import { PaymentsService } from './payments.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  RefundRecord,
  RefundItemRecord,
  RefundInput,
  ApproveRefundInput,
  CancelRefundInput,
  RejectRefundInput,
  RecordRefundFailureInput,
  RefundCompletionInput,
  RefundListQuery,
  RefundView,
  RefundItemView,
  RefundCreationResult,
  RefundApprovalResult,
  RefundActionResult,
} from './refunds.types.js';

interface RefundIdempotencyEntry {
  hash: string;
  result: RefundCreationResult;
}

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  // In-memory data structures for testing & local development
  private readonly memoryRefunds = new Map<string, RefundRecord>();
  private readonly memoryRefundItems = new Map<string, RefundItemRecord[]>();
  private readonly memoryIdempotency = new Map<string, RefundIdempotencyEntry>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly bookingService: ShipmentBookingService,
    private readonly financeService: FinanceService,
    private readonly paymentsService: PaymentsService,
  ) { }

  /**
   * Resets in-memory store for clean tests.
   */
  clearMemoryStore(): void {
    this.memoryRefunds.clear();
    this.memoryRefundItems.clear();
    this.memoryIdempotency.clear();
  }

  /**
   * Seeds in-memory refund for tests.
   */
  seedMemoryRefund(refund: RefundRecord, items: RefundItemRecord[] = []): void {
    this.memoryRefunds.set(refund.id, { ...refund });
    this.memoryRefundItems.set(refund.id, [...items]);
    this.financeService.seedMemoryRefund(refund);
  }

  /**
   * Reads in-memory refund record by ID.
   */
  getMemoryRefund(id: string): RefundRecord | undefined {
    return this.memoryRefunds.get(id);
  }

  /**
   * Reads in-memory refund items by refund ID.
   */
  getMemoryRefundItems(refundId: string): RefundItemRecord[] {
    return this.memoryRefundItems.get(refundId) ?? [];
  }

  /**
   * Reads in-memory refund records for an order.
   */
  getMemoryRefundsByOrder(orderId: string): RefundRecord[] {
    return Array.from(this.memoryRefunds.values()).filter((r) => r.order_id === orderId);
  }

  /**
   * Computes strong ETag for a Refund aggregate based on locked persisted state.
   */
  computeRefundETag(refund: RefundRecord): string {
    const updatedAtIso = new Date(refund.updated_at).toISOString();
    return this.etagService.computeStateETag('refund', refund.id, {
      id: refund.id,
      orderId: refund.order_id,
      status: refund.status,
      totalMinor: refund.total_minor.toString(),
      updatedAt: updatedAtIso,
    });
  }

  /**
   * POST /api/v1/admin/orders/:orderId/refunds
   * Creates a refund request and reserves capacity under parent order ETag and idempotency key.
   * Access: S:orders.refund, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async createRefund(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: RefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundCreationResult> {
    const operationKey = `${staffAuthority.staffId}:order.refund:${orderId}:${idempotencyKey}`;
    const canonicalPayload = canonicalizeJson({
      orderCreditId: input.orderCreditId,
      paymentAttemptId: input.paymentAttemptId,
      returnId: input.returnId ?? null,
      deliveryMinor: input.deliveryMinor ?? '0',
      approveNow: input.approveNow ?? false,
      reason: input.reason,
      items: input.items.map((i) => ({
        orderItemId: i.orderItemId,
        quantity: i.quantity,
        merchandiseMinor: i.merchandiseMinor,
        taxMinor: i.taxMinor,
      })),
    });
    const requestHash = createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');

    // Idempotency check
    const existing = this.memoryIdempotency.get(operationKey);
    if (existing) {
      if (existing.hash === requestHash) {
        return {
          ...existing.result,
          isReplay: true,
        };
      }
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'A request with this idempotency key already exists with different payload.',
      });
    }

    if (this.db.isConfigured()) {
      return this.createRefundDb(orderId, ifMatch, idempotencyKey, requestHash, operationKey, input, staffAuthority);
    }
    return this.createRefundMemory(orderId, ifMatch, idempotencyKey, requestHash, operationKey, input, staffAuthority);
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/approve
   * Approves a requested refund under refund ETag.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  async approveRefund(
    refundId: string,
    ifMatch: string,
    input: ApproveRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundApprovalResult> {
    if (this.db.isConfigured()) {
      return this.approveRefundDb(refundId, ifMatch, input, staffAuthority);
    }
    return this.approveRefundMemory(refundId, ifMatch, input, staffAuthority);
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/cancel
   * Cancels a requested or approved refund under refund ETag, releasing reservation capacity.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async cancelRefund(
    refundId: string,
    ifMatch: string,
    input: CancelRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    if (this.db.isConfigured()) {
      return this.cancelRefundDb(refundId, ifMatch, input, staffAuthority);
    }
    return this.cancelRefundMemory(refundId, ifMatch, input, staffAuthority);
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/reject
   * Rejects a requested refund under refund ETag, releasing reservation capacity.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async rejectRefund(
    refundId: string,
    ifMatch: string,
    input: RejectRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    if (this.db.isConfigured()) {
      return this.rejectRefundDb(refundId, ifMatch, input, staffAuthority);
    }
    return this.rejectRefundMemory(refundId, ifMatch, input, staffAuthority);
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/record-failure
   * Records failure on an approved, submitted, or uncertain refund under refund ETag, releasing capacity.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async recordRefundFailure(
    refundId: string,
    ifMatch: string,
    input: RecordRefundFailureInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    if (this.db.isConfigured()) {
      return this.recordRefundFailureDb(refundId, ifMatch, input, staffAuthority);
    }
    return this.recordRefundFailureMemory(refundId, ifMatch, input, staffAuthority);
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/record-completion
   * Records actual manual payout completion for an approved or uncertain refund under refund ETag.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  async recordRefundCompletion(
    refundId: string,
    ifMatch: string,
    input: RefundCompletionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    if (this.db.isConfigured()) {
      return this.recordRefundCompletionDb(refundId, ifMatch, input, staffAuthority);
    }
    return this.recordRefundCompletionMemory(refundId, ifMatch, input, staffAuthority);
  }

  /**
   * GET /api/v1/admin/refunds/:refundId
   * Reads single refund detail with state ETag.
   * Access: S:finance.view
   */
  async getRefundById(
    refundId: string,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<{ refundView: RefundView; refundETag: string }> {
    if (this.db.isConfigured()) {
      return this.getRefundByIdDb(refundId);
    }
    return this.getRefundByIdMemory(refundId);
  }

  /**
   * GET /api/v1/admin/refunds
   * Reads keyset cursor-paginated list of refunds with optional status and orderId filters.
   * Access: S:finance.view
   */
  async listRefunds(
    query: RefundListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<RefundView>> {
    const limit = query.limit ?? 20;
    if (this.db.isConfigured()) {
      return this.listRefundsDb(query, limit);
    }
    return this.listRefundsMemory(query, limit);
  }

  // =========================================================================
  // In-Memory Implementations
  // =========================================================================

  private createRefundMemory(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    requestHash: string,
    operationKey: string,
    input: RefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): RefundCreationResult {
    // 1. Order Lock & ETag Check
    const order = this.bookingService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
      });
    }

    const currentOrderETag = this.etagService.computeRevisionETag('order', order.id, BigInt(order.revision));
    this.etagService.validateIfMatch(ifMatch, currentOrderETag);

    // 2. Order Credit Lock & Validation
    const credit = this.financeService.getMemoryCredit(input.orderCreditId);
    if (!credit || credit.order_id !== orderId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Referenced orderCreditId '${input.orderCreditId}' does not belong to order '${orderId}'.`,
      });
    }
    if (credit.direction !== 'credit') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Refunds may only reference positive economic credits (direction=credit), not reversals.',
      });
    }
    if (credit.reversal_of_id) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot refund against a credit reversal.',
      });
    }
    // Verify credit is not already reversed
    const allCredits = this.financeService.getMemoryCreditsByOrder(orderId);
    const reversal = allCredits.find((c) => c.reversal_of_id === credit.id);
    if (reversal) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'The referenced order credit has been reversed and has no refundable capacity.',
      });
    }

    if (input.returnId && credit.return_id && input.returnId !== credit.return_id) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `returnId '${input.returnId}' does not match credit return_id '${credit.return_id}'.`,
      });
    }

    // 3. Payment Attempt Lock & Validation
    const payment = this.paymentsService.getMemoryPaymentAttempt(input.paymentAttemptId);
    if (!payment || payment.order_id !== orderId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Referenced paymentAttemptId '${input.paymentAttemptId}' does not belong to order '${orderId}'.`,
      });
    }
    if (!['captured', 'partially_captured'].includes(payment.status) || BigInt(payment.captured_minor) <= 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Referenced payment attempt is not captured or has zero captured funds.',
      });
    }

    // Calculate requested refund header totals
    let reqMerchandiseMinor = 0n;
    let reqTaxMinor = 0n;
    for (const item of input.items) {
      reqMerchandiseMinor += BigInt(item.merchandiseMinor);
      reqTaxMinor += BigInt(item.taxMinor);
    }
    const reqDeliveryMinor = BigInt(input.deliveryMinor ?? '0');
    const reqTotalMinor = reqMerchandiseMinor + reqDeliveryMinor + reqTaxMinor;

    // 4. Ceiling 1: Payment Attempt Capacity
    const liveStatuses = new Set(['requested', 'approved', 'submitted', 'uncertain', 'succeeded']);
    const paymentRefunds = Array.from(this.memoryRefunds.values()).filter(
      (r) => r.payment_attempt_id === payment.id && liveStatuses.has(r.status),
    );
    let paymentRefundedTotal = 0n;
    for (const pr of paymentRefunds) {
      paymentRefundedTotal += BigInt(pr.total_minor);
    }
    if (paymentRefundedTotal + reqTotalMinor > BigInt(payment.captured_minor)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Refund total exceeds remaining captured payment balance.',
      });
    }

    // 5. Ceiling 2: Order Credit Header & Line-by-Line Capacity
    const creditRefunds = Array.from(this.memoryRefunds.values()).filter(
      (r) => r.order_credit_id === credit.id && liveStatuses.has(r.status),
    );
    let creditRefundedDelivery = 0n;
    let creditRefundedTotal = 0n;
    for (const cr of creditRefunds) {
      creditRefundedDelivery += BigInt(cr.delivery_minor);
      creditRefundedTotal += BigInt(cr.total_minor);
    }
    if (creditRefundedDelivery + reqDeliveryMinor > BigInt(credit.delivery_minor)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Refund delivery fee exceeds remaining credit delivery amount.',
      });
    }
    if (creditRefundedTotal + reqTotalMinor > BigInt(credit.total_minor)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Refund total exceeds remaining credit total amount.',
      });
    }

    // Line-by-line item checks
    const creditItems = this.financeService.getMemoryCreditItems(credit.id);
    const creditItemMap = new Map(creditItems.map((ci) => [ci.order_item_id, ci]));

    for (const item of input.items) {
      const creditItem = creditItemMap.get(item.orderItemId);
      if (!creditItem) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Refund item '${item.orderItemId}' does not match any item on credit '${credit.id}'.`,
        });
      }

      // Sum prior refund allocations for this order_item_id on this credit
      let priorQty = 0;
      let priorMerch = 0n;
      let priorTax = 0n;

      for (const cr of creditRefunds) {
        const rItems = this.getMemoryRefundItems(cr.id);
        const matchingRi = rItems.find((ri) => ri.order_item_id === item.orderItemId);
        if (matchingRi) {
          priorQty += matchingRi.quantity;
          priorMerch += BigInt(matchingRi.merchandise_minor);
          priorTax += BigInt(matchingRi.tax_minor);
        }
      }

      if (item.quantity > 0 && priorQty + item.quantity > creditItem.quantity) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Refund quantity for item '${item.orderItemId}' exceeds remaining credit line quantity.`,
        });
      }
      if (priorMerch + BigInt(item.merchandiseMinor) > BigInt(creditItem.merchandise_minor)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Refund merchandise for item '${item.orderItemId}' exceeds remaining credit line merchandise amount.`,
        });
      }
      if (priorTax + BigInt(item.taxMinor) > BigInt(creditItem.tax_minor)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Refund tax for item '${item.orderItemId}' exceeds remaining credit line tax amount.`,
        });
      }
    }

    // 6. Ceiling 3: Order Refundable Liability
    // D: Delivered shipments
    const shipments = this.bookingService
      .getAllMemoryShipments()
      .filter((s) => s.order_id === order.id && s.status === 'delivered');
    let D = 0n;
    for (const s of shipments) {
      const sItems = this.bookingService.getMemoryShipmentItems(s.id);
      for (const si of sItems) {
        const merch =
          BigInt(
            si.merchandise_minor ??
              (si as any).subtotal_price_minor ??
              (si as any).subtotal_minor ??
              '0',
          ) - BigInt(si.discount_minor ?? '0');
        const tax = BigInt(si.tax_minor ?? '0');
        const deliv = BigInt(
          (si as any).delivery_revenue_minor ?? (s as any).delivery_cost_minor ?? '0',
        );
        D += merch + tax + deliv;
      }
    }

    // E: Signed economic credits
    let E = 0n;
    for (const c of allCredits) {
      const sign = c.direction === 'credit' ? 1n : -1n;
      E += sign * BigInt(c.total_minor);
    }
    const S = D - E > 0n ? D - E : 0n;

    // C: Captured customer cash
    const payments = this.paymentsService.getMemoryPaymentAttemptsByOrder(order.id);
    let C = 0n;
    for (const p of payments) {
      if (p.status === 'captured' || p.status === 'partially_captured') {
        C += BigInt(p.captured_minor);
      }
    }

    // R: Succeeded cash refunds
    const orderRefunds = this.getMemoryRefundsByOrder(order.id);
    let R = 0n;
    for (const r of orderRefunds) {
      if (r.status === 'succeeded') {
        R += BigInt(r.total_minor);
      }
    }

    const N = C - R;
    const refundableLiability = N - S > 0n ? N - S : 0n;

    // Active live reservations on order
    const liveReservationStatuses = new Set(['requested', 'approved', 'submitted', 'uncertain']);
    let liveReservations = 0n;
    for (const r of orderRefunds) {
      if (liveReservationStatuses.has(r.status)) {
        liveReservations += BigInt(r.total_minor);
      }
    }

    const availableLiability =
      refundableLiability - liveReservations > 0n ? refundableLiability - liveReservations : 0n;

    if (reqTotalMinor > availableLiability) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Refund total (${reqTotalMinor}) exceeds order available refundable liability (${availableLiability}).`,
      });
    }

    // 7. Persist Refund & Items
    const refundId = randomUUID();
    const now = new Date();
    const status = input.approveNow === true ? 'approved' : 'requested';

    const refundRecord: RefundRecord = {
      id: refundId,
      order_id: order.id,
      payment_attempt_id: payment.id,
      order_credit_id: credit.id,
      return_id: input.returnId ?? credit.return_id ?? null,
      requested_by_staff_id: staffAuthority.staffId,
      idempotency_key: idempotencyKey,
      provider_reference: null,
      merchandise_minor: reqMerchandiseMinor,
      delivery_minor: reqDeliveryMinor,
      tax_minor: reqTaxMinor,
      total_minor: reqTotalMinor,
      status,
      reason: input.reason,
      completed_at: null,
      updated_at: now,
      created_at: now,
    };

    const itemRecords: RefundItemRecord[] = input.items.map((i) => ({
      id: randomUUID(),
      refund_id: refundId,
      order_item_id: i.orderItemId,
      quantity: i.quantity,
      merchandise_minor: BigInt(i.merchandiseMinor),
      tax_minor: BigInt(i.taxMinor),
      created_at: now,
    }));

    this.seedMemoryRefund(refundRecord, itemRecords);

    // Increment parent order revision
    order.revision = BigInt(order.revision) + 1n;
    order.updated_at = now.toISOString();
    const updatedOrderETag = this.etagService.computeRevisionETag('order', order.id, order.revision);

    const refundView = this.mapToRefundView(refundRecord, itemRecords);
    const result: RefundCreationResult = {
      refundView,
      orderETag: updatedOrderETag,
      isReplay: false,
    };

    this.memoryIdempotency.set(operationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  private approveRefundMemory(
    refundId: string,
    ifMatch: string,
    input: ApproveRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): RefundApprovalResult {
    const refund = this.memoryRefunds.get(refundId);
    if (!refund) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Refund not found with id: ${refundId}`,
      });
    }

    const currentETag = this.computeRefundETag(refund);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (refund.status !== 'requested') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot approve refund in status '${refund.status}'. Only 'requested' refunds may be approved.`,
      });
    }

    refund.status = 'approved';
    refund.updated_at = new Date();
    // In-memory update
    this.memoryRefunds.set(refund.id, { ...refund });
    this.financeService.seedMemoryRefund(refund);

    const items = this.getMemoryRefundItems(refund.id);
    const updatedETag = this.computeRefundETag(refund);

    return {
      refundView: this.mapToRefundView(refund, items),
      refundETag: updatedETag,
    };
  }

  private cancelRefundMemory(
    refundId: string,
    ifMatch: string,
    input: CancelRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): RefundActionResult {
    const refund = this.memoryRefunds.get(refundId);
    if (!refund) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Refund not found with id: ${refundId}`,
      });
    }

    const currentETag = this.computeRefundETag(refund);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (refund.status === 'uncertain' || refund.status === 'submitted') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Uncertain or submitted refunds cannot be cancelled without reconciliation.',
      });
    }

    if (refund.status === 'succeeded') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot cancel a succeeded refund.',
      });
    }

    if (refund.status !== 'requested' && refund.status !== 'approved') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot cancel refund in status '${refund.status}'. Only 'requested' or 'approved' refunds may be cancelled.`,
      });
    }

    refund.status = 'cancelled';
    refund.reason = input.reason;
    refund.updated_at = new Date();

    this.memoryRefunds.set(refund.id, { ...refund });
    this.financeService.seedMemoryRefund(refund);

    const items = this.getMemoryRefundItems(refund.id);
    const updatedETag = this.computeRefundETag(refund);

    return {
      refundView: this.mapToRefundView(refund, items),
      refundETag: updatedETag,
    };
  }

  private rejectRefundMemory(
    refundId: string,
    ifMatch: string,
    input: RejectRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): RefundActionResult {
    const refund = this.memoryRefunds.get(refundId);
    if (!refund) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Refund not found with id: ${refundId}`,
      });
    }

    const currentETag = this.computeRefundETag(refund);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (refund.status !== 'requested') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot reject refund in status '${refund.status}'. Only 'requested' refunds may be rejected.`,
      });
    }

    refund.status = 'rejected';
    refund.reason = input.reason;
    refund.updated_at = new Date();

    this.memoryRefunds.set(refund.id, { ...refund });
    this.financeService.seedMemoryRefund(refund);

    const items = this.getMemoryRefundItems(refund.id);
    const updatedETag = this.computeRefundETag(refund);

    return {
      refundView: this.mapToRefundView(refund, items),
      refundETag: updatedETag,
    };
  }

  private recordRefundFailureMemory(
    refundId: string,
    ifMatch: string,
    input: RecordRefundFailureInput,
    staffAuthority: EffectiveStaffAuthority,
  ): RefundActionResult {
    const refund = this.memoryRefunds.get(refundId);
    if (!refund) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Refund not found with id: ${refundId}`,
      });
    }

    const currentETag = this.computeRefundETag(refund);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (refund.status === 'succeeded') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot record failure on an already succeeded refund.',
      });
    }

    if (
      refund.status !== 'approved' &&
      refund.status !== 'submitted' &&
      refund.status !== 'uncertain'
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot record failure on refund in status '${refund.status}'. Only 'approved', 'submitted', or 'uncertain' refunds may record failure.`,
      });
    }

    refund.status = 'failed';
    refund.provider_reference = input.reference;
    refund.reason = input.reason;
    refund.updated_at = new Date();

    this.memoryRefunds.set(refund.id, { ...refund });
    this.financeService.seedMemoryRefund(refund);

    const items = this.getMemoryRefundItems(refund.id);
    const updatedETag = this.computeRefundETag(refund);

    return {
      refundView: this.mapToRefundView(refund, items),
      refundETag: updatedETag,
    };
  }

  private recordRefundCompletionMemory(
    refundId: string,
    ifMatch: string,
    input: RefundCompletionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): RefundActionResult {
    const refund = this.memoryRefunds.get(refundId);
    if (!refund) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Refund not found with id: ${refundId}`,
      });
    }

    const currentETag = this.computeRefundETag(refund);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (refund.status === 'succeeded') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Refund has already succeeded.',
      });
    }

    if (refund.status !== 'approved' && refund.status !== 'uncertain') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cannot record completion for refund in status '${refund.status}'. Refund must be in 'approved' or 'uncertain' status.`,
      });
    }

    // Historical date constraints
    const payment = this.paymentsService.getMemoryPaymentAttempt(refund.payment_attempt_id);
    if (payment && payment.captured_at) {
      if (new Date(input.completedAt).getTime() < new Date(payment.captured_at).getTime()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Refund completion timestamp cannot be before order payment capture timestamp.',
        });
      }
    }

    const credit = this.financeService.getMemoryCredit(refund.order_credit_id);
    if (credit && credit.posted_at) {
      if (new Date(input.completedAt).getTime() < new Date(credit.posted_at).getTime()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Refund completion timestamp cannot be before source credit posted timestamp.',
        });
      }
    }

    // Update refund state
    refund.status = 'succeeded';
    refund.provider_reference = input.reference;
    refund.completed_at = new Date(input.completedAt);
    refund.reason = input.reason;
    refund.updated_at = new Date();

    this.memoryRefunds.set(refund.id, { ...refund });
    this.financeService.seedMemoryRefund(refund);

    // Update parent order coarse payment status and increment revision
    const order = this.bookingService.getMemoryOrder(refund.order_id);
    if (order) {
      const deliveredShipments = this.bookingService
        .getAllMemoryShipments()
        .filter((s) => s.order_id === order.id && s.status === 'delivered');

      let D = 0n;
      for (const s of deliveredShipments) {
        const items = this.bookingService.getMemoryShipmentItems(s.id);
        for (const item of items) {
          const merch =
            BigInt(
              item.merchandise_minor ??
                (item as any).subtotal_price_minor ??
                (item as any).subtotal_minor ??
                '0',
            ) - BigInt(item.discount_minor ?? '0');
          const tax = BigInt(item.tax_minor ?? '0');
          const deliv = BigInt(
            (item as any).delivery_revenue_minor ?? (s as any).delivery_cost_minor ?? '0',
          );
          D += merch + tax + deliv;
        }
      }

      const allCredits = this.financeService.getMemoryCreditsByOrder(order.id);
      let E = 0n;
      for (const c of allCredits) {
        const sign = c.direction === 'credit' ? 1n : -1n;
        E += sign * BigInt(c.total_minor);
      }
      const S = D - E > 0n ? D - E : 0n;

      const payments = this.paymentsService.getMemoryPaymentAttemptsByOrder(order.id);
      let C = 0n;
      for (const p of payments) {
        if (p.status === 'captured' || p.status === 'partially_captured') {
          C += BigInt(p.captured_minor);
        }
      }

      const orderRefunds = this.getMemoryRefundsByOrder(order.id);
      let R = 0n;
      for (const r of orderRefunds) {
        if (r.status === 'succeeded') {
          R += BigInt(r.total_minor);
        }
      }

      const N = C - R;

      // Coarse payment status per BACKEND-DECISIONS.md § 1
      let newPaymentStatus: 'refunded' | 'partially_refunded' | 'paid' | 'partially_paid' | 'unpaid' | 'pending';
      if (R > 0n) {
        if (N === 0n && S === 0n) {
          newPaymentStatus = 'refunded';
        } else {
          newPaymentStatus = 'partially_refunded';
        }
      } else {
        if (D === 0n) {
          newPaymentStatus = 'pending';
        } else if (N === 0n) {
          newPaymentStatus = 'unpaid';
        } else if (N > 0n && N < S) {
          newPaymentStatus = 'partially_paid';
        } else if (N >= S && D > 0n) {
          newPaymentStatus = 'paid';
        } else {
          newPaymentStatus = 'unpaid';
        }
      }

      order.revision = BigInt(order.revision) + 1n;
      order.payment_status = newPaymentStatus;
      order.updated_at = new Date().toISOString();
    }

    const items = this.getMemoryRefundItems(refund.id);
    const updatedETag = this.computeRefundETag(refund);

    return {
      refundView: this.mapToRefundView(refund, items),
      refundETag: updatedETag,
    };
  }

  private getRefundByIdMemory(
    refundId: string,
  ): { refundView: RefundView; refundETag: string } {
    const refund = this.memoryRefunds.get(refundId);
    if (!refund) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Refund not found with id: ${refundId}`,
      });
    }
    const items = this.getMemoryRefundItems(refund.id);
    return {
      refundView: this.mapToRefundView(refund, items),
      refundETag: this.computeRefundETag(refund),
    };
  }

  private listRefundsMemory(
    query: RefundListQuery,
    limit: number,
  ): Page<RefundView> {
    let refunds = Array.from(this.memoryRefunds.values());

    if (query.status) {
      refunds = refunds.filter((r) => r.status === query.status);
    }
    if (query.orderId) {
      refunds = refunds.filter((r) => r.order_id === query.orderId);
    }

    // Sort by created_at ASC, id ASC
    refunds.sort((a, b) => {
      const timeDiff = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'refunds:asc',
      });
      const cursorTime = new Date(String(decoded.lastValue)).getTime();
      const cursorId = decoded.lastId;

      refunds = refunds.filter((r) => {
        const itemTime = new Date(r.created_at).getTime();
        if (itemTime > cursorTime) return true;
        if (itemTime === cursorTime && r.id.localeCompare(cursorId) > 0) return true;
        return false;
      });
    }

    const hasNext = refunds.length > limit;
    const pageItems = refunds.slice(0, limit);

    let nextCursor: string | null = null;
    if (hasNext && pageItems.length > 0) {
      const lastItem = pageItems[pageItems.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        lastId: lastItem.id,
        lastValue: new Date(lastItem.created_at).toISOString(),
        sort: 'refunds:asc',
      });
    }

    const views = pageItems.map((r) => this.mapToRefundView(r, this.getMemoryRefundItems(r.id)));

    return {
      items: views,
      nextCursor,
      data: views,
      meta: {
        pagination: {
          limit,
          hasMore: hasNext,
          nextCursor,
        },
      },
    };
  }

  // =========================================================================
  // Database (Postgres) Implementations
  // =========================================================================

  private async createRefundDb(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    requestHash: string,
    operationKey: string,
    input: RefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundCreationResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
        // 1. Order Lock & ETag Check
        const orderRes = await client.query<{ id: string; revision: string; updated_at: Date }>(
          `SELECT id, revision, updated_at FROM orders WHERE id = $1 FOR UPDATE;`,
          [orderId],
        );
        if (!orderRes.rowCount || orderRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Order not found with id: ${orderId}`,
          });
        }
        const order = orderRes.rows[0];
        const currentOrderETag = this.etagService.computeRevisionETag('order', order.id, BigInt(order.revision));
        this.etagService.validateIfMatch(ifMatch, currentOrderETag);

        // 2. Order Credit Lock & Validation
        const creditRes = await client.query<{
          id: string;
          order_id: string;
          return_id: string | null;
          direction: string;
          reversal_of_id: string | null;
          merchandise_minor: string;
          delivery_minor: string;
          tax_minor: string;
          total_minor: string;
        }>(
          `SELECT id, order_id, return_id, direction, reversal_of_id, merchandise_minor, delivery_minor, tax_minor, total_minor
         FROM order_credits WHERE id = $1 FOR UPDATE;`,
          [input.orderCreditId],
        );
        if (!creditRes.rowCount || creditRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Referenced orderCreditId '${input.orderCreditId}' does not exist.`,
          });
        }
        const credit = creditRes.rows[0];
        if (credit.order_id !== orderId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Referenced orderCreditId '${input.orderCreditId}' does not belong to order '${orderId}'.`,
          });
        }
        if (credit.direction !== 'credit' || credit.reversal_of_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Refunds may only reference positive economic credits (direction=credit), not reversals.',
          });
        }

        // Check reversal existence
        const revCheck = await client.query<{ id: string }>(
          `SELECT id FROM order_credits WHERE reversal_of_id = $1 LIMIT 1;`,
          [credit.id],
        );
        if (revCheck.rowCount && revCheck.rowCount > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'The referenced order credit has been reversed and has no refundable capacity.',
          });
        }

        if (input.returnId && credit.return_id && input.returnId !== credit.return_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `returnId '${input.returnId}' does not match credit return_id '${credit.return_id}'.`,
          });
        }

        // 3. Payment Attempt Lock & Validation
        const paymentRes = await client.query<{
          id: string;
          order_id: string;
          status: string;
          captured_minor: string;
        }>(
          `SELECT id, order_id, status, captured_minor FROM payment_attempts WHERE id = $1 FOR UPDATE;`,
          [input.paymentAttemptId],
        );
        if (!paymentRes.rowCount || paymentRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Referenced paymentAttemptId '${input.paymentAttemptId}' does not exist.`,
          });
        }
        const payment = paymentRes.rows[0];
        if (payment.order_id !== orderId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Referenced paymentAttemptId '${input.paymentAttemptId}' does not belong to order '${orderId}'.`,
          });
        }
        if (!['captured', 'partially_captured'].includes(payment.status) || BigInt(payment.captured_minor) <= 0n) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Referenced payment attempt is not captured or has zero captured funds.',
          });
        }

        // Calculate requested amounts
        let reqMerchandiseMinor = 0n;
        let reqTaxMinor = 0n;
        for (const item of input.items) {
          reqMerchandiseMinor += BigInt(item.merchandiseMinor);
          reqTaxMinor += BigInt(item.taxMinor);
        }
        const reqDeliveryMinor = BigInt(input.deliveryMinor ?? '0');
        const reqTotalMinor = reqMerchandiseMinor + reqDeliveryMinor + reqTaxMinor;

        // 4. Ceiling 1: Payment Attempt Capacity
        const paymentRefundRes = await client.query<{ total: string }>(
          `SELECT coalesce(sum(total_minor), 0)::text as total
         FROM refunds
         WHERE payment_attempt_id = $1 AND status IN ('requested', 'approved', 'submitted', 'uncertain', 'succeeded');`,
          [payment.id],
        );
        const priorPaymentRefunded = BigInt(paymentRefundRes.rows[0]?.total ?? '0');
        if (priorPaymentRefunded + reqTotalMinor > BigInt(payment.captured_minor)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Refund total exceeds remaining captured payment balance.',
          });
        }

        // 5. Ceiling 2: Credit Header & Line-by-Line Capacity
        const creditRefundRes = await client.query<{ delivery: string; total: string }>(
          `SELECT coalesce(sum(delivery_minor), 0)::text as delivery,
                coalesce(sum(total_minor), 0)::text as total
         FROM refunds
         WHERE order_credit_id = $1 AND status IN ('requested', 'approved', 'submitted', 'uncertain', 'succeeded');`,
          [credit.id],
        );
        const priorCreditDelivery = BigInt(creditRefundRes.rows[0]?.delivery ?? '0');
        const priorCreditTotal = BigInt(creditRefundRes.rows[0]?.total ?? '0');

        if (priorCreditDelivery + reqDeliveryMinor > BigInt(credit.delivery_minor)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Refund delivery fee exceeds remaining credit delivery amount.',
          });
        }
        if (priorCreditTotal + reqTotalMinor > BigInt(credit.total_minor)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'Refund total exceeds remaining credit total amount.',
          });
        }

        // Line items query
        const creditItemsRes = await client.query<{
          id: string;
          order_item_id: string;
          quantity: number;
          merchandise_minor: string;
          tax_minor: string;
        }>(
          `SELECT id, order_item_id, quantity, merchandise_minor, tax_minor
         FROM order_credit_items WHERE credit_id = $1;`,
          [credit.id],
        );
        const creditItemMap = new Map(creditItemsRes.rows.map((ci) => [ci.order_item_id, ci]));

        const priorRefundItemsRes = await client.query<{
          order_item_id: string;
          qty: string;
          merch: string;
          tax: string;
        }>(
          `SELECT ri.order_item_id,
                coalesce(sum(ri.quantity), 0)::text as qty,
                coalesce(sum(ri.merchandise_minor), 0)::text as merch,
                coalesce(sum(ri.tax_minor), 0)::text as tax
         FROM refund_items ri
         JOIN refunds r ON r.id = ri.refund_id
         WHERE r.order_credit_id = $1 AND r.status IN ('requested', 'approved', 'submitted', 'uncertain', 'succeeded')
         GROUP BY ri.order_item_id;`,
          [credit.id],
        );
        const priorRefundItemMap = new Map(
          priorRefundItemsRes.rows.map((row) => [
            row.order_item_id,
            {
              qty: Number(row.qty),
              merch: BigInt(row.merch),
              tax: BigInt(row.tax),
            },
          ]),
        );

        for (const item of input.items) {
          const creditItem = creditItemMap.get(item.orderItemId);
          if (!creditItem) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Refund item '${item.orderItemId}' does not match any item on credit '${credit.id}'.`,
            });
          }
          const prior = priorRefundItemMap.get(item.orderItemId) ?? { qty: 0, merch: 0n, tax: 0n };

          if (item.quantity > 0 && prior.qty + item.quantity > creditItem.quantity) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Refund quantity for item '${item.orderItemId}' exceeds remaining credit line quantity.`,
            });
          }
          if (prior.merch + BigInt(item.merchandiseMinor) > BigInt(creditItem.merchandise_minor)) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Refund merchandise for item '${item.orderItemId}' exceeds remaining credit line merchandise amount.`,
            });
          }
          if (prior.tax + BigInt(item.taxMinor) > BigInt(creditItem.tax_minor)) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Refund tax for item '${item.orderItemId}' exceeds remaining credit line tax amount.`,
            });
          }
        }

        // 6. Ceiling 3: Order Refundable Liability
        // D: Delivered shipments
        const deliveredRes = await client.query<{ merchandise: string; tax: string; delivery: string }>(
          `SELECT coalesce(sum(si.subtotal_minor - si.discount_minor), 0)::text as merchandise,
                coalesce(sum(si.tax_minor), 0)::text as tax,
                coalesce(sum(si.delivery_revenue_minor), 0)::text as delivery
         FROM shipment_items si
         JOIN shipments s ON s.id = si.shipment_id
         WHERE s.order_id = $1 AND s.status = 'delivered';`,
          [orderId],
        );
        const D =
          BigInt(deliveredRes.rows[0]?.merchandise ?? '0') +
          BigInt(deliveredRes.rows[0]?.tax ?? '0') +
          BigInt(deliveredRes.rows[0]?.delivery ?? '0');

        // E: Signed credits
        const creditsRes = await client.query<{ signed_credits: string }>(
          `SELECT coalesce(sum(case when direction = 'credit' then total_minor else -total_minor end), 0)::text as signed_credits
         FROM order_credits WHERE order_id = $1;`,
          [orderId],
        );
        const E = BigInt(creditsRes.rows[0]?.signed_credits ?? '0');
        const S = D - E > 0n ? D - E : 0n;

        // C: Captured customer cash
        const cashRes = await client.query<{ captured: string }>(
          `SELECT coalesce(sum(captured_minor), 0)::text as captured
         FROM payment_attempts
         WHERE order_id = $1 AND status IN ('captured', 'partially_captured');`,
          [orderId],
        );
        const C = BigInt(cashRes.rows[0]?.captured ?? '0');

        // R: Succeeded refunds
        const succRefundRes = await client.query<{ succeeded: string }>(
          `SELECT coalesce(sum(total_minor), 0)::text as succeeded
         FROM refunds WHERE order_id = $1 AND status = 'succeeded';`,
          [orderId],
        );
        const R = BigInt(succRefundRes.rows[0]?.succeeded ?? '0');

        const N = C - R;
        const refundableLiability = N - S > 0n ? N - S : 0n;

        // Live reservations
        const liveRes = await client.query<{ live_reservations: string }>(
          `SELECT coalesce(sum(total_minor), 0)::text as live_reservations
         FROM refunds
         WHERE order_id = $1 AND status IN ('requested', 'approved', 'submitted', 'uncertain');`,
          [orderId],
        );
        const liveReservations = BigInt(liveRes.rows[0]?.live_reservations ?? '0');
        const availableLiability =
          refundableLiability - liveReservations > 0n ? refundableLiability - liveReservations : 0n;

        if (reqTotalMinor > availableLiability) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Refund total (${reqTotalMinor}) exceeds order available refundable liability (${availableLiability}).`,
          });
        }

        // 7. Persist Refund & Items
        const refundId = randomUUID();
        const status = input.approveNow === true ? 'approved' : 'requested';
        const now = new Date();

        await client.query(
          `INSERT INTO refunds (
           id, order_id, payment_attempt_id, order_credit_id, return_id,
           requested_by_staff_id, idempotency_key, provider_reference,
           merchandise_minor, delivery_minor, tax_minor, total_minor,
           status, reason, completed_at, updated_at, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17);`,
          [
            refundId,
            orderId,
            payment.id,
            credit.id,
            input.returnId ?? credit.return_id ?? null,
            staffAuthority.staffId,
            idempotencyKey,
            null,
            reqMerchandiseMinor.toString(),
            reqDeliveryMinor.toString(),
            reqTaxMinor.toString(),
            reqTotalMinor.toString(),
            status,
            input.reason,
            null,
            now,
            now,
          ],
        );

        const itemRecords: RefundItemRecord[] = [];
        for (const item of input.items) {
          const itemId = randomUUID();
          await client.query(
            `INSERT INTO refund_items (id, refund_id, order_item_id, quantity, merchandise_minor, tax_minor, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7);`,
            [
              itemId,
              refundId,
              item.orderItemId,
              item.quantity,
              item.merchandiseMinor,
              item.taxMinor,
              now,
            ],
          );
          itemRecords.push({
            id: itemId,
            refund_id: refundId,
            order_item_id: item.orderItemId,
            quantity: item.quantity,
            merchandise_minor: BigInt(item.merchandiseMinor),
            tax_minor: BigInt(item.taxMinor),
            created_at: now,
          });
        }

        // Increment parent order revision
        const newRevision = BigInt(order.revision) + 1n;
        await client.query(`UPDATE orders SET revision = $1, updated_at = $2 WHERE id = $3;`, [
          newRevision.toString(),
          now,
          orderId,
        ]);

        const refundRecord: RefundRecord = {
          id: refundId,
          order_id: orderId,
          payment_attempt_id: payment.id,
          order_credit_id: credit.id,
          return_id: input.returnId ?? credit.return_id ?? null,
          requested_by_staff_id: staffAuthority.staffId,
          idempotency_key: idempotencyKey,
          provider_reference: null,
          merchandise_minor: reqMerchandiseMinor,
          delivery_minor: reqDeliveryMinor,
          tax_minor: reqTaxMinor,
          total_minor: reqTotalMinor,
          status,
          reason: input.reason,
          completed_at: null,
          updated_at: now,
          created_at: now,
        };

        const updatedOrderETag = this.etagService.computeRevisionETag('order', orderId, newRevision);
        const refundView = this.mapToRefundView(refundRecord, itemRecords);
        const result: RefundCreationResult = {
          refundView,
          orderETag: updatedOrderETag,
          isReplay: false,
        };

        this.memoryIdempotency.set(operationKey, {
          hash: requestHash,
          result,
        });

        return result;
      });
    }

  private async approveRefundDb(
    refundId: string,
    ifMatch: string,
    input: ApproveRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundApprovalResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
          const refundRes = await client.query<{
            id: string;
            order_id: string;
            payment_attempt_id: string;
            order_credit_id: string;
            return_id: string | null;
            requested_by_staff_id: string;
            idempotency_key: string;
            provider_reference: string | null;
            merchandise_minor: string;
            delivery_minor: string;
            tax_minor: string;
            total_minor: string;
            status: string;
            reason: string;
            completed_at: Date | null;
            updated_at: Date;
            created_at: Date;
          }>(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE;`, [refundId]);

          if (!refundRes.rowCount || refundRes.rowCount === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
              message: `Refund not found with id: ${refundId}`,
            });
          }
          const raw = refundRes.rows[0];
          const refundRecord: RefundRecord = {
            id: raw.id,
            order_id: raw.order_id,
            payment_attempt_id: raw.payment_attempt_id,
            order_credit_id: raw.order_credit_id,
            return_id: raw.return_id,
            requested_by_staff_id: raw.requested_by_staff_id,
            idempotency_key: raw.idempotency_key,
            provider_reference: raw.provider_reference,
            merchandise_minor: BigInt(raw.merchandise_minor),
            delivery_minor: BigInt(raw.delivery_minor),
            tax_minor: BigInt(raw.tax_minor),
            total_minor: BigInt(raw.total_minor),
            status: raw.status as any,
            reason: raw.reason,
            completed_at: raw.completed_at,
            updated_at: raw.updated_at,
            created_at: raw.created_at,
          };

          const currentETag = this.computeRefundETag(refundRecord);
          this.etagService.validateIfMatch(ifMatch, currentETag);

          if (refundRecord.status !== 'requested') {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message: `Cannot approve refund in status '${refundRecord.status}'. Only 'requested' refunds may be approved.`,
            });
          }

          const now = new Date();
          await client.query(`UPDATE refunds SET status = 'approved', updated_at = $1 WHERE id = $2;`, [
            now,
            refundId,
          ]);
          refundRecord.status = 'approved';
          refundRecord.updated_at = now;

          const itemsRes = await client.query<{
            id: string;
            refund_id: string;
            order_item_id: string;
            quantity: number;
            merchandise_minor: string;
            tax_minor: string;
            created_at: Date;
          }>(`SELECT * FROM refund_items WHERE refund_id = $1;`, [refundId]);

          const items: RefundItemRecord[] = itemsRes.rows.map((row) => ({
            id: row.id,
            refund_id: row.refund_id,
            order_item_id: row.order_item_id,
            quantity: row.quantity,
            merchandise_minor: BigInt(row.merchandise_minor),
            tax_minor: BigInt(row.tax_minor),
            created_at: row.created_at,
          }));

          const updatedETag = this.computeRefundETag(refundRecord);
          return {
            refundView: this.mapToRefundView(refundRecord, items),
            refundETag: updatedETag,
          };
        });
      }

  private async cancelRefundDb(
    refundId: string,
    ifMatch: string,
    input: CancelRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
            const refundRes = await client.query<{
              id: string;
              order_id: string;
              payment_attempt_id: string;
              order_credit_id: string;
              return_id: string | null;
              requested_by_staff_id: string;
              idempotency_key: string;
              provider_reference: string | null;
              merchandise_minor: string;
              delivery_minor: string;
              tax_minor: string;
              total_minor: string;
              status: string;
              reason: string;
              completed_at: Date | null;
              updated_at: Date;
              created_at: Date;
            }>(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE;`, [refundId]);

            if (!refundRes.rowCount || refundRes.rowCount === 0) {
              throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
                message: `Refund not found with id: ${refundId}`,
              });
            }
            const raw = refundRes.rows[0];
            const refundRecord: RefundRecord = {
              id: raw.id,
              order_id: raw.order_id,
              payment_attempt_id: raw.payment_attempt_id,
              order_credit_id: raw.order_credit_id,
              return_id: raw.return_id,
              requested_by_staff_id: raw.requested_by_staff_id,
              idempotency_key: raw.idempotency_key,
              provider_reference: raw.provider_reference,
              merchandise_minor: BigInt(raw.merchandise_minor),
              delivery_minor: BigInt(raw.delivery_minor),
              tax_minor: BigInt(raw.tax_minor),
              total_minor: BigInt(raw.total_minor),
              status: raw.status as any,
              reason: raw.reason,
              completed_at: raw.completed_at,
              updated_at: raw.updated_at,
              created_at: raw.created_at,
            };

            const currentETag = this.computeRefundETag(refundRecord);
            this.etagService.validateIfMatch(ifMatch, currentETag);

            if (refundRecord.status === 'uncertain' || refundRecord.status === 'submitted') {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: 'Uncertain or submitted refunds cannot be cancelled without reconciliation.',
              });
            }

            if (refundRecord.status === 'succeeded') {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: 'Cannot cancel a succeeded refund.',
              });
            }

            if (refundRecord.status !== 'requested' && refundRecord.status !== 'approved') {
              throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
                message: `Cannot cancel refund in status '${refundRecord.status}'. Only 'requested' or 'approved' refunds may be cancelled.`,
              });
            }

            const now = new Date();
            await client.query(
              `UPDATE refunds SET status = 'cancelled', reason = $1, updated_at = $2 WHERE id = $3;`,
              [input.reason, now, refundId],
            );
            refundRecord.status = 'cancelled';
            refundRecord.reason = input.reason;
            refundRecord.updated_at = now;

            const itemsRes = await client.query<{
              id: string;
              refund_id: string;
              order_item_id: string;
              quantity: number;
              merchandise_minor: string;
              tax_minor: string;
              created_at: Date;
            }>(`SELECT * FROM refund_items WHERE refund_id = $1;`, [refundId]);

            const items: RefundItemRecord[] = itemsRes.rows.map((row) => ({
              id: row.id,
              refund_id: row.refund_id,
              order_item_id: row.order_item_id,
              quantity: row.quantity,
              merchandise_minor: BigInt(row.merchandise_minor),
              tax_minor: BigInt(row.tax_minor),
              created_at: row.created_at,
            }));

            const updatedETag = this.computeRefundETag(refundRecord);
            return {
              refundView: this.mapToRefundView(refundRecord, items),
              refundETag: updatedETag,
            };
          });
        }

  private async rejectRefundDb(
    refundId: string,
    ifMatch: string,
    input: RejectRefundInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
              const refundRes = await client.query<{
                id: string;
                order_id: string;
                payment_attempt_id: string;
                order_credit_id: string;
                return_id: string | null;
                requested_by_staff_id: string;
                idempotency_key: string;
                provider_reference: string | null;
                merchandise_minor: string;
                delivery_minor: string;
                tax_minor: string;
                total_minor: string;
                status: string;
                reason: string;
                completed_at: Date | null;
                updated_at: Date;
                created_at: Date;
              }>(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE;`, [refundId]);

              if (!refundRes.rowCount || refundRes.rowCount === 0) {
                throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
                  message: `Refund not found with id: ${refundId}`,
                });
              }
              const raw = refundRes.rows[0];
              const refundRecord: RefundRecord = {
                id: raw.id,
                order_id: raw.order_id,
                payment_attempt_id: raw.payment_attempt_id,
                order_credit_id: raw.order_credit_id,
                return_id: raw.return_id,
                requested_by_staff_id: raw.requested_by_staff_id,
                idempotency_key: raw.idempotency_key,
                provider_reference: raw.provider_reference,
                merchandise_minor: BigInt(raw.merchandise_minor),
                delivery_minor: BigInt(raw.delivery_minor),
                tax_minor: BigInt(raw.tax_minor),
                total_minor: BigInt(raw.total_minor),
                status: raw.status as any,
                reason: raw.reason,
                completed_at: raw.completed_at,
                updated_at: raw.updated_at,
                created_at: raw.created_at,
              };

              const currentETag = this.computeRefundETag(refundRecord);
              this.etagService.validateIfMatch(ifMatch, currentETag);

              if (refundRecord.status !== 'requested') {
                throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
                  message: `Cannot reject refund in status '${refundRecord.status}'. Only 'requested' refunds may be rejected.`,
                });
              }

              const now = new Date();
              await client.query(
                `UPDATE refunds SET status = 'rejected', reason = $1, updated_at = $2 WHERE id = $3;`,
                [input.reason, now, refundId],
              );
              refundRecord.status = 'rejected';
              refundRecord.reason = input.reason;
              refundRecord.updated_at = now;

              const itemsRes = await client.query<{
                id: string;
                refund_id: string;
                order_item_id: string;
                quantity: number;
                merchandise_minor: string;
                tax_minor: string;
                created_at: Date;
              }>(`SELECT * FROM refund_items WHERE refund_id = $1;`, [refundId]);

              const items: RefundItemRecord[] = itemsRes.rows.map((row) => ({
                id: row.id,
                refund_id: row.refund_id,
                order_item_id: row.order_item_id,
                quantity: row.quantity,
                merchandise_minor: BigInt(row.merchandise_minor),
                tax_minor: BigInt(row.tax_minor),
                created_at: row.created_at,
              }));

              const updatedETag = this.computeRefundETag(refundRecord);
              return {
                refundView: this.mapToRefundView(refundRecord, items),
                refundETag: updatedETag,
              };
            });
          }

  private async recordRefundFailureDb(
    refundId: string,
    ifMatch: string,
    input: RecordRefundFailureInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
                const refundRes = await client.query<{
                  id: string;
                  order_id: string;
                  payment_attempt_id: string;
                  order_credit_id: string;
                  return_id: string | null;
                  requested_by_staff_id: string;
                  idempotency_key: string;
                  provider_reference: string | null;
                  merchandise_minor: string;
                  delivery_minor: string;
                  tax_minor: string;
                  total_minor: string;
                  status: string;
                  reason: string;
                  completed_at: Date | null;
                  updated_at: Date;
                  created_at: Date;
                }>(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE;`, [refundId]);

                if (!refundRes.rowCount || refundRes.rowCount === 0) {
                  throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
                    message: `Refund not found with id: ${refundId}`,
                  });
                }
                const raw = refundRes.rows[0];
                const refundRecord: RefundRecord = {
                  id: raw.id,
                  order_id: raw.order_id,
                  payment_attempt_id: raw.payment_attempt_id,
                  order_credit_id: raw.order_credit_id,
                  return_id: raw.return_id,
                  requested_by_staff_id: raw.requested_by_staff_id,
                  idempotency_key: raw.idempotency_key,
                  provider_reference: raw.provider_reference,
                  merchandise_minor: BigInt(raw.merchandise_minor),
                  delivery_minor: BigInt(raw.delivery_minor),
                  tax_minor: BigInt(raw.tax_minor),
                  total_minor: BigInt(raw.total_minor),
                  status: raw.status as any,
                  reason: raw.reason,
                  completed_at: raw.completed_at,
                  updated_at: raw.updated_at,
                  created_at: raw.created_at,
                };

                const currentETag = this.computeRefundETag(refundRecord);
                this.etagService.validateIfMatch(ifMatch, currentETag);

                if (refundRecord.status === 'succeeded') {
                  throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                    message: 'Cannot record failure on an already succeeded refund.',
                  });
                }

                if (
                  refundRecord.status !== 'approved' &&
                  refundRecord.status !== 'submitted' &&
                  refundRecord.status !== 'uncertain'
                ) {
                  throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
                    message: `Cannot record failure on refund in status '${refundRecord.status}'. Only 'approved', 'submitted', or 'uncertain' refunds may record failure.`,
                  });
                }

                const now = new Date();
                await client.query(
                  `UPDATE refunds SET status = 'failed', provider_reference = $1, reason = $2, updated_at = $3 WHERE id = $4;`,
                  [input.reference, input.reason, now, refundId],
                );
                refundRecord.status = 'failed';
                refundRecord.provider_reference = input.reference;
                refundRecord.reason = input.reason;
                refundRecord.updated_at = now;

                const itemsRes = await client.query<{
                  id: string;
                  refund_id: string;
                  order_item_id: string;
                  quantity: number;
                  merchandise_minor: string;
                  tax_minor: string;
                  created_at: Date;
                }>(`SELECT * FROM refund_items WHERE refund_id = $1;`, [refundId]);

                const items: RefundItemRecord[] = itemsRes.rows.map((row) => ({
                  id: row.id,
                  refund_id: row.refund_id,
                  order_item_id: row.order_item_id,
                  quantity: row.quantity,
                  merchandise_minor: BigInt(row.merchandise_minor),
                  tax_minor: BigInt(row.tax_minor),
                  created_at: row.created_at,
                }));

                const updatedETag = this.computeRefundETag(refundRecord);
                return {
                  refundView: this.mapToRefundView(refundRecord, items),
                  refundETag: updatedETag,
                };
              });
            }

  private async recordRefundCompletionDb(
    refundId: string,
    ifMatch: string,
    input: RefundCompletionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RefundActionResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
                  // 1. Lock refund first to identify order
                  const refundRes = await client.query<{
                    id: string;
                    order_id: string;
                    payment_attempt_id: string;
                    order_credit_id: string;
                    return_id: string | null;
                    requested_by_staff_id: string;
                    idempotency_key: string;
                    provider_reference: string | null;
                    merchandise_minor: string;
                    delivery_minor: string;
                    tax_minor: string;
                    total_minor: string;
                    status: string;
                    reason: string;
                    completed_at: Date | null;
                    updated_at: Date;
                    created_at: Date;
                  }>(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE;`, [refundId]);

                  if (!refundRes.rowCount || refundRes.rowCount === 0) {
                    throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
                      message: `Refund not found with id: ${refundId}`,
                    });
                  }
                  const raw = refundRes.rows[0];
                  const refundRecord: RefundRecord = {
                    id: raw.id,
                    order_id: raw.order_id,
                    payment_attempt_id: raw.payment_attempt_id,
                    order_credit_id: raw.order_credit_id,
                    return_id: raw.return_id,
                    requested_by_staff_id: raw.requested_by_staff_id,
                    idempotency_key: raw.idempotency_key,
                    provider_reference: raw.provider_reference,
                    merchandise_minor: BigInt(raw.merchandise_minor),
                    delivery_minor: BigInt(raw.delivery_minor),
                    tax_minor: BigInt(raw.tax_minor),
                    total_minor: BigInt(raw.total_minor),
                    status: raw.status as any,
                    reason: raw.reason,
                    completed_at: raw.completed_at,
                    updated_at: raw.updated_at,
                    created_at: raw.created_at,
                  };

                  const currentETag = this.computeRefundETag(refundRecord);
                  this.etagService.validateIfMatch(ifMatch, currentETag);

                  if (refundRecord.status === 'succeeded') {
                    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                      message: 'Refund has already succeeded.',
                    });
                  }

                  if (refundRecord.status !== 'approved' && refundRecord.status !== 'uncertain') {
                    throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
                      message: `Cannot record completion for refund in status '${refundRecord.status}'. Refund must be in 'approved' or 'uncertain' status.`,
                    });
                  }

                  // Lock parent order
                  const orderRes = await client.query<{ id: string; revision: string; payment_status: string }>(
                    `SELECT id, revision, payment_status FROM orders WHERE id = $1 FOR UPDATE;`,
                    [refundRecord.order_id],
                  );
                  if (!orderRes.rowCount || orderRes.rowCount === 0) {
                    throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
                      message: `Order not found with id: ${refundRecord.order_id}`,
                    });
                  }
                  const order = orderRes.rows[0];

                  // Lock payment attempt & verify capture date
                  const paymentRes = await client.query<{ id: string; captured_at: Date | null }>(
                    `SELECT id, captured_at FROM payment_attempts WHERE id = $1 FOR UPDATE;`,
                    [refundRecord.payment_attempt_id],
                  );
                  if (paymentRes.rowCount && paymentRes.rows[0].captured_at) {
                    if (new Date(input.completedAt).getTime() < new Date(paymentRes.rows[0].captured_at).getTime()) {
                      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                        message: 'Refund completion timestamp cannot be before order payment capture timestamp.',
                      });
                    }
                  }

                  // Lock order credit & verify post date
                  const creditRes = await client.query<{ id: string; posted_at: Date }>(
                    `SELECT id, posted_at FROM order_credits WHERE id = $1 FOR UPDATE;`,
                    [refundRecord.order_credit_id],
                  );
                  if (creditRes.rowCount && creditRes.rows[0].posted_at) {
                    if (new Date(input.completedAt).getTime() < new Date(creditRes.rows[0].posted_at).getTime()) {
                      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                        message: 'Refund completion timestamp cannot be before source credit posted timestamp.',
                      });
                    }
                  }

                  // Update refund
                  const now = new Date();
                  await client.query(
                    `UPDATE refunds SET status = 'succeeded', provider_reference = $1, completed_at = $2, reason = $3, updated_at = $4 WHERE id = $5;`,
                    [input.reference, new Date(input.completedAt), input.reason, now, refundId],
                  );
                  refundRecord.status = 'succeeded';
                  refundRecord.provider_reference = input.reference;
                  refundRecord.completed_at = new Date(input.completedAt);
                  refundRecord.reason = input.reason;
                  refundRecord.updated_at = now;

                  // Calculate D, E, S, C, R, N for order payment status
                  // D: Delivered shipments
                  const delivRes = await client.query<{
                    merchandise: string;
                    tax: string;
                    delivery: string;
                  }>(
                    `SELECT
           coalesce(sum(si.subtotal_price_minor - si.discount_minor), 0)::text as merchandise,
           coalesce(sum(si.tax_minor), 0)::text as tax,
           coalesce(sum(si.delivery_revenue_minor), 0)::text as delivery
         FROM shipment_items si
         JOIN shipments s ON s.id = si.shipment_id
         WHERE s.order_id = $1 AND s.status = 'delivered';`,
                    [order.id],
                  );
                  const D =
                    BigInt(delivRes.rows[0]?.merchandise ?? '0') +
                    BigInt(delivRes.rows[0]?.tax ?? '0') +
                    BigInt(delivRes.rows[0]?.delivery ?? '0');

                  // E: Signed credits
                  const creditsRes = await client.query<{ total_minor: string; direction: string }>(
                    `SELECT total_minor, direction FROM order_credits WHERE order_id = $1;`,
                    [order.id],
                  );
                  let E = 0n;
                  for (const c of creditsRes.rows) {
                    const sign = c.direction === 'credit' ? 1n : -1n;
                    E += sign * BigInt(c.total_minor);
                  }
                  const S = D - E > 0n ? D - E : 0n;

                  // C: Captured customer cash
                  const payRes = await client.query<{ captured: string }>(
                    `SELECT coalesce(sum(captured_minor), 0)::text as captured
         FROM payment_attempts
         WHERE order_id = $1 AND status IN ('captured', 'partially_captured');`,
                    [order.id],
                  );
                  const C = BigInt(payRes.rows[0]?.captured ?? '0');

                  // R: Succeeded cash refunds (including this one just updated)
                  const refRes = await client.query<{ refunded: string }>(
                    `SELECT coalesce(sum(total_minor), 0)::text as refunded
         FROM refunds
         WHERE order_id = $1 AND status = 'succeeded';`,
                    [order.id],
                  );
                  const R = BigInt(refRes.rows[0]?.refunded ?? '0');
                  const N = C - R;

                  let newPaymentStatus: 'refunded' | 'partially_refunded' | 'paid' | 'partially_paid' | 'unpaid' | 'pending';
                  if (R > 0n) {
                    if (N === 0n && S === 0n) {
                      newPaymentStatus = 'refunded';
                    } else {
                      newPaymentStatus = 'partially_refunded';
                    }
                  } else {
                    if (D === 0n) {
                      newPaymentStatus = 'pending';
                    } else if (N === 0n) {
                      newPaymentStatus = 'unpaid';
                    } else if (N > 0n && N < S) {
                      newPaymentStatus = 'partially_paid';
                    } else if (N >= S && D > 0n) {
                      newPaymentStatus = 'paid';
                    } else {
                      newPaymentStatus = 'unpaid';
                    }
                  }

                  const newRevision = BigInt(order.revision) + 1n;
                  await client.query(
                    `UPDATE orders SET revision = $1, payment_status = $2, updated_at = $3 WHERE id = $4;`,
                    [newRevision, newPaymentStatus, now, order.id],
                  );

                  const itemsRes = await client.query<{
                    id: string;
                    refund_id: string;
                    order_item_id: string;
                    quantity: number;
                    merchandise_minor: string;
                    tax_minor: string;
                    created_at: Date;
                  }>(`SELECT * FROM refund_items WHERE refund_id = $1;`, [refundId]);

                  const items: RefundItemRecord[] = itemsRes.rows.map((row) => ({
                    id: row.id,
                    refund_id: row.refund_id,
                    order_item_id: row.order_item_id,
                    quantity: row.quantity,
                    merchandise_minor: BigInt(row.merchandise_minor),
                    tax_minor: BigInt(row.tax_minor),
                    created_at: row.created_at,
                  }));

                  const updatedETag = this.computeRefundETag(refundRecord);
                  return {
                    refundView: this.mapToRefundView(refundRecord, items),
                    refundETag: updatedETag,
                  };
                });
              }

  private async getRefundByIdDb(
                refundId: string,
              ): Promise < { refundView: RefundView; refundETag: string } > {
                const refundRes = await this.db.query<{
                  id: string;
                  order_id: string;
                  payment_attempt_id: string;
                  order_credit_id: string;
                  return_id: string | null;
                  requested_by_staff_id: string;
                  idempotency_key: string;
                  provider_reference: string | null;
                  merchandise_minor: string;
                  delivery_minor: string;
                  tax_minor: string;
                  total_minor: string;
                  status: string;
                  reason: string;
                  completed_at: Date | null;
                  updated_at: Date;
                  created_at: Date;
                }>(`SELECT * FROM refunds WHERE id = $1;`, [refundId]);

                if(!refundRes.rowCount || refundRes.rowCount === 0) {
              throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
                message: `Refund not found with id: ${refundId}`,
              });
            }
    const raw = refundRes.rows[0];
            const refundRecord: RefundRecord = {
              id: raw.id,
              order_id: raw.order_id,
              payment_attempt_id: raw.payment_attempt_id,
              order_credit_id: raw.order_credit_id,
              return_id: raw.return_id,
              requested_by_staff_id: raw.requested_by_staff_id,
              idempotency_key: raw.idempotency_key,
              provider_reference: raw.provider_reference,
              merchandise_minor: BigInt(raw.merchandise_minor),
              delivery_minor: BigInt(raw.delivery_minor),
              tax_minor: BigInt(raw.tax_minor),
              total_minor: BigInt(raw.total_minor),
              status: raw.status as any,
              reason: raw.reason,
              completed_at: raw.completed_at,
              updated_at: raw.updated_at,
              created_at: raw.created_at,
            };

            const itemsRes = await this.db.query<{
              id: string;
              refund_id: string;
              order_item_id: string;
              quantity: number;
              merchandise_minor: string;
              tax_minor: string;
              created_at: Date;
            }>(`SELECT * FROM refund_items WHERE refund_id = $1;`, [refundId]);

            const items: RefundItemRecord[] = itemsRes.rows.map((row) => ({
              id: row.id,
              refund_id: row.refund_id,
              order_item_id: row.order_item_id,
              quantity: row.quantity,
              merchandise_minor: BigInt(row.merchandise_minor),
              tax_minor: BigInt(row.tax_minor),
              created_at: row.created_at,
            }));

            return {
              refundView: this.mapToRefundView(refundRecord, items),
              refundETag: this.computeRefundETag(refundRecord),
            };
          }

  private async listRefundsDb(
            query: RefundListQuery,
            limit: number,
          ): Promise < Page < RefundView >> {
            const params: unknown[] = [limit + 1];
            const whereClauses: string[] = [];

            if(query.status) {
          params.push(query.status);
          whereClauses.push(`status = $${params.length}`);
        }
    if(query.orderId) {
      params.push(query.orderId);
      whereClauses.push(`order_id = $${params.length}`);
    }

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'refunds:asc',
      });
      params.push(new Date(String(decoded.lastValue)), decoded.lastId);
      whereClauses.push(`(created_at, id) > ($${params.length - 1}, $${params.length})`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM refunds ${whereSql} ORDER BY created_at ASC, id ASC LIMIT $1;`;

    const refundsRes = await this.db.query<{
      id: string;
      order_id: string;
      payment_attempt_id: string;
      order_credit_id: string;
      return_id: string | null;
      requested_by_staff_id: string;
      idempotency_key: string;
      provider_reference: string | null;
      merchandise_minor: string;
      delivery_minor: string;
      tax_minor: string;
      total_minor: string;
      status: string;
      reason: string;
      completed_at: Date | null;
      updated_at: Date;
      created_at: Date;
    }>(sql, params);

    const hasNext = refundsRes.rowCount! > limit;
    const rows = refundsRes.rows.slice(0, limit);

    let nextCursor: string | null = null;
    if (hasNext && rows.length > 0) {
      const lastRow = rows[rows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        lastId: lastRow.id,
        lastValue: new Date(lastRow.created_at).toISOString(),
        sort: 'refunds:asc',
      });
    }

    const refundIds = rows.map((r) => r.id);
    const itemsMap = new Map<string, RefundItemRecord[]>();
    if (refundIds.length > 0) {
      const itemsRes = await this.db.query<{
        id: string;
        refund_id: string;
        order_item_id: string;
        quantity: number;
        merchandise_minor: string;
        tax_minor: string;
        created_at: Date;
      }>(`SELECT * FROM refund_items WHERE refund_id = ANY($1::uuid[]);`, [refundIds]);
      for (const item of itemsRes.rows) {
        const list = itemsMap.get(item.refund_id) ?? [];
        list.push({
          id: item.id,
          refund_id: item.refund_id,
          order_item_id: item.order_item_id,
          quantity: item.quantity,
          merchandise_minor: BigInt(item.merchandise_minor),
          tax_minor: BigInt(item.tax_minor),
          created_at: item.created_at,
        });
        itemsMap.set(item.refund_id, list);
      }
    }

    const views = rows.map((raw) => {
      const refundRecord: RefundRecord = {
        id: raw.id,
        order_id: raw.order_id,
        payment_attempt_id: raw.payment_attempt_id,
        order_credit_id: raw.order_credit_id,
        return_id: raw.return_id,
        requested_by_staff_id: raw.requested_by_staff_id,
        idempotency_key: raw.idempotency_key,
        provider_reference: raw.provider_reference,
        merchandise_minor: BigInt(raw.merchandise_minor),
        delivery_minor: BigInt(raw.delivery_minor),
        tax_minor: BigInt(raw.tax_minor),
        total_minor: BigInt(raw.total_minor),
        status: raw.status as any,
        reason: raw.reason,
        completed_at: raw.completed_at,
        updated_at: raw.updated_at,
        created_at: raw.created_at,
      };
      return this.mapToRefundView(refundRecord, itemsMap.get(raw.id) ?? []);
    });

    return {
      items: views,
      nextCursor,
      data: views,
      meta: {
        pagination: {
          limit,
          hasMore: hasNext,
          nextCursor,
        },
      },
    };
  }

  // =========================================================================
  // View Mapper
  // =========================================================================

  private mapToRefundView(refund: RefundRecord, items: RefundItemRecord[]): RefundView {
    return {
      id: refund.id,
      orderId: refund.order_id,
      orderCreditId: refund.order_credit_id,
      paymentAttemptId: refund.payment_attempt_id,
      returnId: refund.return_id,
      items: items.map((i) => ({
        id: i.id,
        refundId: i.refund_id,
        orderItemId: i.order_item_id,
        quantity: i.quantity,
        merchandiseMinor: i.merchandise_minor.toString(),
        taxMinor: i.tax_minor.toString(),
        createdAt: new Date(i.created_at).toISOString(),
      })),
      merchandiseMinor: refund.merchandise_minor.toString(),
      deliveryMinor: refund.delivery_minor.toString(),
      taxMinor: refund.tax_minor.toString(),
      totalMinor: refund.total_minor.toString(),
      status: refund.status,
      reason: refund.reason,
      reference: refund.provider_reference,
      completedAt: refund.completed_at ? new Date(refund.completed_at).toISOString() : null,
      createdAt: new Date(refund.created_at).toISOString(),
      updatedAt: new Date(refund.updated_at).toISOString(),
    };
  }
}
