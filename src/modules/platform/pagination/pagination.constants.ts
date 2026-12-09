export interface PageLimitPolicy {
  readonly default: number;
  readonly max: number;
}

/**
 * Standard page limits per API SPECIFICATION.md § 2.4:
 * - Defaults: public products 24/max 48; admin lists 25/max 100;
 *   message pages 50/max 100; job/error/audit lists 25/max 100.
 */
export const PAGE_LIMIT_POLICIES = {
  PUBLIC_PRODUCTS: {
    default: 24,
    max: 48,
  },
  ADMIN_LISTS: {
    default: 25,
    max: 100,
  },
  MESSAGE_PAGES: {
    default: 50,
    max: 100,
  },
  OPERATIONS_LISTS: {
    default: 25,
    max: 100,
  },
} as const;

export const DEFAULT_CURSOR_TTL_SECONDS = 86400; // 24 hours
export const CURSOR_CONFIG_TOKEN = 'CURSOR_CONFIG_TOKEN';
