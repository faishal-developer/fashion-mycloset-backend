import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DatabaseService } from '../database/database.service.js';
import type {
  AuditEventInput,
  OutboxEventInput,
  UnitOfWorkContext,
  UnitOfWorkOptions,
} from './command-receipt.types.js';

@Injectable()
export class UnitOfWorkService {
  private readonly logger = new Logger(UnitOfWorkService.name);

  private readonly afterCommitHooks: Array<() => void> = [];

  constructor(private readonly databaseService: DatabaseService) {}

  /**
   * Registers a callback hook invoked immediately after a successful transaction commit
   * that flushes outbox events. Returns an unregister function.
   */
  registerAfterCommitHook(hook: () => void): () => void {
    this.afterCommitHooks.push(hook);
    return () => {
      const idx = this.afterCommitHooks.indexOf(hook);
      if (idx !== -1) {
        this.afterCommitHooks.splice(idx, 1);
      }
    };
  }

  private notifyAfterCommit(): void {
    for (const hook of this.afterCommitHooks) {
      try {
        hook();
      } catch (err) {
        this.logger.warn(
          `After-commit hook failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Executes a business unit of work inside an explicit PostgreSQL transaction client.
   *
   * Guarantees atomic commit or rollback across:
   * 1. Business domain mutations performed via `ctx.client`
   * 2. Mandatory audit event records (`audit_events`)
   * 3. Transactional outbox event records (`outbox_events`)
   *
   * Strictly adheres to ADR-001, ADR-003, and FND-005:
   * - Explicit transaction-client propagation
   * - Zero external network I/O inside transaction
   * - Full rollback on any domain or audit/outbox flush failure
   */
  async execute<T>(
    work: (ctx: UnitOfWorkContext) => Promise<T>,
    options?: UnitOfWorkOptions,
  ): Promise<T> {
    const client = await this.databaseService.getClient();
    const correlationId = options?.correlationId ?? randomUUID();
    const auditBuffer: AuditEventInput[] = [];
    const outboxBuffer: OutboxEventInput[] = [];

    const ctx: UnitOfWorkContext = {
      client,
      correlationId,
      actor: options?.actor,
      recordAudit: (event: AuditEventInput) => {
        auditBuffer.push(event);
      },
      recordOutbox: (event: OutboxEventInput) => {
        outboxBuffer.push(event);
      },
    };

    try {
      let beginSql = 'BEGIN';
      if (options?.isolationLevel) {
        beginSql += ` ISOLATION LEVEL ${options.isolationLevel}`;
      }
      if (options?.readOnly) {
        beginSql += ' READ ONLY';
      }
      await client.query(beginSql);

      if (typeof options?.statementTimeoutMs === 'number') {
        await client.query(
          `SET LOCAL statement_timeout = ${Math.floor(options.statementTimeoutMs)};`,
        );
      }
      if (typeof options?.lockTimeoutMs === 'number') {
        await client.query(
          `SET LOCAL lock_timeout = ${Math.floor(options.lockTimeoutMs)};`,
        );
      }

      // Execute domain business work using the explicit transactional client
      const result = await work(ctx);

      // Flush buffered audit events in the same transaction
      for (const audit of auditBuffer) {
        await client.query(
          `INSERT INTO audit_events (
            actor_user_id,
            actor_snapshot,
            action,
            resource_type,
            resource_identity,
            before_redacted,
            after_redacted,
            reason,
            correlation_id,
            occurred_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
          [
            audit.actorUserId ?? null,
            JSON.stringify(audit.actorSnapshot ?? {}),
            audit.action,
            audit.resourceType,
            audit.resourceIdentity,
            audit.beforeRedacted ? JSON.stringify(audit.beforeRedacted) : null,
            audit.afterRedacted ? JSON.stringify(audit.afterRedacted) : null,
            audit.reason ?? null,
            audit.correlationId ?? correlationId,
            audit.occurredAt ?? new Date(),
          ],
        );
      }

      // Flush buffered outbox events in the same transaction
      for (const outbox of outboxBuffer) {
        const payloadToPersist = {
          ...outbox.payload,
          ...(outbox.receipt ? { _receipt: outbox.receipt } : {}),
        };

        await client.query(
          `INSERT INTO outbox_events (
            event_key,
            topic,
            aggregate_type,
            aggregate_identity,
            payload_version,
            payload,
            status,
            attempt_count,
            available_at,
            fencing_token
          ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0, $7, 0);`,
          [
            outbox.eventKey,
            outbox.topic,
            outbox.aggregateType,
            outbox.aggregateIdentity,
            outbox.payloadVersion ?? 1,
            JSON.stringify(payloadToPersist),
            outbox.availableAt ?? new Date(),
          ],
        );
      }

      await client.query('COMMIT;');
      if (outboxBuffer.length > 0) {
        this.notifyAfterCommit();
      }
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK;');
      } catch (rollbackError) {
        this.logger.error(
          `Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Alias for execute() to provide idiomatic withTransaction syntax.
   */
  async withTransaction<T>(
    work: (ctx: UnitOfWorkContext) => Promise<T>,
    options?: UnitOfWorkOptions,
  ): Promise<T> {
    return this.execute<T>(work, options);
  }

  /**
   * Executes transaction and passes raw pg.PoolClient to worker function.
   */
  async executeTransaction<T>(
    work: (client: pg.PoolClient) => Promise<T>,
    options?: UnitOfWorkOptions,
  ): Promise<T> {
    return this.execute<T>((ctx) => work(ctx.client), options);
  }
}
