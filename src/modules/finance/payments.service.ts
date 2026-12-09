import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import type pg from 'pg';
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
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { OrderRecord } from '../checkout/checkout.types.js';
import type {
  PaymentAttemptRecord,
  CodCollectionInput,
  CodCollectionView,
  OrderPaymentProjection,
  CodCollectionResult,
  PaymentListQuery,
} from './payments.types.js';

interface PaymentIdempotencyEntry {
  hash: string;
  result: CodCollectionResult;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  // In-memory data structures for testing
  private readonly memoryPaymentAttempts = new Map<string, PaymentAttemptRecord>();
  private readonly memoryIdempotency = new Map<string, PaymentIdempotencyEntry>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly bookingService: ShipmentBookingService,
    private readonly financeService: FinanceService,
  ) { }

  /**
   * Resets in-memory store for clean tests.
   */
  clearMemoryStore(): void {
    this.memoryPaymentAttempts.clear();
    this.memoryIdempotency.clear();
    this.financeService.clearMemoryStore();
  }

  /**
   * Seeds in-memory payment attempt for tests.
   */
  seedMemoryPaymentAttempt(attempt: PaymentAttemptRecord): void {
    this.memoryPaymentAttempts.set(attempt.id, { ...attempt });
    this.financeService.seedMemoryPaymentAttempt(attempt);
  }

  /**
   * Reads in-memory payment attempt record by ID.
   */
  getMemoryPaymentAttempt(id: string): PaymentAttemptRecord | undefined {
    return this.memoryPaymentAttempts.get(id) ?? this.financeService.getMemoryPaymentAttempt(id);
  }

  /**
   * Reads in-memory payment attempt records for an order.
   */
  getMemoryPaymentAttemptsByOrder(orderId: string): PaymentAttemptRecord[] {
    const finAttempts = this.financeService.getMemoryPaymentAttemptsByOrder(orderId);
    if (finAttempts.length > 0) {
      return finAttempts;
    }
    return Array.from(this.memoryPaymentAttempts.values()).filter((p) => p.order_id === orderId);
  }

  /**
   * POST /api/v1/admin/orders/:orderId/cod-collections
   * Records actual cash collection on a delivered order.
   * Access: S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.2 and BACKEND-DECISIONS.md § 1.
   */
  async createCodCollection(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: CodCollectionInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<CodCollectionResult> {
    const operationKey = `${staffAuthority.staffId}:order.cod_collection:${orderId}:${idempotencyKey}`;
    const canonicalPayload = canonicalizeJson({
      amountMinor: input.amountMinor,
      collectedAt: input.collectedAt,
      reference: input.reference,
      reason: input.reason,
    });
    const requestHash = createHash('sha256').update(canonicalPayload).digest('hex');

    // 1. ADR-007 Memory/Local Idempotency check
    const existingMemory = this.memoryIdempotency.get(operationKey);
    if (existingMemory) {
      if (existingMemory.hash !== requestHash) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Idempotency key reused with different request payload.',
        });
      }
      return { ...existingMemory.result, isReplay: true };
    }

    if (this.db.isConfigured()) {
      return this.executeCodCollectionDb(
        orderId,
        ifMatch,
        idempotencyKey,
        operationKey,
        requestHash,
        input,
      );
    }

    return this.executeCodCollectionMemory(
      orderId,
      ifMatch,
      idempotencyKey,
      operationKey,
      requestHash,
      input,
    );
  }

  /**
   * Executes COD collection in memory mode.
   */
  private async executeCodCollectionMemory(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    operationKey: string,
    requestHash: string,
    input: CodCollectionInput,
  ): Promise<CodCollectionResult> {
    const order = this.bookingService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order with ID '${orderId}' was not found.`,
      });
    }

    // OCC: validate Parent Order ETag
    if (!ifMatch || !ifMatch.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: "If-Match header is required with parent order's ETag.",
      });
    }

    const currentOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );
    if (ifMatch.trim() !== currentOrderETag) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'Parent order has been modified concurrently. Please refresh and retry.',
      });
    }

    // Calculate D (Recognized Delivered Payable)
    const allShipments = this.bookingService.getAllMemoryShipments();
    const deliveredShipments = allShipments.filter(
      (s) => s.order_id === orderId && s.status === 'delivered',
    );

    let deliveredMerchandiseMinor = 0n;
    let deliveredTaxMinor = 0n;
    let deliveredDeliveryMinor = 0n;

    for (const s of deliveredShipments) {
      const sItems = this.bookingService.getMemoryShipmentItems(s.id);
      for (const si of sItems) {
        const merchandise =
          si.merchandise_minor ?? (si as any).subtotal_minor ?? '0';
        deliveredMerchandiseMinor +=
          BigInt(merchandise) - BigInt(si.discount_minor ?? '0');
        deliveredTaxMinor += BigInt(si.tax_minor ?? '0');
      }
      deliveredDeliveryMinor += BigInt(s.delivery_cost_minor ?? 0n);
    }

    const D = deliveredMerchandiseMinor + deliveredTaxMinor + deliveredDeliveryMinor;

    // Calculate E (Signed Posted Economic Credits)
    const credits = this.financeService.getMemoryCreditsByOrder(orderId);
    let E = 0n;
    for (const c of credits) {
      const sign = BigInt(c.sign ?? (c.direction === 'credit' ? 1 : -1));
      E += sign * BigInt(c.total_minor);
    }

    // Net recognized delivered payable
    const S = D - E > 0n ? D - E : 0n;

    // Calculate C (Captured Cash)
    const orderPayments = Array.from(this.memoryPaymentAttempts.values()).filter(
      (p) => p.order_id === orderId,
    );
    let C = 0n;
    for (const p of orderPayments) {
      if (p.status === 'captured' || p.status === 'partially_captured') {
        C += BigInt(p.captured_minor);
      }
    }

    // Succeeded refunds R
    const R = 0n; // Future PAY-002/003
    const N = C - R;

    const outstandingReceivable = S - N > 0n ? S - N : 0n;

    if (outstandingReceivable <= 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'No outstanding receivable to collect on this order.',
        details: [
          {
            field: 'amountMinor',
            code: 'NO_OUTSTANDING_RECEIVABLE',
            message: 'No outstanding delivered receivable available for collection',
          },
        ],
      });
    }

    const collectAmount = BigInt(input.amountMinor);
    if (collectAmount > outstandingReceivable) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Collection amount '${input.amountMinor}' exceeds outstanding delivered receivable '${outstandingReceivable.toString()}'.`,
        details: [
          {
            field: 'amountMinor',
            code: 'EXCEEDS_OUTSTANDING_RECEIVABLE',
            message: 'Amount exceeds current delivered net receivable',
          },
        ],
      });
    }

    // Check unique idempotency_key in memory
    for (const p of this.memoryPaymentAttempts.values()) {
      if (p.idempotency_key === idempotencyKey) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Payment attempt with this idempotency key already exists.',
        });
      }
    }

    // Create payment attempt record
    const now = new Date();
    const paymentRecord: PaymentAttemptRecord = {
      id: randomUUID(),
      order_id: order.id,
      method: 'cod',
      provider: 'manual',
      merchant_account: 'manual',
      provider_reference: input.reference,
      idempotency_key: idempotencyKey,
      amount_minor: collectAmount,
      captured_minor: collectAmount,
      currency: 'BDT',
      status: 'captured',
      captured_at: new Date(input.collectedAt),
      updated_at: now,
      created_at: now,
    };
    this.memoryPaymentAttempts.set(paymentRecord.id, paymentRecord);
    this.financeService.seedMemoryPaymentAttempt(paymentRecord);

    // If fully collected (N' >= S), close any active pending COD intent
    const newCapturedCash = C + collectAmount;
    const newN = newCapturedCash - R;
    if (newN >= S) {
      for (const p of orderPayments) {
        if (p.status === 'pending') {
          p.status = 'cancelled';
          p.updated_at = now;
        }
      }
    }

    // Derive new coarse order payment status per BACKEND-DECISIONS § 1
    const newPaymentStatus = this.derivePaymentStatus(D, S, newN, R);

    // Atomically update order revision and status
    order.revision = BigInt(order.revision) + 1n;
    order.payment_status = newPaymentStatus;
    order.updated_at = now.toISOString();

    const updatedOrderETag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const paymentView: CodCollectionView = {
      id: paymentRecord.id,
      orderId: paymentRecord.order_id,
      method: 'cod',
      status: paymentRecord.status,
      amountMinor: paymentRecord.amount_minor.toString(),
      capturedMinor: paymentRecord.captured_minor.toString(),
      capturedAt: paymentRecord.captured_at?.toISOString() ?? null,
      reference: paymentRecord.provider_reference,
      currency: 'BDT',
      createdAt: paymentRecord.created_at.toISOString(),
    };

    const newOutstanding = S - newN > 0n ? S - newN : 0n;
    const newRefundable = newN - S > 0n ? newN - S : 0n;

    const projection: OrderPaymentProjection = {
      paymentStatus: newPaymentStatus,
      recognizedPayableMinor: D.toString(),
      economicCreditMinor: E.toString(),
      collectedMinor: newCapturedCash.toString(),
      refundedMinor: R.toString(),
      outstandingReceivableMinor: newOutstanding.toString(),
      refundableLiabilityMinor: newRefundable.toString(),
    };

    const result: CodCollectionResult = {
      paymentView,
      orderETag: updatedOrderETag,
      isReplay: false,
      projection,
    };

    this.memoryIdempotency.set(operationKey, {
      hash: requestHash,
      result,
    });

    return result;
  }

  /**
   * Executes COD collection in PostgreSQL mode.
   */
  private async executeCodCollectionDb(
    orderId: string,
    ifMatch: string,
    idempotencyKey: string,
    operationKey: string,
    requestHash: string,
    input: CodCollectionInput,
  ): Promise<CodCollectionResult> {
    return this.uow.executeTransaction(async (client: PoolClient) => {
      // 1. Lock Order
      const orderRes = await client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );

      if (orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order with ID '${orderId}' was not found.`,
        });
      }

      const order = orderRes.rows[0];

      // OCC check
      if (!ifMatch || !ifMatch.trim()) {
        throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
          message: "If-Match header is required with parent order's ETag.",
        });
      }

      const currentOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        BigInt(order.revision),
      );
      if (ifMatch.trim() !== currentOrderETag) {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message: 'Parent order has been modified concurrently. Please refresh and retry.',
        });
      }

      // Check duplicate idempotency_key in payment_attempts
      const existingPay = await client.query(
        `SELECT id FROM payment_attempts WHERE idempotency_key = $1;`,
        [idempotencyKey],
      );
      if ((existingPay.rowCount ?? 0) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'Payment attempt with this idempotency key already exists.',
        });
      }

      // 2. Query delivered shipments for D
      const deliveredShipmentsRes = await client.query<{
        id: string;
        delivery_cost_minor: string;
      }>(`SELECT id, delivery_cost_minor FROM shipments WHERE order_id = $1 AND status = 'delivered';`, [
        orderId,
      ]);

      let deliveredMerchandiseMinor = 0n;
      let deliveredTaxMinor = 0n;
      let deliveredDeliveryMinor = 0n;

      if ((deliveredShipmentsRes.rowCount ?? 0) > 0) {
        const sIds = deliveredShipmentsRes.rows.map((s) => s.id);
        const sItemsRes = await client.query<{
          subtotal_minor: string;
          discount_minor: string;
          tax_minor: string;
        }>(
          `SELECT subtotal_minor, discount_minor, tax_minor
           FROM shipment_items
           WHERE shipment_id = ANY($1::uuid[]);`,
          [sIds],
        );

        for (const row of sItemsRes.rows) {
          deliveredMerchandiseMinor += BigInt(row.subtotal_minor) - BigInt(row.discount_minor);
          deliveredTaxMinor += BigInt(row.tax_minor);
        }

        for (const row of deliveredShipmentsRes.rows) {
          deliveredDeliveryMinor += BigInt(row.delivery_cost_minor ?? '0');
        }
      }

      const D = deliveredMerchandiseMinor + deliveredTaxMinor + deliveredDeliveryMinor;

      // 3. Query order credits for E
      const creditsRes = await client.query<{
        sign: number;
        total_minor: string;
      }>(`SELECT sign, total_minor FROM order_credits WHERE order_id = $1;`, [orderId]);

      let E = 0n;
      for (const row of creditsRes.rows) {
        const sign = BigInt(row.sign ?? 1);
        E += sign * BigInt(row.total_minor);
      }

      const S = D - E > 0n ? D - E : 0n;

      // 4. Query existing payment attempts for C
      const paymentsRes = await client.query<{
        id: string;
        status: string;
        captured_minor: string;
      }>(`SELECT id, status, captured_minor FROM payment_attempts WHERE order_id = $1;`, [orderId]);

      let C = 0n;
      for (const row of paymentsRes.rows) {
        if (row.status === 'captured' || row.status === 'partially_captured') {
          C += BigInt(row.captured_minor);
        }
      }

      // 5. Query succeeded refunds for R
      const refundsRes = await client.query<{
        total_minor: string;
      }>(`SELECT total_minor FROM refunds WHERE order_id = $1 AND status = 'succeeded';`, [orderId]);

      let R = 0n;
      for (const row of refundsRes.rows) {
        R += BigInt(row.total_minor);
      }

      const N = C - R;
      const outstandingReceivable = S - N > 0n ? S - N : 0n;

      if (outstandingReceivable <= 0n) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'No outstanding receivable to collect on this order.',
          details: [
            {
              field: 'amountMinor',
              code: 'NO_OUTSTANDING_RECEIVABLE',
              message: 'No outstanding delivered receivable available for collection',
            },
          ],
        });
      }

      const collectAmount = BigInt(input.amountMinor);
      if (collectAmount > outstandingReceivable) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Collection amount '${input.amountMinor}' exceeds outstanding delivered receivable '${outstandingReceivable.toString()}'.`,
          details: [
            {
              field: 'amountMinor',
              code: 'EXCEEDS_OUTSTANDING_RECEIVABLE',
              message: 'Amount exceeds current delivered net receivable',
            },
          ],
        });
      }

      // 6. Insert into payment_attempts
      const paymentId = randomUUID();
      const collectedDate = new Date(input.collectedAt);
      const now = new Date();

      await client.query(
        `INSERT INTO payment_attempts (
           id, order_id, method, provider, merchant_account,
           provider_reference, idempotency_key, amount_minor, captured_minor,
           currency, status, captured_at, updated_at, created_at
         ) VALUES (
           $1, $2, 'cod', 'manual', 'manual',
           $3, $4, $5, $5,
           'BDT', 'captured', $6, $7, $7
         );`,
        [paymentId, order.id, input.reference, idempotencyKey, collectAmount, collectedDate, now],
      );

      // 7. Close pending intent if fully collected
      const newCapturedCash = C + collectAmount;
      const newN = newCapturedCash - R;
      if (newN >= S) {
        await client.query(
          `UPDATE payment_attempts
           SET status = 'cancelled', updated_at = $1
           WHERE order_id = $2 AND status = 'pending';`,
          [now, order.id],
        );
      }

      // 8. Derive payment status & update orders
      const newPaymentStatus = this.derivePaymentStatus(D, S, newN, R);
      const newRevision = BigInt(order.revision) + 1n;

      await client.query(
        `UPDATE orders
         SET revision = $1, payment_status = $2, updated_at = $3
         WHERE id = $4;`,
        [newRevision, newPaymentStatus, now, order.id],
      );

      const updatedOrderETag = this.etagService.computeRevisionETag(
        'order',
        order.id,
        newRevision,
      );

      const paymentView: CodCollectionView = {
        id: paymentId,
        orderId: order.id,
        method: 'cod',
        status: 'captured',
        amountMinor: collectAmount.toString(),
        capturedMinor: collectAmount.toString(),
        capturedAt: collectedDate.toISOString(),
        reference: input.reference,
        currency: 'BDT',
        createdAt: now.toISOString(),
      };

      const newOutstanding = S - newN > 0n ? S - newN : 0n;
      const newRefundable = newN - S > 0n ? newN - S : 0n;

      const projection: OrderPaymentProjection = {
        paymentStatus: newPaymentStatus,
        recognizedPayableMinor: D.toString(),
        economicCreditMinor: E.toString(),
        collectedMinor: newCapturedCash.toString(),
        refundedMinor: R.toString(),
        outstandingReceivableMinor: newOutstanding.toString(),
        refundableLiabilityMinor: newRefundable.toString(),
      };

      const result: CodCollectionResult = {
        paymentView,
        orderETag: updatedOrderETag,
        isReplay: false,
        projection,
      };

      this.memoryIdempotency.set(operationKey, {
        hash: requestHash,
        result,
      });

      return result;
    });
  }

  /**
   * GET /api/v1/admin/orders/:orderId/payments
   * Lists payment attempts for an order with pagination and returns payment projection.
   * Access: S:finance.view
   */
  async getOrderPayments(
    orderId: string,
    query: PaymentListQuery,
  ): Promise<{ page: Page<CodCollectionView>; projection: OrderPaymentProjection }> {
    const limit = query.limit ?? 25;

    let projection: OrderPaymentProjection;
    let records: CodCollectionView[];

    if (this.db.isConfigured()) {
      const orderRes = await this.db.query<OrderRecord>(
        `SELECT id FROM orders WHERE id = $1;`,
        [orderId],
      );
      if (orderRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order with ID '${orderId}' was not found.`,
        });
      }

      const rowsRes = await this.db.query<PaymentAttemptRecord>(
        `SELECT * FROM payment_attempts
       WHERE order_id = $1
       ORDER BY created_at ASC, id ASC;`,
        [orderId],
      );

      records = rowsRes.rows.map((p) => this.mapRecordToView(p));
      projection = await this.computeOrderPaymentProjectionDb(orderId);
    } else {
      const order = this.bookingService.getMemoryOrder(orderId);
      if (!order) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Order with ID '${orderId}' was not found.`,
        });
      }

      const raw = Array.from(this.memoryPaymentAttempts.values())
        .filter((p) => p.order_id === orderId)
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id));

      records = raw.map((p) => this.mapRecordToView(p));
      projection = this.computeOrderPaymentProjectionMemory(orderId);
    }

    // Cursor pagination slicing
    let startIndex = 0;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:asc',
        filters: { orderId },
        scope: orderId,
      });
      if (decoded && decoded.lastId) {
        const found = records.findIndex((r) => r.id === decoded.lastId);
        if (found !== -1) {
          startIndex = found + 1;
        }
      }
    }

    const pagedItems = records.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < records.length;
    let nextCursor: string | null = null;

    if (hasMore && pagedItems.length > 0) {
      const lastItem = pagedItems[pagedItems.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:asc',
        lastId: lastItem.id,
        lastValue: lastItem.createdAt,
        filters: { orderId },
        scope: orderId,
      });
    }

    const page: Page<CodCollectionView> = {
      data: pagedItems,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };

    return { page, projection };
  }

  /**
   * Standalone helper to compute payment projection for memory orders.
   */
  computeOrderPaymentProjectionMemory(orderId: string): OrderPaymentProjection {
    const order = this.bookingService.getMemoryOrder(orderId);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order with ID '${orderId}' was not found.`,
      });
    }

      // D: Delivered shipments
      const allShipments = this.bookingService.getAllMemoryShipments();
      const deliveredShipments = allShipments.filter(
        (s) => s.order_id === orderId && s.status === 'delivered',
      );

      let deliveredMerchandiseMinor = 0n;
      let deliveredTaxMinor = 0n;
      let deliveredDeliveryMinor = 0n;

      for (const s of deliveredShipments) {
        const sItems = this.bookingService.getMemoryShipmentItems(s.id);
        for (const si of sItems) {
          const merchandise =
            si.merchandise_minor ?? (si as any).subtotal_minor ?? '0';
          deliveredMerchandiseMinor +=
            BigInt(merchandise) - BigInt(si.discount_minor ?? '0');
          deliveredTaxMinor += BigInt(si.tax_minor ?? '0');
        }
        deliveredDeliveryMinor += BigInt(s.delivery_cost_minor ?? 0n);
      }

      const D = deliveredMerchandiseMinor + deliveredTaxMinor + deliveredDeliveryMinor;

      // E: Order credits
      const credits = this.financeService.getMemoryCreditsByOrder(orderId);
      let E = 0n;
      for (const c of credits) {
        const sign = BigInt(c.sign ?? (c.direction === 'credit' ? 1 : -1));
        E += sign * BigInt(c.total_minor);
      }

      const S = D - E > 0n ? D - E : 0n;

      // C: Captured cash
      const payments = Array.from(this.memoryPaymentAttempts.values()).filter(
        (p) => p.order_id === orderId,
      );
      let C = 0n;
      for (const p of payments) {
        if (p.status === 'captured' || p.status === 'partially_captured') {
          C += BigInt(p.captured_minor);
        }
      }

      const R = 0n;
      const N = C - R;

      const outstandingReceivable = S - N > 0n ? S - N : 0n;
      const refundableLiability = N - S > 0n ? N - S : 0n;

      const paymentStatus = this.derivePaymentStatus(D, S, N, R);

      return {
        paymentStatus,
        recognizedPayableMinor: D.toString(),
        economicCreditMinor: E.toString(),
        collectedMinor: C.toString(),
        refundedMinor: R.toString(),
        outstandingReceivableMinor: outstandingReceivable.toString(),
        refundableLiabilityMinor: refundableLiability.toString(),
      };
    }

  /**
   * Standalone helper to compute payment projection for database orders.
   */
  private async computeOrderPaymentProjectionDb(
      orderId: string,
      client?: PoolClient,
    ): Promise<OrderPaymentProjection> {
    const query = <T extends pg.QueryResultRow = any>(
      sql: string,
      params?: unknown[],
    ) => {
      if (client) {
        return client.query<T>(sql, params);
      }
      return this.db.query<T>(sql, params);
    };

    // D
    const deliveredShipmentsRes = await query<{
      id: string;
      delivery_cost_minor: string;
    }>(
      `SELECT id, delivery_cost_minor FROM shipments WHERE order_id = $1 AND status = 'delivered';`,
      [orderId],
    );

    let deliveredMerchandiseMinor = 0n;
    let deliveredTaxMinor = 0n;
    let deliveredDeliveryMinor = 0n;

    if ((deliveredShipmentsRes.rowCount ?? 0) > 0) {
      const sIds = deliveredShipmentsRes.rows.map((s: { id: string }) => s.id);
      const sItemsRes = await query<{
        subtotal_minor: string;
        discount_minor: string;
        tax_minor: string;
      }>(
        `SELECT subtotal_minor, discount_minor, tax_minor
         FROM shipment_items
         WHERE shipment_id = ANY($1::uuid[]);`,
        [sIds],
      );

      for (const row of sItemsRes.rows) {
        deliveredMerchandiseMinor +=
          BigInt(row.subtotal_minor) - BigInt(row.discount_minor);
        deliveredTaxMinor += BigInt(row.tax_minor);
      }

      for (const row of deliveredShipmentsRes.rows) {
        deliveredDeliveryMinor += BigInt(row.delivery_cost_minor ?? '0');
      }
    }

    const D =
      deliveredMerchandiseMinor + deliveredTaxMinor + deliveredDeliveryMinor;

    // E
    const creditsRes = await query<{
      sign: number;
      total_minor: string;
    }>(`SELECT sign, total_minor FROM order_credits WHERE order_id = $1;`, [
      orderId,
    ]);

    let E = 0n;
    for (const row of creditsRes.rows) {
      const sign = BigInt(row.sign ?? 1);
      E += sign * BigInt(row.total_minor);
    }

    const S = D - E > 0n ? D - E : 0n;

    // C
    const paymentsRes = await query<{
      status: string;
      captured_minor: string;
    }>(
      `SELECT status, captured_minor FROM payment_attempts WHERE order_id = $1;`,
      [orderId],
    );

    let C = 0n;
    for (const row of paymentsRes.rows) {
      if (row.status === 'captured' || row.status === 'partially_captured') {
        C += BigInt(row.captured_minor);
      }
    }

    // R
    const refundsRes = await query<{
      total_minor: string;
    }>(
      `SELECT total_minor FROM refunds WHERE order_id = $1 AND status = 'succeeded';`,
      [orderId],
    );

    let R = 0n;
    for (const row of refundsRes.rows) {
      R += BigInt(row.total_minor);
    }

    const N = C - R;
    const outstandingReceivable = S - N > 0n ? S - N : 0n;
    const refundableLiability = N - S > 0n ? N - S : 0n;

    const paymentStatus = this.derivePaymentStatus(D, S, N, R);

    return {
      paymentStatus,
      recognizedPayableMinor: D.toString(),
      economicCreditMinor: E.toString(),
      collectedMinor: C.toString(),
      refundedMinor: R.toString(),
      outstandingReceivableMinor: outstandingReceivable.toString(),
      refundableLiabilityMinor: refundableLiability.toString(),
    };
  }

  /**
   * Derives coarse order payment status per BACKEND-DECISIONS.md § 1:
   *
   * if succeeded refunds exist (R > 0):
   *   refunded when N = 0 and S = 0
   *   otherwise partially_refunded
   * without refunds:
   *   pending for D = 0
   *   unpaid for D > 0 and N = 0
   *   partially_paid for 0 < N < S
   *   paid for N >= S with D > 0
   */
  private derivePaymentStatus(
    D: bigint,
    S: bigint,
    N: bigint,
    R: bigint,
  ): OrderPaymentProjection['paymentStatus'] {
    if (R > 0n) {
      if (N === 0n && S === 0n) {
        return 'refunded';
      }
      return 'partially_refunded';
    }

    if (D === 0n) {
      return 'pending';
    }

    if (D > 0n && N === 0n) {
      return 'unpaid';
    }

    if (N > 0n && N < S) {
      return 'partially_paid';
    }

    if (N >= S && D > 0n) {
      return 'paid';
    }

    return 'unpaid';
  }

  private mapRecordToView(record: PaymentAttemptRecord): CodCollectionView {
    return {
      id: record.id,
      orderId: record.order_id,
      method: 'cod',
      status: record.status,
      amountMinor: record.amount_minor.toString(),
      capturedMinor: record.captured_minor.toString(),
      capturedAt: record.captured_at?.toISOString() ?? null,
      reference: record.provider_reference,
      currency: 'BDT',
      createdAt: record.created_at.toISOString(),
    };
  }
}

