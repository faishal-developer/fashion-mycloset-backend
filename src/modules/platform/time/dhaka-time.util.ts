/**
 * Exact Asia/Dhaka Business Time Primitives
 * Strictly adhering to:
 * - API SPECIFICATION.md § 2.4 (Inclusive business dates, half-open UTC interval, periods)
 * - task-backlog.md#fnd-006 (UTC half-open Dhaka dates, boundary tests)
 *
 * Asia/Dhaka is fixed UTC+6 year-round (no DST).
 * Example from spec: 20 October 2026 in Dhaka is [2026-10-19T18:00:00.000Z, 2026-10-20T18:00:00.000Z).
 */

import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';

export const DHAKA_OFFSET_HOURS = 6;
export const DHAKA_OFFSET_MS = DHAKA_OFFSET_HOURS * 60 * 60 * 1000;

export const DHAKA_DATE_REGEX = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const ALLOWED_PERIODS = [
  'today',
  'yesterday',
  'last_7_days',
  'last_30_days',
  'this_month',
] as const;

export type ReportPeriod = (typeof ALLOWED_PERIODS)[number];

export interface UtcHalfOpenInterval {
  startUtc: string; // ISO 8601 UTC string (inclusive)
  endUtc: string; // ISO 8601 UTC string (exclusive)
}

export interface ReportDateParams {
  from?: string;
  to?: string;
  period?: string;
}

/**
 * Validates calendar date string YYYY-MM-DD.
 */
export function validateDhakaDateString(
  dateStr: string,
  fieldName = 'date',
): void {
  if (typeof dateStr !== 'string' || !DHAKA_DATE_REGEX.test(dateStr)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid Dhaka date format for ${fieldName}: must be YYYY-MM-DD, received ${String(dateStr)}`,
      details: [
        {
          field: fieldName,
          code: 'INVALID_FORMAT',
          message: 'Date must be YYYY-MM-DD',
        },
      ],
    });
  }

  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid calendar date for ${fieldName}: ${dateStr}`,
      details: [
        {
          field: fieldName,
          code: 'INVALID_DATE',
          message: 'Invalid calendar date',
        },
      ],
    });
  }
}

/**
 * Returns the current date in Asia/Dhaka as "YYYY-MM-DD".
 */
export function getDhakaDateString(instant: Date = new Date()): string {
  // Shift by +6 hours to align with Dhaka time zone
  const shifted = new Date(instant.getTime() + DHAKA_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Converts a Dhaka inclusive business date string "YYYY-MM-DD" to a half-open UTC interval.
 * Example: "2026-10-20" -> [2026-10-19T18:00:00.000Z, 2026-10-20T18:00:00.000Z)
 */
export function dhakaDateToUtcInterval(dateStr: string): UtcHalfOpenInterval {
  validateDhakaDateString(dateStr);
  const [year, month, day] = dateStr.split('-').map(Number);

  // 00:00:00.000 in Dhaka = 18:00:00.000 on previous day in UTC
  const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - DHAKA_OFFSET_MS;
  // 24:00:00.000 in Dhaka (start of next day) = 18:00:00.000 on current day in UTC
  const endMs =
    Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0) - DHAKA_OFFSET_MS;

  return {
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
  };
}

/**
 * Converts inclusive "from" and "to" Dhaka date strings into a half-open UTC interval.
 * Range is inclusive of both days:
 * Starts at 00:00:00 Dhaka on fromDate, ends at 24:00:00 Dhaka on toDate.
 */
export function dhakaDateRangeToUtcInterval(
  fromDateStr: string,
  toDateStr: string,
): UtcHalfOpenInterval {
  validateDhakaDateString(fromDateStr, 'from');
  validateDhakaDateString(toDateStr, 'to');

  if (fromDateStr > toDateStr) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `'from' date (${fromDateStr}) cannot be after 'to' date (${toDateStr})`,
      details: [
        {
          field: 'from',
          code: 'INVALID_RANGE',
          message: 'from date must precede or equal to date',
        },
      ],
    });
  }

  const [fromY, fromM, fromD] = fromDateStr.split('-').map(Number);
  const [toY, toM, toD] = toDateStr.split('-').map(Number);

  const startMs =
    Date.UTC(fromY, fromM - 1, fromD, 0, 0, 0, 0) - DHAKA_OFFSET_MS;
  const endMs = Date.UTC(toY, toM - 1, toD + 1, 0, 0, 0, 0) - DHAKA_OFFSET_MS;

  return {
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
  };
}

/**
 * Resolves a named period into Dhaka date bounds "from" and "to".
 * Supported periods: 'today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month'.
 */
export function resolvePeriodToDhakaDates(
  period: string,
  nowUtc: Date = new Date(),
): { from: string; to: string } {
  if (!ALLOWED_PERIODS.includes(period as ReportPeriod)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid period '${period}'. Must be one of: ${ALLOWED_PERIODS.join(', ')}`,
      details: [
        {
          field: 'period',
          code: 'INVALID_ENUM',
          message: 'Invalid period parameter',
        },
      ],
    });
  }

  const todayStr = getDhakaDateString(nowUtc);
  const [year, month, day] = todayStr.split('-').map(Number);

  switch (period as ReportPeriod) {
    case 'today':
      return { from: todayStr, to: todayStr };

    case 'yesterday': {
      const yesterdayDate = new Date(Date.UTC(year, month - 1, day - 1));
      const yStr = `${yesterdayDate.getUTCFullYear()}-${String(yesterdayDate.getUTCMonth() + 1).padStart(2, '0')}-${String(yesterdayDate.getUTCDate()).padStart(2, '0')}`;
      return { from: yStr, to: yStr };
    }

    case 'last_7_days': {
      // 7 inclusive days ending on today (today - 6 days through today)
      const startDate = new Date(Date.UTC(year, month - 1, day - 6));
      const startStr = `${startDate.getUTCFullYear()}-${String(startDate.getUTCMonth() + 1).padStart(2, '0')}-${String(startDate.getUTCDate()).padStart(2, '0')}`;
      return { from: startStr, to: todayStr };
    }

    case 'last_30_days': {
      // 30 inclusive days ending on today (today - 29 days through today)
      const startDate = new Date(Date.UTC(year, month - 1, day - 29));
      const startStr = `${startDate.getUTCFullYear()}-${String(startDate.getUTCMonth() + 1).padStart(2, '0')}-${String(startDate.getUTCDate()).padStart(2, '0')}`;
      return { from: startStr, to: todayStr };
    }

    case 'this_month': {
      const monthStartStr = `${year}-${String(month).padStart(2, '0')}-01`;
      return { from: monthStartStr, to: todayStr };
    }
  }
}

/**
 * Resolves report date query parameters into UTC half-open interval.
 * Strictly enforces:
 * - Reject a mixture of period and explicit from/to dates (API Spec § 2.4).
 * - Requires both from and to if explicit dates are used.
 */
export function resolveReportInterval(
  params: ReportDateParams,
  nowUtc: Date = new Date(),
): UtcHalfOpenInterval {
  const hasPeriod = Boolean(params.period);
  const hasFrom = Boolean(params.from);
  const hasTo = Boolean(params.to);

  // Reject mixture
  if (hasPeriod && (hasFrom || hasTo)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Cannot mix period and explicit from/to date parameters',
      details: [
        {
          field: 'period',
          code: 'MUTUALLY_EXCLUSIVE',
          message: 'Do not combine period with from/to',
        },
      ],
    });
  }

  if (hasPeriod) {
    const dates = resolvePeriodToDhakaDates(params.period!, nowUtc);
    return dhakaDateRangeToUtcInterval(dates.from, dates.to);
  }

  if (hasFrom || hasTo) {
    if (!hasFrom || !hasTo) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Both from and to dates are required when using explicit date filters',
        details: [
          {
            field: hasFrom ? 'to' : 'from',
            code: 'MISSING_BOUND',
            message: 'Both from and to are required',
          },
        ],
      });
    }
    return dhakaDateRangeToUtcInterval(params.from!, params.to!);
  }

  throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
    message: 'Either period or explicit from/to date range is required',
    details: [
      {
        field: 'date',
        code: 'MISSING_DATE_FILTER',
        message: 'Date filter required',
      },
    ],
  });
}
