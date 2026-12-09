/**
 * PAY-001: Payment and COD Collection Domain Types and Contracts.
 * Conforms to API SPECIFICATION.md § 11.2 and ERD.schema.json (payment_attempts).
 */

export interface PaymentAttemptRecord {
  id: string;
  order_id: string;
  method: 'cod' | 'digital';
  provider: string;
  merchant_account: string;
  provider_reference: string | null;
  idempotency_key: string;
  amount_minor: bigint;
  captured_minor: bigint;
  currency: string;
  status:
    | 'initiated'
    | 'pending'
    | 'captured'
    | 'partially_captured'
    | 'failed'
    | 'cancelled'
    | 'uncertain';
  captured_at: Date | null;
  updated_at: Date;
  created_at: Date;
}

export interface CodCollectionInput {
  amountMinor: string;
  collectedAt: string;
  reference: string;
  reason: string;
}

export interface CodCollectionView {
  id: string;
  orderId: string;
  method: 'cod';
  status: string;
  amountMinor: string;
  capturedMinor: string;
  capturedAt: string | null;
  reference: string | null;
  currency: 'BDT';
  createdAt: string;
}

export interface OrderPaymentProjection {
  paymentStatus:
    | 'unpaid'
    | 'pending'
    | 'paid'
    | 'partially_paid'
    | 'partially_refunded'
    | 'refunded'
    | 'failed';
  recognizedPayableMinor: string;
  economicCreditMinor: string;
  collectedMinor: string;
  refundedMinor: string;
  outstandingReceivableMinor: string;
  refundableLiabilityMinor: string;
}

export interface CodCollectionResult {
  paymentView: CodCollectionView;
  orderETag: string;
  isReplay: boolean;
  projection: OrderPaymentProjection;
}

export interface PaymentListQuery {
  limit?: number;
  cursor?: string;
}

/**
 * Derives coarse order payment status per BACKEND-DECISIONS.md § 1:
 *   refunded for R > 0 and N = 0 and S = 0
 *   partially_refunded for R > 0 and (N > 0 or S > 0)
 *   pending for D = 0
 *   unpaid for D > 0 and N = 0
 *   partially_paid for 0 < N < S
 *   paid for N >= S with D > 0
 */
export function derivePaymentStatus(
  D: bigint,
  S: bigint,
  N: bigint,
  R: bigint,
): OrderPaymentProjection['paymentStatus'] {
  if (R > 0n) {
    if (N === 0n && S === 0n) {
      return 'refunded';
    }
    return 'partially_refunded';
  }

  if (D === 0n) {
    return 'pending';
  }

  if (D > 0n && N === 0n) {
    return 'unpaid';
  }

  if (N > 0n && N < S) {
    return 'partially_paid';
  }

  if (N >= S && D > 0n) {
    return 'paid';
  }

  return 'unpaid';
}
