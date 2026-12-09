/**
 * Shipment Cost Adjustment Domain Types & Contract Definitions (FUL-004)
 *
 * Governed by:
 * - task-backlog.md#ful-004
 * - docs/BACKEND-DECISIONS.md § 2 ("Stock valuation and posted shipment costs")
 * - API SPECIFICATION.md §§ 2.1–2.3, 11.2 ("Shipment cost-adjustment create/list")
 * - TECHNICAL SPECIFICATION.md §§ 9–10, 12.4 ("Posted shipment costs and adjustment conservation")
 * - ERD.schema.json / 0007_fulfillment_settlement_domain.sql (`shipment_cost_adjustments`)
 */

export interface ShipmentCostAdjustmentRecord {
  id: string;
  shipment_id: string;
  actor_staff_id: string;
  operation_key: string;
  delta_minor: string; // Stored as bigint in PG, represented as string in JS
  reason: string;
  posted_at: string | Date;
  created_at: string | Date;
}

export interface ShipmentCostAdjustmentInput {
  deltaMinor: string; // SignedMoney base-10 integer string, non-zero
  reason: string; // 1..500 characters
}

export interface ShipmentCostAdjustmentView {
  id: string;
  shipmentId: string;
  actorStaffId: string;
  operationKey: string;
  deltaMinor: string;
  reason: string;
  postedAt: string;
  createdAt: string;
}

export interface ShipmentCostAdjustmentListQuery {
  limit?: number; // default 20, max 50
  cursor?: string; // opaque base64 cursor
  sortOrder?: 'asc' | 'desc'; // default 'asc'
}

export interface RecordCostAdjustmentResult {
  isReplay: boolean;
  adjustment: ShipmentCostAdjustmentView;
  etag: string;
  effectiveDeliveryCostMinor: string;
}
