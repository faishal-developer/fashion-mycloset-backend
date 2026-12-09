import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  INVENTORY_CONSTANTS,
  UUID_REGEX,
  VALID_MOVEMENT_KINDS,
  AVAILABILITY_FILTERS,
} from './inventory.constants.js';
import type {
  StockReceiveInput,
  StockAdjustmentInput,
  InventoryMovementsQuery,
  StockMovementKind,
  InventoryListQuery,
  InventoryLowStockQuery,
  UpdateThresholdInput,
  StockReversalInput,
  InventoryAvailabilityFilter,
} from './inventory.types.js';
import {
  parseUnitCost,
  formatUnitCost,
} from '../platform/finance/unit-cost.util.js';

@Injectable()
export class InventoryValidatorService {
  /**
   * Validates a UUID variantId.
   */
  validateVariantId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid variantId: must be a valid UUID v4',
        details: [
          {
            field: 'variantId',
            code: 'INVALID_UUID',
            message: 'Variant ID must be a UUID',
          },
        ],
      });
    }
    return id.trim();
  }

  /**
   * Validates StockReceiveInput according to API SPECIFICATION.md § 11.4:
   * - quantity: integer 1..100000
   * - unitCost: nonnegative Decimal with <= 6 decimal places
   * - reason: trimmed non-empty string <= 500 characters
   * - rejects unknown keys (422)
   */
  validateReceiveInput(raw: unknown): StockReceiveInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a JSON object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['quantity', 'unitCost', 'reason']);
    const unknownKeys = Object.keys(payload).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields rejected: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field '${key}' is not allowed`,
        })),
      });
    }

    // 1. Validate quantity
    const quantity = payload.quantity;
    if (
      typeof quantity !== 'number' ||
      !Number.isInteger(quantity) ||
      quantity < INVENTORY_CONSTANTS.MIN_RECEIPT_QUANTITY ||
      quantity > INVENTORY_CONSTANTS.MAX_RECEIPT_QUANTITY
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `quantity must be an integer between ${INVENTORY_CONSTANTS.MIN_RECEIPT_QUANTITY} and ${INVENTORY_CONSTANTS.MAX_RECEIPT_QUANTITY}`,
        details: [
          {
            field: 'quantity',
            code: 'INVALID_RANGE',
            message: `Must be integer between ${INVENTORY_CONSTANTS.MIN_RECEIPT_QUANTITY} and ${INVENTORY_CONSTANTS.MAX_RECEIPT_QUANTITY}`,
          },
        ],
      });
    }

    // 2. Validate unitCost
    if (payload.unitCost === undefined || payload.unitCost === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'unitCost is required for stock receipts',
        details: [
          {
            field: 'unitCost',
            code: 'REQUIRED',
            message: 'unitCost must be provided',
          },
        ],
      });
    }

    const unitCostStr = String(payload.unitCost).trim();
    let validatedCost: string;
    try {
      const parsedScaled = parseUnitCost(unitCostStr);
      validatedCost = formatUnitCost(parsedScaled);
    } catch (err: unknown) {
      if (err instanceof DomainException) {
        throw err;
      }
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid unitCost: ${unitCostStr}`,
        details: [
          {
            field: 'unitCost',
            code: 'INVALID_COST',
            message:
              'Must be a valid nonnegative decimal string with <= 6 decimals',
          },
        ],
      });
    }

    // 3. Validate reason
    const reason = payload.reason;
    if (
      typeof reason !== 'string' ||
      reason.trim().length < INVENTORY_CONSTANTS.MIN_REASON_LENGTH ||
      reason.trim().length > INVENTORY_CONSTANTS.MAX_REASON_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `reason must be a string between ${INVENTORY_CONSTANTS.MIN_REASON_LENGTH} and ${INVENTORY_CONSTANTS.MAX_REASON_LENGTH} characters`,
        details: [
          {
            field: 'reason',
            code: 'INVALID_LENGTH',
            message: `Must be 1..${INVENTORY_CONSTANTS.MAX_REASON_LENGTH} characters`,
          },
        ],
      });
    }

    return {
      quantity,
      unitCost: validatedCost,
      reason: reason.trim(),
    };
  }

  /**
   * Validates StockAdjustmentInput according to API SPECIFICATION.md § 11.4:
   * - sellableDelta, quarantineDelta, damagedDelta: signed integers bounded +/-100000
   * - at least one delta nonzero
   * - reason: trimmed non-empty string <= 500 characters
   * - unitCost: optional nonnegative Decimal with <= 6 decimal places
   * - rejects unknown keys (422)
   */
  validateAdjustmentInput(raw: unknown): StockAdjustmentInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a JSON object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'sellableDelta',
      'quarantineDelta',
      'damagedDelta',
      'reason',
      'unitCost',
    ]);
    const unknownKeys = Object.keys(payload).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields rejected: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field '${key}' is not allowed`,
        })),
      });
    }

    const validateDelta = (name: string, val: unknown): number => {
      if (
        typeof val !== 'number' ||
        !Number.isInteger(val) ||
        val < INVENTORY_CONSTANTS.MIN_DELTA ||
        val > INVENTORY_CONSTANTS.MAX_DELTA
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${name} must be an integer between ${INVENTORY_CONSTANTS.MIN_DELTA} and ${INVENTORY_CONSTANTS.MAX_DELTA}`,
          details: [
            {
              field: name,
              code: 'INVALID_DELTA',
              message: `Must be integer between ${INVENTORY_CONSTANTS.MIN_DELTA} and ${INVENTORY_CONSTANTS.MAX_DELTA}`,
            },
          ],
        });
      }
      return val;
    };

    const sellableDelta = validateDelta('sellableDelta', payload.sellableDelta);
    const quarantineDelta = validateDelta(
      'quarantineDelta',
      payload.quarantineDelta,
    );
    const damagedDelta = validateDelta('damagedDelta', payload.damagedDelta);

    if (sellableDelta === 0 && quarantineDelta === 0 && damagedDelta === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'At least one delta (sellable, quarantine, or damaged) must be nonzero',
        details: [
          {
            field: 'deltas',
            code: 'NO_EFFECTIVE_DELTA',
            message: 'All adjustment deltas are zero',
          },
        ],
      });
    }

    // Validate reason
    const reason = payload.reason;
    if (
      typeof reason !== 'string' ||
      reason.trim().length < INVENTORY_CONSTANTS.MIN_REASON_LENGTH ||
      reason.trim().length > INVENTORY_CONSTANTS.MAX_REASON_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `reason must be a string between ${INVENTORY_CONSTANTS.MIN_REASON_LENGTH} and ${INVENTORY_CONSTANTS.MAX_REASON_LENGTH} characters`,
        details: [
          {
            field: 'reason',
            code: 'INVALID_LENGTH',
            message: `Must be 1..${INVENTORY_CONSTANTS.MAX_REASON_LENGTH} characters`,
          },
        ],
      });
    }

    // Validate optional unitCost
    let validatedCost: string | undefined;
    if (payload.unitCost !== undefined && payload.unitCost !== null) {
      const unitCostStr = String(payload.unitCost).trim();
      try {
        const parsedScaled = parseUnitCost(unitCostStr);
        validatedCost = formatUnitCost(parsedScaled);
      } catch (err: unknown) {
        if (err instanceof DomainException) {
          throw err;
        }
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid unitCost: ${unitCostStr}`,
          details: [
            {
              field: 'unitCost',
              code: 'INVALID_COST',
              message:
                'Must be a valid nonnegative decimal string with <= 6 decimals',
            },
          ],
        });
      }
    }

    return {
      sellableDelta,
      quarantineDelta,
      damagedDelta,
      reason: reason.trim(),
      ...(validatedCost !== undefined ? { unitCost: validatedCost } : {}),
    };
  }

  /**
   * Validates query parameters for inventory movements listing.
   */
  validateMovementsQuery(raw: unknown): InventoryMovementsQuery {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { limit: INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT };
    }

    const query = raw as Record<string, unknown>;
    const allowedKeys = new Set(['cursor', 'limit', 'kind', 'from', 'to']);
    const unknownKeys = Object.keys(query).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameters: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_PARAMETER',
          message: `Query parameter '${key}' is not allowed`,
        })),
      });
    }

    let limit: number = INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    if (query.limit !== undefined) {
      const parsedLimit = Number(query.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > INVENTORY_CONSTANTS.MAX_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${INVENTORY_CONSTANTS.MAX_PAGE_LIMIT}`,
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: `Must be between 1 and ${INVENTORY_CONSTANTS.MAX_PAGE_LIMIT}`,
            },
          ],
        });
      }
      limit = parsedLimit;
    }

    let kind: StockMovementKind | undefined;
    if (query.kind !== undefined) {
      const kindStr = String(query.kind).trim() as StockMovementKind;
      if (!VALID_MOVEMENT_KINDS.includes(kindStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid movement kind '${kindStr}'. Allowed kinds: ${VALID_MOVEMENT_KINDS.join(', ')}`,
          details: [
            {
              field: 'kind',
              code: 'INVALID_KIND',
              message: `Must be one of ${VALID_MOVEMENT_KINDS.join(', ')}`,
            },
          ],
        });
      }
      kind = kindStr;
    }

    const validateDate = (name: string, val: unknown): string | undefined => {
      if (val === undefined) return undefined;
      const str = String(val).trim();
      const parsed = Date.parse(str);
      if (Number.isNaN(parsed)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid date format for ${name}: must be valid ISO 8601 string`,
          details: [
            {
              field: name,
              code: 'INVALID_DATE',
              message: 'Must be ISO 8601 format',
            },
          ],
        });
      }
      return new Date(parsed).toISOString();
    };

    const from = validateDate('from', query.from);
    const to = validateDate('to', query.to);

    if (from && to && new Date(from) > new Date(to)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: "'from' date cannot be after 'to' date",
        details: [
          {
            field: 'from',
            code: 'DATE_ORDER_VIOLATION',
            message: 'from must be before to',
          },
        ],
      });
    }

    return {
      cursor:
        typeof query.cursor === 'string' ? query.cursor.trim() : undefined,
      limit,
      kind,
      from,
      to,
    };
  }

  /**
   * Validates a UUID movementId.
   */
  validateMovementId(id: unknown): string {
    if (typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid movementId: must be a valid UUID v4',
        details: [
          {
            field: 'movementId',
            code: 'INVALID_UUID',
            message: 'Movement ID must be a UUID',
          },
        ],
      });
    }
    return id.trim();
  }

  /**
   * Validates UpdateThresholdInput:
   * - lowStockThreshold: integer 0..10000
   * - rejects unknown keys
   */
  validateThresholdUpdateInput(raw: unknown): UpdateThresholdInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a JSON object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['lowStockThreshold']);
    const unknownKeys = Object.keys(payload).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields rejected: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field '${key}' is not allowed`,
        })),
      });
    }

    const threshold = payload.lowStockThreshold;
    if (
      typeof threshold !== 'number' ||
      !Number.isInteger(threshold) ||
      threshold < INVENTORY_CONSTANTS.MIN_THRESHOLD ||
      threshold > INVENTORY_CONSTANTS.MAX_THRESHOLD
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `lowStockThreshold must be an integer between ${INVENTORY_CONSTANTS.MIN_THRESHOLD} and ${INVENTORY_CONSTANTS.MAX_THRESHOLD}`,
        details: [
          {
            field: 'lowStockThreshold',
            code: 'INVALID_RANGE',
            message: `Must be integer between ${INVENTORY_CONSTANTS.MIN_THRESHOLD} and ${INVENTORY_CONSTANTS.MAX_THRESHOLD}`,
          },
        ],
      });
    }

    return { lowStockThreshold: threshold };
  }

  /**
   * Validates StockReversalInput:
   * - reason: non-empty trimmed string 1..500 characters
   * - rejects unknown keys
   */
  validateReversalInput(raw: unknown): StockReversalInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a JSON object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);
    const unknownKeys = Object.keys(payload).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields rejected: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field '${key}' is not allowed`,
        })),
      });
    }

    if (
      typeof payload.reason !== 'string' ||
      payload.reason.trim().length < INVENTORY_CONSTANTS.MIN_REASON_LENGTH ||
      payload.reason.trim().length > INVENTORY_CONSTANTS.MAX_REASON_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `reason is required and must be between ${INVENTORY_CONSTANTS.MIN_REASON_LENGTH} and ${INVENTORY_CONSTANTS.MAX_REASON_LENGTH} characters`,
        details: [
          {
            field: 'reason',
            code: 'INVALID_LENGTH',
            message: `Must be between ${INVENTORY_CONSTANTS.MIN_REASON_LENGTH} and ${INVENTORY_CONSTANTS.MAX_REASON_LENGTH} characters`,
          },
        ],
      });
    }

    return { reason: payload.reason.trim() };
  }

  /**
   * Validates InventoryListQuery:
   * - cursor: optional string
   * - limit: optional integer 1..100 (default 20)
   * - q: optional string <= 200 chars
   * - categoryId: optional UUID
   * - availability: optional enum ('all' | 'in_stock' | 'low_stock' | 'out_of_stock')
   * - rejects unknown query parameters
   */
  validateInventoryListQuery(raw: unknown): InventoryListQuery {
    const query = (
      raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    ) as Record<string, unknown>;

    const allowedKeys = new Set([
      'cursor',
      'limit',
      'q',
      'categoryId',
      'availability',
    ]);
    const unknownKeys = Object.keys(query).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameters rejected: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_QUERY_PARAM',
          message: `Query parameter '${key}' is not allowed`,
        })),
      });
    }

    let limit: number = INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    if (query.limit !== undefined) {
      const parsed = Number(query.limit);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > INVENTORY_CONSTANTS.MAX_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${INVENTORY_CONSTANTS.MAX_PAGE_LIMIT}`,
          details: [
            {
              field: 'limit',
              code: 'INVALID_RANGE',
              message: `Must be between 1 and ${INVENTORY_CONSTANTS.MAX_PAGE_LIMIT}`,
            },
          ],
        });
      }
      limit = parsed;
    }

    let q: string | undefined;
    if (query.q !== undefined) {
      const qStr = String(query.q).trim();
      if (qStr.length > 200) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Search query q must not exceed 200 characters',
          details: [
            {
              field: 'q',
              code: 'INVALID_LENGTH',
              message: 'Must be <= 200 characters',
            },
          ],
        });
      }
      q = qStr.length > 0 ? qStr : undefined;
    }

    let categoryId: string | undefined;
    if (query.categoryId !== undefined) {
      const catStr = String(query.categoryId).trim();
      if (!UUID_REGEX.test(catStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'categoryId must be a valid UUID v4',
          details: [
            {
              field: 'categoryId',
              code: 'INVALID_UUID',
              message: 'Must be UUID',
            },
          ],
        });
      }
      categoryId = catStr;
    }

    let availability: InventoryAvailabilityFilter = 'all';
    if (query.availability !== undefined) {
      const availStr = String(query.availability).trim();
      if (!(AVAILABILITY_FILTERS as readonly string[]).includes(availStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `availability must be one of: ${AVAILABILITY_FILTERS.join(', ')}`,
          details: [
            {
              field: 'availability',
              code: 'INVALID_ENUM',
              message: `Must be one of ${AVAILABILITY_FILTERS.join(', ')}`,
            },
          ],
        });
      }
      availability = availStr as InventoryAvailabilityFilter;
    }

    return {
      cursor:
        typeof query.cursor === 'string' ? query.cursor.trim() : undefined,
      limit,
      q,
      categoryId,
      availability,
    };
  }

  /**
   * Validates InventoryLowStockQuery:
   * - cursor: optional string
   * - limit: optional integer 1..100 (default 20)
   * - categoryId: optional UUID
   * - stockoutOnly: optional boolean
   * - rejects unknown query parameters
   */
  validateLowStockQuery(raw: unknown): InventoryLowStockQuery {
    const query = (
      raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    ) as Record<string, unknown>;

    const allowedKeys = new Set([
      'cursor',
      'limit',
      'categoryId',
      'stockoutOnly',
    ]);
    const unknownKeys = Object.keys(query).filter((k) => !allowedKeys.has(k));

    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameters rejected: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_QUERY_PARAM',
          message: `Query parameter '${key}' is not allowed`,
        })),
      });
    }

    let limit: number = INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    if (query.limit !== undefined) {
      const parsed = Number(query.limit);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > INVENTORY_CONSTANTS.MAX_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${INVENTORY_CONSTANTS.MAX_PAGE_LIMIT}`,
          details: [
            {
              field: 'limit',
              code: 'INVALID_RANGE',
              message: `Must be between 1 and ${INVENTORY_CONSTANTS.MAX_PAGE_LIMIT}`,
            },
          ],
        });
      }
      limit = parsed;
    }

    let categoryId: string | undefined;
    if (query.categoryId !== undefined) {
      const catStr = String(query.categoryId).trim();
      if (!UUID_REGEX.test(catStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'categoryId must be a valid UUID v4',
          details: [
            {
              field: 'categoryId',
              code: 'INVALID_UUID',
              message: 'Must be UUID',
            },
          ],
        });
      }
      categoryId = catStr;
    }

    let stockoutOnly: boolean | undefined;
    if (query.stockoutOnly !== undefined) {
      if (query.stockoutOnly === true || query.stockoutOnly === 'true') {
        stockoutOnly = true;
      } else if (
        query.stockoutOnly === false ||
        query.stockoutOnly === 'false'
      ) {
        stockoutOnly = false;
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'stockoutOnly must be a boolean (true or false)',
          details: [
            {
              field: 'stockoutOnly',
              code: 'INVALID_BOOLEAN',
              message: 'Must be true or false',
            },
          ],
        });
      }
    }

    return {
      cursor:
        typeof query.cursor === 'string' ? query.cursor.trim() : undefined,
      limit,
      categoryId,
      stockoutOnly,
    };
  }
}
