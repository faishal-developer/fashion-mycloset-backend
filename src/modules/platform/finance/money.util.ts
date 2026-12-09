/**
 * Exact Money and Decimal Arithmetic Primitives
 * Strictly adhering to:
 * - API SPECIFICATION.md § 2.2 (Primitive types and limits)
 * - docs/BACKEND-DECISIONS.md §§ 1, 4 (Financial facts, conservation, half-up rounding)
 * - architecture-decisions.md ADR-004 (Strict Money/BigInt Primitives)
 */

import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';

export const PG_BIGINT_MAX = 9223372036854775807n;
export const PG_BIGINT_MIN = -9223372036854775808n;

const MONEY_REGEX = /^(0|[1-9]\d*)$/;
const SIGNED_MONEY_REGEX = /^(0|-?[1-9]\d*)$/;
const PERCENTAGE_REGEX = /^(0|[1-9]\d*)(\.\d{1,4})?$/;

/**
 * Validates and parses a non-negative Money string (in minor units) into a BigInt.
 * Rejects leading zeros (except '0'), leading plus, decimals, scientific notation, and values > PG_BIGINT_MAX.
 */
export function parseMoney(value: string | bigint): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n || value > PG_BIGINT_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Money value must be between 0 and ${PG_BIGINT_MAX.toString()}, received ${value.toString()}`,
        details: [
          { field: 'money', code: 'OVERFLOW', message: 'Money overflow' },
        ],
      });
    }
    return value;
  }

  if (typeof value !== 'string' || !MONEY_REGEX.test(value)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid money format: must be base-10 non-negative integer string in minor units, received ${String(value)}`,
      details: [
        {
          field: 'money',
          code: 'INVALID_FORMAT',
          message: 'Invalid money format',
        },
      ],
    });
  }

  try {
    const parsed = BigInt(value);
    if (parsed > PG_BIGINT_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Money value exceeds 64-bit integer limit: ${value}`,
        details: [
          { field: 'money', code: 'OVERFLOW', message: 'Money overflow' },
        ],
      });
    }
    return parsed;
  } catch {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid money integer string: ${value}`,
      details: [
        {
          field: 'money',
          code: 'INVALID_FORMAT',
          message: 'Invalid money format',
        },
      ],
    });
  }
}

/**
 * Validates and parses a SignedMoney string (signed adjustment in minor units) into a BigInt.
 */
export function parseSignedMoney(value: string | bigint): bigint {
  if (typeof value === 'bigint') {
    if (value < PG_BIGINT_MIN || value > PG_BIGINT_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Signed money value exceeds 64-bit bounds: ${value.toString()}`,
        details: [
          {
            field: 'signedMoney',
            code: 'OVERFLOW',
            message: 'Signed money overflow',
          },
        ],
      });
    }
    return value;
  }

  if (typeof value !== 'string' || !SIGNED_MONEY_REGEX.test(value)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid signed money format: must be base-10 signed integer string in minor units, received ${String(value)}`,
      details: [
        {
          field: 'signedMoney',
          code: 'INVALID_FORMAT',
          message: 'Invalid signed money format',
        },
      ],
    });
  }

  try {
    const parsed = BigInt(value);
    if (parsed < PG_BIGINT_MIN || parsed > PG_BIGINT_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Signed money value exceeds 64-bit integer limits: ${value}`,
        details: [
          {
            field: 'signedMoney',
            code: 'OVERFLOW',
            message: 'Signed money overflow',
          },
        ],
      });
    }
    return parsed;
  } catch {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid signed money integer string: ${value}`,
      details: [
        {
          field: 'signedMoney',
          code: 'INVALID_FORMAT',
          message: 'Invalid signed money format',
        },
      ],
    });
  }
}

/**
 * Formats a BigInt into a canonical Money base-10 string.
 */
export function formatMoney(value: bigint): string {
  if (value < 0n || value > PG_BIGINT_MAX) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Cannot format out-of-bounds money: ${value.toString()}`,
      details: [
        { field: 'money', code: 'OVERFLOW', message: 'Money overflow' },
      ],
    });
  }
  return value.toString();
}

/**
 * Formats a BigInt into a canonical SignedMoney base-10 string.
 */
export function formatSignedMoney(value: bigint): string {
  if (value < PG_BIGINT_MIN || value > PG_BIGINT_MAX) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Cannot format out-of-bounds signed money: ${value.toString()}`,
      details: [
        {
          field: 'signedMoney',
          code: 'OVERFLOW',
          message: 'Signed money overflow',
        },
      ],
    });
  }
  return value.toString();
}

/**
 * Exact half-up division of two positive BigInts:
 * Computes round(numerator / denominator) with half-up tie-breaking.
 */
export function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Division by zero in money calculation',
      details: [
        {
          field: 'denominator',
          code: 'DIVISION_BY_ZERO',
          message: 'Division by zero',
        },
      ],
    });
  }
  if (numerator === 0n) {
    return 0n;
  }

  const isNegative = numerator < 0n !== denominator < 0n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;

  const quotient = absNum / absDen;
  const remainder = absNum % absDen;

  // Half-up: if remainder * 2 >= denominator, round up (away from zero)
  const rounded = remainder * 2n >= absDen ? quotient + 1n : quotient;
  return isNegative ? -rounded : rounded;
}

/**
 * Sums multiple Money values, strictly enforcing 0 <= sum <= PG_BIGINT_MAX.
 */
export function addMoney(...values: (string | bigint)[]): string {
  let sum = 0n;
  for (const v of values) {
    const parsed = parseMoney(v);
    sum += parsed;
    if (sum > PG_BIGINT_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Money addition overflowed 64-bit integer limit',
        details: [
          {
            field: 'money',
            code: 'OVERFLOW',
            message: 'Money addition overflow',
          },
        ],
      });
    }
  }
  return formatMoney(sum);
}

/**
 * Subtracts subtrahend from minuend, strictly enforcing non-negative result (minuend >= subtrahend).
 */
export function subtractMoney(
  minuend: string | bigint,
  subtrahend: string | bigint,
): string {
  const m = parseMoney(minuend);
  const s = parseMoney(subtrahend);
  if (m < s) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Negative money result forbidden: ${m.toString()} < ${s.toString()}`,
      details: [
        {
          field: 'money',
          code: 'UNDERFLOW',
          message: 'Money cannot be negative',
        },
      ],
    });
  }
  return formatMoney(m - s);
}

/**
 * Adds multiple signed money adjustments, enforcing signed 64-bit bounds.
 */
export function addSignedMoney(...values: (string | bigint)[]): string {
  let sum = 0n;
  for (const v of values) {
    const parsed = parseSignedMoney(v);
    sum += parsed;
    if (sum < PG_BIGINT_MIN || sum > PG_BIGINT_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Signed money addition overflowed 64-bit bounds',
        details: [
          {
            field: 'signedMoney',
            code: 'OVERFLOW',
            message: 'Signed money overflow',
          },
        ],
      });
    }
  }
  return formatSignedMoney(sum);
}

/**
 * Subtracts signed money: minuend - subtrahend.
 */
export function subtractSignedMoney(
  minuend: string | bigint,
  subtrahend: string | bigint,
): string {
  const m = parseSignedMoney(minuend);
  const s = parseSignedMoney(subtrahend);
  const diff = m - s;
  if (diff < PG_BIGINT_MIN || diff > PG_BIGINT_MAX) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Signed money subtraction overflowed 64-bit bounds',
      details: [
        {
          field: 'signedMoney',
          code: 'OVERFLOW',
          message: 'Signed money overflow',
        },
      ],
    });
  }
  return formatSignedMoney(diff);
}

/**
 * Compares two money values:
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 */
export function compareMoney(a: string | bigint, b: string | bigint): number {
  const parsedA = parseSignedMoney(a);
  const parsedB = parseSignedMoney(b);
  if (parsedA < parsedB) return -1;
  if (parsedA > parsedB) return 1;
  return 0;
}

/**
 * Applies a percentage discount with exact half-up rounding:
 * discount = round((baseMinor * percentage) / 100).
 * Percentage string allows <= 4 decimal places, e.g. "15.0000" or "10.5".
 * Clamps discount to baseMinor (discount cannot exceed eligible base).
 */
export function applyPercentageDiscount(
  baseMinor: string | bigint,
  percentageStr: string,
): string {
  const base = parseMoney(baseMinor);
  if (base === 0n) {
    return '0';
  }

  if (
    typeof percentageStr !== 'string' ||
    !PERCENTAGE_REGEX.test(percentageStr)
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid percentage format: must be decimal string with <= 4 fractional digits, received ${String(percentageStr)}`,
      details: [
        {
          field: 'percentage',
          code: 'INVALID_FORMAT',
          message: 'Invalid percentage format',
        },
      ],
    });
  }

  // Parse decimal percentage into scaled integer and power of 10
  const parts = percentageStr.split('.');
  const intPart = parts[0];
  const fracPart = parts[1] ?? '';
  const scale = fracPart.length;

  const scaledPercent = BigInt(intPart + fracPart);
  // Divisor = 100 * 10^scale
  const divisor = 100n * 10n ** BigInt(scale);

  const numerator = base * scaledPercent;
  const rawDiscount = divideHalfUp(numerator, divisor);

  // Clamp: 0 <= discount <= base
  const clampedDiscount =
    rawDiscount > base ? base : rawDiscount < 0n ? 0n : rawDiscount;
  return formatMoney(clampedDiscount);
}
