import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  OrderTransitionInput,
  OrderHistoryQuery,
} from './orders.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_TRANSITION_STATUSES = new Set([
  'confirmed',
  'processing',
  'packed',
  'cancelled',
]);

const ALLOWED_TRANSITION_PAYLOAD_FIELDS = new Set([
  'nextStatus',
  'reason',
  'operationKey',
]);

const ALLOWED_HISTORY_QUERY_FIELDS = new Set(['cursor', 'limit']);

@Injectable()
export class OrderTransitionValidatorService {
  /**
   * Validates order ID UUID.
   */
  validateOrderId(rawOrderId: unknown): string {
    if (typeof rawOrderId !== 'string' || !UUID_REGEX.test(rawOrderId.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid order ID format. Must be a valid UUID.',
        details: [
          {
            field: 'orderId',
            code: 'INVALID_ORDER_ID',
            message: 'Must be a valid UUID.',
          },
        ],
      });
    }
    return rawOrderId.trim();
  }

  /**
   * Validates If-Match ETag header presence.
   */
  validateIfMatch(ifMatch: string | undefined): string {
    if (!ifMatch || typeof ifMatch !== 'string' || !ifMatch.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for order state transitions.',
        details: [
          {
            field: 'if-match',
            code: 'PRECONDITION_REQUIRED',
            message: 'If-Match header is required for state transitions.',
          },
        ],
      });
    }
    return ifMatch.trim();
  }

  /**
   * Validates Idempotency-Key header.
   */
  validateIdempotencyKey(key: string | string[] | undefined): string {
    const raw = Array.isArray(key) ? key[0] : key;
    if (!raw || typeof raw !== 'string' || !raw.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required.',
        details: [
          {
            field: 'Idempotency-Key',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
            message: 'Idempotency-Key header is required.',
          },
        ],
      });
    }

    const trimmed = raw.trim();
    if (!UUID_REGEX.test(trimmed)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header must be a valid UUID.',
        details: [
          {
            field: 'Idempotency-Key',
            code: 'INVALID_IDEMPOTENCY_KEY',
            message: 'Must be a valid UUID.',
          },
        ],
      });
    }

    return trimmed;
  }

  /**
   * Validates OrderTransitionInput payload against strict schema.
   */
  validateOrderTransitionInput(
    body: unknown,
    idempotencyKey: string,
  ): OrderTransitionInput {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a non-empty object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_PAYLOAD',
            message: 'Must be an object.',
          },
        ],
      });
    }

    const record = body as Record<string, unknown>;

    // Reject unknown payload fields
    for (const key of Object.keys(record)) {
      if (!ALLOWED_TRANSITION_PAYLOAD_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown field '${key}' is not permitted.`,
            },
          ],
        });
      }
    }

    // 1. operationKey
    const operationKey = record.operationKey;
    if (
      typeof operationKey !== 'string' ||
      !UUID_REGEX.test(operationKey.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'operationKey must be a valid UUID.',
        details: [
          {
            field: 'operationKey',
            code: 'INVALID_OPERATION_KEY',
            message: 'Must be a valid UUID.',
          },
        ],
      });
    }

    if (operationKey.trim() !== idempotencyKey) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'operationKey in body must match Idempotency-Key request header.',
        details: [
          {
            field: 'operationKey',
            code: 'OPERATION_KEY_MISMATCH',
            message: 'Body operationKey does not match header Idempotency-Key.',
          },
        ],
      });
    }

    // 2. nextStatus
    const nextStatus = record.nextStatus;
    if (
      typeof nextStatus !== 'string' ||
      !ALLOWED_TRANSITION_STATUSES.has(nextStatus.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `nextStatus must be one of: ${Array.from(ALLOWED_TRANSITION_STATUSES).join(', ')}.`,
        details: [
          {
            field: 'nextStatus',
            code: 'INVALID_NEXT_STATUS',
            message: `Must be one of: ${Array.from(ALLOWED_TRANSITION_STATUSES).join(', ')}.`,
          },
        ],
      });
    }

    // 3. reason
    const reason = record.reason;
    if (
      typeof reason !== 'string' ||
      reason.trim().length === 0 ||
      reason.trim().length > 255
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'reason must be a non-empty string between 1 and 255 characters.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_REASON',
            message: 'Must be between 1 and 255 characters.',
          },
        ],
      });
    }

    return {
      nextStatus: nextStatus.trim() as
        'confirmed' | 'processing' | 'packed' | 'cancelled',
      reason: reason.trim(),
      operationKey: operationKey.trim(),
    };
  }

  /**
   * Validates OrderHistoryQuery query params.
   */
  validateHistoryQuery(rawQuery: unknown): OrderHistoryQuery {
    if (!rawQuery || typeof rawQuery !== 'object') {
      return { limit: 20 };
    }

    const query = rawQuery as Record<string, unknown>;

    for (const key of Object.keys(query)) {
      if (!ALLOWED_HISTORY_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter '${key}'.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown query parameter '${key}'.`,
            },
          ],
        });
      }
    }

    let limit = 20;
    if (
      query.limit !== undefined &&
      query.limit !== null &&
      query.limit !== ''
    ) {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 50.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'Must be an integer between 1 and 50.',
            },
          ],
        });
      }
      limit = parsed;
    }

    let cursor: string | undefined;
    if (typeof query.cursor === 'string' && query.cursor.trim()) {
      cursor = query.cursor.trim();
    }

    return { cursor, limit };
  }
}
