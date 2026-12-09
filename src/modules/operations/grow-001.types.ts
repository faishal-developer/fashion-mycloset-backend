/**
 * GROW-001 Data Contracts: Operational Telemetry, Growth Triggers, and Architectural Decision Thresholds.
 * Conforms to TECHNICAL SPECIFICATION.md § 20.1, BRD §§ 23–25, and architecture-decisions.md (ADR-014).
 */

export interface SystemTelemetrySnapshot {
  readonly timestamp: string;
  readonly processRssBytes: number;
  readonly heapUsedBytes: number;
  readonly hostMemoryLimitBytes: number;
  readonly dbPoolActiveCount: number;
  readonly dbPoolWaitingCount: number;
  readonly dbPoolWaitAvgMs: number;
  readonly diskUsedBytes: number;
  readonly diskTotalBytes: number;
  readonly lastNightlyJobDurationMs?: number;
  readonly lastNightlyJobCompletionDhakaHour?: number;
}

export type GrowthTriggerSeverity = 'nominal' | 'warning' | 'breach';

export interface GrowthTriggerAlert {
  readonly metric: 'memory' | 'db_pool' | 'disk' | 'job_window';
  readonly severity: GrowthTriggerSeverity;
  readonly observedValue: number;
  readonly thresholdValue: number;
  readonly message: string;
  readonly recommendedMinimalIntervention: string;
  readonly adrRequired: boolean;
}

export interface GrowthEvaluationReport {
  readonly evaluatedAt: string;
  readonly overallStatus: GrowthTriggerSeverity;
  readonly alerts: readonly GrowthTriggerAlert[];
  readonly scalingRecommended: boolean;
  readonly governanceNote: string;
}

export interface FutureGatewayWebhookPayload {
  readonly gatewayName: 'bkash' | 'nagad' | 'sslcommerz';
  readonly merchantId: string;
  readonly orderNumber: string;
  readonly paymentReference: string;
  readonly amountMinor: string;
  readonly currency: 'BDT';
  readonly signature: string;
  readonly timestamp: number;
  readonly nonce: string;
}

export interface WebhookValidationResult {
  readonly isValid: boolean;
  readonly failureReason?: string;
}
