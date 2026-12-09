/**
 * Inventory Domain Types & DTOs
 * Conforms to API SPECIFICATION.md § 11.4 and task-backlog.md#inv-001.
 */

import type { VALID_MOVEMENT_KINDS } from './inventory.constants.js';

export type StockMovementKind = (typeof VALID_MOVEMENT_KINDS)[number];

export interface StockReceiveInput {
  readonly quantity: number;
  readonly unitCost: string;
  readonly reason: string;
}

export interface StockAdjustmentInput {
  readonly sellableDelta: number;
  readonly quarantineDelta: number;
  readonly damagedDelta: number;
  readonly reason: string;
  readonly unitCost?: string;
}

export interface StockMovementView {
  readonly id: string;
  readonly variantId: string;
  readonly kind: StockMovementKind;
  readonly sellableDelta: number;
  readonly reservedDelta: number;
  readonly quarantineDelta: number;
  readonly damagedDelta: number;
  readonly unitCost?: string; // Exposed only with finance.view
  readonly reason: string;
  readonly occurredAt: string;
  readonly actorStaffId: string | null;
  readonly reversalOfId: string | null;
}

export interface InventoryView {
  readonly variantId: string;
  readonly productId: string;
  readonly sku: string;
  readonly title: string;
  readonly sellableOnHand: number;
  readonly reservedQuantity: number;
  readonly quarantineQuantity: number;
  readonly damagedQuantity: number;
  readonly availableQuantity: number;
  readonly lowStockThreshold: number;
  readonly isLowStock: boolean;
  readonly isStockout: boolean;
  readonly revision: number;
  readonly updatedAt: string;
  readonly weightedAverageCost?: string; // Exposed only with finance.view
}

export interface InventoryMovementsQuery {
  readonly cursor?: string;
  readonly limit?: number;
  readonly kind?: StockMovementKind;
  readonly from?: string;
  readonly to?: string;
}

export type InventoryAvailabilityFilter =
  'all' | 'in_stock' | 'low_stock' | 'out_of_stock';

export interface InventoryListQuery {
  readonly cursor?: string;
  readonly limit?: number;
  readonly q?: string;
  readonly categoryId?: string;
  readonly availability?: InventoryAvailabilityFilter;
}

export interface InventoryLowStockQuery {
  readonly cursor?: string;
  readonly limit?: number;
  readonly categoryId?: string;
  readonly stockoutOnly?: boolean;
}

export interface UpdateThresholdInput {
  readonly lowStockThreshold: number;
}

export interface StockReversalInput {
  readonly reason: string;
}

export interface InventoryBalanceRecord {
  id: string;
  variant_id: string;
  sellable_on_hand: number;
  reserved_quantity: number;
  quarantine_quantity: number;
  damaged_quantity: number;
  weighted_average_cost: string;
  revision: number | bigint;
  created_at: Date;
  updated_at: Date;
}

export interface StockMovementRecord {
  id: string;
  variant_id: string;
  reservation_id: string | null;
  shipment_item_id: string | null;
  return_item_id: string | null;
  reversal_of_id: string | null;
  actor_staff_id: string | null;
  operation_key: string;
  kind: StockMovementKind;
  sellable_delta: number;
  reserved_delta: number;
  quarantine_delta: number;
  damaged_delta: number;
  unit_cost: string;
  reason: string;
  occurred_at: Date;
  created_at: Date;
}
