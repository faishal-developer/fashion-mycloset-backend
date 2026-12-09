/**
 * Shipment Domain Types & Contract Definitions (FUL-001)
 *
 * Governed by:
 * - task-backlog.md#ful-001
 * - API SPECIFICATION.md §§ 2.1, 11.1, 11.2
 * - TECHNICAL SPECIFICATION.md §§ 9, 10
 * - docs/BACKEND-DECISIONS.md §§ 1, 2, 9
 * - ERD.schema.json / 0007_fulfillment_settlement_domain.sql
 */

export type ShipmentStatus =
  | 'pending'
  | 'booked'
  | 'shipped'
  | 'out_for_delivery'
  | 'delivered'
  | 'failed_delivery'
  | 'returned'
  | 'cancelled';

export interface ShipmentRecord {
  id: string;
  order_id: string;
  courier: string;
  merchant_account: string;
  booking_key: string;
  tracking_number: string | null;
  status: ShipmentStatus;
  delivery_cost_minor: string;
  cod_expected_minor: string;
  shipped_at: string | Date | null;
  delivered_at: string | Date | null;
  delivery_cost_posted_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface ShipmentItemRecord {
  id: string;
  shipment_id: string;
  order_item_id: string;
  quantity: number;
  unit_cost: string | null;
  merchandise_minor: string;
  discount_minor: string;
  tax_minor: string;
  delivery_revenue_minor: string;
  created_at: string | Date;
}

export interface ShipmentItemInput {
  orderItemId: string;
  quantity: number;
}

export interface ShipmentInput {
  courier: string;
  items: ShipmentItemInput[];
  merchantAccount?: string;
  trackingNumber?: string;
  deliveryCostMinor?: string;
  codExpectedMinor?: string;
}

export interface ShipmentPatch {
  courier?: string;
  merchantAccount?: string;
  trackingNumber?: string;
  deliveryCostMinor?: string;
  reason: string;
}

export interface ShipmentItemView {
  id: string;
  shipmentId: string;
  orderItemId: string;
  quantity: number;
  merchandiseMinor: string;
  discountMinor: string;
  taxMinor: string;
  deliveryRevenueMinor: string;
  unitCost: string | null;
  skuSnapshot?: string;
  nameSnapshot?: string;
}

export interface ShipmentView {
  id: string;
  orderId: string;
  courier: string;
  merchantAccount: string;
  bookingKey: string;
  trackingNumber: string | null;
  status: ShipmentStatus;
  deliveryCostMinor: string;
  effectiveDeliveryCostMinor: string;
  deliveryCostPostedAt: string | null;
  codExpectedMinor: string;
  shippedAt: string | null;
  deliveredAt: string | null;
  items: ShipmentItemView[];
  createdAt: string;
  updatedAt: string;
}

export interface ShipmentListQuery {
  limit?: number;
  cursor?: string;
  orderId?: string;
  status?: ShipmentStatus;
  courier?: string;
}
