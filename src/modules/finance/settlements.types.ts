/**
 * PAY-004: Immutable Remittance Sources and Settlement Allocation Conservation Types & Contracts
 *
 * Governed by:
 * - task-backlog.md#pay-004
 * - API SPECIFICATION.md § 13.2
 * - docs/BACKEND-DECISIONS.md § 1 (lines 25-26, 93)
 * - ERD.schema.json (settlements, settlement_allocations)
 */

export type SettlementStatus =
  'imported' | 'partially_matched' | 'matched' | 'disputed';

export interface SettlementRecord {
  id: string;
  provider: string;
  merchant_account: string;
  external_reference: string;
  currency: string;
  gross_minor: bigint;
  fees_minor: bigint;
  adjustments_minor: bigint;
  net_minor: bigint;
  settled_at: Date;
  status: SettlementStatus;
  created_at: Date;
  updated_at?: Date;
}

export interface SettlementAllocationRecord {
  id: string;
  settlement_id: string;
  payment_attempt_id: string;
  shipment_id: string | null;
  external_line_reference: string;
  gross_minor: bigint;
  fees_minor: bigint;
  adjustments_minor: bigint;
  net_minor: bigint;
  created_at: Date;
}

export interface SettlementInput {
  provider: string;
  merchantAccount: string;
  externalReference: string;
  grossMinor: string;
  feesMinor: string;
  adjustmentsMinor: string;
  netMinor: string;
  settledAt: string;
  currency?: string;
}

export interface SettlementAllocationInput {
  externalLineReference: string;
  paymentAttemptId: string;
  grossMinor: string;
  feesMinor: string;
  adjustmentsMinor: string;
  netMinor: string;
  shipmentId?: string;
}

export interface ReplaceAllocationsInput {
  allocations: SettlementAllocationInput[];
  reason: string;
}

export interface SettlementAllocationView {
  id: string;
  settlementId: string;
  paymentAttemptId: string;
  shipmentId: string | null;
  externalLineReference: string;
  grossMinor: string;
  feesMinor: string;
  adjustmentsMinor: string;
  netMinor: string;
  createdAt: string;
}

export interface SettlementUnmatchedTotals {
  grossMinor: string;
  feesMinor: string;
  adjustmentsMinor: string;
  netMinor: string;
}

export interface SettlementView {
  id: string;
  provider: string;
  merchantAccount: string;
  externalReference: string;
  currency: 'BDT';
  grossMinor: string;
  feesMinor: string;
  adjustmentsMinor: string;
  netMinor: string;
  settledAt: string;
  status: SettlementStatus;
  allocations: SettlementAllocationView[];
  unmatchedTotals: SettlementUnmatchedTotals;
  createdAt: string;
}

export interface SettlementListQuery {
  status?: SettlementStatus;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  cursor?: string;
}

export interface SettlementCreationResult {
  settlementView: SettlementView;
  settlementETag: string;
  isReplay?: boolean;
}

export interface SettlementReplaceAllocationsResult {
  settlementView: SettlementView;
  settlementETag: string;
}
