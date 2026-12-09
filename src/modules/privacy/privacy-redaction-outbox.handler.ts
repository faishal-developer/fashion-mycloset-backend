import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  OutboxHandler,
  OutboxRecord,
} from '../operations/outbox/outbox.types.js';
import { DatabaseService } from '../platform/database/database.service.js';
import {
  REDACTION_BATCH_SIZE,
  REDACTION_SLA_TARGET_MS,
  REDACTION_OUTBOX_TOPIC,
  WITHDRAWN_DEMOGRAPHIC_SNAPSHOT,
} from './privacy.constants.js';
import type { PrivacyRedactionPayload } from './privacy.dto.js';

@Injectable()
export class PrivacyRedactionOutboxHandler implements OutboxHandler {
  private readonly logger = new Logger(PrivacyRedactionOutboxHandler.name);

  // In-memory candidate tracker for offline/unit-test environments
  private static memoryCandidateProvider?: (
    subjectType: 'customer' | 'guest',
    subjectId: string,
    limit: number,
  ) => Promise<{ ids: string[]; remainingCount: number }>;

  private static memoryBatchRedactor?: (ids: string[]) => Promise<void>;

  /**
   * Test hook for mocking in-memory candidate providers in unit/integration tests
   */
  static setMemoryHooks(
    candidateProvider?: (
      subjectType: 'customer' | 'guest',
      subjectId: string,
      limit: number,
    ) => Promise<{ ids: string[]; remainingCount: number }>,
    batchRedactor?: (ids: string[]) => Promise<void>,
  ): void {
    PrivacyRedactionOutboxHandler.memoryCandidateProvider = candidateProvider;
    PrivacyRedactionOutboxHandler.memoryBatchRedactor = batchRedactor;
  }

  constructor(private readonly db: DatabaseService) {}

  async handle(record: OutboxRecord): Promise<void> {
    const payload = record.payload as unknown as PrivacyRedactionPayload;

    if (!payload?.operationId || !payload?.subjectType || !payload?.subjectId) {
      this.logger.warn(
        `Malformed privacy redaction outbox record ${record.id}. Skipping.`,
      );
      return;
    }

    const startedAt = new Date(payload.startedAt || record.createdAt).getTime();
    const elapsedMs = Date.now() - startedAt;

    // SLA verification: target <= 5 minutes (300,000 ms)
    if (elapsedMs > REDACTION_SLA_TARGET_MS) {
      this.logger.warn(
        `[SLA BREACH ALERT] Privacy redaction for operation ${payload.operationId} exceeded 5-minute budget (elapsed: ${elapsedMs}ms, limit: ${REDACTION_SLA_TARGET_MS}ms)`,
      );
    }

    const batchSize = Math.max(
      1,
      Math.min(payload.batchSize || REDACTION_BATCH_SIZE, 200),
    );

    // Handle in-memory fallback if hook provided or database not configured
    if (PrivacyRedactionOutboxHandler.memoryCandidateProvider) {
      const candidates =
        await PrivacyRedactionOutboxHandler.memoryCandidateProvider(
          payload.subjectType,
          payload.subjectId,
          batchSize,
        );

      if (
        candidates.ids.length > 0 &&
        PrivacyRedactionOutboxHandler.memoryBatchRedactor
      ) {
        await PrivacyRedactionOutboxHandler.memoryBatchRedactor(candidates.ids);
      }

      if (candidates.remainingCount > 0) {
        await this.enqueueNextBatch(payload, candidates.remainingCount);
      } else {
        this.logger.log(
          `Privacy redaction completed for operation ${payload.operationId} (total duration: ${Date.now() - startedAt}ms)`,
        );
      }
      return;
    }

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      this.logger.log(
        `Database not configured; skipping physical database redaction for ${payload.operationId}`,
      );
      return;
    }

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');

      // 1. Select candidates bounded by batchSize using FOR UPDATE SKIP LOCKED
      const isCustomer = payload.subjectType === 'customer';
      const selectSql = isCustomer
        ? `SELECT id FROM orders
           WHERE (customer_id IN (SELECT id FROM customer_profiles WHERE user_id = $1)
                  OR demographic_consent_id IN (SELECT id FROM consent_events WHERE user_id = $1))
             AND (demographic_consent_id IS NOT NULL
                  OR (demographic_snapshot->>'source' = 'self_reported_checkout'
                      AND demographic_snapshot->>'source' != 'withdrawn'))
           ORDER BY placed_at ASC, id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED;`
        : `SELECT id FROM orders
           WHERE demographic_consent_id IN (SELECT id FROM consent_events WHERE anonymous_subject_hash = $1)
             AND (demographic_consent_id IS NOT NULL
                  OR (demographic_snapshot->>'source' = 'self_reported_checkout'
                      AND demographic_snapshot->>'source' != 'withdrawn'))
           ORDER BY placed_at ASC, id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED;`;

      const candidateRes = await client.query<{ id: string }>(selectSql, [
        payload.subjectId,
        batchSize,
      ]);

      const candidateIds = candidateRes.rows.map((r) => r.id);

      // 2. Redact candidate batch
      if (candidateIds.length > 0) {
        await client.query(
          `UPDATE orders
           SET demographic_snapshot = $1::jsonb,
               demographic_consent_id = NULL
           WHERE id = ANY($2::uuid[]);`,
          [JSON.stringify(WITHDRAWN_DEMOGRAPHIC_SNAPSHOT), candidateIds],
        );
      }

      // 3. Count remaining orders
      const countSql = isCustomer
        ? `SELECT COUNT(*)::int AS count FROM orders
           WHERE (customer_id IN (SELECT id FROM customer_profiles WHERE user_id = $1)
                  OR demographic_consent_id IN (SELECT id FROM consent_events WHERE user_id = $1))
             AND (demographic_consent_id IS NOT NULL
                  OR (demographic_snapshot->>'source' = 'self_reported_checkout'
                      AND demographic_snapshot->>'source' != 'withdrawn'));`
        : `SELECT COUNT(*)::int AS count FROM orders
           WHERE demographic_consent_id IN (SELECT id FROM consent_events WHERE anonymous_subject_hash = $1)
             AND (demographic_consent_id IS NOT NULL
                  OR (demographic_snapshot->>'source' = 'self_reported_checkout'
                      AND demographic_snapshot->>'source' != 'withdrawn'));`;

      const countRes = await client.query<{ count: number }>(countSql, [
        payload.subjectId,
      ]);
      const remainingCount = countRes.rows[0]?.count ?? 0;

      // 4. If more orders remain, enqueue the next high-priority batch
      if (remainingCount > 0) {
        const nextPayload: PrivacyRedactionPayload = {
          operationId: payload.operationId,
          subjectType: payload.subjectType,
          subjectId: payload.subjectId,
          batchSize,
          startedAt: payload.startedAt,
          iteration: (payload.iteration ?? 1) + 1,
        };

        await client.query(
          `INSERT INTO outbox_events (
             id, event_key, topic, aggregate_type, aggregate_identity,
             payload_version, payload, status, attempt_count, available_at,
             fencing_token, created_at
           ) VALUES (
             gen_random_uuid(), $1, $2, 'privacy', $3,
             1, $4::jsonb, 'pending', 0, NOW(),
             0, NOW()
           );`,
          [
            randomUUID(),
            REDACTION_OUTBOX_TOPIC,
            payload.subjectId,
            JSON.stringify(nextPayload),
          ],
        );

        this.logger.log(
          `Enqueued next redaction batch for operation ${payload.operationId} (iteration: ${nextPayload.iteration}, remaining: ${remainingCount})`,
        );
      } else {
        this.logger.log(
          `Privacy redaction completed for operation ${payload.operationId} (total duration: ${Date.now() - startedAt}ms)`,
        );
      }

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  private async enqueueNextBatch(
    payload: PrivacyRedactionPayload,
    remainingCount: number,
  ): Promise<void> {
    if (!this.db.isConfigured()) return;

    const nextPayload: PrivacyRedactionPayload = {
      operationId: payload.operationId,
      subjectType: payload.subjectType,
      subjectId: payload.subjectId,
      batchSize: payload.batchSize,
      startedAt: payload.startedAt,
      iteration: (payload.iteration ?? 1) + 1,
    };

    await this.db.query(
      `INSERT INTO outbox_events (
         id, event_key, topic, aggregate_type, aggregate_identity,
         payload_version, payload, status, attempt_count, available_at,
         fencing_token, created_at
       ) VALUES (
         gen_random_uuid(), $1, $2, 'privacy', $3,
         1, $4::jsonb, 'pending', 0, NOW(),
         0, NOW()
       );`,
      [
        randomUUID(),
        REDACTION_OUTBOX_TOPIC,
        payload.subjectId,
        JSON.stringify(nextPayload),
      ],
    );

    this.logger.log(
      `Enqueued next redaction batch for operation ${payload.operationId} (iteration: ${nextPayload.iteration}, remaining: ${remainingCount})`,
    );
  }
}
