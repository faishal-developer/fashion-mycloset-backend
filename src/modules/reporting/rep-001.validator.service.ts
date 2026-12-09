import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  OrderReportQuery,
  ResolvedOrderReportQuery,
  OrderReportDateBasis,
} from './rep-001.types.js';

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

const MAX_INTERACTIVE_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DHAKA_TIMEZONE = 'Asia/Dhaka';
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000; // UTC+6

@Injectable()
export class OrderReportValidatorService {
  /**
   * Formats a given Date into YYYY-MM-DD in Asia/Dhaka.
   */
  getDhakaDateString(date: Date = new Date()): string {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: DHAKA_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(date);
  }

  /**
   * Converts a Dhaka date (YYYY-MM-DD) start-of-day (00:00:00+06:00) to a UTC Date.
   */
  dhakaDateToStartOfUtc(dateStr: string): Date {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
    if (!match) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid date format: '${dateStr}'. Expected YYYY-MM-DD.`,
      });
    }
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);

    // Construct local midnight in UTC, then subtract Dhaka offset (6 hours)
    const utcMidnight = Date.UTC(year, month, day, 0, 0, 0, 0);
    return new Date(utcMidnight - DHAKA_OFFSET_MS);
  }

  /**
   * Converts a Dhaka date (YYYY-MM-DD) end-of-day (24:00:00+06:00) to a UTC Date (half-open end).
   */
  dhakaDateToEndOfUtc(dateStr: string): Date {
    const startUtc = this.dhakaDateToStartOfUtc(dateStr);
    return new Date(startUtc.getTime() + MS_PER_DAY);
  }

  /**
   * Validates and resolves incoming raw query parameters for GET /admin/reports/orders.
   */
  validateAndResolveQuery(raw: unknown): ResolvedOrderReportQuery {
    if (!raw || typeof raw !== 'object') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Query parameters must be an object.',
      });
    }

    const query = raw as Record<string, unknown>;

    // 1. Validate date basis
    let dateBasis: OrderReportDateBasis = 'placed';
    if (query.dateBasis !== undefined) {
      const dbStr = String(query.dateBasis).trim().toLowerCase();
      if (
        dbStr !== 'placed' &&
        dbStr !== 'delivered' &&
        dbStr !== 'collected'
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid dateBasis '${query.dateBasis}'. Must be 'placed', 'delivered', or 'collected'.`,
        });
      }
      dateBasis = dbStr as OrderReportDateBasis;
    }

    // 2. Resolve start and end dates
    const preset = query.preset
      ? String(query.preset).trim().toLowerCase()
      : undefined;
    let startDateDhaka: string;
    let endDateDhaka: string;

    const todayDhaka = this.getDhakaDateString();

    if (preset === 'today') {
      startDateDhaka = todayDhaka;
      endDateDhaka = todayDhaka;
    } else if (preset === 'yesterday') {
      const yesterdayDate = new Date(Date.now() - MS_PER_DAY);
      const yesterdayDhaka = this.getDhakaDateString(yesterdayDate);
      startDateDhaka = yesterdayDhaka;
      endDateDhaka = yesterdayDhaka;
    } else {
      const rawStart = query.startDate ?? query.from;
      const rawEnd = query.endDate ?? query.to;

      if (!rawStart && !rawEnd) {
        // Default to today if neither date nor preset provided
        startDateDhaka = todayDhaka;
        endDateDhaka = todayDhaka;
      } else if (!rawStart || !rawEnd) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Both startDate and endDate (or from and to) are required for custom date range.',
        });
      } else {
        startDateDhaka = this.normalizeDateString(String(rawStart));
        endDateDhaka = this.normalizeDateString(String(rawEnd));
      }
    }

    // Validate date format (YYYY-MM-DD)
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(startDateDhaka) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(endDateDhaka)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Dates must be in valid YYYY-MM-DD format.',
      });
    }

    const startUtc = this.dhakaDateToStartOfUtc(startDateDhaka);
    const endUtc = this.dhakaDateToEndOfUtc(endDateDhaka);

    if (startUtc.getTime() >= endUtc.getTime()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'startDate must be before or equal to endDate.',
      });
    }

    // Check maximum 90 days limit interactively
    const rangeDays = (endUtc.getTime() - startUtc.getTime()) / MS_PER_DAY;
    if (rangeDays > MAX_INTERACTIVE_DAYS) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Order report date range cannot exceed ${MAX_INTERACTIVE_DAYS} days interactively (requested ${Math.ceil(rangeDays)} days).`,
      });
    }

    // 3. Validate fulfillmentStatus
    let fulfillmentStatus: string | undefined;
    if (
      query.fulfillmentStatus !== undefined &&
      query.fulfillmentStatus !== ''
    ) {
      const fsStr = String(query.fulfillmentStatus).trim().toLowerCase();
      if (!ALLOWED_FULFILLMENT_STATUSES.has(fsStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid fulfillmentStatus '${query.fulfillmentStatus}'.`,
        });
      }
      fulfillmentStatus = fsStr;
    }

    // 4. Validate paymentStatus
    let paymentStatus: string | undefined;
    if (query.paymentStatus !== undefined && query.paymentStatus !== '') {
      const psStr = String(query.paymentStatus).trim().toLowerCase();
      if (!ALLOWED_PAYMENT_STATUSES.has(psStr)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid paymentStatus '${query.paymentStatus}'.`,
        });
      }
      paymentStatus = psStr;
    }

    // 5. Validate search query q (<= 100 characters)
    let q: string | undefined;
    if (query.q !== undefined && query.q !== '') {
      const qStr = String(query.q).trim();
      if (qStr.length > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Search query q cannot exceed 100 characters.',
        });
      }
      q = qStr;
    }

    // 6. Validate limit (default 50, max 100)
    let limit = 50;
    if (query.limit !== undefined) {
      const parsedLimit = Number(query.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Limit must be an integer between 1 and 100.',
        });
      }
      limit = parsedLimit;
    }

    // 7. Cursor
    const cursor = query.cursor ? String(query.cursor).trim() : undefined;

    return {
      dateBasis,
      startUtc,
      endUtc,
      startDateDhaka,
      endDateDhaka,
      fulfillmentStatus,
      paymentStatus,
      q,
      cursor,
      limit,
    };
  }

  private normalizeDateString(dateInput: string): string {
    const trimmed = dateInput.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    // Handle ISO timestamp like 2026-04-15T00:00:00.000Z
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid date value: '${dateInput}'.`,
      });
    }
    return this.getDhakaDateString(parsed);
  }
}
