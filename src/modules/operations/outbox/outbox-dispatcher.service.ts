import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { OutboxHandlerRegistry } from './outbox-handler.registry.js';
import {
  DEFAULT_OUTBOX_CONFIG,
  type DispatchBatchResult,
  type OutboxDispatchConfig,
  type OutboxRecord,
  type OutboxStatus,
} from './outbox.types.js';

interface OutboxDbRow {
  id: string;
  event_key: string;
  topic: string;
  aggregate_type: string;
  aggregate_identity: string;
  payload_version: number;
  payload: unknown;
  status: OutboxStatus;
  attempt_count: number;
  available_at: Date;
  lease_owner: string | null;
  lease_until: Date | null;
  fencing_token: string | number;
  completed_at: Date | null;
  sanitized_error: string | null;
  created_at: Date;
}

@Injectable()
export class OutboxDispatcherService {
  private readonly logger = new Logger(OutboxDispatcherService.name);
  private readonly workerId: string;
  private readonly config: OutboxDispatchConfig;
  private isDispatching = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly handlerRegistry: OutboxHandlerRegistry,
  ) {
    this.workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.config = { ...DEFAULT_OUTBOX_CONFIG };
  }

  getWorkerId(): string {
    return this.workerId;
  }

  getConfig(): OutboxDispatchConfig {
    return { ...this.config };
  }

  /**
   * Computes exponential backoff with random jitter:
   * Formula: min(maxBackoffMs, baseBackoffMs * 2^(attempt - 1)) + jitter(0..1000ms)
   */
  computeBackoffMs(attemptCount: number): number {
    const baseMs = this.config.baseBackoffSeconds * 1000;
    const maxMs = this.config.maxBackoffSeconds * 1000;
    const exponent = Math.max(0, attemptCount - 1);
    const exponential = Math.min(maxMs, baseMs * Math.pow(2, exponent));
    const jitter = Math.floor(Math.random() * 1000);
    return exponential + jitter;
  }

  /**
   * Claims a bounded batch of due events using `FOR UPDATE SKIP LOCKED`.
   * Executed in a short transaction that commits immediately.
   */
  async claimBatch(limit?: number): Promise<OutboxRecord[]> {
    const batchSize = Math.max(1, Math.min(limit ?? this.config.batchSize, 50));
    const client = await this.databaseService.getClient();

    try {
      await client.query('BEGIN;');

      const claimSql = `
        WITH candidates AS (
          SELECT id
          FROM outbox_events
          WHERE status IN ('pending', 'retry_wait')
            AND available_at <= NOW()
            AND (lease_until IS NULL OR lease_until < NOW())
          ORDER BY available_at ASC, id ASC
          LIMIT $1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events e
        SET status = 'processing',
            lease_owner = $2,
            lease_until = NOW() + ($3 || ' seconds')::interval,
            fencing_token = e.fencing_token + 1
        FROM candidates c
        WHERE e.id = c.id
        RETURNING e.id, e.event_key, e.topic, e.aggregate_type, e.aggregate_identity,
                  e.payload_version, e.payload, e.status, e.attempt_count, e.available_at,
                  e.lease_owner, e.lease_until, e.fencing_token, e.completed_at,
                  e.sanitized_error, e.created_at;
      `;

      const result = await client.query<OutboxDbRow>(claimSql, [
        batchSize,
        this.workerId,
        this.config.leaseDurationSeconds,
      ]);

      await client.query('COMMIT;');

      return result.rows.map((row) => this.mapRowToRecord(row));
    } catch (error) {
      try {
        await client.query('ROLLBACK;');
      } catch {
        // Suppress rollback error
      }
      this.logger.error(
        `Failed to claim outbox batch: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Dispatches a bounded batch of due outbox records.
   * Handlers are executed strictly outside database transactions.
   */
  async dispatchBatch(limit?: number): Promise<DispatchBatchResult> {
    if (this.isDispatching) {
      this.logger.debug(
        'Dispatcher already active in this process; skipping concurrent tick.',
      );
      return { claimed: 0, succeeded: 0, retried: 0, failed: 0 };
    }

    this.isDispatching = true;
    const summary: DispatchBatchResult = {
      claimed: 0,
      succeeded: 0,
      retried: 0,
      failed: 0,
    };

    try {
      const records = await this.claimBatch(limit);
      summary.claimed = records.length;

      for (const record of records) {
        await this.processRecord(record, summary);
      }
    } catch (err) {
      this.logger.error(
        `Outbox dispatchBatch cycle failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.isDispatching = false;
    }

    return summary;
  }

  /**
   * Non-blocking after-commit or HTTP trigger wake-up.
   */
  wakeUp(): void {
    setImmediate(() => {
      this.dispatchBatch().catch((err) => {
        this.logger.error(
          `Outbox wake-up failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });
  }

  private async processRecord(
    record: OutboxRecord,
    summary: DispatchBatchResult,
  ): Promise<void> {
    const handler = this.handlerRegistry.getHandler(record.topic);

    if (!handler) {
      this.logger.warn(
        `No handler registered for topic "${record.topic}". Marking event ${record.id} completed.`,
      );
      await this.markCompleted(record.id, record.fencingToken);
      summary.succeeded++;
      return;
    }

    try {
      await handler.handle(record);
      const completed = await this.markCompleted(
        record.id,
        record.fencingToken,
      );

      if (completed) {
        summary.succeeded++;
      } else {
        this.logger.warn(
          `Event ${record.id} fencing token mismatch. Lease was recovered/reassigned; completed discarded.`,
        );
      }
    } catch (handlerError) {
      const errorMsg =
        handlerError instanceof Error
          ? handlerError.message
          : String(handlerError);
      const sanitizedError = errorMsg.slice(0, 1000);
      const newAttemptCount = record.attemptCount + 1;

      if (newAttemptCount >= this.config.maxAttempts) {
        await this.markFailed(
          record.id,
          record.fencingToken,
          sanitizedError,
          newAttemptCount,
        );
        summary.failed++;
        this.logger.error(
          `Event ${record.id} permanently failed after ${newAttemptCount} attempts. Error: ${sanitizedError}`,
        );
      } else {
        const backoffMs = this.computeBackoffMs(newAttemptCount);
        await this.markRetryWait(
          record.id,
          record.fencingToken,
          sanitizedError,
          newAttemptCount,
          backoffMs,
        );
        summary.retried++;
        this.logger.warn(
          `Event ${record.id} attempt ${newAttemptCount} failed. Backing off ${backoffMs}ms. Error: ${sanitizedError}`,
        );
      }
    }
  }

  private async markCompleted(
    id: string,
    fencingToken: string,
  ): Promise<boolean> {
    const client = await this.databaseService.getClient();
    try {
      const result = await client.query(
        `UPDATE outbox_events
         SET status = 'completed',
             completed_at = NOW(),
             lease_owner = NULL,
             lease_until = NULL
         WHERE id = $1 AND fencing_token = $2`,
        [id, fencingToken],
      );
      return (result.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  private async markRetryWait(
    id: string,
    fencingToken: string,
    sanitizedError: string,
    attemptCount: number,
    backoffMs: number,
  ): Promise<boolean> {
    const client = await this.databaseService.getClient();
    try {
      const result = await client.query(
        `UPDATE outbox_events
         SET status = 'retry_wait',
             attempt_count = $3,
             available_at = NOW() + ($4 || ' milliseconds')::interval,
             lease_owner = NULL,
             lease_until = NULL,
             sanitized_error = $5
         WHERE id = $1 AND fencing_token = $2`,
        [id, fencingToken, attemptCount, backoffMs, sanitizedError],
      );
      return (result.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  private async markFailed(
    id: string,
    fencingToken: string,
    sanitizedError: string,
    attemptCount: number,
  ): Promise<boolean> {
    const client = await this.databaseService.getClient();
    try {
      const result = await client.query(
        `UPDATE outbox_events
         SET status = 'failed',
             attempt_count = $3,
             lease_owner = NULL,
             lease_until = NULL,
             sanitized_error = $4
         WHERE id = $1 AND fencing_token = $2`,
        [id, fencingToken, attemptCount, sanitizedError],
      );
      return (result.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  private mapRowToRecord(row: OutboxDbRow): OutboxRecord {
    let parsedPayload: Record<string, unknown>;
    if (typeof row.payload === 'string') {
      try {
        parsedPayload = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        parsedPayload = {};
      }
    } else if (row.payload && typeof row.payload === 'object') {
      parsedPayload = row.payload as Record<string, unknown>;
    } else {
      parsedPayload = {};
    }

    return {
      id: row.id,
      eventKey: row.event_key,
      topic: row.topic,
      aggregateType: row.aggregate_type,
      aggregateIdentity: row.aggregate_identity,
      payloadVersion: row.payload_version,
      payload: parsedPayload,
      status: row.status,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      leaseUntil: row.lease_until,
      fencingToken: String(row.fencing_token),
      completedAt: row.completed_at,
      sanitizedError: row.sanitized_error,
      createdAt: row.created_at,
    };
  }
}
