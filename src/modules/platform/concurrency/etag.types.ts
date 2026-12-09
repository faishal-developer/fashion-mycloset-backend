import type pg from 'pg';
import type {
  UnitOfWorkContext,
  CommandOptions,
} from '../command/command-receipt.types.js';

export interface AggregateSource {
  readonly revision?: number | bigint;
  readonly state?: Record<string, unknown>;
}

export interface ETagMutationOptions<TResult> {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly ifMatchHeader?: string;
  /**
   * For commands marked both K (idempotent) and M (conditional mutation).
   */
  readonly idempotencyKey?: string;
  readonly commandOptions?: CommandOptions;
  /**
   * Queries and acquires an exclusive row/aggregate lock (SELECT ... FOR UPDATE).
   */
  readonly lockAggregate: (
    client: pg.PoolClient,
  ) => Promise<AggregateSource | null>;
  /**
   * Executes the business mutation under the acquired aggregate lock.
   */
  readonly mutate: (
    ctx: UnitOfWorkContext,
    currentSource: AggregateSource,
  ) => Promise<TResult>;
  /**
   * Extracts the updated revision or updated state post-mutation to compute the new ETag.
   */
  readonly resolveUpdatedSource: (
    result: TResult,
    previousSource: AggregateSource,
  ) => AggregateSource;
}

export interface MutationResultWithETag<TResult> {
  readonly result: TResult;
  readonly etag: string;
  readonly isReplay: boolean;
}
