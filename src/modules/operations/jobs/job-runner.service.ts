import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';
import { JobHandlerRegistry } from './job-handler.registry.js';
import { WorkerLeaseService } from './worker-lease.service.js';
import type {
  JobAttemptOutcome,
  JobExecutionContext,
  JobRunRecord,
} from './job.types.js';

export interface ExecutionRunResult {
  outcome: JobAttemptOutcome;
  error?: string;
  processedCount?: number;
  skippedCount?: number;
}

@Injectable()
export class JobRunnerService {
  private readonly logger = new Logger(JobRunnerService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly handlerRegistry: JobHandlerRegistry,
    private readonly leaseService: WorkerLeaseService,
  ) {}

  /**
   * Executes a claimed job run in bounded chunks (<= 200 rows per chunk)
   * with monotonic fencing enforcement, heartbeats, and checkpoint commits.
   */
  async executeRun(
    run: JobRunRecord,
    workerId: string,
  ): Promise<ExecutionRunResult> {
    const isHeavy =
      run.executionConfigSnapshot.concurrency_group === 'heavy' ||
      run.executionConfigSnapshot.concurrency_group === 'maintenance';

    let heavySlotAcquired = false;

    // 1. Heavy concurrency group mutual exclusion: Acquire slot 1
    if (isHeavy) {
      const slotRes = await this.leaseService.acquireSlot(
        'heavy',
        1,
        workerId,
        run.executionConfigSnapshot.timeout_seconds,
      );

      if (!slotRes.acquired) {
        this.logger.warn(
          `Heavy concurrency slot currently occupied. Re-queuing run ${run.id}.`,
        );
        await this.releaseRunToQueued(run.id, workerId);
        return { outcome: 'lease_lost' };
      }
      heavySlotAcquired = true;
    }

    // 2. Resolve allowlisted code handler
    const handler = this.handlerRegistry.getHandler(
      run.executionConfigSnapshot.handler_key,
    );

    if (!handler) {
      const errorMsg = `Unsupported or unregistered handler_key: "${run.executionConfigSnapshot.handler_key}".`;
      this.logger.error(errorMsg);
      await this.finalizeFailedRun(
        run.id,
        run.attemptCount,
        run.fencingToken,
        'HANDLER_UNSUPPORTED',
        errorMsg,
        true, // permanent
      );
      if (heavySlotAcquired) {
        await this.leaseService.releaseSlot('heavy', 1, workerId);
      }
      return { outcome: 'permanent_failure', error: errorMsg };
    }

    let currentCheckpoint = run.checkpoint ?? {};
    let totalProcessed = 0;
    let totalSkipped = 0;

    try {
      // 3. Chunked execution loop
      while (true) {
        // Cooperative cancellation check
        const isCancelled = await this.checkCancellationRequested(run.id);
        if (isCancelled) {
          this.logger.warn(
            `Cooperative cancellation requested for run ${run.id}. Stopping at chunk boundary.`,
          );
          await this.finalizeCancelledRun(
            run.id,
            run.attemptCount,
            run.fencingToken,
          );
          if (heavySlotAcquired) {
            await this.leaseService.releaseSlot('heavy', 1, workerId);
          }
          return { outcome: 'cancelled' };
        }

        const context: JobExecutionContext = {
          runId: run.id,
          jobKey: run.executionConfigSnapshot.job_key,
          handlerKey: run.executionConfigSnapshot.handler_key,
          workerId,
          correlationId: run.correlationId,
          fencingToken: run.fencingToken,
          batchSize: run.executionConfigSnapshot.batch_size,
          parameters: run.executionConfigSnapshot.parameters,
          checkpoint: currentCheckpoint,
          isCancellationRequested: () => false,
        };

        // Execute one chunk outside long database transactions
        const chunkResult = await handler.executeChunk(context);

        totalProcessed += chunkResult.processedCount;
        totalSkipped += chunkResult.skippedCount;
        currentCheckpoint = chunkResult.checkpoint ?? currentCheckpoint;

        // Atomically persist checkpoint under monotonic fencing token
        const checkpointCommitted = await this.commitCheckpoint(
          run.id,
          run.fencingToken,
          currentCheckpoint,
          chunkResult.processedCount,
          chunkResult.skippedCount,
          run.executionConfigSnapshot.timeout_seconds,
        );

        if (!checkpointCommitted) {
          this.logger.warn(
            `Fencing token mismatch on checkpoint commit for run ${run.id}. Lease was stolen or expired; terminating execution.`,
          );
          await this.markAttemptLeaseLost(run.id, run.attemptCount);
          if (heavySlotAcquired) {
            await this.leaseService.releaseSlot('heavy', 1, workerId);
          }
          return { outcome: 'lease_lost' };
        }

        // Check if handler finished all work
        if (chunkResult.isFinished) {
          await this.finalizeSucceededRun(
            run.id,
            run.attemptCount,
            run.fencingToken,
          );
          if (heavySlotAcquired) {
            await this.leaseService.releaseSlot('heavy', 1, workerId);
          }
          return {
            outcome: 'succeeded',
            processedCount: totalProcessed,
            skippedCount: totalSkipped,
          };
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const sanitized = errorMsg.slice(0, 2000);
      const isPermanent =
        run.attemptCount >= run.executionConfigSnapshot.max_attempts;

      this.logger.error(
        `Job run ${run.id} failed on attempt ${run.attemptCount} (permanent: ${isPermanent}): ${sanitized}`,
      );

      await this.finalizeFailedRun(
        run.id,
        run.attemptCount,
        run.fencingToken,
        'EXECUTION_FAILURE',
        sanitized,
        isPermanent,
      );

      if (heavySlotAcquired) {
        await this.leaseService.releaseSlot('heavy', 1, workerId);
      }

      return {
        outcome: isPermanent ? 'permanent_failure' : 'retryable_failure',
        error: sanitized,
      };
    }
  }

  private async checkCancellationRequested(runId: string): Promise<boolean> {
    const client = await this.databaseService.getClient();
    try {
      const res = await client.query<{ cancel_requested_at: Date | null }>(
        `SELECT cancel_requested_at FROM job_runs WHERE id = $1;`,
        [runId],
      );
      return (
        res.rows[0]?.cancel_requested_at !== null &&
        res.rows[0]?.cancel_requested_at !== undefined
      );
    } finally {
      client.release();
    }
  }

  private async commitCheckpoint(
    runId: string,
    fencingToken: string,
    checkpoint: Record<string, unknown>,
    processedDelta: number,
    skippedDelta: number,
    timeoutSeconds: number,
  ): Promise<boolean> {
    const client = await this.databaseService.getClient();
    try {
      const res = await client.query(
        `UPDATE job_runs
         SET checkpoint = $1,
             processed_count = processed_count + $2,
             skipped_count = skipped_count + $3,
             lease_until = NOW() + ($4 || ' seconds')::interval
         WHERE id = $5
           AND fencing_token = $6
           AND status = 'running'
         RETURNING id;`,
        [
          JSON.stringify(checkpoint),
          processedDelta,
          skippedDelta,
          timeoutSeconds,
          runId,
          fencingToken,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  private async finalizeSucceededRun(
    runId: string,
    attemptNumber: number,
    fencingToken: string,
  ): Promise<void> {
    const client = await this.databaseService.getClient();
    try {
      await client.query('BEGIN;');

      await client.query(
        `UPDATE job_runs
         SET status = 'succeeded',
             finished_at = NOW(),
             lease_owner = NULL,
             lease_until = NULL
         WHERE id = $1 AND fencing_token = $2;`,
        [runId, fencingToken],
      );

      await client.query(
        `UPDATE job_attempts
         SET outcome = 'succeeded',
             finished_at = NOW()
         WHERE run_id = $1 AND attempt_number = $2;`,
        [runId, attemptNumber],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async finalizeCancelledRun(
    runId: string,
    attemptNumber: number,
    fencingToken: string,
  ): Promise<void> {
    const client = await this.databaseService.getClient();
    try {
      await client.query('BEGIN;');

      await client.query(
        `UPDATE job_runs
         SET status = 'cancelled',
             finished_at = NOW(),
             lease_owner = NULL,
             lease_until = NULL
         WHERE id = $1 AND fencing_token = $2;`,
        [runId, fencingToken],
      );

      await client.query(
        `UPDATE job_attempts
         SET outcome = 'cancelled',
             finished_at = NOW()
         WHERE run_id = $1 AND attempt_number = $2;`,
        [runId, attemptNumber],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async finalizeFailedRun(
    runId: string,
    attemptNumber: number,
    fencingToken: string,
    errorCode: string,
    sanitizedError: string,
    isPermanent: boolean,
  ): Promise<void> {
    const client = await this.databaseService.getClient();
    try {
      await client.query('BEGIN;');

      if (isPermanent) {
        await client.query(
          `UPDATE job_runs
           SET status = 'failed',
               finished_at = NOW(),
               lease_owner = NULL,
               lease_until = NULL
           WHERE id = $1 AND fencing_token = $2;`,
          [runId, fencingToken],
        );
      } else {
        // Exponential backoff with jitter: base 5s, cap 300s
        const backoffMs =
          Math.min(300_000, 5000 * Math.pow(2, attemptNumber - 1)) +
          Math.floor(Math.random() * 1000);

        await client.query(
          `UPDATE job_runs
           SET status = 'retry_wait',
               next_attempt_at = NOW() + ($3 || ' milliseconds')::interval,
               lease_owner = NULL,
               lease_until = NULL
           WHERE id = $1 AND fencing_token = $2;`,
          [runId, fencingToken, backoffMs],
        );
      }

      await client.query(
        `UPDATE job_attempts
         SET outcome = $3,
             error_code = $4,
             sanitized_error = $5,
             finished_at = NOW()
         WHERE run_id = $1 AND attempt_number = $2;`,
        [
          runId,
          attemptNumber,
          isPermanent ? 'permanent_failure' : 'retryable_failure',
          errorCode,
          sanitizedError,
        ],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async releaseRunToQueued(
    runId: string,
    workerId: string,
  ): Promise<void> {
    const client = await this.databaseService.getClient();
    try {
      await client.query(
        `UPDATE job_runs
         SET status = 'queued',
             lease_owner = NULL,
             lease_until = NULL,
             attempt_count = GREATEST(0, attempt_count - 1)
         WHERE id = $1 AND lease_owner = $2;`,
        [runId, workerId],
      );
    } finally {
      client.release();
    }
  }

  private async markAttemptLeaseLost(
    runId: string,
    attemptNumber: number,
  ): Promise<void> {
    const client = await this.databaseService.getClient();
    try {
      await client.query(
        `UPDATE job_attempts
         SET outcome = 'lease_lost',
             finished_at = NOW()
         WHERE run_id = $1 AND attempt_number = $2;`,
        [runId, attemptNumber],
      );
    } finally {
      client.release();
    }
  }
}
