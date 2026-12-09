import type { ActorScope } from '../command/command-receipt.types.js';

export interface CursorPayload {
  readonly v: 1;
  readonly sort: string;
  readonly lastValue: string | number | null;
  readonly lastId: string;
  readonly filtersHash: string;
  readonly scopeHash: string;
  readonly exp: number;
}

export interface EncodeCursorOptions {
  readonly sort: string;
  readonly lastValue: string | number | null;
  readonly lastId: string;
  readonly filters?: Record<string, unknown>;
  readonly scope?: string | ActorScope;
  readonly ttlSeconds?: number;
}

export interface ExpectedCursorContext {
  readonly sort?: string;
  readonly filters?: Record<string, unknown>;
  readonly scope?: string | ActorScope;
}

export interface PagePaginationMeta {
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly totalCount?: number;
}

export interface Page<T> {
  readonly data: T[];
  readonly meta: {
    readonly pagination: PagePaginationMeta;
    readonly [key: string]: unknown;
  };
  readonly items?: T[];
  readonly pageInfo?: {
    readonly hasNextPage: boolean;
    readonly hasPreviousPage?: boolean;
    readonly startCursor?: string | null;
    readonly endCursor?: string | null;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface CursorConfig {
  readonly secretKey: string;
  readonly defaultTtlSeconds?: number;
}
