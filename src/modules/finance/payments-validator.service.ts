import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { CodCollectionInput, PaymentListQuery } from './payments.types.js';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY_DIGITS_REGEX = /^[0-9]+$/;
const MAX_BIGINT = 9223372036854775807n;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000; // 5 minutes

@Injectable()
export class PaymentsValidatorService {
  /**
   * Validates UUID format (v4).
   */
  validateOrderId(orderId: string): string {
    if (!orderId || !UUID_V4_REGEX.test(orderId.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid order ID format. Must be a valid UUID v4.',
        details: [
          {
            field: 'orderId',
            code: 'INVALID_UUID',
            message: 'Invalid order ID UUID',
          },
        ],
      });
    }
    return orderId.trim();
  }

  /**
   * Validates If-Match header is present and non-empty.
   */
  validateIfMatch(rawIfMatch?: string): string {
    if (
      !rawIfMatch ||
      typeof rawIfMatch !== 'string' ||
      rawIfMatch.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: "If-Match header is required with parent order's ETag.",
        details: [
          {
            field: 'if-match',
            code: 'MISSING_PRECONDITION',
            message: 'If-Match header is required.',
          },
        ],
      });
    }
    return rawIfMatch.trim();
  }

  /**
   * Validates Idempotency-Key header is present and a valid UUID v4.
   */
  validateIdempotencyKey(rawKey?: string): string {
    if (
      !rawKey ||
      typeof rawKey !== 'string' ||
      !UUID_V4_REGEX.test(rawKey.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Idempotency-Key header is required and must be a valid UUID v4.',
        details: [
          {
            field: 'idempotency-key',
            code: 'INVALID_IDEMPOTENCY_KEY',
            message: 'Idempotency-Key must be a valid UUID v4.',
          },
        ],
      });
    }
    return rawKey.trim();
  }

  /**
   * Validates and sanitizes COD collection input.
   * Rejects unknown fields with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateCodCollectionInput(raw: unknown): CodCollectionInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'amountMinor',
      'collectedAt',
      'reference',
      'reason',
    ]);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' is not permitted.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property ${key}`,
            },
          ],
        });
      }
    }

    // 1. amountMinor
    if (
      typeof payload.amountMinor !== 'string' ||
      !MONEY_DIGITS_REGEX.test(payload.amountMinor)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'amountMinor must be a base-10 integer string.',
        details: [
          {
            field: 'amountMinor',
            code: 'INVALID_AMOUNT_MINOR',
            message: 'Invalid money format',
          },
        ],
      });
    }

    let amountBigInt: bigint;
    try {
      amountBigInt = BigInt(payload.amountMinor);
    } catch {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'amountMinor overflow or invalid syntax.',
      });
    }

    if (amountBigInt <= 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'amountMinor must be greater than zero.',
        details: [
          {
            field: 'amountMinor',
            code: 'INVALID_AMOUNT_MINOR',
            message: 'Amount must be positive',
          },
        ],
      });
    }

    if (amountBigInt > MAX_BIGINT) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'amountMinor exceeds maximum integer representation.',
        details: [
          {
            field: 'amountMinor',
            code: 'INVALID_AMOUNT_MINOR',
            message: 'Amount exceeds limits',
          },
        ],
      });
    }

    // 2. collectedAt
    if (
      typeof payload.collectedAt !== 'string' ||
      !payload.collectedAt.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'collectedAt is required and must be an ISO 8601 UTC date string.',
        details: [
          {
            field: 'collectedAt',
            code: 'INVALID_COLLECTED_AT',
            message: 'collectedAt required',
          },
        ],
      });
    }

    const collectedDate = new Date(payload.collectedAt);
    if (isNaN(collectedDate.getTime())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'collectedAt must be a valid ISO 8601 date string.',
        details: [
          {
            field: 'collectedAt',
            code: 'INVALID_COLLECTED_AT',
            message: 'Invalid timestamp',
          },
        ],
      });
    }

    const now = Date.now();
    if (collectedDate.getTime() > now + MAX_FUTURE_SKEW_MS) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'collectedAt cannot be more than 5 minutes in the future.',
        details: [
          {
            field: 'collectedAt',
            code: 'FUTURE_TIMESTAMP_EXCEEDED',
            message: 'Future timestamp exceeded max 5-minute skew',
          },
        ],
      });
    }

    if (collectedDate.getFullYear() < 2020) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'collectedAt is too far in the past.',
        details: [
          {
            field: 'collectedAt',
            code: 'INVALID_COLLECTED_AT',
            message: 'Timestamp too old',
          },
        ],
      });
    }

    // 3. reference
    if (typeof payload.reference !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reference is required and must be a string.',
        details: [
          {
            field: 'reference',
            code: 'INVALID_REFERENCE',
            message: 'reference required',
          },
        ],
      });
    }

    const trimmedRef = payload.reference.trim();
    if (trimmedRef.length < 1 || trimmedRef.length > 160) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reference must be between 1 and 160 characters.',
        details: [
          {
            field: 'reference',
            code: 'INVALID_REFERENCE',
            message: 'Reference must be 1..160 characters',
          },
        ],
      });
    }

    // 4. reason
    if (typeof payload.reason !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be a string.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_REASON',
            message: 'reason required',
          },
        ],
      });
    }

    const trimmedReason = payload.reason.trim();
    if (trimmedReason.length < 5 || trimmedReason.length > 500) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason must be between 5 and 500 characters.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_REASON',
            message: 'Reason must be 5..500 characters',
          },
        ],
      });
    }

    return {
      amountMinor: payload.amountMinor,
      collectedAt: payload.collectedAt,
      reference: trimmedRef,
      reason: trimmedReason,
    };
  }

  /**
   * Validates pagination parameters for payment listings.
   */
  validatePaymentListQuery(
    rawQuery: Record<string, unknown>,
  ): PaymentListQuery {
    const query: PaymentListQuery = {};

    if (rawQuery.limit !== undefined) {
      const parsed = parseInt(String(rawQuery.limit), 10);
      if (isNaN(parsed) || parsed < 1 || parsed > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Limit must be an integer between 1 and 100.',
        });
      }
      query.limit = parsed;
    }

    if (rawQuery.cursor !== undefined) {
      if (typeof rawQuery.cursor !== 'string' || !rawQuery.cursor.trim()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cursor must be a non-empty string.',
        });
      }
      query.cursor = rawQuery.cursor.trim();
    }

    return query;
  }
}
