export type ReturnKind = 'return' | 'exchange' | 'failed_delivery';

export type ReturnStatus =
  | 'requested'
  | 'approved'
  | 'in_transit'
  | 'received'
  | 'inspected'
  | 'closed'
  | 'rejected';

export type ReturnDisposition =
  'pending' | 'quarantine' | 'sellable' | 'damaged' | 'mixed' | 'rejected';

export interface ReturnRecord {
  id: string;
  order_id: string;
  requested_by_customer_id: string | null;
  handled_by_staff_id: string | null;
  replacement_order_id: string | null;
  kind: ReturnKind;
  status: ReturnStatus;
  reason: string;
  received_at: string | Date | null;
  updated_at: string | Date;
  created_at: string | Date;
}

export interface ReturnItemRecord {
  id: string;
  return_id: string;
  order_item_id: string;
  shipment_item_id: string;
  requested_quantity: number;
  received_quantity: number;
  sellable_quantity: number;
  damaged_quantity: number;
  waived_quantity: number;
  disposition: ReturnDisposition;
  inspected_at: string | Date | null;
  created_at: string | Date;
}

export interface ReturnItemInput {
  shipmentItemId: string;
  quantity: number;
}

export interface ReturnInput {
  kind: ReturnKind;
  reason: string;
  items: ReturnItemInput[];
}

export interface ReturnTransitionInput {
  nextStatus: 'approved' | 'in_transit' | 'closed' | 'rejected';
  reason: string;
}

export interface ReturnItemView {
  id: string;
  returnId: string;
  orderItemId: string;
  shipmentItemId: string;
  requestedQuantity: number;
  receivedQuantity: number;
  waivedQuantity: number;
  sellableQuantity: number;
  damagedQuantity: number;
  disposition: ReturnDisposition;
  inspectedAt: string | null;
  createdAt: string;
  unitCostMinor?: number | null;
}

export interface ReturnView {
  id: string;
  orderId: string;
  kind: ReturnKind;
  status: ReturnStatus;
  reason: string;
  items: ReturnItemView[];
  receivedAt: string | null;
  replacementOrderId: string | null;
  updatedAt: string;
  createdAt: string;
}

export interface ReturnListQuery {
  cursor?: string;
  limit?: number;
  status?: ReturnStatus;
  orderId?: string;
}

export interface ReturnCreationResult {
  returnView: ReturnView;
  etag: string;
  isReplay: boolean;
}

export interface ReturnTransitionResult {
  returnView: ReturnView;
  etag: string;
}

export interface ReturnReceiptItemInput {
  returnItemId: string;
  receivedQuantity: number;
}

export interface ReturnReceiptInput {
  items: ReturnReceiptItemInput[];
  occurredAt: string;
  reason: string;
}

export interface ReturnFinalizeItemInput {
  returnItemId: string;
  waivedQuantity: number;
}

export interface ReturnFinalizeInput {
  items: ReturnFinalizeItemInput[];
  reason: string;
}

export interface ReturnReceiptResult {
  returnView: ReturnView;
  etag: string;
  isReplay: boolean;
}

export interface ReturnFinalizeResult {
  returnView: ReturnView;
  etag: string;
  isReplay: boolean;
}

export interface InspectionItemInput {
  returnItemId: string;
  sellableQuantity: number;
  damagedQuantity: number;
}

export interface InspectionInput {
  items: InspectionItemInput[];
  reason: string;
}

export interface ReturnInspectionResult {
  returnView: ReturnView;
  etag: string;
  isReplay: boolean;
}

export interface ValidateReplacementLinkageParams {
  returnId: string;
  quoteCustomerId?: string | null;
  quoteSubject?: string | null;
}

export interface LinkReplacementOrderParams {
  returnId: string;
  replacementOrderId: string;
  client?: any;
}
