/**
 * Domain primitive validators strictly conforming to:
 * - API SPECIFICATION.md § 2.2 (Primitive types and limits)
 * - architecture-decisions.md (ADR-004: Strict Money/BigInt Primitives)
 */

const PG_BIGINT_MAX = 9223372036854775807n;
const PG_BIGINT_MIN = -9223372036854775808n;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MONEY_REGEX = /^(0|[1-9]\d*)$/;
const SIGNED_MONEY_REGEX = /^(0|-?[1-9]\d*)$/;
const UNIT_COST_REGEX = /^(0|[1-9]\d{0,13})(\.\d{1,6})?$/;
const DHAKA_DATE_REGEX = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Validates canonical lowercase UUID string (RFC 4122 v1-v5).
 */
export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Validates Money primitive:
 * - Base-10 integer string in minor units (e.g., "150000" = BDT 1,500).
 * - Non-negative, no leading zeroes except "0", no leading plus, no decimals or exponents.
 * - Must fit PostgreSQL 64-bit signed integer (0 <= x <= 9223372036854775807).
 */
export function isMoney(value: unknown): value is string {
  if (typeof value !== 'string' || !MONEY_REGEX.test(value)) {
    return false;
  }
  try {
    const parsed = BigInt(value);
    return parsed >= 0n && parsed <= PG_BIGINT_MAX;
  } catch {
    return false;
  }
}

/**
 * Validates SignedMoney primitive:
 * - Canonical integer string representing signed delta.
 * - Fits PostgreSQL 64-bit signed integer (-9223372036854775808 <= x <= 9223372036854775807).
 */
export function isSignedMoney(value: unknown): value is string {
  if (typeof value !== 'string' || !SIGNED_MONEY_REGEX.test(value)) {
    return false;
  }
  try {
    const parsed = BigInt(value);
    return parsed >= PG_BIGINT_MIN && parsed <= PG_BIGINT_MAX;
  } catch {
    return false;
  }
}

/**
 * Validates UnitCost primitive:
 * - Decimal minor-unit string with <= 6 fractional digits (e.g. "75000.000000").
 * - Bounded between 0 and 99999999999999.999999.
 */
export function isUnitCost(value: unknown): value is string {
  return typeof value === 'string' && UNIT_COST_REGEX.test(value);
}

/**
 * Validates launch currency:
 * - Must be "BDT" at launch. Any other currency returns 422.
 */
export function isCurrency(value: unknown): value is 'BDT' {
  return value === 'BDT';
}

/**
 * Validates calendar date string YYYY-MM-DD interpreted in Asia/Dhaka.
 */
export function isDhakaDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DHAKA_DATE_REGEX.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Validates supported locale ('en' | 'bn').
 */
export function isLocale(value: unknown): value is 'en' | 'bn' {
  return value === 'en' || value === 'bn';
}
