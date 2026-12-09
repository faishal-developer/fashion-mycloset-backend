/**
 * Delivery Pricing and Weight Primitives
 * Strictly adhering to:
 * - docs/BACKEND-DECISIONS.md § 4 (Delivery methods, billable kg, rate calculation)
 * - API SPECIFICATION.md § 2.2
 */

import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';
import { parseMoney, formatMoney } from './money.util.js';

export interface WeightItem {
  quantity: number;
  weightGrams?: number | null;
}

/**
 * Computes billable kilograms as ceil(sum(quantity * weight_grams) / 1000), once per charged item group.
 * If requireWeights is true and any item has missing (null/undefined) weight, throws 422 WEIGHT_REQUIRED.
 */
export function computeBillableKg(
  items: WeightItem[],
  requireWeights = false,
): number {
  let totalWeightGrams = 0;

  for (const item of items) {
    if (item.quantity <= 0) {
      continue;
    }

    if (item.weightGrams === null || item.weightGrams === undefined) {
      if (requireWeights) {
        throw new DomainException(DOMAIN_ERROR_CODES.WEIGHT_REQUIRED, {
          message:
            'Missing item weight for rate calculation with per-kg charge',
          details: [
            {
              field: 'weightGrams',
              code: 'WEIGHT_REQUIRED',
              message: 'Item weight is required',
            },
          ],
        });
      }
      continue;
    }

    if (item.weightGrams < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item weight cannot be negative: ${item.weightGrams}`,
        details: [
          {
            field: 'weightGrams',
            code: 'INVALID_WEIGHT',
            message: 'Weight cannot be negative',
          },
        ],
      });
    }

    totalWeightGrams += item.quantity * item.weightGrams;
  }

  // ceil(totalWeightGrams / 1000)
  return Math.ceil(totalWeightGrams / 1000);
}

/**
 * Calculates delivery charge: base + (perKg * billableKg) + codFee.
 */
export function computeDeliveryCharge(
  baseMinor: string | bigint,
  perKgMinor: string | bigint,
  billableKg: number,
  codFeeMinor: string | bigint = 0n,
): string {
  const base = parseMoney(baseMinor);
  const perKg = parseMoney(perKgMinor);
  const codFee = parseMoney(codFeeMinor);

  if (billableKg < 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Billable kg cannot be negative',
      details: [
        {
          field: 'billableKg',
          code: 'INVALID_VALUE',
          message: 'Billable kg must be >= 0',
        },
      ],
    });
  }

  const weightCharge = perKg * BigInt(billableKg);
  const total = base + weightCharge + codFee;

  return formatMoney(total);
}
