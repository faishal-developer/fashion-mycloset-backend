import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { ShipmentStatus } from './shipment.types.js';
import type {
  ShipmentEventInput,
  ShipmentEventListQuery,
} from './shipment-event.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

const ALLOWED_EVENT_INPUT_FIELDS = new Set([
  'status',
  'occurredAt',
  'description',
]);

const ALLOWED_QUERY_FIELDS = new Set(['limit', 'cursor', 'sortOrder']);

@Injectable()
export class ShipmentEventValidatorService {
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
   * Validates mandatory If-Match header for optimistic concurrency control.
   */
  validateIfMatch(ifMatch: string | undefined): string {
    if (!ifMatch || typeof ifMatch !== 'string' || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for shipment event recording.',
        details: [
          {
            field: 'ifMatch',
            code: 'IF_MATCH_REQUIRED',
            message: 'The If-Match concurrency header cannot be empty.',
          },
        ],
      });
    }
    return ifMatch.trim();
  }

  /**
   * Validates ShipmentEventInput payload.
   */
  validateShipmentEventInput(input: unknown): ShipmentEventInput {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a non-null object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_PAYLOAD',
            message: 'Expected a JSON object.',
          },
        ],
      });
    }

    const raw = input as Record<string, unknown>;

    // Reject unknown properties
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_EVENT_INPUT_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Field '${key}' is not permitted in shipment event input.`,
            },
          ],
        });
      }
    }

    // 1. Validate status
    if (raw.status === undefined || raw.status === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'status is required.',
        details: [
          {
            field: 'status',
            code: 'STATUS_REQUIRED',
            message: 'Shipment status is required.',
          },
        ],
      });
    }

    if (
      typeof raw.status !== 'string' ||
      !VALID_SHIPMENT_STATUSES.includes(raw.status as ShipmentStatus)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid shipment status '${raw.status}'. Must be one of: ${VALID_SHIPMENT_STATUSES.join(', ')}`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: `Allowed statuses: ${VALID_SHIPMENT_STATUSES.join(', ')}.`,
          },
        ],
      });
    }
    const status = raw.status as ShipmentStatus;

    // 2. Validate occurredAt
    if (raw.occurredAt === undefined || raw.occurredAt === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'occurredAt is required.',
        details: [
          {
            field: 'occurredAt',
            code: 'OCCURRED_AT_REQUIRED',
            message: 'occurredAt timestamp is required.',
          },
        ],
      });
    }

    if (typeof raw.occurredAt !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'occurredAt must be an ISO 8601 string.',
        details: [
          {
            field: 'occurredAt',
            code: 'INVALID_TIMESTAMP',
            message:
              'occurredAt must be a valid ISO 8601 formatted timestamp string.',
          },
        ],
      });
    }

    const parsedDate = new Date(raw.occurredAt);
    if (isNaN(parsedDate.getTime())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'occurredAt cannot be parsed into a valid timestamp.',
        details: [
          {
            field: 'occurredAt',
            code: 'INVALID_TIMESTAMP',
            message: 'occurredAt must be a valid date.',
          },
        ],
      });
    }

    // Clock skew check: at most 5 minutes in the future
    const now = Date.now();
    const eventTime = parsedDate.getTime();
    const maxFutureSkewMs = 5 * 60 * 1000; // 5 minutes

    if (eventTime - now > maxFutureSkewMs) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'occurredAt cannot be more than 5 minutes in the future.',
        details: [
          {
            field: 'occurredAt',
            code: 'FUTURE_TIMESTAMP_NOT_ALLOWED',
            message:
              'Operational events may have at most 5 minutes of future clock skew.',
          },
        ],
      });
    }

    // Historical check: not older than 365 days
    const maxPastMs = 365 * 24 * 60 * 60 * 1000;
    if (now - eventTime > maxPastMs) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'occurredAt cannot be older than 365 days.',
        details: [
          {
            field: 'occurredAt',
            code: 'PAST_TIMESTAMP_EXCEEDED',
            message: 'Events older than 1 year cannot be recorded.',
          },
        ],
      });
    }

    // 3. Validate description
    let description: string | null = null;
    if (raw.description !== undefined && raw.description !== null) {
      if (typeof raw.description !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'description must be a string.',
          details: [
            {
              field: 'description',
              code: 'INVALID_DESCRIPTION',
              message: 'description must be a string.',
            },
          ],
        });
      }

      const trimmed = raw.description.trim();
      if (trimmed.length > 500) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'description must not exceed 500 characters.',
          details: [
            {
              field: 'description',
              code: 'DESCRIPTION_TOO_LONG',
              message: 'Maximum length for description is 500 characters.',
            },
          ],
        });
      }
      description = trimmed.length > 0 ? trimmed : null;
    }

    return {
      status,
      occurredAt: parsedDate.toISOString(),
      description,
    };
  }

  /**
   * Validates query parameters for GET /admin/shipments/:shipmentId/events
   */
  validateEventListQuery(
    rawQuery: Record<string, unknown>,
  ): ShipmentEventListQuery {
    for (const key of Object.keys(rawQuery)) {
      if (!ALLOWED_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter '${key}'.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Query parameter '${key}' is not supported.`,
            },
          ],
        });
      }
    }

    let limit = 20;
    if (rawQuery.limit !== undefined) {
      const parsedLimit = parseInt(String(rawQuery.limit), 10);
      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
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

    let cursor: string | undefined;
    if (rawQuery.cursor !== undefined) {
      if (
        typeof rawQuery.cursor !== 'string' ||
        rawQuery.cursor.trim() === ''
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'cursor must be a non-empty string.',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_CURSOR',
              message: 'cursor must be a valid string.',
            },
          ],
        });
      }
      cursor = rawQuery.cursor.trim();
    }

    let sortOrder: 'asc' | 'desc' = 'desc';
    if (rawQuery.sortOrder !== undefined) {
      if (rawQuery.sortOrder !== 'asc' && rawQuery.sortOrder !== 'desc') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: "sortOrder must be either 'asc' or 'desc'.",
          details: [
            {
              field: 'sortOrder',
              code: 'INVALID_SORT_ORDER',
              message: "Allowed values: 'asc', 'desc'.",
            },
          ],
        });
      }
      sortOrder = rawQuery.sortOrder;
    }

    return {
      limit,
      cursor,
      sortOrder,
    };
  }
}
