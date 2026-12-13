/**
 * Health contracts strictly conforming to:
 * - API SPECIFICATION.md § 14.3 (Central errors, logging, maintenance, cache and backups)
 */

export interface LivenessView {
  readonly status: 'ok';
}

export type ReadinessStatus = 'ready' | 'degraded' | 'unavailable';

export interface DependencyStatus {
  readonly status: 'ready' | 'degraded' | 'unavailable';
  readonly message?: string;
  readonly latencyMs?: number;
}

export interface ReadinessView {
  readonly status: ReadinessStatus;
  readonly checkedAt: string;
  readonly dependencies: {
    readonly database: DependencyStatus;
    readonly redis?: DependencyStatus;
  };
}
