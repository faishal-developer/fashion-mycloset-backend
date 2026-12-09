import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  OrderCreditInput,
  OrderCreditItemInput,
  OrderCreditListQuery,
  OrderCreditReversalInput,
} from './finance.types.js';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NON_NEGATIVE_INT_STRING_REGEX = /^(0|[1-9]\d{0,18})$/;
const MAX_MONEY_BIGINT = 9223372036854775807n; // 2^63 - 1

@Injectable()
export class FinanceValidatorService {
  /**
   * Validates orderId route parameter as a valid UUID v4.
   */
  validateOrderId(rawOrderId: string): string {
    if (
      typeof rawOrderId !== 'string' ||
      !UUID_V4_REGEX.test(rawOrderId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid orderId parameter; must be a valid UUID v4.',
        details: [
          {
            field: 'orderId',
            code: 'INVALID_FORMAT',
            message: 'orderId must be a valid UUID v4 string.',
          },
        ],
      });
    }
    return rawOrderId.trim();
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
        message: 'If-Match header is required for order credit mutations.',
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
            message: 'Idempotency-Key must be a valid UUID v4 string.',
          },
        ],
      });
    }
    return rawKey.trim();
  }

  /**
   * Validates OrderCreditInput payload with strict unknown field rejection.
   */
  validateCreditInput(rawBody: unknown): OrderCreditInput {
    if (
      typeof rawBody !== 'object' ||
      rawBody === null ||
      Array.isArray(rawBody)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a non-null object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Expected a JSON object in request body.',
          },
        ],
      });
    }

    const payload = rawBody as Record<string, unknown>;

    // 1. Unknown fields check
    const allowedKeys = new Set([
      'reason',
      'returnId',
      'deliveryMinor',
      'items',
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property '${key}' in request body.`,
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

    // 2. Validate reason
    if (
      typeof payload.reason !== 'string' ||
      payload.reason.trim().length === 0 ||
      payload.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required and must be between 1 and 500 characters.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_REASON',
            message:
              'reason must be a non-empty string with maximum 500 characters.',
          },
        ],
      });
    }
    const reason = payload.reason.trim();

    // 3. Validate optional returnId
    let returnId: string | null = null;
    if (payload.returnId !== undefined && payload.returnId !== null) {
      if (
        typeof payload.returnId !== 'string' ||
        !UUID_V4_REGEX.test(payload.returnId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'returnId must be a valid UUID v4 string if provided.',
          details: [
            {
              field: 'returnId',
              code: 'INVALID_FORMAT',
              message: 'returnId must be a valid UUID v4 string.',
            },
          ],
        });
      }
      returnId = payload.returnId.trim();
    }

    // 4. Validate optional deliveryMinor (default "0")
    let deliveryMinor = '0';
    if (payload.deliveryMinor !== undefined && payload.deliveryMinor !== null) {
      if (
        typeof payload.deliveryMinor !== 'string' ||
        !NON_NEGATIVE_INT_STRING_REGEX.test(payload.deliveryMinor.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'deliveryMinor must be a non-negative integer string.',
          details: [
            {
              field: 'deliveryMinor',
              code: 'INVALID_FORMAT',
              message: 'deliveryMinor must be a non-negative integer string.',
            },
          ],
        });
      }
      const delivBig = BigInt(payload.deliveryMinor.trim());
      if (delivBig > MAX_MONEY_BIGINT) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'deliveryMinor exceeds maximum allowable monetary limit.',
          details: [
            {
              field: 'deliveryMinor',
              code: 'OVERFLOW',
              message: 'deliveryMinor exceeds 64-bit integer limit.',
            },
          ],
        });
      }
      deliveryMinor = payload.deliveryMinor.trim();
    }

    // 5. Validate items array
    if (
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      payload.items.length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'items array is required and must contain between 1 and 50 elements.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS_LENGTH',
            message: 'items must contain between 1 and 50 elements.',
          },
        ],
      });
    }

    const itemAllowedKeys = new Set([
      'orderItemId',
      'returnItemId',
      'quantity',
      'merchandiseMinor',
      'taxMinor',
    ]);

    const seenLinePairs = new Set<string>();
    const validatedItems: OrderCreditItemInput[] = [];

    let totalMerchandise = 0n;
    let totalTax = 0n;

    for (let i = 0; i < payload.items.length; i++) {
      const itemRaw = payload.items[i];
      if (
        typeof itemRaw !== 'object' ||
        itemRaw === null ||
        Array.isArray(itemRaw)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${i} must be a non-null object.`,
          details: [
            {
              field: `items[${i}]`,
              code: 'INVALID_ITEM',
              message: `Expected object at index ${i}.`,
            },
          ],
        });
      }

      const itemObj = itemRaw as Record<string, unknown>;

      for (const k of Object.keys(itemObj)) {
        if (!itemAllowedKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown property '${k}' in credit item at index ${i}.`,
            details: [
              {
                field: `items[${i}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown property: ${k}`,
              },
            ],
          });
        }
      }

      // orderItemId
      if (
        typeof itemObj.orderItemId !== 'string' ||
        !UUID_V4_REGEX.test(itemObj.orderItemId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid orderItemId at index ${i}; must be a valid UUID v4 string.`,
          details: [
            {
              field: `items[${i}].orderItemId`,
              code: 'INVALID_FORMAT',
              message: 'orderItemId must be a valid UUID v4 string.',
            },
          ],
        });
      }
      const orderItemId = itemObj.orderItemId.trim();

      // returnItemId (optional)
      let itemReturnId: string | null = null;
      if (itemObj.returnItemId !== undefined && itemObj.returnItemId !== null) {
        if (
          typeof itemObj.returnItemId !== 'string' ||
          !UUID_V4_REGEX.test(itemObj.returnItemId.trim())
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Invalid returnItemId at index ${i}; must be a valid UUID v4 string.`,
            details: [
              {
                field: `items[${i}].returnItemId`,
                code: 'INVALID_FORMAT',
                message:
                  'returnItemId must be a valid UUID v4 string if provided.',
              },
            ],
          });
        }
        itemReturnId = itemObj.returnItemId.trim();
      }

      // quantity (integer >= 0)
      const qty = itemObj.quantity;
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid quantity at index ${i}; must be a non-negative integer.`,
          details: [
            {
              field: `items[${i}].quantity`,
              code: 'INVALID_QUANTITY',
              message:
                'quantity must be an integer >= 0 (0 for price adjustment).',
            },
          ],
        });
      }

      // If quantity > 0, returnItemId is required
      if (qty > 0 && !itemReturnId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Nonzero quantity at index ${i} requires an inspected returnItemId.`,
          details: [
            {
              field: `items[${i}].returnItemId`,
              code: 'MISSING_RETURN_ITEM',
              message: 'returnItemId is required when quantity > 0.',
            },
          ],
        });
      }

      // merchandiseMinor
      if (
        typeof itemObj.merchandiseMinor !== 'string' ||
        !NON_NEGATIVE_INT_STRING_REGEX.test(itemObj.merchandiseMinor.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid merchandiseMinor at index ${i}; must be a non-negative integer string.`,
          details: [
            {
              field: `items[${i}].merchandiseMinor`,
              code: 'INVALID_FORMAT',
              message:
                'merchandiseMinor must be a non-negative integer string.',
            },
          ],
        });
      }
      const merchBig = BigInt(itemObj.merchandiseMinor.trim());
      if (merchBig > MAX_MONEY_BIGINT) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `merchandiseMinor at index ${i} exceeds maximum allowable monetary limit.`,
          details: [
            {
              field: `items[${i}].merchandiseMinor`,
              code: 'OVERFLOW',
              message: 'merchandiseMinor exceeds 64-bit integer limit.',
            },
          ],
        });
      }
      const merchandiseMinor = itemObj.merchandiseMinor.trim();

      // taxMinor
      if (
        typeof itemObj.taxMinor !== 'string' ||
        !NON_NEGATIVE_INT_STRING_REGEX.test(itemObj.taxMinor.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid taxMinor at index ${i}; must be a non-negative integer string.`,
          details: [
            {
              field: `items[${i}].taxMinor`,
              code: 'INVALID_FORMAT',
              message: 'taxMinor must be a non-negative integer string.',
            },
          ],
        });
      }
      const taxBig = BigInt(itemObj.taxMinor.trim());
      if (taxBig > MAX_MONEY_BIGINT) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `taxMinor at index ${i} exceeds maximum allowable monetary limit.`,
          details: [
            {
              field: `items[${i}].taxMinor`,
              code: 'OVERFLOW',
              message: 'taxMinor exceeds 64-bit integer limit.',
            },
          ],
        });
      }
      const taxMinor = itemObj.taxMinor.trim();

      // Duplicate line check: unique (orderItemId, returnItemId) pair
      const lineKey = `${orderItemId}:${itemReturnId ?? 'null'}`;
      if (seenLinePairs.has(lineKey)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate order item and return item pair at index ${i}.`,
          details: [
            {
              field: `items[${i}]`,
              code: 'DUPLICATE_ITEMS',
              message: `Duplicate line pair in credit items: ${lineKey}`,
            },
          ],
        });
      }
      seenLinePairs.add(lineKey);

      totalMerchandise += merchBig;
      totalTax += taxBig;

      validatedItems.push({
        orderItemId,
        returnItemId: itemReturnId,
        quantity: qty,
        merchandiseMinor,
        taxMinor,
      });
    }

    const totalDelivery = BigInt(deliveryMinor);
    const totalMinor = totalMerchandise + totalTax + totalDelivery;

    if (totalMinor <= 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Total credit amount must be strictly greater than zero.',
        details: [
          {
            field: 'totalMinor',
            code: 'ZERO_TOTAL_CREDIT',
            message:
              'Total credit amount (merchandise + tax + delivery) must be positive.',
          },
        ],
      });
    }

    if (totalMinor > MAX_MONEY_BIGINT) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Total credit amount exceeds maximum allowable monetary limit.',
        details: [
          {
            field: 'totalMinor',
            code: 'OVERFLOW',
            message: 'totalMinor exceeds 64-bit integer limit.',
          },
        ],
      });
    }

    return {
      reason,
      returnId,
      deliveryMinor,
      items: validatedItems,
    };
  }

  /**
   * Validates query parameters for GET /admin/orders/:orderId/credits.
   */
  validateCreditListQuery(rawQuery: unknown): OrderCreditListQuery {
    if (typeof rawQuery !== 'object' || rawQuery === null) {
      return { limit: 20 };
    }

    const query = rawQuery as Record<string, unknown>;
    const allowedKeys = new Set(['cursor', 'limit']);

    for (const k of Object.keys(query)) {
      if (!allowedKeys.has(k)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: ${k}`,
          details: [
            {
              field: k,
              code: 'UNKNOWN_FIELD',
              message: `Unknown query parameter: ${k}`,
            },
          ],
        });
      }
    }

    let cursor: string | undefined;
    if (query.cursor !== undefined) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor query parameter must be a non-empty string.',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_FORMAT',
              message: 'Invalid pagination cursor format.',
            },
          ],
        });
      }
      cursor = query.cursor.trim();
    }

    let limit = 20;
    if (query.limit !== undefined) {
      const parsed =
        typeof query.limit === 'string'
          ? parseInt(query.limit, 10)
          : query.limit;
      if (
        typeof parsed !== 'number' ||
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'limit query parameter must be an integer between 1 and 100.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'limit must be between 1 and 100.',
            },
          ],
        });
      }
      limit = parsed;
    }

    return {
      cursor,
      limit,
    };
  }

  /**
   * Validates creditId route parameter as a valid UUID v4.
   */
  validateCreditId(rawCreditId: string): string {
    if (
      typeof rawCreditId !== 'string' ||
      !UUID_V4_REGEX.test(rawCreditId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid creditId parameter; must be a valid UUID v4.',
        details: [
          {
            field: 'creditId',
            code: 'INVALID_FORMAT',
            message: 'creditId must be a valid UUID v4 string.',
          },
        ],
      });
    }
    return rawCreditId.trim();
  }

  /**
   * Validates credit reversal payload.
   * Expects { reason: string (5..500 chars) }.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateCreditReversalInput(raw: unknown): OrderCreditReversalInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a non-null JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object.',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property '${key}' is not allowed in credit reversal payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown field '${key}'.`,
            },
          ],
        });
      }
    }

    if (
      typeof payload.reason !== 'string' ||
      payload.reason.trim().length < 5 ||
      payload.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be between 5 and 500 characters.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_REASON',
            message: 'reason must be between 5 and 500 characters.',
          },
        ],
      });
    }

    return {
      reason: payload.reason.trim(),
    };
  }
}
