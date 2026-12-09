export type CatchupPolicy = 'skip' | 'latest' | 'bounded_replay';

export type JobRunStatus =
  'queued' | 'running' | 'retry_wait' | 'succeeded' | 'failed' | 'cancelled';

export type JobAttemptOutcome =
  | 'running'
  | 'succeeded'
  | 'retryable_failure'
  | 'permanent_failure'
  | 'cancelled'
  | 'lease_lost';

export interface MaintenanceWindowInput {
  timezone: string;
  startHour: number;
  endHour: number;
  reason: string;
}

export interface MaintenanceWindow {
  timezone: string;
  startHour: number;
  endHour: number;
  revision: number;
  effectiveAt: string;
  etag: string;
}

export interface RuntimeControlsPatch {
  dispatcherIntervalSeconds?: number;
  watchdogIntervalSeconds?: number;
  outboxRetryIntervalSeconds?: number;
  reason: string;
}

export interface RuntimeControls {
  dispatcherIntervalSeconds: number;
  watchdogIntervalSeconds: number;
  outboxRetryIntervalSeconds: number;
  heavyConcurrency: 1;
  effectiveAt: string;
  etag: string;
  revision: number;
}

export interface JobDefinition {
  id: string;
  jobKey: string;
  handlerKey: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  configRevision: number;
  nextRunAt: string | null;
  priority: number;
  concurrencyGroup: string;
  timeoutSeconds: number;
  maxAttempts: number;
  batchSize: number;
  catchupPolicy: CatchupPolicy;
  parameters: Record<string, unknown>;
  effectiveWindow: {
    timezone: string;
    startHour: number;
    endHour: number;
  };
  nextOccurrences: string[];
}

export interface JobScheduleInput {
  cronExpression: string;
  timezone: string;
  enabled?: boolean;
}

export interface JobSchedulePatch {
  cronExpression?: string;
  timezone?: string;
  enabled?: boolean;
  priority?: number;
  timeoutSeconds?: number;
  maxAttempts?: number;
  batchSize?: number;
  catchupPolicy?: CatchupPolicy;
  parameters?: Record<string, unknown>;
  reason: string;
}

export interface SchedulePreview {
  valid: boolean;
  nextOccurrences: string[];
  localOccurrences: string[];
  warnings: string[];
  estimatedDependencyState: Record<string, unknown>;
}

export interface ManualJobInput {
  reason: string;
  overrideWindow?: boolean;
  parameters?: Record<string, unknown>;
}

export interface JobRunView {
  id: string;
  jobKey: string;
  status: JobRunStatus;
  triggerType: 'schedule' | 'manual' | 'recovery';
  scheduledFor: string;
  attemptCount: number;
  processedCount: number;
  skippedCount: number;
  startedAt: string | null;
  finishedAt: string | null;
  nextAttemptAt: string | null;
  cancelRequestedAt: string | null;
  correlationId: string;
  configRevision: number;
  progress: Record<string, unknown>;
}

export interface JobAttemptView {
  id: string;
  attemptNumber: number;
  startedAt: string;
  finishedAt: string | null;
  outcome: JobAttemptOutcome;
  errorCode: string | null;
  sanitizedError: string | null;
}

export interface RegisteredJobCatalogEntry {
  jobKey: string;
  handlerKey: string;
  cronExpression: string;
  timezone: string;
  priority: number;
  concurrencyGroup: string;
  timeoutSeconds: number;
  maxAttempts: number;
  batchSize: number;
  catchupPolicy: CatchupPolicy;
  description: string;
  parameters: Record<string, unknown>;
}

export const REGISTERED_JOB_CATALOG: RegisteredJobCatalogEntry[] = [
  {
    jobKey: 'cod_review',
    handlerKey: 'cod_review',
    cronExpression: '0 3 * * *',
    timezone: 'Asia/Dhaka',
    priority: 80,
    concurrencyGroup: 'reports',
    timeoutSeconds: 300,
    maxAttempts: 3,
    batchSize: 200,
    catchupPolicy: 'latest',
    description:
      'Reconcile recorded collections/remittances and flag unmatched entries',
    parameters: {},
  },
  {
    jobKey: 'daily_rollup',
    handlerKey: 'daily_rollup',
    cronExpression: '20 3 * * *',
    timezone: 'Asia/Dhaka',
    priority: 75,
    concurrencyGroup: 'analytics',
    timeoutSeconds: 600,
    maxAttempts: 3,
    batchSize: 200,
    catchupPolicy: 'bounded_replay',
    description:
      'Bounded analytics, basic finance and area/demographic rollups',
    parameters: {},
  },
  {
    jobKey: 'rankings',
    handlerKey: 'rankings',
    cronExpression: '10 4 * * *',
    timezone: 'Asia/Dhaka',
    priority: 70,
    concurrencyGroup: 'analytics',
    timeoutSeconds: 300,
    maxAttempts: 3,
    batchSize: 200,
    catchupPolicy: 'latest',
    description:
      'Trending/bestseller computation using existing verified facts',
    parameters: {},
  },
  {
    jobKey: 'backup',
    handlerKey: 'backup',
    cronExpression: '30 4 * * *',
    timezone: 'Asia/Dhaka',
    priority: 95,
    concurrencyGroup: 'maintenance',
    timeoutSeconds: 900,
    maxAttempts: 2,
    batchSize: 200,
    catchupPolicy: 'latest',
    description:
      'Stream encrypted database and media-reference manifest off-host',
    parameters: {},
  },
  {
    jobKey: 'backup_verify',
    handlerKey: 'backup_verify',
    cronExpression: '15 5 * * *',
    timezone: 'Asia/Dhaka',
    priority: 90,
    concurrencyGroup: 'maintenance',
    timeoutSeconds: 300,
    maxAttempts: 3,
    batchSize: 200,
    catchupPolicy: 'latest',
    description: 'Checksum and readability checks on completed backup upload',
    parameters: {},
  },
  {
    jobKey: 'retention',
    handlerKey: 'retention',
    cronExpression: '30 5 * * *',
    timezone: 'Asia/Dhaka',
    priority: 85,
    concurrencyGroup: 'maintenance',
    timeoutSeconds: 600,
    maxAttempts: 2,
    batchSize: 200,
    catchupPolicy: 'latest',
    description:
      'Verified eligible window raw-key safety floor and field redaction',
    parameters: {},
  },
  {
    jobKey: 'expired_artifacts',
    handlerKey: 'expired_artifacts',
    cronExpression: '0 6 * * *',
    timezone: 'Asia/Dhaka',
    priority: 60,
    concurrencyGroup: 'cleanup',
    timeoutSeconds: 300,
    maxAttempts: 3,
    batchSize: 200,
    catchupPolicy: 'skip',
    description:
      'Expired JWT sessions, registration challenges, guest carts, and export files',
    parameters: {},
  },
  {
    jobKey: 'sitemap',
    handlerKey: 'sitemap',
    cronExpression: '20 6 * * *',
    timezone: 'Asia/Dhaka',
    priority: 50,
    concurrencyGroup: 'seo',
    timeoutSeconds: 300,
    maxAttempts: 3,
    batchSize: 200,
    catchupPolicy: 'latest',
    description:
      'Repair missed publication refreshes without full catalog rendering',
    parameters: {},
  },
  {
    jobKey: 'log_storage_audit',
    handlerKey: 'log_storage_audit',
    cronExpression: '35 6 * * *',
    timezone: 'Asia/Dhaka',
    priority: 65,
    concurrencyGroup: 'audit',
    timeoutSeconds: 300,
    maxAttempts: 2,
    batchSize: 200,
    catchupPolicy: 'skip',
    description:
      'Retention reconciliation, quota checks, and safe orphan report',
    parameters: {},
  },
  {
    jobKey: 'restore_drill',
    handlerKey: 'restore_drill',
    cronExpression: '0 6 * * 0',
    timezone: 'Asia/Dhaka',
    priority: 40,
    concurrencyGroup: 'drill',
    timeoutSeconds: 900,
    maxAttempts: 1,
    batchSize: 200,
    catchupPolicy: 'skip',
    description: 'Sunday isolated external restore rehearsal',
    parameters: {},
  },
];
