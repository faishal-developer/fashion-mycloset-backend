/**
 * PAY-002: Refund Domain Types, Contracts and DTOs.
 * Conforms to API SPECIFICATION.md § 11.3 and ERD.schema.json (refunds, refund_items).
 */

export type RefundStatus =
  | 'requested'
  | 'approved'
  | 'submitted'
  | 'succeeded'
  | 'failed'
  | 'uncertain'
  | 'rejected'
  | 'cancelled';

export interface RefundRecord {
  id: string;
  order_id: string;
  payment_attempt_id: string;
  order_credit_id: string;
  return_id: string | null;
  requested_by_staff_id: string;
  idempotency_key: string;
  provider_reference: string | null;
  merchandise_minor: bigint;
  delivery_minor: bigint;
  tax_minor: bigint;
  total_minor: bigint;
  status: RefundStatus;
  reason: string;
  completed_at: Date | null;
  updated_at: Date;
  created_at: Date;
}

export interface RefundItemRecord {
  id: string;
  refund_id: string;
  order_item_id: string;
  quantity: number;
  merchandise_minor: bigint;
  tax_minor: bigint;
  created_at: Date;
}

export interface RefundItemInput {
  orderItemId: string;
  quantity: number;
  merchandiseMinor: string;
  taxMinor: string;
}

export interface RefundInput {
  orderCreditId: string;
  paymentAttemptId: string;
  reason: string;
  items: RefundItemInput[];
  returnId?: string | null;
  deliveryMinor?: string;
  approveNow?: boolean;
}

export interface ApproveRefundInput {
  reason: string;
}

export interface RefundListQuery {
  cursor?: string;
  limit?: number;
  status?: RefundStatus;
  orderId?: string;
}

export interface RefundItemView {
  id: string;
  refundId: string;
  orderItemId: string;
  quantity: number;
  merchandiseMinor: string;
  taxMinor: string;
  createdAt: string;
}

export interface RefundView {
  id: string;
  orderId: string;
  orderCreditId: string;
  paymentAttemptId: string;
  returnId: string | null;
  items: RefundItemView[];
  merchandiseMinor: string;
  deliveryMinor: string;
  taxMinor: string;
  totalMinor: string;
  status: RefundStatus;
  reason: string;
  reference: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RefundCreationResult {
  refundView: RefundView;
  orderETag: string;
  isReplay: boolean;
}

export interface RefundApprovalResult {
  refundView: RefundView;
  refundETag: string;
}

export interface CancelRefundInput {
  reason: string;
}

export interface RejectRefundInput {
  reason: string;
}

export interface RecordRefundFailureInput {
  reference: string;
  reason: string;
}

export interface RefundCompletionInput {
  reference: string;
  completedAt: string;
  reason: string;
}

export interface RefundActionResult {
  refundView: RefundView;
  refundETag: string;
}
