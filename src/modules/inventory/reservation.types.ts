/**
 * Stock Reservation Types & Interfaces
 * Governed by ERD.schema.json, 0008_stock_engagement_domain.sql, and task-backlog.md#inv-002.
 */

import type { RESERVATION_STATUSES } from './reservation.constants.js';

export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export interface ReserveItemInput {
  readonly orderItemId: string;
  readonly variantId: string;
  readonly quantity: number;
}

export interface ConsumeReservationInput {
  readonly reservationId: string;
  readonly shipmentItemId: string;
  readonly quantityToConsume: number;
  readonly frozenUnitCost: string;
  readonly operationKey: string;
  readonly actorStaffId?: string | null;
}

export interface StockReservationRecord {
  id: string;
  order_item_id: string;
  variant_id: string;
  quantity: number;
  status: ReservationStatus;
  expires_at: Date | null;
  operation_key: string;
  released_at: Date | null;
  consumed_at: Date | null;
  updated_at: Date;
  created_at: Date;
}
