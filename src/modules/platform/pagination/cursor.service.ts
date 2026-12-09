import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { ActorScope } from '../command/command-receipt.types.js';
import { canonicalizeJson } from '../command/canonical-digest.util.js';
import type {
  CursorConfig,
  CursorPayload,
  EncodeCursorOptions,
  ExpectedCursorContext,
  Page,
} from './cursor.types.js';
import type { PageLimitPolicy } from './pagination.constants.js';
import {
  CURSOR_CONFIG_TOKEN,
  DEFAULT_CURSOR_TTL_SECONDS,
} from './pagination.constants.js';
import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';

@Injectable()
export class CursorService {
  private readonly logger = new Logger(CursorService.name);
  private readonly secretKey: string;
  private readonly defaultTtlSeconds: number;

  constructor(@Optional() @Inject(CURSOR_CONFIG_TOKEN) config?: CursorConfig) {
    const envSecret =
      process.env.CURSOR_SIGNING_SECRET ?? process.env.APP_SECRET;

    if (process.env.NODE_ENV === 'production') {
      const candidate = config?.secretKey ?? envSecret;
      if (!candidate || candidate.length < 32) {
        throw new Error(
          'Production security invariant: CURSOR_SIGNING_SECRET must be at least 32 characters.',
        );
      }
      this.secretKey = candidate;
    } else {
      this.secretKey =
        config?.secretKey ??
        envSecret ??
        'development-cursor-secret-key-at-least-32-chars-long';
    }

    this.defaultTtlSeconds =
      config?.defaultTtlSeconds ?? DEFAULT_CURSOR_TTL_SECONDS;
  }

  /**
   * Normalizes arbitrary query filters for deterministic hashing.
   * Excludes pagination transport keys (cursor, limit, sort, page).
   */
  normalizeFilters(
    filters: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    if (!filters || typeof filters !== 'object') {
      return {};
    }

    const ignoredKeys = new Set(['cursor', 'limit', 'sort', 'page']);
    const normalized: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(filters)) {
      if (ignoredKeys.has(key)) {
        continue;
      }
      if (val === undefined || val === null || val === '') {
        continue;
      }
      normalized[key] = val;
    }

    return normalized;
  }

  /**
   * Computes a SHA-256 hash of normalized query filters.
   */
  computeFiltersHash(filters: Record<string, unknown> | undefined): string {
    const normalized = this.normalizeFilters(filters);
    const canonical = canonicalizeJson(normalized);
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
  }

  /**
   * Computes a SHA-256 hash of access scope / actor to prevent cross-scope cursor replay.
   */
  computeScopeHash(scope: string | ActorScope | undefined): string {
    if (!scope) {
      return createHash('sha256').update('public', 'utf8').digest('hex');
    }

    if (typeof scope === 'string') {
      return createHash('sha256')
        .update(scope.trim().toLowerCase(), 'utf8')
        .digest('hex');
    }

    const raw = `${scope.actorType.toLowerCase()}:${scope.actorId.trim().toLowerCase()}`;
    return createHash('sha256').update(raw, 'utf8').digest('hex');
  }

  /**
   * Encodes a signed scoped cursor conforming to API SPECIFICATION.md § 2.4:
   * "Use opaque signed cursors bound to sort, normalized filters, locale and access scope.
   * Stable ordering always includes an ID tie-breaker."
   */
  encodeCursor(options: EncodeCursorOptions): string {
    if (!options.sort || !options.sort.trim()) {
      throw new Error('encodeCursor requires a non-empty sort definition.');
    }
    if (!options.lastId || !options.lastId.trim()) {
      throw new Error('encodeCursor requires a non-empty tie-breaker lastId.');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const exp = nowSeconds + (options.ttlSeconds ?? this.defaultTtlSeconds);

    const payload: CursorPayload = {
      v: 1,
      sort: options.sort.trim(),
      lastValue: options.lastValue,
      lastId: options.lastId.trim(),
      filtersHash: this.computeFiltersHash(options.filters),
      scopeHash: this.computeScopeHash(options.scope),
      exp,
    };

    const canonicalPayload = canonicalizeJson(payload);
    const hmac = createHmac('sha256', this.secretKey)
      .update(canonicalPayload, 'utf8')
      .digest();

    const encodedPayload = Buffer.from(canonicalPayload, 'utf8').toString(
      'base64url',
    );
    const encodedSig = hmac.toString('base64url');

    return `${encodedPayload}.${encodedSig}`;
  }

  /**
   * Decodes and strictly validates an opaque signed cursor.
   *
   * Enforces:
   * 1. Constant-time signature verification (timingSafeEqual)
   * 2. Expiration boundary
   * 3. Sort alignment
   * 4. Normalized filters binding (rejection on changed filters with 400 INVALID_CURSOR)
   * 5. Access scope binding (rejection on cross-actor reuse with 400 INVALID_CURSOR)
   */
  decodeAndValidateCursor(
    cursor: string,
    expected?: ExpectedCursorContext,
  ): CursorPayload {
    if (!cursor || typeof cursor !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message: 'The provided pagination cursor is missing or invalid.',
      });
    }

    const parts = cursor.trim().split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message: 'The provided pagination cursor is malformed.',
      });
    }

    const [encodedPayload, encodedSig] = parts;

    let payloadJson: string;
    let actualSig: Buffer;
    try {
      payloadJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
      actualSig = Buffer.from(encodedSig, 'base64url');
    } catch {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message: 'The provided pagination cursor contains invalid encoding.',
      });
    }

    // Constant-time HMAC signature verification
    const expectedSig = createHmac('sha256', this.secretKey)
      .update(payloadJson, 'utf8')
      .digest();

    if (
      actualSig.length !== expectedSig.length ||
      !timingSafeEqual(actualSig, expectedSig)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message:
          'The provided pagination cursor signature is invalid or tampered.',
      });
    }

    let payload: CursorPayload;
    try {
      payload = JSON.parse(payloadJson) as CursorPayload;
    } catch {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message: 'The provided pagination cursor payload is corrupt.',
      });
    }

    if (payload.v !== 1 || typeof payload.exp !== 'number') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message:
          'The provided pagination cursor schema version is unsupported.',
      });
    }

    // Check expiration
    const currentEpoch = Math.floor(Date.now() / 1000);
    if (payload.exp < currentEpoch) {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
        message: 'The provided pagination cursor has expired.',
      });
    }

    if (expected) {
      // Validate sort match
      if (expected.sort && payload.sort !== expected.sort.trim()) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message:
            'The pagination cursor cannot be reused with a different sort order.',
        });
      }

      // Validate filters binding
      if (expected.filters !== undefined) {
        const expectedFiltersHash = this.computeFiltersHash(expected.filters);
        if (payload.filtersHash !== expectedFiltersHash) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
            message:
              'The pagination cursor cannot be reused against changed query filters.',
          });
        }
      }

      // Validate scope binding
      if (expected.scope !== undefined) {
        const expectedScopeHash = this.computeScopeHash(expected.scope);
        if (payload.scopeHash !== expectedScopeHash) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
            message:
              'The pagination cursor cannot be reused across different actor or access scopes.',
          });
        }
      }
    }

    return payload;
  }

  /**
   * Resolves and bounds requested page limit according to the resource policy.
   */
  resolvePageLimit(
    requestedLimit: number | undefined,
    policy: PageLimitPolicy,
  ): number {
    if (
      typeof requestedLimit !== 'number' ||
      !Number.isInteger(requestedLimit) ||
      requestedLimit < 1
    ) {
      return policy.default;
    }

    if (requestedLimit > policy.max) {
      return policy.max;
    }

    return requestedLimit;
  }

  /**
   * Builds the standard Page<T> response envelope with pagination metadata.
   * Expects query to have fetched (limit + 1) items to check hasMore without deep COUNT(*).
   */
  buildPage<T>(
    items: readonly T[],
    limit: number,
    extractCursorOpts: (lastItem: T) => EncodeCursorOptions,
  ): Page<T> {
    const hasMore = items.length > limit;
    const data = hasMore ? items.slice(0, limit) : [...items];

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const lastItem = data[data.length - 1];
      const opts = extractCursorOpts(lastItem);
      nextCursor = this.encodeCursor(opts);
    }

    return {
      data,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  decode(cursor: string, expected?: ExpectedCursorContext): CursorPayload {
    return this.decodeAndValidateCursor(cursor, expected);
  }

  encode(options: EncodeCursorOptions): string {
    return this.encodeCursor(options);
  }
}
