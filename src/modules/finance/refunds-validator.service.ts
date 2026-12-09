import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  RefundInput,
  RefundItemInput,
  ApproveRefundInput,
  CancelRefundInput,
  RejectRefundInput,
  RecordRefundFailureInput,
  RefundCompletionInput,
  RefundListQuery,
  RefundStatus,
} from './refunds.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MINOR_INT_REGEX = /^\d+$/;

const ALLOWED_REFUND_STATUSES: readonly RefundStatus[] = [
  'requested',
  'approved',
  'submitted',
  'succeeded',
  'failed',
  'uncertain',
  'rejected',
  'cancelled',
];

@Injectable()
export class RefundsValidatorService {
  /**
   * Validates UUID identifier.
   */
  validateId(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' || !UUID_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID.`,
      });
    }
    return raw.trim();
  }

  validateOrderId(raw: unknown): string {
    return this.validateId(raw, 'orderId');
  }

  validateRefundId(raw: unknown): string {
    return this.validateId(raw, 'refundId');
  }

  /**
   * Validates mandatory If-Match header.
   */
  validateIfMatch(raw: unknown): string {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'This mutating operation requires an If-Match header.',
      });
    }
    return raw.trim();
  }

  /**
   * Validates mandatory Idempotency-Key header.
   */
  validateIdempotencyKey(raw: unknown): string {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'An Idempotency-Key header is required for this operation.',
      });
    }
    const trimmed = raw.trim();
    if (trimmed.length > 255) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key must not exceed 255 characters.',
      });
    }
    return trimmed;
  }

  /**
   * Validates POST /admin/orders/:orderId/refunds body.
   */
  validateRefundInput(raw: unknown): RefundInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const body = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'orderCreditId',
      'paymentAttemptId',
      'reason',
      'items',
      'returnId',
      'deliveryMinor',
      'approveNow',
    ]);

    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or disallowed property in request body: ${key}`,
        });
      }
    }

    const orderCreditId = this.validateId(body.orderCreditId, 'orderCreditId');
    const paymentAttemptId = this.validateId(
      body.paymentAttemptId,
      'paymentAttemptId',
    );

    let returnId: string | null = null;
    if (body.returnId !== undefined && body.returnId !== null) {
      returnId = this.validateId(body.returnId, 'returnId');
    }

    if (
      typeof body.reason !== 'string' ||
      body.reason.trim().length === 0 ||
      body.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 1 and 500 characters.',
      });
    }
    const reason = body.reason.trim();

    let deliveryMinor = '0';
    if (body.deliveryMinor !== undefined && body.deliveryMinor !== null) {
      if (
        typeof body.deliveryMinor !== 'string' ||
        !MINOR_INT_REGEX.test(body.deliveryMinor)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'deliveryMinor must be a non-negative integer string in BDT minor units.',
        });
      }
      deliveryMinor = body.deliveryMinor;
    }

    let approveNow = false;
    if (body.approveNow !== undefined && body.approveNow !== null) {
      if (typeof body.approveNow !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'approveNow must be a boolean.',
        });
      }
      approveNow = body.approveNow;
    }

    if (
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      body.items.length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'items must be an array of 1 to 50 refund items.',
      });
    }

    const validatedItems: RefundItemInput[] = [];
    const seenOrderItems = new Set<string>();

    let totalMerchandise = 0n;
    let totalTax = 0n;

    for (let i = 0; i < body.items.length; i++) {
      const itemRaw = body.items[i];
      if (!itemRaw || typeof itemRaw !== 'object' || Array.isArray(itemRaw)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}] must be a JSON object.`,
        });
      }

      const item = itemRaw as Record<string, unknown>;
      const allowedItemKeys = new Set([
        'orderItemId',
        'quantity',
        'merchandiseMinor',
        'taxMinor',
      ]);

      for (const k of Object.keys(item)) {
        if (!allowedItemKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown or disallowed property in items[${i}]: ${k}`,
          });
        }
      }

      const orderItemId = this.validateId(
        item.orderItemId,
        `items[${i}].orderItemId`,
      );
      if (seenOrderItems.has(orderItemId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate orderItemId detected in items: ${orderItemId}`,
        });
      }
      seenOrderItems.add(orderItemId);

      if (
        typeof item.quantity !== 'number' ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}].quantity must be a non-negative integer.`,
        });
      }

      if (
        typeof item.merchandiseMinor !== 'string' ||
        !MINOR_INT_REGEX.test(item.merchandiseMinor)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}].merchandiseMinor must be a non-negative integer string in minor units.`,
        });
      }

      if (
        typeof item.taxMinor !== 'string' ||
        !MINOR_INT_REGEX.test(item.taxMinor)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}].taxMinor must be a non-negative integer string in minor units.`,
        });
      }

      totalMerchandise += BigInt(item.merchandiseMinor);
      totalTax += BigInt(item.taxMinor);

      validatedItems.push({
        orderItemId,
        quantity: item.quantity,
        merchandiseMinor: item.merchandiseMinor,
        taxMinor: item.taxMinor,
      });
    }

    const total = totalMerchandise + BigInt(deliveryMinor) + totalTax;
    if (total <= 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Refund total must be greater than zero.',
      });
    }

    return {
      orderCreditId,
      paymentAttemptId,
      reason,
      items: validatedItems,
      returnId,
      deliveryMinor,
      approveNow,
    };
  }

  /**
   * Validates POST /admin/refunds/:refundId/approve body.
   */
  validateApproveRefundInput(raw: unknown): ApproveRefundInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const body = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);

    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or disallowed property in request body: ${key}`,
        });
      }
    }

    if (
      typeof body.reason !== 'string' ||
      body.reason.trim().length === 0 ||
      body.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 1 and 500 characters.',
      });
    }

    return {
      reason: body.reason.trim(),
    };
  }

  /**
   * Validates POST /admin/refunds/:refundId/cancel body.
   */
  validateCancelRefundInput(raw: unknown): CancelRefundInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const body = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);

    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or disallowed property in request body: ${key}`,
        });
      }
    }

    if (
      typeof body.reason !== 'string' ||
      body.reason.trim().length < 5 ||
      body.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 5 and 500 characters.',
      });
    }

    return {
      reason: body.reason.trim(),
    };
  }

  /**
   * Validates POST /admin/refunds/:refundId/reject body.
   */
  validateRejectRefundInput(raw: unknown): RejectRefundInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const body = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);

    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or disallowed property in request body: ${key}`,
        });
      }
    }

    if (
      typeof body.reason !== 'string' ||
      body.reason.trim().length < 5 ||
      body.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 5 and 500 characters.',
      });
    }

    return {
      reason: body.reason.trim(),
    };
  }

  /**
   * Validates POST /admin/refunds/:refundId/record-failure body.
   */
  validateRecordRefundFailureInput(raw: unknown): RecordRefundFailureInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const body = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reference', 'reason']);

    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or disallowed property in request body: ${key}`,
        });
      }
    }

    if (
      typeof body.reference !== 'string' ||
      body.reference.trim().length === 0 ||
      body.reference.trim().length > 160
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'reference is required and must be between 1 and 160 characters.',
      });
    }

    if (
      typeof body.reason !== 'string' ||
      body.reason.trim().length < 5 ||
      body.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 5 and 500 characters.',
      });
    }

    return {
      reference: body.reference.trim(),
      reason: body.reason.trim(),
    };
  }

  /**
   * Validates POST /admin/refunds/:refundId/record-completion body.
   */
  validateRefundCompletionInput(raw: unknown): RefundCompletionInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const body = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reference', 'completedAt', 'reason']);

    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or disallowed property in request body: ${key}`,
        });
      }
    }

    if (
      typeof body.reference !== 'string' ||
      body.reference.trim().length === 0 ||
      body.reference.trim().length > 160
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'reference is required and must be between 1 and 160 characters.',
      });
    }

    if (
      typeof body.completedAt !== 'string' ||
      body.completedAt.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'completedAt is required and must be an ISO 8601 string.',
      });
    }

    const parsedDate = new Date(body.completedAt.trim());
    if (isNaN(parsedDate.getTime())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'completedAt must be a valid ISO 8601 UTC date string.',
      });
    }

    const fiveMinutesFuture = Date.now() + 5 * 60 * 1000;
    if (parsedDate.getTime() > fiveMinutesFuture) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'completedAt cannot be more than 5 minutes in the future.',
      });
    }

    if (
      typeof body.reason !== 'string' ||
      body.reason.trim().length < 5 ||
      body.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 5 and 500 characters.',
      });
    }

    return {
      reference: body.reference.trim(),
      completedAt: parsedDate.toISOString(),
      reason: body.reason.trim(),
    };
  }

  /**
   * Validates GET /admin/refunds query parameters.
   */
  validateListQuery(raw: unknown): RefundListQuery {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { limit: 20 };
    }

    const query = raw as Record<string, unknown>;
    const allowedKeys = new Set(['cursor', 'limit', 'status', 'orderId']);

    for (const key of Object.keys(query)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: ${key}`,
        });
      }
    }

    let limit = 20;
    if (query.limit !== undefined && query.limit !== null) {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 100.',
        });
      }
      limit = parsed;
    }

    let status: RefundStatus | undefined = undefined;
    if (query.status !== undefined && query.status !== null) {
      if (
        typeof query.status !== 'string' ||
        !ALLOWED_REFUND_STATUSES.includes(query.status as RefundStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${ALLOWED_REFUND_STATUSES.join(', ')}`,
        });
      }
      status = query.status as RefundStatus;
    }

    let orderId: string | undefined = undefined;
    if (query.orderId !== undefined && query.orderId !== null) {
      orderId = this.validateId(query.orderId, 'orderId');
    }

    let cursor: string | undefined = undefined;
    if (query.cursor !== undefined && query.cursor !== null) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'cursor must be a non-empty string.',
        });
      }
      cursor = query.cursor.trim();
    }

    return {
      limit,
      status,
      orderId,
      cursor,
    };
  }
}
