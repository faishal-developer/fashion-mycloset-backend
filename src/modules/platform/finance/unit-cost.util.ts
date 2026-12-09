/**
 * Exact UnitCost (numeric(20,6)) and Moving Weighted Average Cost Primitives
 * Strictly adhering to:
 * - API SPECIFICATION.md § 2.2 (UnitCost 0..99999999999999.999999 in minor units)
 * - docs/BACKEND-DECISIONS.md § 2 (Moving weighted-average valuation, exact 6 decimal places)
 */

import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';
import { divideHalfUp } from './money.util.js';

// 14 integer digits + 6 decimal digits = 20 total precision digits
const UNIT_COST_REGEX = /^(0|[1-9]\d{0,13})(\.\d{1,6})?$/;
const UNIT_COST_SCALE = 6;
const UNIT_COST_MULTIPLIER = 1000000n; // 10^6
const MAX_SCALED_UNIT_COST = 99999999999999999999n; // 99999999999999.999999 * 10^6

/**
 * Parses UnitCost string into scaled BigInt (scaled by 10^6).
 * Example: "75000.000000" -> 75000000000n
 */
export function parseUnitCost(value: string): bigint {
  if (typeof value !== 'string' || !UNIT_COST_REGEX.test(value)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid UnitCost format: must be decimal string with <= 6 fractional digits and <= 14 integer digits, received ${String(value)}`,
      details: [
        {
          field: 'unitCost',
          code: 'INVALID_FORMAT',
          message: 'Invalid unit cost format',
        },
      ],
    });
  }

  const [intPart, fracPart = ''] = value.split('.');
  const paddedFrac = fracPart.padEnd(UNIT_COST_SCALE, '0');
  const scaled = BigInt(intPart + paddedFrac);

  if (scaled > MAX_SCALED_UNIT_COST) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `UnitCost exceeds maximum allowable precision limit: ${value}`,
      details: [
        { field: 'unitCost', code: 'OVERFLOW', message: 'Unit cost overflow' },
      ],
    });
  }

  return scaled;
}

/**
 * Formats a scaled BigInt back into canonical UnitCost string with exact 6 decimal places.
 * Example: 75000000000n -> "75000.000000"
 */
export function formatUnitCost(scaled: bigint): string {
  if (scaled < 0n || scaled > MAX_SCALED_UNIT_COST) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Cannot format out-of-bounds UnitCost: ${scaled.toString()}`,
      details: [
        { field: 'unitCost', code: 'OVERFLOW', message: 'Unit cost overflow' },
      ],
    });
  }

  const intPart = scaled / UNIT_COST_MULTIPLIER;
  const fracPart = scaled % UNIT_COST_MULTIPLIER;
  const fracStr = fracPart.toString().padStart(UNIT_COST_SCALE, '0');

  return `${intPart.toString()}.${fracStr}`;
}

/**
 * Computes moving weighted average cost (WAC) with exact half-up rounding to 6 decimal places:
 * newWac = (oldUnits * oldWac + receivedUnits * unitCost) / (oldUnits + receivedUnits)
 */
export function calculateWeightedAverageCost(
  oldUnits: number | bigint,
  oldWac: string,
  receivedUnits: number | bigint,
  receivedUnitCost: string,
): string {
  const oUnits = BigInt(oldUnits);
  const rUnits = BigInt(receivedUnits);

  if (oUnits < 0n || rUnits <= 0n) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Invalid quantities for weighted average cost calculation',
      details: [
        {
          field: 'units',
          code: 'INVALID_QUANTITY',
          message: 'Quantities must be positive',
        },
      ],
    });
  }

  const oWacScaled = parseUnitCost(oldWac);
  const rCostScaled = parseUnitCost(receivedUnitCost);

  const totalUnits = oUnits + rUnits;
  const totalValueScaled = oUnits * oWacScaled + rUnits * rCostScaled;

  const newWacScaled = divideHalfUp(totalValueScaled, totalUnits);
  return formatUnitCost(newWacScaled);
}

/**
 * Multiplies an integer quantity by a UnitCost, returning integer minor units with half-up rounding.
 * totalMinor = round((quantity * unitCostScaled) / 10^6)
 */
export function computeTotalCostMinor(
  quantity: number | bigint,
  unitCost: string,
): string {
  const qty = BigInt(quantity);
  if (qty < 0n) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Quantity cannot be negative for cost computation',
      details: [
        {
          field: 'quantity',
          code: 'INVALID_QUANTITY',
          message: 'Quantity cannot be negative',
        },
      ],
    });
  }

  const costScaled = parseUnitCost(unitCost);
  const totalScaled = qty * costScaled;
  const totalMinor = divideHalfUp(totalScaled, UNIT_COST_MULTIPLIER);

  return totalMinor.toString();
}

/**
 * Calculates conservative cumulative COGS reversal across multiple partial returns.
 * Guarantees that sum(reversedCogs) == totalOriginalCogs when all units are returned.
 * Formula:
 * cogsTarget(Q) = round((Q * totalOriginalCogs) / originalDeliveredQty)
 * deltaCogs_k = cogsTarget(priorReturnedQty + incrementalQty) - cogsTarget(priorReturnedQty)
 */
export function calculatePartialReturnCogsReversal(params: {
  originalDeliveredQty: number | bigint;
  totalOriginalCogsMinor: number | bigint;
  priorReturnedQty: number | bigint;
  incrementalReturnedQty: number | bigint;
}): bigint {
  const qOrig = BigInt(params.originalDeliveredQty);
  const totalCogs = BigInt(params.totalOriginalCogsMinor);
  const qPrior = BigInt(params.priorReturnedQty);
  const qInc = BigInt(params.incrementalReturnedQty);

  if (qOrig <= 0n) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Original delivered quantity must be positive',
    });
  }
  if (qPrior < 0n || qInc < 0n || qPrior + qInc > qOrig) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Returned quantity cannot exceed original delivered quantity',
    });
  }
  if (qInc === 0n) return 0n;

  const targetCogs = (qty: bigint): bigint => {
    if (qty === 0n) return 0n;
    if (qty === qOrig) return totalCogs;
    return divideHalfUp(qty * totalCogs, qOrig);
  };

  const priorTarget = targetCogs(qPrior);
  const newTarget = targetCogs(qPrior + qInc);

  return newTarget - priorTarget;
}

