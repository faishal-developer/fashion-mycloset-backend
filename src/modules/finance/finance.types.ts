export type OrderCreditDirection = 'credit' | 'reversal';

export interface OrderCreditRecord {
  id: string;
  order_id: string;
  return_id: string | null;
  posted_by_staff_id: string;
  idempotency_key: string;
  direction: OrderCreditDirection;
  reversal_of_id: string | null;
  merchandise_minor: string | bigint;
  tax_minor: string | bigint;
  delivery_minor: string | bigint;
  total_minor: string | bigint;
  sign?: number; // 1 for credit, -1 for reversal
  reason: string;
  posted_at: string | Date;
  created_at: string | Date;
}

export interface OrderCreditItemRecord {
  id: string;
  credit_id: string;
  order_item_id: string;
  return_item_id: string | null;
  quantity: number;
  merchandise_minor: string | bigint;
  tax_minor: string | bigint;
  created_at: string | Date;
}

export interface OrderCreditItemInput {
  orderItemId: string;
  returnItemId?: string | null;
  quantity: number;
  merchandiseMinor: string;
  taxMinor: string;
}

export interface OrderCreditInput {
  reason: string;
  returnId?: string | null;
  deliveryMinor?: string;
  items: OrderCreditItemInput[];
}

export interface OrderCreditReversalInput {
  reason: string;
}

export interface OrderCreditItemView {
  id: string;
  creditId: string;
  orderItemId: string;
  returnItemId: string | null;
  quantity: number;
  merchandiseMinor: string;
  taxMinor: string;
  createdAt: string;
}

export interface OrderCreditView {
  id: string;
  orderId: string;
  returnId: string | null;
  direction: OrderCreditDirection;
  reversalOfId: string | null;
  items: OrderCreditItemView[];
  merchandiseMinor: string;
  taxMinor: string;
  deliveryMinor: string;
  totalMinor: string;
  reason: string;
  postedAt: string;
  createdAt: string;
}

export interface OrderCreditListQuery {
  cursor?: string;
  limit?: number;
}

export interface OrderCreditResult {
  creditView: OrderCreditView;
  etag: string;
  isReplay: boolean;
}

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
  status:
    | 'requested'
    | 'approved'
    | 'submitted'
    | 'succeeded'
    | 'failed'
    | 'uncertain'
    | 'rejected'
    | 'cancelled';
  reason: string;
  completed_at: Date | null;
  updated_at: Date;
  created_at: Date;
}
