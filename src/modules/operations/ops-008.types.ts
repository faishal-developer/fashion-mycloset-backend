/**
 * OPS-008: Maintenance gate before backend and public caches types.
 * Strictly conforms to:
 * - BRD.md § 21
 * - TECHNICAL SPECIFICATION.md § 16.2
 * - API SPECIFICATION.md § 14.3
 */

export type MaintenanceScope = 'full' | 'checkout_only';
export type GateStatus = 'active' | 'inactive' | 'verifying';

export interface MaintenanceInput {
  readonly enabled: boolean;
  readonly scope: MaintenanceScope;
  readonly reason: string;
  readonly noticeKey: string;
  readonly plannedReopeningAt?: string | null;
}

export interface MaintenanceState {
  readonly enabled: boolean;
  readonly scope: MaintenanceScope;
  readonly reason: string;
  readonly noticeKey: string;
  readonly plannedReopeningAt: string | null;
  readonly revision: number;
  readonly effectiveAt: string;
  readonly gateStatus: GateStatus;
  readonly affectedSurfaces: string[];
}

export interface RequestBlockResult {
  readonly blocked: boolean;
  readonly retryAfterSeconds: number;
  readonly noticeKey: string;
  readonly plannedReopeningAt: string | null;
  readonly message: string;
}

export interface ReadinessCheckResult {
  readonly ready: boolean;
  readonly components: {
    readonly database: boolean;
    readonly jobs: boolean;
    readonly storage: boolean;
  };
  readonly reason?: string;
}
