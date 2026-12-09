/**
 * OPS-011: Data Contracts and Types for Isolated Restore Drill & Protected Side Effect Recovery
 * Conforms to:
 * - Technical Specification §17.3
 * - API Specification §14.3
 * - ERD.schema.json & 0003_operations_domain.sql (backup_runs: restore_result, restored_test_at)
 */

export type RestoreDrillStatus =
  'pending' | 'in_progress' | 'succeeded' | 'failed';

export interface RestoreDrillInput {
  backupId: string;
  targetDatabaseUri?: string;
  pausedSideEffects?: string[];
  operatorId: string;
  reason: string;
}

export interface ControlTotalsVerification {
  ordersCount: number;
  totalOrderAmountMinor: number;
  inventorySkusCount: number;
  totalInventoryUnits: number;
  staffRolesCount: number;
  auditEventsCount: number;
  checksumVerified: boolean;
}

export interface SideEffectReconciliationResult {
  pausedEffectsCount: number;
  pausedEffectsList: string[];
  reconciledOrdersCount: number;
  reconciledPaymentsCount: number;
  blindReplayBlockedCount: number;
  dedupProofVerified: boolean;
}

export interface RestoreDrillResult {
  drillId: string;
  backupId: string;
  backupKey: string;
  status: RestoreDrillStatus;
  snapshotAt: string;
  restoredAt: string;
  durationMs: number;
  measuredRtoMinutes: number; // Measured recovery time
  measuredRpoHours: number; // Age of snapshot at rehearsal
  controlTotals: ControlTotalsVerification;
  sideEffectReconciliation: SideEffectReconciliationResult;
  readabilityStatus: 'healthy' | 'corrupt' | 'incompatible';
  targetDatabase: string; // Sanitized logical URI (never live production!)
  discrepancies: string[];
  operatorId: string;
  reason: string;
}
