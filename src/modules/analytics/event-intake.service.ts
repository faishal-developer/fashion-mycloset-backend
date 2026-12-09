import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { AnalyticsValidatorService } from './analytics-validator.service.js';
import { canonicalizeJson } from '../platform/command/canonical-digest.util.js';
import { MAX_SESSION_EVENTS_PER_MINUTE } from './analytics.constants.js';
import type {
  AnalyticsSessionRecord,
  AnalyticsEventRecord,
  EventBatchInput,
  EventBatchResult,
  EventItemResult,
  BrowserDiagnosticBatchInput,
} from './analytics.types.js';

interface RateWindow {
  minuteTimestamp: number;
  count: number;
}

@Injectable()
export class EventIntakeService {
  private readonly logger = new Logger(EventIntakeService.name);

  // In-Memory Simulation
  private readonly memoryEvents = new Map<string, AnalyticsEventRecord>();
  private readonly memoryDiagnostics: Record<string, unknown>[] = [];
  private readonly sessionRates = new Map<string, RateWindow>();

  constructor(
    private readonly db: DatabaseService,
    private readonly validator: AnalyticsValidatorService,
  ) {}

  clearMemoryStore(): void {
    this.memoryEvents.clear();
    this.memoryDiagnostics.length = 0;
    this.sessionRates.clear();
  }

  clearMemory(): void {
    this.clearMemoryStore();
  }

  getMemoryEvents(): AnalyticsEventRecord[] {
    return Array.from(this.memoryEvents.values());
  }

  getMemoryDiagnostics(): Record<string, unknown>[] {
    return [...this.memoryDiagnostics];
  }

  /**
   * Evaluates per-session rate limit budget (120 events / session / minute).
   */
  checkSessionRateLimit(sessionId: string, countToAdd: number): boolean {
    const currentMinute = Math.floor(Date.now() / 60000);
    const existing = this.sessionRates.get(sessionId);

    if (!existing || existing.minuteTimestamp !== currentMinute) {
      if (countToAdd > MAX_SESSION_EVENTS_PER_MINUTE) {
        return false;
      }
      this.sessionRates.set(sessionId, {
        minuteTimestamp: currentMinute,
        count: countToAdd,
      });
      return true;
    }

    if (existing.count + countToAdd > MAX_SESSION_EVENTS_PER_MINUTE) {
      return false;
    }

    existing.count += countToAdd;
    return true;
  }

  // ---------------------------------------------------------------------------
  // PROCESS EVENT BATCH
  // ---------------------------------------------------------------------------

  async processEventBatch(
    batch: EventBatchInput,
    session: AnalyticsSessionRecord,
  ): Promise<EventBatchResult> {
    if (this.db.isConfigured()) {
      return this.processEventBatchDb(batch, session);
    }
    return this.processEventBatchMemory(batch, session);
  }

  // ---------------------------------------------------------------------------
  // RECORD BROWSER DIAGNOSTICS
  // ---------------------------------------------------------------------------

  async recordBrowserDiagnostics(
    batch: BrowserDiagnosticBatchInput,
    _clientIp?: string,
  ): Promise<{ accepted: boolean }> {
    for (const item of batch.events) {
      this.memoryDiagnostics.push(item);
    }
    return { accepted: true };
  }

  // ---------------------------------------------------------------------------
  // IN-MEMORY ENGINE
  // ---------------------------------------------------------------------------

  private processEventBatchMemory(
    batch: EventBatchInput,
    session: AnalyticsSessionRecord,
  ): EventBatchResult {
    const receivedAt = new Date();
    const receivedAtMs = receivedAt.getTime();
    const results: EventItemResult[] = [];
    let accepted = 0;
    let duplicate = 0;
    let rejected = 0;

    for (let index = 0; index < batch.events.length; index++) {
      const event = batch.events[index];

      // Check per-session intake rate limit
      const rateAllowed = this.checkSessionRateLimit(session.id, 1);
      if (!rateAllowed) {
        rejected++;
        results.push({
          index,
          outcome: 'rejected',
          code: 'RATE_LIMITED',
        });
        continue;
      }

      // Validate event structure, key, and timestamp bounds
      const val = this.validator.validateEventItem(event, receivedAtMs);
      if (!val.isValid || !val.occurredDate) {
        rejected++;
        results.push({
          index,
          outcome: 'rejected',
          code: val.code ?? 'VALIDATION_FAILED',
        });
        continue;
      }

      // Check deduplication
      const existing = this.memoryEvents.get(event.eventKey);
      if (existing) {
        // Compare payload: type, occurred_at, properties hash
        const existingCanonical = canonicalizeJson({
          type: existing.event_type,
          occurredAt:
            typeof existing.occurred_at === 'string'
              ? existing.occurred_at
              : existing.occurred_at.toISOString(),
          properties: existing.properties,
        });

        const incomingCanonical = canonicalizeJson({
          type: event.type,
          occurredAt: val.occurredDate.toISOString(),
          properties: val.sanitizedProperties ?? {},
        });

        if (existingCanonical === incomingCanonical) {
          duplicate++;
          results.push({
            index,
            outcome: 'duplicate',
          });
        } else {
          rejected++;
          results.push({
            index,
            outcome: 'rejected',
            code: 'CONFLICT',
          });
        }
        continue;
      }

      // Accept new event
      const eventRecord: AnalyticsEventRecord = {
        id: randomUUID(),
        session_id: session.id,
        product_id: event.productId ?? null,
        variant_id: event.variantId ?? null,
        campaign_id: null,
        event_key: event.eventKey,
        event_type: event.type,
        source: 'browser',
        schema_version: 1,
        occurred_at: val.occurredDate,
        received_at: receivedAt,
        sampling_fraction: 1.0,
        properties: val.sanitizedProperties ?? {},
        created_at: receivedAt,
      };

      this.memoryEvents.set(event.eventKey, eventRecord);
      accepted++;
      results.push({
        index,
        outcome: 'accepted',
      });
    }

    return {
      accepted,
      duplicate,
      rejected,
      results,
    };
  }

  // ---------------------------------------------------------------------------
  // DATABASE ENGINE
  // ---------------------------------------------------------------------------

  private async processEventBatchDb(
    batch: EventBatchInput,
    session: AnalyticsSessionRecord,
  ): Promise<EventBatchResult> {
    const receivedAt = new Date();
    const receivedAtMs = receivedAt.getTime();
    const results: EventItemResult[] = [];
    let accepted = 0;
    let duplicate = 0;
    let rejected = 0;

    for (let index = 0; index < batch.events.length; index++) {
      const event = batch.events[index];

      // Rate limit check
      const rateAllowed = this.checkSessionRateLimit(session.id, 1);
      if (!rateAllowed) {
        rejected++;
        results.push({
          index,
          outcome: 'rejected',
          code: 'RATE_LIMITED',
        });
        continue;
      }

      // Validation
      const val = this.validator.validateEventItem(event, receivedAtMs);
      if (!val.isValid || !val.occurredDate) {
        rejected++;
        results.push({
          index,
          outcome: 'rejected',
          code: val.code ?? 'VALIDATION_FAILED',
        });
        continue;
      }

      // Check existing event_key in DB
      const existingRes = await this.db.query<AnalyticsEventRecord>(
        `SELECT event_type, occurred_at, properties FROM analytics_events WHERE event_key = $1;`,
        [event.eventKey],
      );

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        const existingCanonical = canonicalizeJson({
          type: existing.event_type,
          occurredAt:
            typeof existing.occurred_at === 'string'
              ? existing.occurred_at
              : existing.occurred_at.toISOString(),
          properties: existing.properties,
        });

        const incomingCanonical = canonicalizeJson({
          type: event.type,
          occurredAt: val.occurredDate.toISOString(),
          properties: val.sanitizedProperties ?? {},
        });

        if (existingCanonical === incomingCanonical) {
          duplicate++;
          results.push({ index, outcome: 'duplicate' });
        } else {
          rejected++;
          results.push({ index, outcome: 'rejected', code: 'CONFLICT' });
        }
        continue;
      }

      // Insert new event
      try {
        await this.db.query(
          `INSERT INTO analytics_events (
            id, session_id, product_id, variant_id, campaign_id, event_key,
            event_type, source, schema_version, occurred_at, received_at,
            sampling_fraction, properties, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'browser', 1, $8, NOW(), 1.0, $9, NOW());`,
          [
            randomUUID(),
            session.id,
            event.productId ?? null,
            event.variantId ?? null,
            null,
            event.eventKey,
            event.type,
            val.occurredDate.toISOString(),
            JSON.stringify(val.sanitizedProperties ?? {}),
          ],
        );

        accepted++;
        results.push({ index, outcome: 'accepted' });
      } catch (err: any) {
        // If race condition hit unique constraint
        if (err?.code === '23505') {
          duplicate++;
          results.push({ index, outcome: 'duplicate' });
        } else {
          rejected++;
          results.push({ index, outcome: 'rejected', code: 'STORAGE_ERROR' });
        }
      }
    }

    return {
      accepted,
      duplicate,
      rejected,
      results,
    };
  }
}
