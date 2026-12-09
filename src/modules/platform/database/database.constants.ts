/**
 * Database pool and timeout constants adhering to ADR-003 & Technical Specification § 3.4.
 *
 * Process-wide pool with maximum 5 connections including background jobs.
 * Statement timeout initially 3s and lock timeout 1s for requests.
 */
export const DATABASE_CONSTANTS = {
  /** Maximum connections across the single process-wide pool (ADR-003). */
  MAX_CONNECTIONS: 5,

  /** Connection acquisition timeout from pool in milliseconds. */
  CONNECTION_TIMEOUT_MS: 30000,

  /** Connection idle timeout before release in milliseconds. */
  IDLE_TIMEOUT_MS: 30000,

  /** Default statement execution timeout in milliseconds (ADR-003). */
  DEFAULT_STATEMENT_TIMEOUT_MS: 3000,

  /** Default lock acquisition timeout in milliseconds (ADR-003). */
  DEFAULT_LOCK_TIMEOUT_MS: 1000,

  /** DI token for database connection pool. */
  POOL_TOKEN: Symbol('PLATFORM_DATABASE_POOL'),

  /** DI token for Drizzle ORM instance. */
  DRIZZLE_TOKEN: Symbol('PLATFORM_DRIZZLE_ORM'),

  /** DI token for Clock service. */
  CLOCK_TOKEN: Symbol('PLATFORM_CLOCK_SERVICE'),
} as const;
