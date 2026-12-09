import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { canonicalizeJson } from '../command/canonical-digest.util.js';
import { UnitOfWorkService } from '../command/unit-of-work.service.js';
import { IdempotencyService } from '../command/idempotency.service.js';
import type {
  AggregateSource,
  ETagMutationOptions,
  MutationResultWithETag,
} from './etag.types.js';
import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';

@Injectable()
export class ETagService {
  private readonly logger = new Logger(ETagService.name);

  constructor(
    private readonly unitOfWorkService: UnitOfWorkService,
    private readonly idempotencyService: IdempotencyService,
  ) {}

  /**
   * Computes a strong ETag for an aggregate with a declared revision column
   * (e.g. products, categories, carts, scheduled_jobs, retention_policies).
   */
  computeRevisionETag(
    aggregateType: string,
    aggregateId: string,
    revision: number | bigint,
  ): string {
    const raw = `${aggregateType.toLowerCase()}:${aggregateId.trim()}:rev:${revision.toString()}`;
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex');
    return `"${hash}"`;
  }

  /**
   * Computes a strong ETag for an aggregate without a declared revision column
   * by hashing the locked persisted aggregate state (API SPECIFICATION.md § 2.5).
   *
   * "For tables without a revision column, compute the token from the locked persisted
   * aggregate state; do not introduce a new revision table."
   */
  computeStateETag(
    aggregateType: string,
    aggregateId: string,
    state: Record<string, unknown>,
  ): string {
    const canonicalState = canonicalizeJson(state);
    const raw = `${aggregateType.toLowerCase()}:${aggregateId.trim()}:state:${canonicalState}`;
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex');
    return `"${hash}"`;
  }

  /**
   * Resolves the strong ETag from an AggregateSource (preferring revision if present,
   * falling back to state digest for revisionless tables).
   */
  computeAggregateETag(
    aggregateType: string,
    aggregateId: string,
    source: AggregateSource,
  ): string {
    if (source.revision !== undefined && source.revision !== null) {
      return this.computeRevisionETag(
        aggregateType,
        aggregateId,
        source.revision,
      );
    }

    if (source.state !== undefined && source.state !== null) {
      return this.computeStateETag(aggregateType, aggregateId, source.state);
    }

    throw new Error(
      `AggregateSource for ${aggregateType}:${aggregateId} must define either revision or state.`,
    );
  }

  /**
   * Normalizes an incoming or outgoing ETag by stripping whitespace, optional weak
   * validator prefix ('W/' or 'w/'), and enclosing double quotes.
   */
  normalizeETag(etag: string | undefined): string | null {
    if (!etag) {
      return null;
    }

    let cleaned = etag.trim();
    if (cleaned.startsWith('W/') || cleaned.startsWith('w/')) {
      cleaned = cleaned.substring(2).trim();
    }
    if (
      cleaned.startsWith('"') &&
      cleaned.endsWith('"') &&
      cleaned.length >= 2
    ) {
      cleaned = cleaned.substring(1, cleaned.length - 1).trim();
    }

    return cleaned || null;
  }

  /**
   * Validates an incoming If-Match HTTP header against the current aggregate ETag.
   *
   * - Missing or empty If-Match -> Throws 428 PRECONDITION_REQUIRED
   * - Wildcard '*' -> Passes
   * - Stale or mismatched ETag -> Throws 412 EDIT_CONFLICT
   */
  validateIfMatch(
    ifMatchHeader: string | undefined,
    currentETag: string,
  ): void {
    if (!ifMatchHeader || ifMatchHeader.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'This mutating operation requires an If-Match header with a current ETag.',
      });
    }

    const trimmed = ifMatchHeader.trim();
    if (trimmed === '*') {
      return;
    }

    const normalizedHeader = this.normalizeETag(trimmed);
    const normalizedCurrent = this.normalizeETag(currentETag);

    if (normalizedHeader !== normalizedCurrent) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message:
          'The resource has been modified since it was loaded. Please refetch and reconcile.',
      });
    }
  }

  /**
   * Executes a conditional aggregate mutation (M command) under an exclusive row lock
   * inside a managed Unit of Work.
   *
   * Strictly enforces API SPECIFICATION.md § 2.5:
   * 1. If command is both K and M, resolves identical durable replay first. Replay
   *    returns saved result without rejecting due to its now-stale ETag.
   * 2. Acquires row lock (SELECT ... FOR UPDATE) on the parent aggregate.
   * 3. Compares current aggregate ETag with If-Match under lock.
   * 4. Executes mutation and commits atomically with audit/outbox.
   * 5. Returns updated strong ETag.
   */
  async executeConditionalMutation<TResult>(
    options: ETagMutationOptions<TResult>,
  ): Promise<MutationResultWithETag<TResult>> {
    // If command is both K and M, evaluate idempotency replay first
    if (options.idempotencyKey && options.commandOptions) {
      const replayCheck = await this.idempotencyService.executeCommand(
        options.commandOptions,
        async (ctx) => {
          // Inner execution performs the locked mutation
          return this.performLockedMutation(ctx, options);
        },
      );

      // If it was a replay, return the saved result
      if (replayCheck.isReplay) {
        return {
          result: replayCheck.result as TResult,
          etag: '',
          isReplay: true,
        };
      }

      // Fresh execution returns the newly generated ETag
      const freshResult = replayCheck.result as {
        data: TResult;
        newETag: string;
      };
      return {
        result: freshResult.data,
        etag: freshResult.newETag,
        isReplay: false,
      };
    }

    // Pure M command (no idempotency key)
    return this.unitOfWorkService.execute(async (ctx) => {
      const res = await this.performLockedMutation(ctx, options);
      return {
        result: res.data,
        etag: res.newETag,
        isReplay: false,
      };
    });
  }

  private async performLockedMutation<TResult>(
    ctx: any,
    options: ETagMutationOptions<TResult>,
  ): Promise<{ data: TResult; newETag: string }> {
    // 1. Acquire aggregate row lock
    const currentSource = await options.lockAggregate(ctx.client);
    if (!currentSource) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `The ${options.aggregateType} aggregate '${options.aggregateId}' was not found.`,
      });
    }

    // 2. Compute current strong ETag under lock
    const currentETag = this.computeAggregateETag(
      options.aggregateType,
      options.aggregateId,
      currentSource,
    );

    // 3. Verify If-Match header against current locked ETag
    this.validateIfMatch(options.ifMatchHeader, currentETag);

    // 4. Execute domain mutation
    const data = await options.mutate(ctx, currentSource);

    // 5. Compute updated ETag
    const updatedSource = options.resolveUpdatedSource(data, currentSource);
    const newETag = this.computeAggregateETag(
      options.aggregateType,
      options.aggregateId,
      updatedSource,
    );

    return { data, newETag };
  }
}
