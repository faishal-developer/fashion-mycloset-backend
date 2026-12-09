import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  ShipmentInput,
  ShipmentItemInput,
  ShipmentPatch,
  ShipmentListQuery,
  ShipmentStatus,
} from './shipment.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY_REGEX = /^\d+$/;

const VALID_SHIPMENT_STATUSES: readonly ShipmentStatus[] = [
  'pending',
  'booked',
  'shipped',
  'out_for_delivery',
  'delivered',
  'failed_delivery',
  'returned',
  'cancelled',
];

@Injectable()
export class ShipmentValidatorService {
  /**
   * Validates RFC 4122 UUID for orderId.
   */
  validateOrderId(orderId: string): string {
    if (!orderId || typeof orderId !== 'string' || !UUID_REGEX.test(orderId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Order not found with id: ${orderId}`,
        details: [
          {
            field: 'orderId',
            code: 'INVALID_ORDER_ID',
            message: 'Order id must be a valid UUID.',
          },
        ],
      });
    }
    return orderId;
  }

  /**
   * Validates RFC 4122 UUID for shipmentId.
   */
  validateShipmentId(shipmentId: string): string {
    if (
      !shipmentId ||
      typeof shipmentId !== 'string' ||
      !UUID_REGEX.test(shipmentId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
        details: [
          {
            field: 'shipmentId',
            code: 'INVALID_SHIPMENT_ID',
            message: 'Shipment id must be a valid UUID.',
          },
        ],
      });
    }
    return shipmentId;
  }

  /**
   * Validates presence of If-Match header for optimistic concurrency control.
   */
  validateIfMatch(ifMatch: string | undefined): string {
    if (!ifMatch || typeof ifMatch !== 'string' || !ifMatch.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for this operation.',
        details: [
          {
            field: 'if-match',
            code: 'PRECONDITION_REQUIRED',
            message: 'An If-Match header with an entity ETag is mandatory.',
          },
        ],
      });
    }
    return ifMatch.trim();
  }

  /**
   * Validates ShipmentInput for POST /admin/orders/:orderId/shipments.
   */
  validateShipmentInput(
    body: unknown,
    idempotencyHeader?: string,
  ): ShipmentInput {
    if (!idempotencyHeader || !idempotencyHeader.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required for shipment booking.',
        details: [
          {
            field: 'idempotency-key',
            code: 'MISSING_IDEMPOTENCY_KEY',
            message: 'Idempotency-Key header must be provided.',
          },
        ],
      });
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a non-empty object.',
      });
    }

    const payload = body as Record<string, unknown>;
    const allowedKeys = new Set([
      'courier',
      'items',
      'merchantAccount',
      'trackingNumber',
      'deliveryCostMinor',
      'codExpectedMinor',
    ]);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in shipment booking payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Field '${key}' is not recognized.`,
            },
          ],
        });
      }
    }

    // 1. Validate courier
    if (
      typeof payload.courier !== 'string' ||
      !payload.courier.trim() ||
      payload.courier.trim().length > 100
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'courier is required and must be a string between 1 and 100 characters.',
        details: [
          {
            field: 'courier',
            code: 'INVALID_COURIER',
            message: 'courier must be between 1 and 100 characters.',
          },
        ],
      });
    }

    // 2. Validate items
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'items is required and must contain at least 1 item.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS',
            message: 'items array cannot be empty.',
          },
        ],
      });
    }

    if (payload.items.length > 50) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Cannot allocate more than 50 line items in a single shipment.',
        details: [
          {
            field: 'items',
            code: 'EXCEEDED_CEILING',
            message: 'Maximum 50 items allowed per shipment booking.',
          },
        ],
      });
    }

    const validatedItems: ShipmentItemInput[] = [];
    const seenOrderItems = new Set<string>();

    for (let i = 0; i < payload.items.length; i++) {
      const rawItem = payload.items[i];
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${i} must be an object.`,
          details: [
            {
              field: `items[${i}]`,
              code: 'INVALID_ITEM',
              message: 'Item must be an object.',
            },
          ],
        });
      }

      const itemObj = rawItem as Record<string, unknown>;
      const itemAllowedKeys = new Set(['orderItemId', 'quantity']);
      for (const k of Object.keys(itemObj)) {
        if (!itemAllowedKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field '${k}' in item at index ${i}.`,
            details: [
              {
                field: `items[${i}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: `Field '${k}' is not recognized.`,
              },
            ],
          });
        }
      }

      if (
        typeof itemObj.orderItemId !== 'string' ||
        !UUID_REGEX.test(itemObj.orderItemId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${i} must have a valid UUID orderItemId.`,
          details: [
            {
              field: `items[${i}].orderItemId`,
              code: 'INVALID_ORDER_ITEM_ID',
              message: 'orderItemId must be a valid UUID.',
            },
          ],
        });
      }

      if (seenOrderItems.has(itemObj.orderItemId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate orderItemId '${itemObj.orderItemId}' in items list.`,
          details: [
            {
              field: `items[${i}].orderItemId`,
              code: 'DUPLICATE_ORDER_ITEM',
              message:
                'Duplicate order items are not allowed in a single booking.',
            },
          ],
        });
      }
      seenOrderItems.add(itemObj.orderItemId);

      if (
        typeof itemObj.quantity !== 'number' ||
        !Number.isInteger(itemObj.quantity) ||
        itemObj.quantity <= 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${i} must have a positive integer quantity.`,
          details: [
            {
              field: `items[${i}].quantity`,
              code: 'INVALID_QUANTITY',
              message: 'quantity must be an integer greater than zero.',
            },
          ],
        });
      }

      validatedItems.push({
        orderItemId: itemObj.orderItemId,
        quantity: itemObj.quantity,
      });
    }

    // 3. Validate merchantAccount (optional, defaults to 'manual')
    let merchantAccount = 'manual';
    if (payload.merchantAccount !== undefined) {
      if (
        typeof payload.merchantAccount !== 'string' ||
        payload.merchantAccount.length > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'merchantAccount must be a string of at most 100 characters.',
          details: [
            {
              field: 'merchantAccount',
              code: 'INVALID_MERCHANT_ACCOUNT',
              message: 'merchantAccount exceeds 100 characters.',
            },
          ],
        });
      }
      merchantAccount = payload.merchantAccount.trim() || 'manual';
    }

    // 4. Validate trackingNumber (optional)
    let trackingNumber: string | undefined = undefined;
    if (payload.trackingNumber !== undefined) {
      if (
        typeof payload.trackingNumber !== 'string' ||
        payload.trackingNumber.length > 120
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'trackingNumber must be a string of at most 120 characters.',
          details: [
            {
              field: 'trackingNumber',
              code: 'INVALID_TRACKING_NUMBER',
              message: 'trackingNumber exceeds 120 characters.',
            },
          ],
        });
      }
      trackingNumber = payload.trackingNumber.trim() || undefined;
    }

    // 5. Validate deliveryCostMinor (optional, defaults to '0')
    let deliveryCostMinor = '0';
    if (payload.deliveryCostMinor !== undefined) {
      const valStr = String(payload.deliveryCostMinor).trim();
      if (!MONEY_REGEX.test(valStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'deliveryCostMinor must be a non-negative integer minor unit string.',
          details: [
            {
              field: 'deliveryCostMinor',
              code: 'INVALID_DELIVERY_COST',
              message:
                'deliveryCostMinor must be a non-negative integer string.',
            },
          ],
        });
      }
      deliveryCostMinor = valStr;
    }

    // 6. Validate codExpectedMinor (optional)
    let codExpectedMinor: string | undefined = undefined;
    if (payload.codExpectedMinor !== undefined) {
      const valStr = String(payload.codExpectedMinor).trim();
      if (!MONEY_REGEX.test(valStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'codExpectedMinor must be a non-negative integer minor unit string.',
          details: [
            {
              field: 'codExpectedMinor',
              code: 'INVALID_COD_EXPECTED',
              message:
                'codExpectedMinor must be a non-negative integer string.',
            },
          ],
        });
      }
      codExpectedMinor = valStr;
    }

    return {
      courier: payload.courier.trim(),
      items: validatedItems,
      merchantAccount,
      trackingNumber,
      deliveryCostMinor,
      codExpectedMinor,
    };
  }

  /**
   * Validates ShipmentPatch for PATCH /admin/shipments/:shipmentId.
   */
  validateShipmentPatch(body: unknown): ShipmentPatch {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a non-empty object.',
      });
    }

    const payload = body as Record<string, unknown>;

    // Forbid status in PATCH (API § 11.2: "no status in PATCH")
    if (payload.status !== undefined) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Shipment status cannot be updated via PATCH; use shipment events.',
        details: [
          {
            field: 'status',
            code: 'STATUS_MUTATION_FORBIDDEN',
            message:
              'Direct status updates via PATCH are disallowed. Status must transition through events.',
          },
        ],
      });
    }

    const allowedKeys = new Set([
      'courier',
      'merchantAccount',
      'trackingNumber',
      'deliveryCostMinor',
      'reason',
    ]);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in shipment patch payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Field '${key}' is not recognized.`,
            },
          ],
        });
      }
    }

    // Validate reason (required)
    if (
      typeof payload.reason !== 'string' ||
      !payload.reason.trim() ||
      payload.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'reason is required and must be a string between 1 and 500 characters.',
        details: [
          {
            field: 'reason',
            code: 'INVALID_REASON',
            message: 'reason must be between 1 and 500 characters.',
          },
        ],
      });
    }

    let hasChange = false;
    let courier: string | undefined = undefined;
    if (payload.courier !== undefined) {
      if (
        typeof payload.courier !== 'string' ||
        !payload.courier.trim() ||
        payload.courier.trim().length > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'courier must be a string of at most 100 characters.',
          details: [
            {
              field: 'courier',
              code: 'INVALID_COURIER',
              message: 'courier must be between 1 and 100 characters.',
            },
          ],
        });
      }
      courier = payload.courier.trim();
      hasChange = true;
    }

    let merchantAccount: string | undefined = undefined;
    if (payload.merchantAccount !== undefined) {
      if (
        typeof payload.merchantAccount !== 'string' ||
        payload.merchantAccount.length > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'merchantAccount must be a string of at most 100 characters.',
          details: [
            {
              field: 'merchantAccount',
              code: 'INVALID_MERCHANT_ACCOUNT',
              message: 'merchantAccount exceeds 100 characters.',
            },
          ],
        });
      }
      merchantAccount = payload.merchantAccount.trim();
      hasChange = true;
    }

    let trackingNumber: string | undefined = undefined;
    if (payload.trackingNumber !== undefined) {
      if (
        typeof payload.trackingNumber !== 'string' ||
        payload.trackingNumber.length > 120
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'trackingNumber must be a string of at most 120 characters.',
          details: [
            {
              field: 'trackingNumber',
              code: 'INVALID_TRACKING_NUMBER',
              message: 'trackingNumber exceeds 120 characters.',
            },
          ],
        });
      }
      trackingNumber = payload.trackingNumber.trim() || undefined;
      hasChange = true;
    }

    let deliveryCostMinor: string | undefined = undefined;
    if (payload.deliveryCostMinor !== undefined) {
      const valStr = String(payload.deliveryCostMinor).trim();
      if (!MONEY_REGEX.test(valStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'deliveryCostMinor must be a non-negative integer minor unit string.',
          details: [
            {
              field: 'deliveryCostMinor',
              code: 'INVALID_DELIVERY_COST',
              message:
                'deliveryCostMinor must be a non-negative integer string.',
            },
          ],
        });
      }
      deliveryCostMinor = valStr;
      hasChange = true;
    }

    if (!hasChange) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Shipment patch must provide at least one field to update (courier, merchantAccount, trackingNumber, deliveryCostMinor).',
        details: [
          {
            field: 'patch',
            code: 'NO_FIELDS_TO_UPDATE',
            message: 'No updatable fields provided in patch payload.',
          },
        ],
      });
    }

    return {
      courier,
      merchantAccount,
      trackingNumber,
      deliveryCostMinor,
      reason: payload.reason.trim(),
    };
  }

  /**
   * Validates query parameters for GET /admin/shipments.
   */
  validateShipmentListQuery(query: unknown): ShipmentListQuery {
    if (!query || typeof query !== 'object') {
      return { limit: 20 };
    }

    const q = query as Record<string, unknown>;
    const allowedKeys = new Set([
      'limit',
      'cursor',
      'orderId',
      'status',
      'courier',
    ]);

    for (const key of Object.keys(q)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter '${key}'.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Query parameter '${key}' is not recognized.`,
            },
          ],
        });
      }
    }

    let limit = 20;
    if (q.limit !== undefined) {
      const parsedLimit = Number(q.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > 50
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 50.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'limit must be between 1 and 50.',
            },
          ],
        });
      }
      limit = parsedLimit;
    }

    let cursor: string | undefined = undefined;
    if (q.cursor !== undefined) {
      if (typeof q.cursor !== 'string' || !q.cursor.trim()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor must be a non-empty string.',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_CURSOR',
              message: 'cursor cannot be empty.',
            },
          ],
        });
      }
      cursor = q.cursor.trim();
    }

    let orderId: string | undefined = undefined;
    if (q.orderId !== undefined) {
      if (typeof q.orderId !== 'string' || !UUID_REGEX.test(q.orderId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'orderId filter must be a valid UUID.',
          details: [
            {
              field: 'orderId',
              code: 'INVALID_ORDER_ID',
              message: 'orderId must be a valid UUID.',
            },
          ],
        });
      }
      orderId = q.orderId;
    }

    let status: ShipmentStatus | undefined = undefined;
    if (q.status !== undefined) {
      if (
        typeof q.status !== 'string' ||
        !VALID_SHIPMENT_STATUSES.includes(q.status as ShipmentStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid shipment status '${q.status}'.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: `status must be one of: ${VALID_SHIPMENT_STATUSES.join(', ')}.`,
            },
          ],
        });
      }
      status = q.status as ShipmentStatus;
    }

    let courier: string | undefined = undefined;
    if (q.courier !== undefined) {
      if (
        typeof q.courier !== 'string' ||
        !q.courier.trim() ||
        q.courier.length > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'courier filter must be a string of at most 100 characters.',
          details: [
            {
              field: 'courier',
              code: 'INVALID_COURIER',
              message: 'courier filter must be <= 100 characters.',
            },
          ],
        });
      }
      courier = q.courier.trim();
    }

    return {
      limit,
      cursor,
      orderId,
      status,
      courier,
    };
  }
}
