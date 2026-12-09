import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import {
  buildExecutionConfigSnapshot,
  validateExecutionConfigSnapshot,
} from './snapshot-builder.js';
import type {
  JobRunRecord,
  JobRunStatus,
  ScheduledJobRecord,
  TriggerType,
  CatchupPolicy,
} from './job.types.js';

export interface EnqueueOccurrenceOptions {
  scheduledJobId: string;
  occurrenceKey: string;
  triggerType: TriggerType;
  scheduledFor: Date;
  requestedByStaffId?: string | null;
  correlationId?: string;
  overrideParameters?: Record<string, unknown>;
  overrideBatchSize?: number;
}

export interface EnqueueResult {
  enqueued: boolean;
  runId?: string;
  reason?:
    | 'JOB_NOT_FOUND'
    | 'JOB_DISABLED'
    | 'OVERLAP_EXCLUDED'
    | 'DUPLICATE_OCCURRENCE';
  activeRunId?: string;
}

interface RawJobRunDbRow {
  id: string;
  scheduled_job_id: string;
  occurrence_key: string;
  config_revision: string | number;
  execution_config_snapshot: unknown;
  trigger_type: TriggerType;
  requested_by_staff_id: string | null;
  scheduled_for: Date;
  status: JobRunStatus;
  attempt_count: number;
  lease_owner: string | null;
  lease_until: Date | null;
  fencing_token: string | number;
  next_attempt_at: Date | null;
  checkpoint: unknown;
  processed_count: string | number;
  skipped_count: string | number;
  correlation_id: string;
  started_at: Date | null;
  finished_at: Date | null;
  cancel_requested_at: Date | null;
  created_at: Date;
}

@Injectable()
export class JobClaimService {
  private readonly logger = new Logger(JobClaimService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  /**
   * Atomically locks the parent scheduled job, snapshots current config revision,
   * excludes manual/scheduled overlap, and enqueues a new occurrence run.
   */
  async enqueueOccurrence(
    options: EnqueueOccurrenceOptions,
  ): Promise<EnqueueResult> {
    const client = await this.databaseService.getClient();

    try {
      await client.query('BEGIN;');

      // 1. Lock the parent scheduled_jobs record to read authoritative config revision
      const jobSelect = await client.query<{
        id: string;
        job_key: string;
        handler_key: string;
        cron_expression: string;
        timezone: string;
        enabled: boolean;
        config_revision: string | number;
        priority: number;
        concurrency_group: string;
        timeout_seconds: number;
        max_attempts: number;
        batch_size: number;
        catchup_policy: CatchupPolicy;
        parameters: Record<string, unknown>;
        updated_by_staff_id: string;
        updated_at: Date;
        created_at: Date;
      }>(
        `SELECT id, job_key, handler_key, cron_expression, timezone, enabled, config_revision,
                priority, concurrency_group, timeout_seconds, max_attempts, batch_size, catchup_policy,
                parameters, updated_by_staff_id, updated_at, created_at
         FROM scheduled_jobs
         WHERE id = $1
         FOR UPDATE;`,
        [options.scheduledJobId],
      );

      const jobRow = jobSelect.rows[0];
      if (!jobRow) {
        await client.query('ROLLBACK;');
        return { enqueued: false, reason: 'JOB_NOT_FOUND' };
      }

      // Check enabled status for scheduled triggers
      if (options.triggerType === 'schedule' && !jobRow.enabled) {
        await client.query('COMMIT;');
        return { enqueued: false, reason: 'JOB_DISABLED' };
      }

      // 2. Overlap Exclusion: Prevent overlapping active runs for the same job
      const activeRes = await client.query<{ id: string }>(
        `SELECT id
         FROM job_runs
         WHERE scheduled_job_id = $1
           AND status IN ('queued', 'running', 'retry_wait')
         LIMIT 1;`,
        [options.scheduledJobId],
      );

      if (activeRes.rows.length > 0) {
        const activeRunId = activeRes.rows[0]?.id;
        await client.query('COMMIT;');
        this.logger.warn(
          `Cannot enqueue job "${jobRow.job_key}": overlapping active run ${activeRunId} is in progress.`,
        );
        return { enqueued: false, reason: 'OVERLAP_EXCLUDED', activeRunId };
      }

      // 3. Build immutable execution configuration snapshot (<= 4KiB, schema v1)
      const scheduledJob: ScheduledJobRecord = {
        id: jobRow.id,
        jobKey: jobRow.job_key,
        handlerKey: jobRow.handler_key,
        cronExpression: jobRow.cron_expression,
        timezone: jobRow.timezone,
        enabled: jobRow.enabled,
        configRevision: String(jobRow.config_revision),
        nextRunAt: null,
        priority: jobRow.priority,
        concurrencyGroup: jobRow.concurrency_group,
        timeoutSeconds: jobRow.timeout_seconds,
        maxAttempts: jobRow.max_attempts,
        batchSize: jobRow.batch_size,
        catchupPolicy: jobRow.catchup_policy,
        parameters: jobRow.parameters ?? {},
        updatedByStaffId: jobRow.updated_by_staff_id,
        updatedAt: jobRow.updated_at,
        createdAt: jobRow.created_at,
      };

      const { serialized } = buildExecutionConfigSnapshot(scheduledJob, {
        parameters: options.overrideParameters,
        batchSize: options.overrideBatchSize,
      });

      const correlationId = options.correlationId ?? randomUUID();

      // 4. Insert into job_runs with unique occurrence constraint
      const insertRes = await client.query<{ id: string }>(
        `INSERT INTO job_runs (
           scheduled_job_id, occurrence_key, config_revision, execution_config_snapshot,
           trigger_type, requested_by_staff_id, scheduled_for, status, attempt_count,
           fencing_token, checkpoint, processed_count, skipped_count, correlation_id
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, 'queued', 0,
           0, '{}'::jsonb, 0, 0, $8
         )
         ON CONFLICT (scheduled_job_id, occurrence_key) DO NOTHING
         RETURNING id;`,
        [
          jobRow.id,
          options.occurrenceKey,
          jobRow.config_revision,
          serialized,
          options.triggerType,
          options.requestedByStaffId ?? null,
          options.scheduledFor,
          correlationId,
        ],
      );

      await client.query('COMMIT;');

      const runId = insertRes.rows[0]?.id;
      if (!runId) {
        return { enqueued: false, reason: 'DUPLICATE_OCCURRENCE' };
      }

      this.logger.log(
        `Enqueued occurrence "${options.occurrenceKey}" for job "${jobRow.job_key}" (runId: ${runId}).`,
      );
      return { enqueued: true, runId };
    } catch (err) {
      try {
        await client.query('ROLLBACK;');
      } catch {
        // Suppress rollback error
      }
      this.logger.error(
        `Failed to enqueue job occurrence: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Claims the next due job run using row-locking with `FOR UPDATE SKIP LOCKED`.
   * Atomically assigns worker lease, increments fencing token and attempt count,
   * and records a new job_attempt in a short transaction.
   */
  async claimNextDueRun(
    workerId: string,
    options?: { groupKey?: string },
  ): Promise<JobRunRecord | null> {
    const client = await this.databaseService.getClient();

    try {
      await client.query('BEGIN;');

      let groupFilter = '';
      const params: unknown[] = [workerId];

      if (options?.groupKey) {
        params.push(options.groupKey);
        groupFilter = `AND execution_config_snapshot->>'concurrency_group' = $2`;
      }

      const claimSql = `
        WITH candidates AS (
          SELECT r.id
          FROM job_runs r
          WHERE r.status IN ('queued', 'retry_wait')
            AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= NOW())
            AND (r.lease_until IS NULL OR r.lease_until < NOW())
            ${groupFilter}
          ORDER BY (r.execution_config_snapshot->>'priority')::int DESC, r.scheduled_for ASC, r.id ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE job_runs j
        SET status = 'running',
            lease_owner = $1,
            lease_until = NOW() + ((j.execution_config_snapshot->>'timeout_seconds')::int || ' seconds')::interval,
            fencing_token = j.fencing_token + 1,
            attempt_count = j.attempt_count + 1,
            started_at = COALESCE(j.started_at, NOW())
        FROM candidates c
        WHERE j.id = c.id
        RETURNING j.*;
      `;

      const result = await client.query<RawJobRunDbRow>(claimSql, params);
      const claimedRow = result.rows[0];

      if (!claimedRow) {
        await client.query('COMMIT;');
        return null;
      }

      // Record job attempt
      await client.query(
        `INSERT INTO job_attempts (
           run_id, attempt_number, fencing_token, worker_identity, started_at, outcome
         ) VALUES (
           $1, $2, $3, $4, NOW(), 'running'
         );`,
        [
          claimedRow.id,
          claimedRow.attempt_count,
          claimedRow.fencing_token,
          workerId,
        ],
      );

      await client.query('COMMIT;');

      return this.mapDbRowToJobRun(claimedRow);
    } catch (err) {
      try {
        await client.query('ROLLBACK;');
      } catch {
        // Suppress rollback error
      }
      this.logger.error(
        `Failed to claim next due job run: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      client.release();
    }
  }

  private mapDbRowToJobRun(row: RawJobRunDbRow): JobRunRecord {
    const rawSnapshot =
      typeof row.execution_config_snapshot === 'string'
        ? JSON.parse(row.execution_config_snapshot)
        : row.execution_config_snapshot;

    const validatedSnapshot = validateExecutionConfigSnapshot(rawSnapshot);

    const checkpointObj =
      typeof row.checkpoint === 'string'
        ? JSON.parse(row.checkpoint)
        : ((row.checkpoint as Record<string, unknown>) ?? {});

    return {
      id: row.id,
      scheduledJobId: row.scheduled_job_id,
      occurrenceKey: row.occurrence_key,
      configRevision: String(row.config_revision),
      executionConfigSnapshot: validatedSnapshot,
      triggerType: row.trigger_type,
      requestedByStaffId: row.requested_by_staff_id,
      scheduledFor: row.scheduled_for,
      status: row.status,
      attemptCount: row.attempt_count,
      leaseOwner: row.lease_owner,
      leaseUntil: row.lease_until,
      fencingToken: String(row.fencing_token),
      nextAttemptAt: row.next_attempt_at,
      checkpoint: checkpointObj,
      processedCount: String(row.processed_count),
      skippedCount: String(row.skipped_count),
      correlationId: row.correlation_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      cancelRequestedAt: row.cancel_requested_at,
      createdAt: row.created_at,
    };
  }
}
