import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';

export interface RecoverySummary {
  recoveredRuns: number;
  exhaustedRuns: number;
  clearedSlots: number;
}

@Injectable()
export class JobRecoveryService {
  private readonly logger = new Logger(JobRecoveryService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  /**
   * Recovers expired job runs and concurrency slot leases.
   * - Bumps fencing token so stale workers cannot commit further checkpoints.
   * - Re-queues recoverable runs with next_attempt_at = NOW().
   * - Marks exhausted runs as failed for staff review.
   * - Clears expired worker_leases slots.
   */
  async recoverExpiredLeases(): Promise<RecoverySummary> {
    const client = await this.databaseService.getClient();
    const summary: RecoverySummary = {
      recoveredRuns: 0,
      exhaustedRuns: 0,
      clearedSlots: 0,
    };

    try {
      await client.query('BEGIN;');

      // 1. Select expired running job runs
      const selectRes = await client.query<{
        id: string;
        attempt_count: number;
        max_attempts: number;
      }>(
        `SELECT id, attempt_count, (execution_config_snapshot->>'max_attempts')::int as max_attempts
         FROM job_runs
         WHERE status = 'running'
           AND lease_until < NOW()
         FOR UPDATE SKIP LOCKED;`,
      );

      for (const row of selectRes.rows) {
        // Mark active attempt as lease_lost
        await client.query(
          `UPDATE job_attempts
           SET outcome = 'lease_lost',
               finished_at = NOW()
           WHERE run_id = $1 AND attempt_number = $2;`,
          [row.id, row.attempt_count],
        );

        if (row.attempt_count < row.max_attempts) {
          // Re-queue with incremented fencing token
          await client.query(
            `UPDATE job_runs
             SET status = 'retry_wait',
                 lease_owner = NULL,
                 lease_until = NULL,
                 fencing_token = fencing_token + 1,
                 next_attempt_at = NOW()
             WHERE id = $1;`,
            [row.id],
          );
          summary.recoveredRuns++;
        } else {
          // Exhausted max attempts: park as failed
          await client.query(
            `UPDATE job_runs
             SET status = 'failed',
                 finished_at = NOW(),
                 lease_owner = NULL,
                 lease_until = NULL,
                 fencing_token = fencing_token + 1
             WHERE id = $1;`,
            [row.id],
          );
          summary.exhaustedRuns++;
        }
      }

      // 2. Clear expired worker leases
      const slotRes = await client.query(
        `UPDATE worker_leases
         SET owner_key = NULL,
             lease_until = NULL,
             updated_at = NOW()
         WHERE owner_key IS NOT NULL
           AND lease_until < NOW();`,
      );
      summary.clearedSlots = slotRes.rowCount ?? 0;

      await client.query('COMMIT;');

      if (
        summary.recoveredRuns > 0 ||
        summary.exhaustedRuns > 0 ||
        summary.clearedSlots > 0
      ) {
        this.logger.warn(
          `Job recovery cycle completed: ${summary.recoveredRuns} runs recovered, ${summary.exhaustedRuns} runs exhausted, ${summary.clearedSlots} lease slots cleared.`,
        );
      }

      return summary;
    } catch (err) {
      await client.query('ROLLBACK;').catch(() => {});
      this.logger.error(
        `Failed to recover expired job leases: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      client.release();
    }
  }
}
