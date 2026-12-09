import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  ReturnInput,
  ReturnItemInput,
  ReturnTransitionInput,
  ReturnReceiptInput,
  ReturnFinalizeInput,
  InspectionInput,
  ReturnListQuery,
  ReturnKind,
  ReturnStatus,
} from './returns.types.js';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_RETURN_KINDS: ReadonlySet<ReturnKind> = new Set([
  'return',
  'exchange',
  'failed_delivery',
]);

const ALLOWED_TRANSITION_STATUSES: ReadonlySet<string> = new Set([
  'approved',
  'in_transit',
  'closed',
  'rejected',
]);

const ALL_RETURN_STATUSES: ReadonlySet<ReturnStatus> = new Set([
  'requested',
  'approved',
  'in_transit',
  'received',
  'inspected',
  'closed',
  'rejected',
]);

@Injectable()
export class ReturnsValidatorService {
  /**
   * Validates order UUID format.
   */
  validateOrderId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_V4_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid orderId format; must be a valid UUID v4.',
        details: [
          {
            field: 'orderId',
            code: 'INVALID_FORMAT',
            message: 'orderId must be a valid UUID v4 string.',
          },
        ],
      });
    }
    return id.trim();
  }

  /**
   * Validates return UUID format.
   */
  validateReturnId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_V4_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid returnId format; must be a valid UUID v4.',
        details: [
          {
            field: 'returnId',
            code: 'INVALID_FORMAT',
            message: 'returnId must be a valid UUID v4 string.',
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
        message: 'If-Match header is required for mutating return operations.',
        details: [
          {
            field: 'if-match',
            code: 'PRECONDITION_REQUIRED',
            message:
              'Mutating requests require a valid If-Match header with the current ETag.',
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
        message: 'Idempotency-Key header is required for creating returns.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
            message: 'Idempotency-Key header is required for return creation.',
          },
        ],
      });
    }

    const trimmed = key.trim();
    if (!UUID_V4_REGEX.test(trimmed)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key must be a valid UUID v4 string.',
        details: [
          {
            field: 'idempotency-key',
            code: 'INVALID_FORMAT',
            message: 'Idempotency-Key must be a valid UUID v4 string.',
          },
        ],
      });
    }
    return trimmed;
  }

  /**
   * Validates ReturnInput strictly.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateReturnInput(body: unknown): ReturnInput {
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
    const allowedKeys = new Set(['kind', 'reason', 'items']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in return request payload.`,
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

    // 1. Validate kind
    if (
      typeof payload.kind !== 'string' ||
      !ALLOWED_RETURN_KINDS.has(payload.kind as ReturnKind)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid return kind. Must be one of: return, exchange, failed_delivery.`,
        details: [
          {
            field: 'kind',
            code: 'INVALID_RETURN_KIND',
            message: `kind must be 'return', 'exchange', or 'failed_delivery'`,
          },
        ],
      });
    }
    const kind = payload.kind as ReturnKind;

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

    // 3. Validate items
    if (
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      payload.items.length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'items array is required and must contain between 1 and 50 items.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS_LENGTH',
            message: 'items array must contain between 1 and 50 elements.',
          },
        ],
      });
    }

    const seenShipmentItemIds = new Set<string>();
    const validatedItems: ReturnItemInput[] = [];

    const itemAllowedKeys = new Set(['shipmentItemId', 'quantity']);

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
              message: `Expected object at index ${i}`,
            },
          ],
        });
      }

      const itemObj = itemRaw as Record<string, unknown>;
      for (const k of Object.keys(itemObj)) {
        if (!itemAllowedKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field '${k}' in return item at index ${i}.`,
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

      if (
        typeof itemObj.shipmentItemId !== 'string' ||
        !UUID_V4_REGEX.test(itemObj.shipmentItemId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${i} has invalid shipmentItemId format.`,
          details: [
            {
              field: `items[${i}].shipmentItemId`,
              code: 'INVALID_FORMAT',
              message: 'shipmentItemId must be a valid UUID v4 string.',
            },
          ],
        });
      }
      const shipmentItemId = itemObj.shipmentItemId.trim();

      if (seenShipmentItemIds.has(shipmentItemId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate shipmentItemId '${shipmentItemId}' in return items.`,
          details: [
            {
              field: `items[${i}].shipmentItemId`,
              code: 'DUPLICATE_SHIPMENT_ITEM',
              message:
                'Each shipment item can only appear once in a return request.',
            },
          ],
        });
      }
      seenShipmentItemIds.add(shipmentItemId);

      if (
        typeof itemObj.quantity !== 'number' ||
        !Number.isInteger(itemObj.quantity) ||
        itemObj.quantity < 1 ||
        itemObj.quantity > 100000
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${i} quantity must be an integer between 1 and 100,000.`,
          details: [
            {
              field: `items[${i}].quantity`,
              code: 'INVALID_QUANTITY',
              message: 'quantity must be an integer between 1 and 100,000.',
            },
          ],
        });
      }

      validatedItems.push({
        shipmentItemId,
        quantity: itemObj.quantity,
      });
    }

    return {
      kind,
      reason,
      items: validatedItems,
    };
  }

  /**
   * Validates ReturnTransitionInput strictly.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateReturnTransitionInput(body: unknown): ReturnTransitionInput {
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
    const allowedKeys = new Set(['nextStatus', 'reason']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in return transition payload.`,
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

    if (
      typeof payload.nextStatus !== 'string' ||
      !ALLOWED_TRANSITION_STATUSES.has(payload.nextStatus)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid nextStatus. Allowed transition statuses are: approved, in_transit, closed, rejected.`,
        details: [
          {
            field: 'nextStatus',
            code: 'INVALID_TRANSITION_STATUS',
            message:
              'nextStatus must be one of approved, in_transit, closed, rejected. Receipt and inspection states are owned by dedicated commands.',
          },
        ],
      });
    }
    const nextStatus =
      payload.nextStatus as ReturnTransitionInput['nextStatus'];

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

    return {
      nextStatus,
      reason,
    };
  }

  /**
   * Validates ReturnListQuery parameters.
   */
  validateReturnListQuery(raw: unknown): ReturnListQuery {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { limit: 25 };
    }

    const query = raw as Record<string, unknown>;
    const allowedKeys = new Set(['cursor', 'limit', 'status', 'orderId']);

    for (const key of Object.keys(query)) {
      if (!allowedKeys.has(key)) {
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

    let cursor: string | undefined;
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== 'string' || query.cursor.trim() === '') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor must be a non-empty string.',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_CURSOR',
              message: 'cursor must be a string.',
            },
          ],
        });
      }
      cursor = query.cursor.trim();
    }

    let limit = 25;
    if (query.limit !== undefined) {
      const parsedLimit = Number(query.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 100.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'limit must be between 1 and 100.',
            },
          ],
        });
      }
      limit = parsedLimit;
    }

    let status: ReturnStatus | undefined;
    if (query.status !== undefined) {
      if (
        typeof query.status !== 'string' ||
        !ALL_RETURN_STATUSES.has(query.status as ReturnStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid status filter. Allowed values: ${Array.from(ALL_RETURN_STATUSES).join(', ')}.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: `Invalid status parameter.`,
            },
          ],
        });
      }
      status = query.status as ReturnStatus;
    }

    let orderId: string | undefined;
    if (query.orderId !== undefined) {
      orderId = this.validateOrderId(query.orderId);
    }

    return {
      cursor,
      limit,
      status,
      orderId,
    };
  }

  /**
   * Validates ReturnReceiptInput strictly.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateReturnReceiptInput(body: unknown): ReturnReceiptInput {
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
    const allowedKeys = new Set(['items', 'occurredAt', 'reason']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in return receipt payload.`,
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

    // 1. Items array validation
    if (
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      payload.items.length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Items must be a non-empty array with at most 50 items.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS',
            message: 'items array must contain between 1 and 50 entries.',
          },
        ],
      });
    }

    const seenItemIds = new Set<string>();
    const validatedItems = payload.items.map((rawItem, idx) => {
      if (
        typeof rawItem !== 'object' ||
        rawItem === null ||
        Array.isArray(rawItem)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${idx} must be an object.`,
          details: [
            {
              field: `items[${idx}]`,
              code: 'INVALID_ITEM',
              message: 'Each item must be an object.',
            },
          ],
        });
      }

      const itemObj = rawItem as Record<string, unknown>;
      const itemAllowedKeys = new Set(['returnItemId', 'receivedQuantity']);

      for (const k of Object.keys(itemObj)) {
        if (!itemAllowedKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown property '${k}' in item at index ${idx}.`,
            details: [
              {
                field: `items[${idx}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown property: ${k}`,
              },
            ],
          });
        }
      }

      if (
        typeof itemObj.returnItemId !== 'string' ||
        !UUID_V4_REGEX.test(itemObj.returnItemId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid returnItemId at index ${idx}; must be a valid UUID v4.`,
          details: [
            {
              field: `items[${idx}].returnItemId`,
              code: 'INVALID_FORMAT',
              message: 'returnItemId must be a valid UUID v4 string.',
            },
          ],
        });
      }
      const returnItemId = itemObj.returnItemId.trim();

      if (seenItemIds.has(returnItemId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate returnItemId '${returnItemId}' in items list.`,
          details: [
            {
              field: `items[${idx}].returnItemId`,
              code: 'DUPLICATE_ITEMS',
              message: 'Duplicate returnItemId in receipt items.',
            },
          ],
        });
      }
      seenItemIds.add(returnItemId);

      const receivedQuantity = itemObj.receivedQuantity;
      if (
        typeof receivedQuantity !== 'number' ||
        !Number.isInteger(receivedQuantity) ||
        receivedQuantity < 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid receivedQuantity at index ${idx}; must be an integer >= 0.`,
          details: [
            {
              field: `items[${idx}].receivedQuantity`,
              code: 'INVALID_QUANTITY',
              message: 'receivedQuantity must be a non-negative integer.',
            },
          ],
        });
      }

      return {
        returnItemId,
        receivedQuantity,
      };
    });

    // 2. occurredAt validation (reject future skew > 5 min)
    if (
      typeof payload.occurredAt !== 'string' ||
      isNaN(Date.parse(payload.occurredAt))
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'occurredAt is required and must be a valid ISO 8601 date string.',
        details: [
          {
            field: 'occurredAt',
            code: 'INVALID_TIMESTAMP',
            message: 'occurredAt must be a valid ISO 8601 string.',
          },
        ],
      });
    }

    const occurredAtTime = new Date(payload.occurredAt).getTime();
    const maxAllowedFuture = Date.now() + 5 * 60 * 1000; // 5 minutes skew
    if (occurredAtTime > maxAllowedFuture) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'occurredAt cannot be more than 5 minutes in the future.',
        details: [
          {
            field: 'occurredAt',
            code: 'FUTURE_TIMESTAMP',
            message:
              'Timestamp exceeds allowable future clock skew (5 minutes).',
          },
        ],
      });
    }

    // 3. reason validation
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

    return {
      items: validatedItems,
      occurredAt: new Date(payload.occurredAt).toISOString(),
      reason: payload.reason.trim(),
    };
  }

  /**
   * Validates ReturnFinalizeInput strictly.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateReturnFinalizeInput(body: unknown): ReturnFinalizeInput {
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
    const allowedKeys = new Set(['items', 'reason']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in return finalize-receipt payload.`,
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

    // 1. Items array validation
    if (
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      payload.items.length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Items must be a non-empty array with at most 50 items.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS',
            message: 'items array must contain between 1 and 50 entries.',
          },
        ],
      });
    }

    const seenItemIds = new Set<string>();
    const validatedItems = payload.items.map((rawItem, idx) => {
      if (
        typeof rawItem !== 'object' ||
        rawItem === null ||
        Array.isArray(rawItem)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${idx} must be an object.`,
          details: [
            {
              field: `items[${idx}]`,
              code: 'INVALID_ITEM',
              message: 'Each item must be an object.',
            },
          ],
        });
      }

      const itemObj = rawItem as Record<string, unknown>;
      const itemAllowedKeys = new Set(['returnItemId', 'waivedQuantity']);

      for (const k of Object.keys(itemObj)) {
        if (!itemAllowedKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown property '${k}' in item at index ${idx}.`,
            details: [
              {
                field: `items[${idx}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown property: ${k}`,
              },
            ],
          });
        }
      }

      if (
        typeof itemObj.returnItemId !== 'string' ||
        !UUID_V4_REGEX.test(itemObj.returnItemId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid returnItemId at index ${idx}; must be a valid UUID v4.`,
          details: [
            {
              field: `items[${idx}].returnItemId`,
              code: 'INVALID_FORMAT',
              message: 'returnItemId must be a valid UUID v4 string.',
            },
          ],
        });
      }
      const returnItemId = itemObj.returnItemId.trim();

      if (seenItemIds.has(returnItemId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate returnItemId '${returnItemId}' in items list.`,
          details: [
            {
              field: `items[${idx}].returnItemId`,
              code: 'DUPLICATE_ITEMS',
              message: 'Duplicate returnItemId in finalize-receipt items.',
            },
          ],
        });
      }
      seenItemIds.add(returnItemId);

      const waivedQuantity = itemObj.waivedQuantity;
      if (
        typeof waivedQuantity !== 'number' ||
        !Number.isInteger(waivedQuantity) ||
        waivedQuantity < 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid waivedQuantity at index ${idx}; must be an integer >= 0.`,
          details: [
            {
              field: `items[${idx}].waivedQuantity`,
              code: 'INVALID_QUANTITY',
              message: 'waivedQuantity must be a non-negative integer.',
            },
          ],
        });
      }

      return {
        returnItemId,
        waivedQuantity,
      };
    });

    // 2. reason validation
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

    return {
      items: validatedItems,
      reason: payload.reason.trim(),
    };
  }

  /**
   * Validates InspectionInput strictly.
   * Rejects unknown properties with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  validateInspectionInput(body: unknown): InspectionInput {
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
    const allowedKeys = new Set(['items', 'reason']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in return inspection payload.`,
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

    // 1. Items array validation
    if (
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      payload.items.length > 50
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Items must be a non-empty array with at most 50 items.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS',
            message: 'items array must contain between 1 and 50 entries.',
          },
        ],
      });
    }

    const seenItemIds = new Set<string>();
    const validatedItems = payload.items.map((rawItem, idx) => {
      if (
        typeof rawItem !== 'object' ||
        rawItem === null ||
        Array.isArray(rawItem)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${idx} must be an object.`,
          details: [
            {
              field: `items[${idx}]`,
              code: 'INVALID_ITEM',
              message: 'Each item must be an object.',
            },
          ],
        });
      }

      const itemObj = rawItem as Record<string, unknown>;
      const itemAllowedKeys = new Set([
        'returnItemId',
        'sellableQuantity',
        'damagedQuantity',
      ]);

      for (const k of Object.keys(itemObj)) {
        if (!itemAllowedKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown property '${k}' in item at index ${idx}.`,
            details: [
              {
                field: `items[${idx}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown property: ${k}`,
              },
            ],
          });
        }
      }

      if (
        typeof itemObj.returnItemId !== 'string' ||
        !UUID_V4_REGEX.test(itemObj.returnItemId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid returnItemId at index ${idx}; must be a valid UUID v4.`,
          details: [
            {
              field: `items[${idx}].returnItemId`,
              code: 'INVALID_FORMAT',
              message: 'returnItemId must be a valid UUID v4 string.',
            },
          ],
        });
      }
      const returnItemId = itemObj.returnItemId.trim();

      if (seenItemIds.has(returnItemId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate returnItemId '${returnItemId}' in items list.`,
          details: [
            {
              field: `items[${idx}].returnItemId`,
              code: 'DUPLICATE_ITEMS',
              message: 'Duplicate returnItemId in inspection items.',
            },
          ],
        });
      }
      seenItemIds.add(returnItemId);

      const sellableQuantity = itemObj.sellableQuantity;
      if (
        typeof sellableQuantity !== 'number' ||
        !Number.isInteger(sellableQuantity) ||
        sellableQuantity < 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid sellableQuantity at index ${idx}; must be an integer >= 0.`,
          details: [
            {
              field: `items[${idx}].sellableQuantity`,
              code: 'INVALID_QUANTITY',
              message: 'sellableQuantity must be a non-negative integer.',
            },
          ],
        });
      }

      const damagedQuantity = itemObj.damagedQuantity;
      if (
        typeof damagedQuantity !== 'number' ||
        !Number.isInteger(damagedQuantity) ||
        damagedQuantity < 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid damagedQuantity at index ${idx}; must be an integer >= 0.`,
          details: [
            {
              field: `items[${idx}].damagedQuantity`,
              code: 'INVALID_QUANTITY',
              message: 'damagedQuantity must be a non-negative integer.',
            },
          ],
        });
      }

      return {
        returnItemId,
        sellableQuantity,
        damagedQuantity,
      };
    });

    // 2. reason validation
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

    return {
      items: validatedItems,
      reason: payload.reason.trim(),
    };
  }
}
