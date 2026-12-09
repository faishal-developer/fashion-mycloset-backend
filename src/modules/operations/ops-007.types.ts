/**
 * OPS-007: Operational settings, incidents, audit reads and scoped operation status types.
 * Strictly conforms to:
 * - API SPECIFICATION.md §§ 14.3, 15
 * - TECHNICAL SPECIFICATION.md § 15
 * - docs/BACKEND-DECISIONS.md § 7
 * - ERD.schema.json (audit_events, error_groups, job_runs, outbox_events, report_exports)
 */

export const OPERATIONAL_LIMIT_KEYS = [
  'registrationContactPer15Min',
  'registrationNetworkPerHour',
  'loginIdentifierFailuresPer15Min',
  'loginNetworkFailuresPer15Min',
  'trackingNetworkPerMinute',
  'cartContextPerMinute',
  'quoteContextPerMinute',
  'placementContextPerMinute',
  'chatConversationPerMinute',
  'productRequestsContextPerHour',
  'analyticsSessionEventsPerMinute',
  'catalogNetworkPerMinute',
  'adminStaffPerMinute',
] as const;

export type OperationalLimitKey = (typeof OPERATIONAL_LIMIT_KEYS)[number];

/**
 * Launch default ceilings (the maximum values permitted).
 * Owner may only tighten (1..launchDefaultCeiling), never loosen security floors.
 */
export const LAUNCH_OPERATIONAL_LIMITS_CEILINGS: Readonly<
  Record<OperationalLimitKey, number>
> = {
  registrationContactPer15Min: 3,
  registrationNetworkPerHour: 10,
  loginIdentifierFailuresPer15Min: 5,
  loginNetworkFailuresPer15Min: 30,
  trackingNetworkPerMinute: 20,
  cartContextPerMinute: 60,
  quoteContextPerMinute: 10,
  placementContextPerMinute: 5,
  chatConversationPerMinute: 10,
  productRequestsContextPerHour: 5,
  analyticsSessionEventsPerMinute: 120,
  catalogNetworkPerMinute: 600,
  adminStaffPerMinute: 60,
};

export interface OperationalLimitsInput {
  readonly schemaVersion: 1;
  readonly limits: Partial<Record<OperationalLimitKey, number>>;
  readonly reason: string;
}

export interface OperationalLimits {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly effectiveAt: string;
  readonly limits: Record<OperationalLimitKey, number>;
  readonly deploymentOwned: {
    readonly maxDatabasePool: number;
    readonly heavyJobConcurrency: number;
    readonly maxRequestTimeoutMs: number;
    readonly globalHeavyExportSlots: number;
  };
  readonly reason: string;
}

export const APPROVED_LOG_MODULES = [
  'identity',
  'catalog',
  'marketing',
  'orders',
  'fulfillment',
  'finance',
  'operations',
  'analytics',
  'engagement',
  'platform',
] as const;

export type ApprovedLogModule = (typeof APPROVED_LOG_MODULES)[number];

export const APPROVED_LOG_SOURCES = [
  'backend-app',
  'database',
  'jobs',
  'outbox',
  'security',
] as const;

export type ApprovedLogSource = (typeof APPROVED_LOG_SOURCES)[number];

export interface ModuleLogLevel {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly debugExpiresAt?: string | null;
}

export interface QuietHoursConfig {
  readonly enabled: boolean;
  readonly start: string; // HH:mm
  readonly end: string; // HH:mm
  readonly timezone: string; // e.g. 'Asia/Dhaka'
}

export interface LoggingPolicyInput {
  readonly globalLevel: 'warn' | 'error' | 'info';
  readonly moduleLevels?: Partial<Record<ApprovedLogModule, ModuleLogLevel>>;
  readonly successfulReadSampleRate?: number; // 0..1
  readonly slowRequestMs?: number; // 100..10000
  readonly slowQueryMs?: number; // 50..5000
  readonly retentionDays?: number; // 1..30
  readonly byteCap?: number;
  readonly alertDestinations?: string[];
  readonly quietHours?: QuietHoursConfig;
  readonly reason: string;
}

export interface LoggingPolicy {
  readonly globalLevel: 'warn' | 'error' | 'info';
  readonly moduleLevels: Record<string, ModuleLogLevel>;
  readonly successfulReadSampleRate: number;
  readonly slowRequestMs: number;
  readonly slowQueryMs: number;
  readonly retentionDays: number;
  readonly byteCap: number;
  readonly alertDestinations: string[];
  readonly quietHours: QuietHoursConfig;
  readonly providerOwned: {
    readonly proxyAccessLogging: string;
    readonly stdoutJsonStructured: string;
    readonly centralRedaction: string;
  };
  readonly revision: number;
  readonly appliedAt: string;
  readonly reason: string;
}

export type ErrorSeverity = 'warn' | 'error' | 'fatal';
export type ErrorGroupStatus = 'open' | 'acknowledged' | 'resolved' | 'ignored';

export interface ErrorGroupView {
  readonly id: string;
  readonly fingerprint: string;
  readonly service: string;
  readonly module: string;
  readonly errorCode: string;
  readonly severity: ErrorSeverity;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly occurrenceCount: number;
  readonly sampleRedacted: Record<string, unknown>;
  readonly status: ErrorGroupStatus;
  readonly assignedStaffId: string | null;
  readonly resolvedAt: string | null;
  readonly createdAt: string;
}

export interface ErrorGroupPatch {
  readonly status?: ErrorGroupStatus;
  readonly assignedStaffId?: string | null;
  readonly reason: string;
}

export interface SanitizedLogEntry {
  readonly timestamp: string;
  readonly severity: string;
  readonly service: string;
  readonly module: string;
  readonly code: string;
  readonly requestId: string;
  readonly jobRunId?: string;
  readonly durationMs?: number;
  readonly messageRedacted: string;
}

export interface AuditEventView {
  readonly id: string;
  readonly actorUserId: string | null;
  readonly actorSnapshot: Record<string, unknown>;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceIdentity: string;
  readonly beforeRedacted: Record<string, unknown> | null;
  readonly afterRedacted: Record<string, unknown> | null;
  readonly reason: string | null;
  readonly correlationId: string;
  readonly occurredAt: string;
}

export type OperationCanonicalStatus =
  'queued' | 'processing' | 'completed' | 'failed';

export interface OperationView {
  readonly id: string;
  readonly kind: string;
  readonly status: OperationCanonicalStatus;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly errorCode: string | null;
  readonly progress?: Record<string, unknown>;
}

export interface AlertTriggerEvaluation {
  readonly trigger: string;
  readonly severity: 'warning' | 'error' | 'critical';
  readonly message: string;
  readonly evaluatedAt: string;
  readonly runbookUrl: string;
  readonly quietWindowBypassed: boolean;
  readonly active: boolean;
}

export interface OperationsSummary {
  readonly observedAt: string;
  readonly capacityState:
    'NORMAL' | 'WARNING' | 'DEFERRED' | 'CRITICAL' | 'EXHAUSTED';
  readonly memory: {
    readonly rssBytes: number;
    readonly heapUsedBytes: number;
    readonly heapTotalBytes: number;
    readonly systemRssUnavailable: boolean;
  };
  readonly storage: {
    readonly totalBytes: number;
    readonly usedBytes: number;
    readonly freeBytes: number;
    readonly utilizationPercent: number;
  };
  readonly databasePool: {
    readonly total: number;
    readonly active: number;
    readonly idle: number;
    readonly waiting: number;
  };
  readonly cache: {
    readonly hitRatio: number;
    readonly hits: number;
    readonly misses: number;
    readonly estimatedBytes: number;
  };
  readonly jobLag: {
    readonly delayedCount: number;
    readonly runningCount: number;
    readonly failedLast24Hours: number;
  };
  readonly backups: {
    readonly lastBackupAt: string | null;
    readonly ageHours: number | null;
    readonly status: 'healthy' | 'warning' | 'critical';
  };
  readonly incidents: {
    readonly openCount: number;
    readonly acknowledgedCount: number;
    readonly criticalCount: number;
  };
  readonly activeAlerts: AlertTriggerEvaluation[];
}
