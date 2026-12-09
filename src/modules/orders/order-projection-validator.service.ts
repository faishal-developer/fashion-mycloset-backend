import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { CustomerOrderQuery, AdminOrderQuery } from './orders.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CROCKFORD_PUBLIC_NUMBER_REGEX = /^CM-[2-9A-HJ-NP-Z]{8}$/;

const ALLOWED_CUSTOMER_QUERY_FIELDS = new Set([
  'cursor',
  'limit',
  'status',
  'from',
  'to',
]);

const ALLOWED_ADMIN_QUERY_FIELDS = new Set([
  'cursor',
  'limit',
  'q',
  'fulfillmentStatus',
  'paymentStatus',
  'customerId',
  'dateBasis',
  'from',
  'to',
]);

const ALLOWED_FULFILLMENT_STATUSES = new Set([
  'pending',
  'confirmed',
  'processing',
  'packed',
  'shipped',
  'out_for_delivery',
  'delivered',
  'cancelled',
  'failed_delivery',
  'partially_returned',
  'returned',
]);

const ALLOWED_PAYMENT_STATUSES = new Set([
  'unpaid',
  'pending',
  'paid',
  'partially_paid',
  'partially_refunded',
  'refunded',
  'failed',
]);

const ALLOWED_DATE_BASIS = new Set(['placed', 'delivered', 'collected']);

@Injectable()
export class OrderProjectionValidatorService {
  /**
   * Validates public order number format (Crockford Base32: CM-XXXXXXXX).
   * Generic 404 is thrown on invalid/unknown input to prevent account probing.
   */
  validatePublicNumber(param?: string): string {
    if (
      !param ||
      typeof param !== 'string' ||
      !CROCKFORD_PUBLIC_NUMBER_REGEX.test(param.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }
    return param.trim();
  }

  /**
   * Validates orderId route parameter format (RFC 4122 UUID).
   * Generic 404 is thrown on invalid input to prevent enumeration.
   */
  validateOrderId(param?: string): string {
    if (!param || typeof param !== 'string' || !UUID_REGEX.test(param.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }
    return param.trim();
  }

  /**
   * Validates customer orders list query parameters.
   */
  validateCustomerOrderQuery(rawQuery: unknown): CustomerOrderQuery {
    if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
      return { limit: 20 };
    }

    const query = rawQuery as Record<string, unknown>;

    // Reject unknown query parameters with 422 VALIDATION_FAILED
    const unknownKeys = Object.keys(query).filter(
      (k) => !ALLOWED_CUSTOMER_QUERY_FIELDS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameters: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((k) => ({
          field: k,
          code: 'UNKNOWN_FIELD',
          message: `Query parameter "${k}" is not permitted.`,
        })),
      });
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
          message: 'Limit must be an integer between 1 and 50.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'Limit must be between 1 and 50.',
            },
          ],
        });
      }
      limit = parsed;
    }

    let status: string | undefined;
    if (
      query.status !== undefined &&
      query.status !== null &&
      query.status !== ''
    ) {
      if (
        typeof query.status !== 'string' ||
        !ALLOWED_FULFILLMENT_STATUSES.has(query.status.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid fulfillment status "${query.status}".`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: `Status must be a valid fulfillment status enum.`,
            },
          ],
        });
      }
      status = query.status.trim();
    }

    let from: string | undefined;
    if (query.from !== undefined && query.from !== null && query.from !== '') {
      if (typeof query.from !== 'string' || isNaN(Date.parse(query.from))) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Parameter "from" must be a valid ISO-8601 date string.',
          details: [
            {
              field: 'from',
              code: 'INVALID_DATE',
              message: 'Parameter "from" must be a valid date.',
            },
          ],
        });
      }
      from = new Date(query.from).toISOString();
    }

    let to: string | undefined;
    if (query.to !== undefined && query.to !== null && query.to !== '') {
      if (typeof query.to !== 'string' || isNaN(Date.parse(query.to))) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Parameter "to" must be a valid ISO-8601 date string.',
          details: [
            {
              field: 'to',
              code: 'INVALID_DATE',
              message: 'Parameter "to" must be a valid date.',
            },
          ],
        });
      }
      to = new Date(query.to).toISOString();
    }

    const cursor =
      typeof query.cursor === 'string' && query.cursor.trim()
        ? query.cursor.trim()
        : undefined;

    return {
      limit,
      cursor,
      status,
      from,
      to,
    };
  }

  /**
   * Validates administrative orders list query parameters.
   */
  validateAdminOrderQuery(rawQuery: unknown): AdminOrderQuery {
    if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
      return { limit: 20, dateBasis: 'placed' };
    }

    const query = rawQuery as Record<string, unknown>;

    // Reject unknown query parameters with 422 VALIDATION_FAILED
    const unknownKeys = Object.keys(query).filter(
      (k) => !ALLOWED_ADMIN_QUERY_FIELDS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameters: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((k) => ({
          field: k,
          code: 'UNKNOWN_FIELD',
          message: `Query parameter "${k}" is not permitted.`,
        })),
      });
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
          message: 'Limit must be an integer between 1 and 50.',
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'Limit must be between 1 and 50.',
            },
          ],
        });
      }
      limit = parsed;
    }

    let q: string | undefined;
    if (query.q !== undefined && query.q !== null && query.q !== '') {
      if (typeof query.q !== 'string' || query.q.trim().length > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Search query "q" must be at most 100 characters.',
          details: [
            {
              field: 'q',
              code: 'INVALID_QUERY',
              message: 'Search query "q" must be at most 100 characters.',
            },
          ],
        });
      }
      q = query.q.trim();
    }

    let fulfillmentStatus: string | undefined;
    if (
      query.fulfillmentStatus !== undefined &&
      query.fulfillmentStatus !== null &&
      query.fulfillmentStatus !== ''
    ) {
      if (
        typeof query.fulfillmentStatus !== 'string' ||
        !ALLOWED_FULFILLMENT_STATUSES.has(query.fulfillmentStatus.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid fulfillment status "${query.fulfillmentStatus}".`,
          details: [
            {
              field: 'fulfillmentStatus',
              code: 'INVALID_STATUS',
              message: `fulfillmentStatus must be a valid fulfillment status enum.`,
            },
          ],
        });
      }
      fulfillmentStatus = query.fulfillmentStatus.trim();
    }

    let paymentStatus: string | undefined;
    if (
      query.paymentStatus !== undefined &&
      query.paymentStatus !== null &&
      query.paymentStatus !== ''
    ) {
      if (
        typeof query.paymentStatus !== 'string' ||
        !ALLOWED_PAYMENT_STATUSES.has(query.paymentStatus.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid payment status "${query.paymentStatus}".`,
          details: [
            {
              field: 'paymentStatus',
              code: 'INVALID_STATUS',
              message: `paymentStatus must be a valid payment status enum.`,
            },
          ],
        });
      }
      paymentStatus = query.paymentStatus.trim();
    }

    let customerId: string | undefined;
    if (
      query.customerId !== undefined &&
      query.customerId !== null &&
      query.customerId !== ''
    ) {
      if (
        typeof query.customerId !== 'string' ||
        !UUID_REGEX.test(query.customerId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Parameter "customerId" must be a valid UUID.',
          details: [
            {
              field: 'customerId',
              code: 'INVALID_UUID',
              message: 'customerId must be a valid UUID.',
            },
          ],
        });
      }
      customerId = query.customerId.trim();
    }

    let dateBasis: 'placed' | 'delivered' | 'collected' = 'placed';
    if (
      query.dateBasis !== undefined &&
      query.dateBasis !== null &&
      query.dateBasis !== ''
    ) {
      if (
        typeof query.dateBasis !== 'string' ||
        !ALLOWED_DATE_BASIS.has(query.dateBasis.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Parameter "dateBasis" must be one of: placed, delivered, collected.',
          details: [
            {
              field: 'dateBasis',
              code: 'INVALID_DATE_BASIS',
              message: 'dateBasis must be placed, delivered, or collected.',
            },
          ],
        });
      }
      dateBasis = query.dateBasis.trim() as
        'placed' | 'delivered' | 'collected';
    }

    let from: string | undefined;
    if (query.from !== undefined && query.from !== null && query.from !== '') {
      if (typeof query.from !== 'string' || isNaN(Date.parse(query.from))) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Parameter "from" must be a valid ISO-8601 date string.',
          details: [
            {
              field: 'from',
              code: 'INVALID_DATE',
              message: 'Parameter "from" must be a valid date.',
            },
          ],
        });
      }
      from = new Date(query.from).toISOString();
    }

    let to: string | undefined;
    if (query.to !== undefined && query.to !== null && query.to !== '') {
      if (typeof query.to !== 'string' || isNaN(Date.parse(query.to))) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Parameter "to" must be a valid ISO-8601 date string.',
          details: [
            {
              field: 'to',
              code: 'INVALID_DATE',
              message: 'Parameter "to" must be a valid date.',
            },
          ],
        });
      }
      to = new Date(query.to).toISOString();
    }

    const cursor =
      typeof query.cursor === 'string' && query.cursor.trim()
        ? query.cursor.trim()
        : undefined;

    return {
      limit,
      cursor,
      q,
      fulfillmentStatus,
      paymentStatus,
      customerId,
      dateBasis,
      from,
      to,
    };
  }
}
