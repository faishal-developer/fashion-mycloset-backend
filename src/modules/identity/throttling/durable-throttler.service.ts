import { Injectable, Logger, Optional } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';
import { RedisService } from '../../platform/redis/redis.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  type ThrottlePolicy,
  type ThrottleResult,
  CANONICAL_THROTTLE_POLICIES,
} from './throttler.types.js';
import { computeKeyedSubjectHash } from './proxy-trust.util.js';

@Injectable()
export class DurableThrottlerService {
  private readonly logger = new Logger(DurableThrottlerService.name);

  private readonly memoryFallback = new Map<
    string,
    { attempts: number; blockedUntil?: Date; windowEnd: Date }
  >();

  constructor(
    private readonly db: DatabaseService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  /**
   * Inspects whether the given scope and subject are currently actively blocked
   * without incrementing the counter.
   */
  async checkOnly(
    scope: string,
    subject: string,
    policy?: ThrottlePolicy,
  ): Promise<ThrottleResult> {
    const activePolicy = policy ?? this.resolveDefaultPolicy(scope);
    const subjectHash = computeKeyedSubjectHash(scope, subject);

    if (!this.db.isConfigured()) {
      const entry = this.memoryFallback.get(`${scope}:${subjectHash}`);
      if (entry?.blockedUntil && entry.blockedUntil > new Date()) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((entry.blockedUntil.getTime() - Date.now()) / 1000),
        );
        return {
          allowed: false,
          currentAttempts: entry.attempts,
          maxAttempts: activePolicy.maxAttempts,
          retryAfterSeconds,
          blockedUntil: entry.blockedUntil,
        };
      }
      return {
        allowed: true,
        currentAttempts: entry?.attempts ?? 0,
        maxAttempts: activePolicy.maxAttempts,
      };
    }

    const res = await this.db.query<{
      attempts: number;
      blocked_until: string | null;
    }>(
      `SELECT attempts, blocked_until
       FROM security_throttles
       WHERE scope = $1 AND subject_hash = $2 AND blocked_until > NOW()
       ORDER BY blocked_until DESC
       LIMIT 1;`,
      [scope, subjectHash],
    );

    if (res.rowCount && res.rows[0]?.blocked_until) {
      const blockedUntil = new Date(res.rows[0].blocked_until);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((blockedUntil.getTime() - Date.now()) / 1000),
      );
      return {
        allowed: false,
        currentAttempts: res.rows[0].attempts,
        maxAttempts: activePolicy.maxAttempts,
        retryAfterSeconds,
        blockedUntil,
      };
    }

    return {
      allowed: true,
      currentAttempts: 0,
      maxAttempts: activePolicy.maxAttempts,
    };
  }

  /**
   * Atomically increments the attempt counter for the current window and evaluates
   * whether the request exceeds allowed limits.
   *
   * Invariants:
   * 1. If an active block already exists (blocked_until > NOW()), request is denied immediately.
   * 2. Upserts into security_throttles using ON CONFLICT (scope, subject_hash, window_start).
   * 3. If attempts exceed maxAttempts, sets blocked_until = NOW() + cooldownSeconds.
   * 4. Redis loss cannot reset limits; PostgreSQL is the authoritative durable floor.
   */
  async incrementAndCheck(
    scope: string,
    subject: string,
    policy?: ThrottlePolicy,
  ): Promise<ThrottleResult> {
    const activePolicy = policy ?? this.resolveDefaultPolicy(scope);
    const subjectHash = computeKeyedSubjectHash(scope, subject);
    const now = new Date();

    if (!this.db.isConfigured()) {
      const key = `${scope}:${subjectHash}`;
      const existing = this.memoryFallback.get(key);

      if (existing?.blockedUntil && existing.blockedUntil > now) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((existing.blockedUntil.getTime() - now.getTime()) / 1000),
        );
        return {
          allowed: false,
          currentAttempts: existing.attempts,
          maxAttempts: activePolicy.maxAttempts,
          retryAfterSeconds,
          blockedUntil: existing.blockedUntil,
        };
      }

      let attempts = 1;
      let windowEnd = new Date(
        now.getTime() + activePolicy.windowSeconds * 1000,
      );
      if (existing && existing.windowEnd > now) {
        attempts = existing.attempts + 1;
        windowEnd = existing.windowEnd;
      }

      let blockedUntil: Date | undefined;
      if (attempts > activePolicy.maxAttempts) {
        blockedUntil = new Date(
          now.getTime() + activePolicy.cooldownSeconds * 1000,
        );
      }

      this.memoryFallback.set(key, { attempts, blockedUntil, windowEnd });

      if (blockedUntil && blockedUntil > now) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((blockedUntil.getTime() - now.getTime()) / 1000),
        );
        return {
          allowed: false,
          currentAttempts: attempts,
          maxAttempts: activePolicy.maxAttempts,
          retryAfterSeconds,
          blockedUntil,
        };
      }

      return {
        allowed: true,
        currentAttempts: attempts,
        maxAttempts: activePolicy.maxAttempts,
      };
    }

    // Fast-path: check Redis block cache before querying PostgreSQL (DB remains authoritative floor)
    const blockCacheKey = `throttle:block:${scope}:${subjectHash}`;
    if (this.redisService?.isReady()) {
      const cachedBlock = await this.redisService.get(blockCacheKey);
      if (cachedBlock) {
        try {
          const parsed = JSON.parse(cachedBlock) as {
            blockedUntil: string;
            attempts: number;
          };
          const blockedUntil = new Date(parsed.blockedUntil);
          if (blockedUntil > now) {
            const retryAfterSeconds = Math.max(
              1,
              Math.ceil((blockedUntil.getTime() - now.getTime()) / 1000),
            );
            return {
              allowed: false,
              currentAttempts: parsed.attempts,
              maxAttempts: activePolicy.maxAttempts,
              retryAfterSeconds,
              blockedUntil,
            };
          }
        } catch {
          // Ignore malformed Redis block entry and fall back to PostgreSQL
        }
      }
    }

    // 1. Check if an active block already exists across prior windows
    const existingBlock = await this.db.query<{
      attempts: number;
      blocked_until: string | null;
    }>(
      `SELECT attempts, blocked_until
       FROM security_throttles
       WHERE scope = $1 AND subject_hash = $2 AND blocked_until > NOW()
       ORDER BY blocked_until DESC
       LIMIT 1;`,
      [scope, subjectHash],
    );

    if (existingBlock.rowCount && existingBlock.rows[0]?.blocked_until) {
      const blockedUntil = new Date(existingBlock.rows[0].blocked_until);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((blockedUntil.getTime() - now.getTime()) / 1000),
      );
      this.logger.warn(
        `Throttling rejected request under scope "${scope}" (blocked until ${blockedUntil.toISOString()})`,
      );
      if (this.redisService?.isReady()) {
        void this.redisService.set(
          blockCacheKey,
          JSON.stringify({
            blockedUntil: blockedUntil.toISOString(),
            attempts: existingBlock.rows[0].attempts,
          }),
          retryAfterSeconds,
        );
      }
      return {
        allowed: false,
        currentAttempts: existingBlock.rows[0].attempts,
        maxAttempts: activePolicy.maxAttempts,
        retryAfterSeconds,
        blockedUntil,
      };
    }

    // 2. Compute fixed window boundaries
    const windowMs = activePolicy.windowSeconds * 1000;
    const windowStartMs = Math.floor(now.getTime() / windowMs) * windowMs;
    const windowEndMs = windowStartMs + windowMs;
    const windowStart = new Date(windowStartMs);
    const windowEnd = new Date(windowEndMs);

    const cooldownMs = activePolicy.cooldownSeconds * 1000;
    const cooldownTarget = new Date(now.getTime() + cooldownMs);

    // 3. Atomic PostgreSQL upsert
    const upsertRes = await this.db.query<{
      attempts: number;
      blocked_until: string | null;
    }>(
      `INSERT INTO security_throttles (
         scope, subject_hash, window_start, window_end, attempts, blocked_until, updated_at, created_at
       ) VALUES (
         $1, $2, $3, $4, 1,
         CASE WHEN 1 > $5 THEN $6::timestamptz ELSE NULL END,
         NOW(), NOW()
       )
       ON CONFLICT (scope, subject_hash, window_start)
       DO UPDATE SET
         attempts = security_throttles.attempts + 1,
         blocked_until = CASE
           WHEN (security_throttles.attempts + 1) > $5
                AND (security_throttles.blocked_until IS NULL OR security_throttles.blocked_until < $6::timestamptz)
             THEN $6::timestamptz
           ELSE security_throttles.blocked_until
         END,
         updated_at = NOW()
       RETURNING attempts, blocked_until;`,
      [
        scope,
        subjectHash,
        windowStart,
        windowEnd,
        activePolicy.maxAttempts,
        cooldownTarget,
      ],
    );

    const row = upsertRes.rows[0];
    if (row && row.blocked_until) {
      const blockedUntil = new Date(row.blocked_until);
      if (blockedUntil > now) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((blockedUntil.getTime() - now.getTime()) / 1000),
        );
        this.logger.warn(
          `Throttling limit exceeded for scope "${scope}" (attempts: ${row.attempts}, max: ${activePolicy.maxAttempts})`,
        );
        if (this.redisService?.isReady()) {
          void this.redisService.set(
            blockCacheKey,
            JSON.stringify({
              blockedUntil: blockedUntil.toISOString(),
              attempts: row.attempts,
            }),
            retryAfterSeconds,
          );
        }
        return {
          allowed: false,
          currentAttempts: row.attempts,
          maxAttempts: activePolicy.maxAttempts,
          retryAfterSeconds,
          blockedUntil,
        };
      }
    }

    return {
      allowed: true,
      currentAttempts: row?.attempts ?? 1,
      maxAttempts: activePolicy.maxAttempts,
    };
  }

  /**
   * Enforces throttle policy, throwing DomainException('TOO_MANY_REQUESTS') if breached.
   */
  async assertAllowed(
    scope: string,
    subject: string,
    policy?: ThrottlePolicy,
  ): Promise<void> {
    const result = await this.incrementAndCheck(scope, subject, policy);
    if (!result.allowed) {
      const seconds = result.retryAfterSeconds ?? 60;
      throw new DomainException('RATE_LIMITED', {
        message: `Too many requests. Please try again in ${seconds} seconds.`,
      });
    }
  }

  /**
   * Resets the attempt counter for a subject under a scope (e.g. after successful authentication).
   */
  async reset(scope: string, subject: string): Promise<void> {
    const subjectHash = computeKeyedSubjectHash(scope, subject);
    this.memoryFallback.delete(`${scope}:${subjectHash}`);

    if (!this.db.isConfigured()) {
      return;
    }

    await this.db.query(
      `DELETE FROM security_throttles
       WHERE scope = $1 AND subject_hash = $2;`,
      [scope, subjectHash],
    );
  }

  private resolveDefaultPolicy(scope: string): ThrottlePolicy {
    for (const p of Object.values(CANONICAL_THROTTLE_POLICIES)) {
      if (p.scope === scope) {
        return p;
      }
    }
    return {
      scope,
      maxAttempts: 10,
      windowSeconds: 900,
      cooldownSeconds: 900,
    };
  }
}
