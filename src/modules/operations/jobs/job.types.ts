export type JobRunStatus =
  'queued' | 'running' | 'retry_wait' | 'succeeded' | 'failed' | 'cancelled';

export type JobAttemptOutcome =
  | 'running'
  | 'succeeded'
  | 'retryable_failure'
  | 'permanent_failure'
  | 'cancelled'
  | 'lease_lost';

export type TriggerType = 'schedule' | 'manual' | 'recovery';

export type CatchupPolicy = 'skip' | 'latest' | 'bounded_replay';

/**
 * Validated, immutable execution configuration snapshot (<= 4096 bytes).
 * Conforms to PostgreSQL constraints in 0003_operations_domain.sql:
 * - schema_version = '1'
 * - config_revision matches job_runs.config_revision::text
 * - exactly contains the 15 required keys
 */
export interface ExecutionConfigSnapshot {
  schema_version: '1';
  config_revision: string;
  job_key: string;
  handler_key: string;
  cron_expression: string;
  timezone: string;
  priority: number;
  concurrency_group: string;
  timeout_seconds: number;
  max_attempts: number;
  batch_size: number;
  catchup_policy: CatchupPolicy;
  parameters: Record<string, unknown>;
  retry_policy: {
    base_backoff_seconds: number;
    max_backoff_seconds: number;
    max_attempts: number;
  };
  run_window: {
    timezone: string;
    start_hour: number;
    end_hour: number;
  };
}

export interface ScheduledJobRecord {
  id: string;
  jobKey: string;
  handlerKey: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  configRevision: string;
  nextRunAt: Date | null;
  priority: number;
  concurrencyGroup: string;
  timeoutSeconds: number;
  maxAttempts: number;
  batchSize: number;
  catchupPolicy: CatchupPolicy;
  parameters: Record<string, unknown>;
  updatedByStaffId: string;
  updatedAt: Date;
  createdAt: Date;
}

export interface JobRunRecord {
  id: string;
  scheduledJobId: string;
  occurrenceKey: string;
  configRevision: string;
  executionConfigSnapshot: ExecutionConfigSnapshot;
  triggerType: TriggerType;
  requestedByStaffId: string | null;
  scheduledFor: Date;
  status: JobRunStatus;
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  fencingToken: string;
  nextAttemptAt: Date | null;
  checkpoint: Record<string, unknown>;
  processedCount: string;
  skippedCount: string;
  correlationId: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelRequestedAt: Date | null;
  createdAt: Date;
}

export interface JobAttemptRecord {
  id: string;
  runId: string;
  attemptNumber: number;
  fencingToken: string;
  workerIdentity: string;
  startedAt: Date;
  finishedAt: Date | null;
  outcome: JobAttemptOutcome;
  errorCode: string | null;
  sanitizedError: string | null;
  createdAt: Date;
}

export interface WorkerLeaseRecord {
  id: string;
  groupKey: string;
  slotNumber: number;
  ownerKey: string | null;
  leaseUntil: Date | null;
  fencingToken: string;
  updatedAt: Date;
  createdAt: Date;
}

export interface JobExecutionContext<TCheckpoint = Record<string, unknown>> {
  readonly runId: string;
  readonly jobKey: string;
  readonly handlerKey: string;
  readonly workerId: string;
  readonly correlationId: string;
  readonly fencingToken: string;
  readonly batchSize: number;
  readonly parameters: Record<string, unknown>;
  readonly checkpoint: TCheckpoint;
  isCancellationRequested(): boolean;
}

export interface JobChunkResult<TCheckpoint = Record<string, unknown>> {
  processedCount: number;
  skippedCount: number;
  checkpoint: TCheckpoint;
  isFinished: boolean;
}

export interface JobHandler<TCheckpoint = Record<string, unknown>> {
  readonly handlerKey: string;
  readonly version?: string;
  executeChunk(
    context: JobExecutionContext<TCheckpoint>,
  ): Promise<JobChunkResult<TCheckpoint>>;
}
