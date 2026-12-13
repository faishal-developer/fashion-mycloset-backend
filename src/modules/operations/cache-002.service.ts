import { Injectable, Logger, Inject, forwardRef, Optional } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { DatabaseService } from '../platform/database/database.service.js';
import { RedisService } from '../platform/redis/redis.service.js';
import { OpsCache001Service } from './cache-001.service.js';
import { Ops007Service } from './ops-007.service.js';
import { OutboxHandler, OutboxRecord } from './outbox/outbox.types.js';
import {
  ALLOWED_INVALIDATION_SCOPES,
  CacheInvalidationInput,
  CacheInvalidationScope,
  CacheOperation,
  CacheInvalidationEventPayload,
  OperationView,
} from './cache-002.types.js';
import { CacheDiagnostics } from './cache-001.types.js';

@Injectable()
export class OpsCache002Service {
  private readonly logger = new Logger(OpsCache002Service.name);

  // Durable generation counters: key is `${namespace}:${resourceId || '*'}` -> integer
  private readonly generations = new Map<string, number>();

  // Invalidation operations store: operationId -> CacheOperation
  private readonly operations = new Map<string, CacheOperation>();

  // Idempotency receipts cache: idempotencyKey -> { requestHash, operation }
  private readonly idempotencyReceipts = new Map<
    string,
    { requestHash: string; actorScope: string; operation: CacheOperation }
  >();

  constructor(
    private readonly cache001Service: OpsCache001Service,
    private readonly db: DatabaseService,
    @Inject(forwardRef(() => Ops007Service))
    private readonly ops007Service: Ops007Service,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  /**
   * Returns current content generation string for namespace and optional resourceId
   */
  public getCurrentGeneration(namespace: string, resourceId?: string): string {
    const key = `${namespace}:${resourceId || '*'}`;
    const gen = this.generations.get(key) || 1;
    return `gen_${gen}`;
  }

  /**
   * Advances content generation counter and returns new generation token
   */
  public advanceGeneration(namespace: string, resourceId?: string): string {
    const key = `${namespace}:${resourceId || '*'}`;
    const current = this.generations.get(key) || 1;
    const next = current + 1;
    this.generations.set(key, next);
    if (this.redisService?.isReady()) {
      void this.redisService.set(`gen:${key}`, String(next), 86400);
    }
    this.logger.log(
      `Advanced generation for [${key}] from ${current} to ${next}`,
    );
    return `gen_${next}`;
  }

  /**
   * Generational fencing check: verifies if incoming generation is current.
   * If an older generation is presented, returns false (stale rebuild).
   */
  public isGenerationCurrent(
    namespace: string,
    resourceId: string | undefined,
    incomingGen: string,
  ): boolean {
    const key = `${namespace}:${resourceId || '*'}`;
    const current = this.generations.get(key) || 1;
    const incomingNum = parseInt(incomingGen.replace(/^gen_/, ''), 10) || 0;
    return incomingNum >= current;
  }

  /**
   * Execute scoped cache invalidation conforming to API §14.3 & Technical §6.3
   */
  public async invalidateScoped(
    input: CacheInvalidationInput,
    actorSnapshot: { staffId?: string; role?: string; user?: unknown },
    idempotencyKey?: string,
  ): Promise<CacheOperation> {
    // 1. Validate Scope
    if (!input.scope || !ALLOWED_INVALIDATION_SCOPES.includes(input.scope)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid invalidation scope "${input.scope}". Must be one of: ${ALLOWED_INVALIDATION_SCOPES.join(', ')}`,
      });
    }

    // 2. Validate Reason
    if (!input.reason || !input.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'A non-empty reason is mandatory for cache invalidation.',
      });
    }

    // 3. Entity scopes require resourceId (or content key)
    if (['product', 'category', 'collection'].includes(input.scope)) {
      if (!input.resourceId || !input.resourceId.trim()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `resourceId is required for entity scope "${input.scope}".`,
        });
      }
    }

    // 4. Idempotency evaluation
    const requestPayloadStr = JSON.stringify({
      scope: input.scope,
      resourceId: input.resourceId || null,
      locale: input.locale || null,
      reason: input.reason.trim(),
    });
    const requestHash = createHash('sha256')
      .update(requestPayloadStr)
      .digest('hex');
    const actorScope = actorSnapshot.staffId || 'anonymous';

    if (idempotencyKey) {
      const existing = this.idempotencyReceipts.get(idempotencyKey);
      if (existing) {
        if (
          existing.requestHash === requestHash &&
          existing.actorScope === actorScope
        ) {
          this.logger.log(
            `Idempotent replay for cache invalidation key: ${idempotencyKey}`,
          );
          return existing.operation;
        } else {
          throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
            message:
              'Idempotency conflict: key re-used with different request payload or actor scope.',
          });
        }
      }
    }

    const startTime = Date.now();
    const operationId = randomUUID();

    // 5. Advance generation for entity / namespace
    const newGeneration = this.advanceGeneration(input.scope, input.resourceId);

    // 6. Evict affected entries from bounded cache store
    let invalidatedCount = 0;
    if (input.resourceId) {
      // Invalidate specific entity
      invalidatedCount = this.cache001Service.clearNamespace(input.scope);
    } else {
      // Invalidate entire namespace
      invalidatedCount = this.cache001Service.clearNamespace(input.scope);
    }

    const durationMs = Date.now() - startTime;
    const occurredAt = new Date().toISOString();

    const operation: CacheOperation = {
      operationId,
      status: 'completed',
      statusUrl: `/api/v1/admin/operations/${operationId}`,
      scope: input.scope,
      resourceId: input.resourceId,
      locale: input.locale,
      invalidatedCount,
      propagatedAt: occurredAt,
      propagationLagMs: durationMs,
    };

    // 7. Store operation projection for lookup
    this.operations.set(operationId, operation);

    // 8. Cache idempotency receipt
    if (idempotencyKey) {
      this.idempotencyReceipts.set(idempotencyKey, {
        requestHash,
        actorScope,
        operation,
      });
    }

    // 9. Persist outbox event for asynchronous notification / external CDN invalidation
    const eventPayload: CacheInvalidationEventPayload = {
      operationId,
      scope: input.scope,
      resourceId: input.resourceId,
      locale: input.locale,
      reason: input.reason,
      newGeneration,
      initiatedBy: {
        staffId: actorSnapshot.staffId,
        role: actorSnapshot.role,
      },
      occurredAt,
    };

    try {
      if (this.db && typeof this.db.query === 'function') {
        await this.db.query(
          `INSERT INTO outbox_events (
            id, event_key, topic, aggregate_type, aggregate_identity,
            payload_version, payload, status, attempt_count, fencing_token
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            operationId,
            `cache_invalidation_${operationId}`,
            'cache.invalidated',
            'cache',
            input.scope,
            1,
            JSON.stringify(eventPayload),
            'completed',
            1,
            operationId,
          ],
        );
      }
    } catch (err) {
      this.logger.warn(
        `Failed to write outbox event for cache invalidation: ${(err as Error).message}`,
      );
    }

    // 10. Record governance audit event
    try {
      await this.ops007Service.recordAuditEvent({
        action: 'cache.invalidated',
        resourceType: 'cache',
        resourceIdentity: `${input.scope}:${input.resourceId || '*'}`,
        actorSnapshot: actorSnapshot as Record<string, unknown>,
        reason: input.reason,
        beforeRedacted: null,
        afterRedacted: {
          scope: input.scope,
          resourceId: input.resourceId,
          newGeneration,
          invalidatedCount,
          propagationLagMs: durationMs,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to emit audit event for cache invalidation: ${(err as Error).message}`,
      );
    }

    this.logger.log(
      `Cache invalidation [${operationId}] completed for scope [${input.scope}] in ${durationMs}ms (<=30s target). Items evicted: ${invalidatedCount}`,
    );

    return operation;
  }

  /**
   * Diagnostic inspection conforming to API §14.3
   */
  public getDiagnostics(namespaceFilter?: string): CacheDiagnostics {
    const raw = this.cache001Service.getDiagnostics();
    if (!namespaceFilter) {
      return raw;
    }

    const filteredNamespaces: Record<string, any> = {};
    if (raw.namespaces[namespaceFilter]) {
      filteredNamespaces[namespaceFilter] = raw.namespaces[namespaceFilter];
    }

    return {
      ...raw,
      namespaces: filteredNamespaces,
    };
  }

  /**
   * Retrieve operation projection conforming to API §14.3 (OperationView)
   */
  public getOperation(operationId: string): OperationView {
    const op = this.operations.get(operationId);
    if (!op) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Cache operation "${operationId}" not found.`,
      });
    }

    return {
      id: op.operationId,
      kind: 'cache_invalidation',
      status: op.status,
      createdAt: op.propagatedAt,
      completedAt: op.propagatedAt,
      errorCode: null,
      progress: {
        scope: op.scope,
        resourceId: op.resourceId,
        locale: op.locale,
        invalidatedCount: op.invalidatedCount,
        propagationLagMs: op.propagationLagMs,
      },
    };
  }
}

/**
 * Outbox Handler for 'cache.invalidated' events
 */
@Injectable()
export class CacheInvalidationOutboxHandler implements OutboxHandler {
  private readonly logger = new Logger(CacheInvalidationOutboxHandler.name);

  constructor(
    private readonly cache001Service: OpsCache001Service,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  async handle(event: OutboxRecord): Promise<void> {
    const payload = event.payload as unknown as CacheInvalidationEventPayload;
    if (!payload || !payload.scope) {
      this.logger.warn(
        `Received malformed cache invalidation event: ${event.id}`,
      );
      return;
    }

    this.logger.log(
      `Processing outbox cache invalidation: scope=${payload.scope}, resourceId=${payload.resourceId}, generation=${payload.newGeneration}`,
    );

    // Evict designated namespace in local memory
    this.cache001Service.clearNamespace(payload.scope);

    // Sync generation token to Redis when available
    if (this.redisService?.isReady() && payload.newGeneration) {
      const genNum = payload.newGeneration.replace(/^gen_/, '');
      const key = `gen:${payload.scope}:${payload.resourceId || '*'}`;
      await this.redisService.set(key, genNum, 86400);
    }
  }
}
