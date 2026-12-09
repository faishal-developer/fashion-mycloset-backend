/**
 * Financial Facts & Conservation Arithmetic Primitives
 * Strictly adhering to:
 * - docs/BACKEND-DECISIONS.md § 1 (Financial facts and conservation: F01–F04)
 * - architecture-decisions.md ADR-008 (Keep economic credits, cash refunds and remittances distinct)
 * - architecture-decisions.md ADR-009 (Valuation and physical returns)
 */

import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';
import { parseMoney, formatMoney } from './money.util.js';

export type PaymentProjectionStatus =
  | 'pending'
  | 'unpaid'
  | 'partially_paid'
  | 'paid'
  | 'partially_refunded'
  | 'refunded';

export interface FinancialConservationInput {
  /** Delivered recognized payable including tax (D) */
  deliveredPayableMinor: string | bigint;
  /** Signed posted economic credits (E), where 0 <= E <= D */
  postedCreditsMinor: string | bigint;
  /** Actual captured customer cash (C) */
  capturedCashMinor: string | bigint;
  /** Succeeded cash refunds (R), where 0 <= R <= C */
  succeededRefundsMinor: string | bigint;
}

export interface FinancialConservationOutput {
  /** Net recognized payable: S = D - E */
  netPayableMinor: string;
  /** Net captured customer cash: N = C - R */
  netCapturedCashMinor: string;
  /** Outstanding customer receivable: max(S - N, 0) */
  outstandingReceivableMinor: string;
  /** Refundable liability: max(N - S, 0) */
  refundableLiabilityMinor: string;
  /** Coarse payment projection enum status */
  projectionStatus: PaymentProjectionStatus;
}

/**
 * Calculates net payable S, net cash N, outstanding receivable, refundable liability,
 * and the coarse payment projection status.
 *
 * Mathematical rules:
 * - D = Delivered recognized payable
 * - E = Signed posted economic credits (0 <= E <= D)
 * - C = Actual captured customer cash
 * - R = Succeeded cash refunds (0 <= R <= C)
 * - S = D - E
 * - N = C - R
 * - outstandingReceivable = max(S - N, 0)
 * - refundableLiability = max(N - S, 0)
 */
export function calculateFinancialConservation(
  input: FinancialConservationInput,
): FinancialConservationOutput {
  const d = parseMoney(input.deliveredPayableMinor);
  const e = parseMoney(input.postedCreditsMinor);
  const c = parseMoney(input.capturedCashMinor);
  const r = parseMoney(input.succeededRefundsMinor);

  if (e > d) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Economic credits E (${e.toString()}) cannot exceed delivered payable D (${d.toString()})`,
      details: [
        {
          field: 'postedCreditsMinor',
          code: 'EXCEEDS_DELIVERED',
          message: 'Credits exceed payable',
        },
      ],
    });
  }

  if (r > c) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Succeeded refunds R (${r.toString()}) cannot exceed captured cash C (${c.toString()})`,
      details: [
        {
          field: 'succeededRefundsMinor',
          code: 'EXCEEDS_CAPTURED',
          message: 'Refunds exceed cash',
        },
      ],
    });
  }

  const s = d - e;
  const n = c - r;

  const outstandingReceivable = s > n ? s - n : 0n;
  const refundableLiability = n > s ? n - s : 0n;

  let projectionStatus: PaymentProjectionStatus;

  if (r > 0n) {
    if (n === 0n && s === 0n) {
      projectionStatus = 'refunded';
    } else {
      projectionStatus = 'partially_refunded';
    }
  } else {
    if (d === 0n) {
      projectionStatus = 'pending';
    } else if (d > 0n && n === 0n) {
      projectionStatus = 'unpaid';
    } else if (n > 0n && n < s) {
      projectionStatus = 'partially_paid';
    } else {
      // n >= s with d > 0
      projectionStatus = 'paid';
    }
  }

  return {
    netPayableMinor: formatMoney(s),
    netCapturedCashMinor: formatMoney(n),
    outstandingReceivableMinor: formatMoney(outstandingReceivable),
    refundableLiabilityMinor: formatMoney(refundableLiability),
    projectionStatus,
  };
}

/**
 * Validates whether a new refund reservation of `requestedAmountMinor` can be admitted,
 * given the current refundable liability and already active (live) reservations.
 *
 * Rules from BACKEND-DECISIONS § 1:
 * "Sum requested/approved/submitted/uncertain/succeeded amounts against the captured payment
 * and positive credit/item allocations; bound each new reservation by current order
 * refundable liability less live reservations."
 */
export function validateRefundReservationCapacity(params: {
  refundableLiabilityMinor: string | bigint;
  liveReservationsMinor: string | bigint;
  requestedAmountMinor: string | bigint;
}): {
  allowed: boolean;
  availableCapacityMinor: string;
  reason?: string;
} {
  const liability = parseMoney(params.refundableLiabilityMinor);
  const live = parseMoney(params.liveReservationsMinor);
  const requested = parseMoney(params.requestedAmountMinor);

  if (live > liability) {
    return {
      allowed: false,
      availableCapacityMinor: '0',
      reason: `Live reservations (${live.toString()}) exceed refundable liability (${liability.toString()})`,
    };
  }

  const available = liability - live;

  if (requested === 0n) {
    return {
      allowed: false,
      availableCapacityMinor: formatMoney(available),
      reason: 'Requested refund amount must be strictly greater than 0',
    };
  }

  if (requested > available) {
    return {
      allowed: false,
      availableCapacityMinor: formatMoney(available),
      reason: `Requested refund (${requested.toString()}) exceeds available capacity (${available.toString()})`,
    };
  }

  return {
    allowed: true,
    availableCapacityMinor: formatMoney(available),
  };
}
