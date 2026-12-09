/**
 * Delivery Domain Constants
 * Strictly conforming to:
 * - API SPECIFICATION.md §§ 4.1, 4.2, 6.5, 8.4, 15.1
 * - docs/BACKEND-DECISIONS.md § 4
 * - task-backlog.md DEL-001
 */

export const DELIVERY_CONSTANTS = {
  // Country & Currency
  COUNTRY_CODE: 'BD',
  DEFAULT_CURRENCY: 'BDT',

  // Payload & Rule Limits
  MAX_CODES_PER_ZONE: 1000,
  MAX_AREA_RULES_BYTES: 65536, // 64 KiB
  MAX_ITEMS_PER_DISCOVERY: 50,
  MAX_QUANTITY_PER_ITEM: 100,
  MAX_CODE_LENGTH: 40,
  MAX_NAME_LENGTH: 100,
  MAX_METHOD_CODE_LENGTH: 40,
  MAX_DISTRICT_CODE_LENGTH: 32,
  MAX_AREA_CODE_LENGTH: 64,
  MAX_POSTAL_CODE_LENGTH: 20,

  // Pagination defaults
  DEFAULT_PAGE_LIMIT: 50,
  MAX_PAGE_LIMIT: 100,

  // Specificity Ranks for Delivery Zone Matching
  // Exact area takes precedence over postal prefix, which takes precedence over district, which takes precedence over fallback
  SPECIFICITY_RANKS: {
    EXACT_AREA: 4,
    POSTAL_PREFIX: 3,
    DISTRICT: 2,
    FALLBACK: 1,
  },

  // Cache Profiles (API SPEC § 15.1)
  CACHE_CONTROL_C86400:
    'public, max-age=86400, s-maxage=86400, stale-while-revalidate=600',
  CACHE_CONTROL_NO_STORE: 'private, no-store',
} as const;
