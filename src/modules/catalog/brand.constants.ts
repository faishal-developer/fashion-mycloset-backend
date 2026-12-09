/**
 * CAT-002: Brand, Collection, Tag, and Product Relationship Constants.
 * Conforms to BRD § 2, API SPECIFICATION.md §§ 4.1, 8.1, 8.2, and BACKEND-DECISIONS.md §§ 7, 11.
 */

export const BRAND_CONSTANTS = {
  NAME_MIN_LENGTH: 1,
  NAME_MAX_LENGTH: 120,
  SLUG_MIN_LENGTH: 1,
  SLUG_MAX_LENGTH: 160,
  DESCRIPTION_MAX_LENGTH: 2000,
  DEFAULT_PUBLIC_LIMIT: 20,
  MAX_PUBLIC_LIMIT: 100,
  DEFAULT_ADMIN_LIMIT: 20,
  MAX_ADMIN_LIMIT: 100,
  CACHE_CONTROL_PUBLIC: 'public, max-age=300',
  DEFAULT_STATUS: 'active' as const,
  ALLOWED_STATUSES: ['active', 'archived'] as const,
};

export const COLLECTION_CONSTANTS = {
  NAME_MIN_LENGTH: 1,
  NAME_MAX_LENGTH: 120,
  SLUG_MIN_LENGTH: 1,
  SLUG_MAX_LENGTH: 160,
  DESCRIPTION_MAX_LENGTH: 2000,
  MAX_MEMBERS: 500,
  DEFAULT_PUBLIC_LIMIT: 20,
  MAX_PUBLIC_LIMIT: 100,
  DEFAULT_ADMIN_LIMIT: 20,
  MAX_ADMIN_LIMIT: 100,
  CACHE_CONTROL_PUBLIC: 'public, max-age=300',
  DEFAULT_STATUS: 'draft' as const,
  ALLOWED_STATUSES: ['draft', 'published', 'archived'] as const,
};

export const TAG_CONSTANTS = {
  SLUG_MIN_LENGTH: 1,
  SLUG_MAX_LENGTH: 120,
  LABEL_MAX_LENGTH: 100,
  DEFAULT_ADMIN_LIMIT: 20,
  MAX_ADMIN_LIMIT: 100,
};

export const PRODUCT_LINKS_CONSTANTS = {
  MAX_LINKS: 16,
  ALLOWED_KINDS: ['related', 'complementary'] as const,
};

export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
