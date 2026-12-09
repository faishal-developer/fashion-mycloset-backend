import { ExecutionConfigSnapshot, ScheduledJobRecord } from './job.types.js';

export const SNAPSHOT_SCHEMA_VERSION = '1' as const;
export const MAX_SNAPSHOT_BYTE_SIZE = 4096;

export const REQUIRED_SNAPSHOT_KEYS = [
  'schema_version',
  'config_revision',
  'job_key',
  'handler_key',
  'cron_expression',
  'timezone',
  'priority',
  'concurrency_group',
  'timeout_seconds',
  'max_attempts',
  'batch_size',
  'catchup_policy',
  'parameters',
  'retry_policy',
  'run_window',
] as const;

export interface SnapshotOverrideOptions {
  parameters?: Record<string, unknown>;
  batchSize?: number;
}

/**
 * Builds and strictly validates an immutable ExecutionConfigSnapshot (<= 4KiB, schema v1)
 * directly aligned with PostgreSQL CHECK constraints in 0003_operations_domain.sql.
 */
export function buildExecutionConfigSnapshot(
  job: ScheduledJobRecord,
  options?: SnapshotOverrideOptions,
): { snapshot: ExecutionConfigSnapshot; serialized: string } {
  const revisionStr = String(job.configRevision);

  const snapshot: ExecutionConfigSnapshot = {
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    config_revision: revisionStr,
    job_key: job.jobKey,
    handler_key: job.handlerKey,
    cron_expression: job.cronExpression,
    timezone: job.timezone || 'Asia/Dhaka',
    priority: job.priority,
    concurrency_group: job.concurrencyGroup,
    timeout_seconds: job.timeoutSeconds,
    max_attempts: job.maxAttempts,
    batch_size: options?.batchSize ?? job.batchSize,
    catchup_policy: job.catchupPolicy,
    parameters: options?.parameters ?? job.parameters ?? {},
    retry_policy: {
      base_backoff_seconds: 5,
      max_backoff_seconds: 300,
      max_attempts: job.maxAttempts,
    },
    run_window: {
      timezone: job.timezone || 'Asia/Dhaka',
      start_hour: 3,
      end_hour: 7,
    },
  };

  const serialized = JSON.stringify(snapshot);
  const byteLength = Buffer.byteLength(serialized, 'utf8');

  if (byteLength > MAX_SNAPSHOT_BYTE_SIZE) {
    throw new Error(
      `Execution config snapshot exceeds maximum allowed size of ${MAX_SNAPSHOT_BYTE_SIZE} bytes (actual: ${byteLength} bytes).`,
    );
  }

  // Verify all 15 required keys exist
  for (const key of REQUIRED_SNAPSHOT_KEYS) {
    if ((snapshot as unknown as Record<string, unknown>)[key] === undefined) {
      throw new Error(
        `Execution config snapshot is missing required key: "${key}".`,
      );
    }
  }

  return { snapshot, serialized };
}

/**
 * Validates an existing snapshot object against schema version 1 and size bounds.
 */
export function validateExecutionConfigSnapshot(
  raw: unknown,
): ExecutionConfigSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Execution config snapshot must be an object.');
  }

  const record = raw as Record<string, unknown>;

  if (record['schema_version'] !== '1') {
    throw new Error(
      `Unsupported execution config snapshot schema_version: "${String(record['schema_version'])}". Only "1" is supported.`,
    );
  }

  for (const key of REQUIRED_SNAPSHOT_KEYS) {
    if (record[key] === undefined) {
      throw new Error(
        `Execution config snapshot missing required key: "${key}".`,
      );
    }
  }

  const serialized = JSON.stringify(record);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > MAX_SNAPSHOT_BYTE_SIZE) {
    throw new Error(
      `Execution config snapshot exceeds ${MAX_SNAPSHOT_BYTE_SIZE} bytes (actual: ${byteLength} bytes).`,
    );
  }

  return record as unknown as ExecutionConfigSnapshot;
}
