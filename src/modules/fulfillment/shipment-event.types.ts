import type { ShipmentStatus } from './shipment.types.js';

export interface ShipmentEventRecord {
  id: string;
  shipment_id: string;
  event_key: string;
  status: ShipmentStatus;
  description: string | null;
  occurred_at: string;
  created_at: string;
}

export interface ShipmentEventInput {
  status: ShipmentStatus;
  occurredAt: string;
  description?: string | null;
}

export interface ShipmentEventView {
  id: string;
  shipmentId: string;
  eventKey: string;
  status: ShipmentStatus;
  description: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface ShipmentEventListQuery {
  limit?: number;
  cursor?: string;
  sortOrder?: 'asc' | 'desc';
}
