export interface CustomerOrderItemView {
  id: string;
  variantId: string;
  productId: string;
  title: string;
  sku: string;
  quantity: number;
  unitPriceMinor: string;
  lineSubtotalMinor: string;
}

export interface CustomerOrderAddressView {
  recipientName: string;
  phone: string;
  countryCode: string;
  district: string;
  area: string;
  addressLine: string;
  districtCode: string | null;
  areaCode: string | null;
}

export interface CustomerOrderDiscountView {
  title: string;
  amountMinor: string;
}

export interface CustomerOrderDetail {
  id: string;
  publicNumber: string;
  fulfillmentStatus: string;
  paymentStatus: string;
  payableMinor: string;
  currency: 'BDT';
  itemCount: number;
  placedAt: string;
  items: CustomerOrderItemView[];
  deliveryAddress: CustomerOrderAddressView;
  appliedDiscounts: CustomerOrderDiscountView[];
  shippingMilestones: Array<{ status: string; occurredAt: string }>;
  allowedCustomerActions: Array<'track' | 'contact_support'>;
}

export interface CustomerOrderSummary {
  id: string;
  publicNumber: string;
  fulfillmentStatus: string;
  paymentStatus: string;
  payableMinor: string;
  currency: 'BDT';
  itemCount: number;
  placedAt: string;
}

export interface OrderClaimInput {
  publicNumber: string;
  receiptToken: string;
}

export interface SupportOrderClaimInput {
  orderId: string;
  method: 'receipt_proof' | 'support_review';
  reason: string;
  evidenceSummary: string;
}

export interface GuestOrderClaimRecord {
  id: string;
  order_id: string;
  customer_id: string;
  verified_contact_hash: string;
  verified_at: string;
  created_at: string;
}

export interface PublicOrderStatus {
  publicNumber: string;
  status:
    | 'pending'
    | 'confirmed'
    | 'processing'
    | 'packed'
    | 'shipped'
    | 'out_for_delivery'
    | 'delivered'
    | 'cancelled'
    | 'returned';
  statusUpdatedAt: string;
}

export interface InvoiceBusinessInfo {
  name: string;
  legalName: string;
  vatRegistrationNumber: string;
  tin: string;
  address: string;
  contactPhone: string;
  contactEmail: string;
  website: string;
}

export interface InvoiceReference {
  invoiceNumber: string;
  orderId: string;
  publicNumber: string;
  invoiceDate: string;
  placedAt: string;
}

export interface InvoicePartyInfo {
  id: string | null;
  displayName: string | null;
  shippingAddress: CustomerOrderAddressView;
  billingAddress?: CustomerOrderAddressView;
}

export interface InvoiceLineItem {
  lineNumber: number;
  sku: string;
  name: string;
  options: Record<string, string>;
  quantity: number;
  unitPriceMinor: string;
  lineSubtotalMinor: string;
  discountMinor: string;
  taxMinor: string;
  lineTotalMinor: string;
}

export interface InvoiceTotals {
  subtotalMinor: string;
  discountMinor: string;
  deliveryMinor: string;
  taxMinor: string;
  payableMinor: string;
  currency: 'BDT';
}

export interface InvoicePaymentInfo {
  paymentMethod: 'cod';
  paymentStatus: string;
  isPaid: boolean;
  collectedMinor: string;
  outstandingMinor: string;
  note: string;
}

export interface InvoiceCreditEntry {
  id: string;
  amountMinor: string;
  direction: string;
  reason?: string;
}

export interface InvoiceView {
  business: InvoiceBusinessInfo;
  reference: InvoiceReference;
  customer: InvoicePartyInfo;
  items: InvoiceLineItem[];
  totals: InvoiceTotals;
  payment: InvoicePaymentInfo;
  credits: InvoiceCreditEntry[];
}

export interface AdminOrderSummary {
  id: string;
  publicNumber: string;
  customerDisplayName: string | null;
  customerId: string | null;
  placedAsGuest: boolean;
  fulfillmentStatus: string;
  paymentStatus: string;
  itemCount: number;
  payableMinor: string;
  currency: 'BDT';
  placedAt: string;
  revision: number | string;
}

export interface AdminOrderItemView {
  id: string;
  variantId: string;
  productId: string;
  categoryId: string;
  lineNumber: number;
  sku: string;
  name: string;
  options: Record<string, unknown>;
  quantity: number;
  unitPriceMinor: string;
  lineSubtotalMinor: string;
  discountMinor: string;
  taxMinor: string;
  lineTotalMinor: string;
  returnedQuantity: number;
  unitCost?: string; // Present ONLY if staff has 'finance.view'
  createdAt: string;
}

export interface AdminOrderDetail extends AdminOrderSummary {
  items: AdminOrderItemView[];
  addresses: {
    shipping: CustomerOrderAddressView;
    billing?: CustomerOrderAddressView;
  };
  discounts: CustomerOrderDiscountView[];
  costBasisSnapshot?: Record<string, unknown>; // Present ONLY if staff has 'finance.view'
  allowedTransitions: string[];
  transitionHistory: Array<{
    id: string;
    dimension: string;
    previousStatus: string | null;
    nextStatus: string;
    reason: string;
    occurredAt: string;
    actorStaffId?: string | null;
  }>;
  shipmentsSummary: Array<{
    id: string;
    courier: string;
    trackingNumber: string | null;
    status: string;
    shippedAt: string | null;
    deliveredAt: string | null;
  }>;
  collectionsSummary: Array<{
    id: string;
    amountMinor: string;
    status: string;
    capturedAt: string | null;
  }>;
  returnsSummary: Array<{ id: string; status: string; createdAt: string }>;
  creditsSummary: Array<{
    id: string;
    amountMinor: string;
    direction: string;
    createdAt: string;
  }>;
  refundsSummary: Array<{
    id: string;
    amountMinor: string;
    status: string;
    createdAt: string;
  }>;
}

export interface CustomerOrderQuery {
  cursor?: string;
  limit?: number;
  status?: string;
  from?: string;
  to?: string;
}

export interface AdminOrderQuery {
  cursor?: string;
  limit?: number;
  q?: string;
  fulfillmentStatus?: string;
  paymentStatus?: string;
  customerId?: string;
  dateBasis?: 'placed' | 'delivered' | 'collected';
  from?: string;
  to?: string;
}

export interface OrderTransitionInput {
  nextStatus: 'confirmed' | 'processing' | 'packed' | 'cancelled';
  reason: string;
  operationKey: string;
}

export interface OrderStatusEventView {
  id: string;
  orderId: string;
  dimension: 'fulfillment' | 'payment' | 'return';
  previousStatus: string | null;
  nextStatus: string;
  reason: string;
  occurredAt: string;
  actorStaffId?: string | null;
}

export interface OrderHistoryQuery {
  cursor?: string;
  limit?: number;
}
