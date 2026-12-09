import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  ShipmentCostAdjustmentInput,
  ShipmentCostAdjustmentListQuery,
} from './shipment-cost-adjustment.types.js';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SIGNED_MONEY_REGEX = /^[-+]?(0|[1-9][0-9]*)$/;

const MIN_BIGINT_64 = -9223372036854775808n; // -2^63
const MAX_BIGINT_64 = 9223372036854775807n; // 2^63 - 1

@Injectable()
export class ShipmentCostAdjustmentValidatorService {
  /**
   * Validates shipment UUID format.
   */
  validateShipmentId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_V4_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid shipmentId format; must be a valid UUID v4.',
        details: [
          {
            field: 'shipmentId',
            code: 'INVALID_FORMAT',
            message: 'shipmentId must be a valid UUID v4 string.',
          },
        ],
      });
    }
    return id.trim();
  }

  /**
   * Validates If-Match concurrency precondition header.
   */
  validateIfMatch(ifMatch: unknown): string {
    if (
      ifMatch === undefined ||
      ifMatch === null ||
      typeof ifMatch !== 'string' ||
      ifMatch.trim() === ''
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header is required for mutating shipment cost adjustments.',
        details: [
          {
            field: 'if-match',
            code: 'PRECONDITION_REQUIRED',
            message:
              'Mutating requests require a valid If-Match header with the current shipment ETag.',
          },
        ],
      });
    }
    return ifMatch.trim();
  }

  /**
   * Validates Idempotency-Key header.
   */
  validateIdempotencyKey(key: unknown): string {
    if (
      key === undefined ||
      key === null ||
      typeof key !== 'string' ||
      key.trim() === ''
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
            message:
              'Idempotency-Key header is required for cost adjustment creation.',
          },
        ],
      });
    }
    return key.trim();
  }

  /**
   * Validates ShipmentCostAdjustmentInput payload strictly.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateCostAdjustmentInput(body: unknown): ShipmentCostAdjustmentInput {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a non-null object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Expected a JSON object payload.',
          },
        ],
      });
    }

    const payload = body as Record<string, unknown>;
    const allowedKeys = new Set(['deltaMinor', 'reason']);

    // 1. Strict unknown field rejection
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in cost adjustment payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    // 2. Validate deltaMinor (SignedMoney)
    if (payload.deltaMinor === undefined || payload.deltaMinor === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deltaMinor is required.',
        details: [
          {
            field: 'deltaMinor',
            code: 'REQUIRED',
            message: 'deltaMinor is a required field.',
          },
        ],
      });
    }

    if (
      typeof payload.deltaMinor !== 'string' ||
      payload.deltaMinor.trim() === ''
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deltaMinor must be a base-10 signed integer string.',
        details: [
          {
            field: 'deltaMinor',
            code: 'INVALID_FORMAT',
            message:
              'deltaMinor must be a string representation of an integer.',
          },
        ],
      });
    }

    const trimmedDelta = payload.deltaMinor.trim();
    if (!SIGNED_MONEY_REGEX.test(trimmedDelta)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'deltaMinor must be a valid signed integer string without decimals.',
        details: [
          {
            field: 'deltaMinor',
            code: 'INVALID_FORMAT',
            message:
              'SignedMoney must match base-10 integer string without decimal point or exponent.',
          },
        ],
      });
    }

    let deltaVal: bigint;
    try {
      deltaVal = BigInt(trimmedDelta);
    } catch {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deltaMinor cannot be parsed as a 64-bit signed integer.',
        details: [
          {
            field: 'deltaMinor',
            code: 'INVALID_FORMAT',
            message: 'Integer parsing failed.',
          },
        ],
      });
    }

    if (deltaVal < MIN_BIGINT_64 || deltaVal > MAX_BIGINT_64) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'deltaMinor is out of bounds for a signed 64-bit integer (-9223372036854775808..9223372036854775807).',
        details: [
          {
            field: 'deltaMinor',
            code: 'OVERFLOW',
            message: 'SignedMoney exceeds signed 64-bit range.',
          },
        ],
      });
    }

    if (deltaVal === 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deltaMinor must be non-zero.',
        details: [
          {
            field: 'deltaMinor',
            code: 'NON_ZERO_REQUIRED',
            message: 'Cost adjustments require a non-zero signed delta.',
          },
        ],
      });
    }

    // Canonicalize representation (remove leading '+')
    const canonicalDelta = deltaVal.toString(10);

    // 3. Validate reason
    if (payload.reason === undefined || payload.reason === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required.',
        details: [
          {
            field: 'reason',
            code: 'REQUIRED',
            message: 'reason is a required field.',
          },
        ],
      });
    }

    if (typeof payload.reason !== 'string' || payload.reason.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason must be a non-empty string.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_FORMAT',
            message: 'reason must be a non-empty string.',
          },
        ],
      });
    }

    const trimmedReason = payload.reason.trim();
    if (trimmedReason.length > 500) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason must be between 1 and 500 characters.',
        details: [
          {
            field: 'reason',
            code: 'MAX_LENGTH_EXCEEDED',
            message: 'reason cannot exceed 500 characters.',
          },
        ],
      });
    }

    return {
      deltaMinor: canonicalDelta,
      reason: trimmedReason,
    };
  }

  /**
   * Validates query parameters for GET /admin/shipments/:shipmentId/cost-adjustments.
   */
  validateAdjustmentListQuery(
    rawQuery: Record<string, unknown>,
  ): ShipmentCostAdjustmentListQuery {
    const allowed = new Set(['limit', 'cursor', 'sortOrder']);
    for (const key of Object.keys(rawQuery)) {
      if (!allowed.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter '${key}'.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown query parameter: ${key}`,
            },
          ],
        });
      }
    }

    let limit = 20;
    if (rawQuery.limit !== undefined) {
      const parsed = Number(rawQuery.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 50.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_FORMAT',
              message: 'Limit must be 1..50.',
            },
          ],
        });
      }
      limit = parsed;
    }

    let cursor: string | undefined;
    if (rawQuery.cursor !== undefined) {
      if (
        typeof rawQuery.cursor !== 'string' ||
        rawQuery.cursor.trim() === ''
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor must be a non-empty string.',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_FORMAT',
              message: 'Invalid cursor.',
            },
          ],
        });
      }
      cursor = rawQuery.cursor.trim();
    }

    let sortOrder: 'asc' | 'desc' = 'asc';
    if (rawQuery.sortOrder !== undefined) {
      if (rawQuery.sortOrder !== 'asc' && rawQuery.sortOrder !== 'desc') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: "sortOrder must be either 'asc' or 'desc'.",
          details: [
            {
              field: 'sortOrder',
              code: 'INVALID_FORMAT',
              message: "sortOrder must be 'asc' or 'desc'.",
            },
          ],
        });
      }
      sortOrder = rawQuery.sortOrder;
    }

    return { limit, cursor, sortOrder };
  }
}
