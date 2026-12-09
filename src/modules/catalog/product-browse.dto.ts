import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { SLUG_REGEX, MONEY_REGEX } from './product.constants.js';

export type ProductSortKey =
  'newest' | 'price_asc' | 'price_desc' | 'bestselling' | 'trending';

export const ALLOWED_SORT_KEYS: readonly ProductSortKey[] = [
  'newest',
  'price_asc',
  'price_desc',
  'bestselling',
  'trending',
] as const;

export interface ProductListQuery {
  q?: string;
  categorySlug?: string;
  collectionSlug?: string;
  brandSlug?: string;
  tagSlug?: string;
  minPriceMinor?: string;
  maxPriceMinor?: string;
  inStock?: boolean;
  sort: ProductSortKey;
  locale: 'en' | 'bn';
  cursor?: string;
  limit: number;
  options: Record<string, string>;
}

export interface ProductFilters {
  categories: Array<{
    id: string;
    slug: string;
    name: string;
    depth: number;
    hasChildren: boolean;
  }>;
  brands: Array<{
    id: string;
    name: string;
    slug: string;
  }>;
  tags?: Array<{
    id: string;
    name: string;
    slug: string;
  }>;
  priceRange: {
    minPriceMinor: string;
    maxPriceMinor: string;
    currency: 'BDT';
  };
  options: Array<{
    code: string;
    label: string;
    values: Array<{
      code: string;
      label: string;
    }>;
  }>;
  sortOptions: Array<{
    key: ProductSortKey;
    label: string;
  }>;
}

export interface ProductFiltersQuery {
  locale: 'en' | 'bn';
  categorySlug?: string;
}

const OPTION_FILTER_REGEX = /^option\.([a-zA-Z0-9_-]{1,50})$/;
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_REGEX = /(\+?880\d{9,10}|01\d{9}|\b\d{10,14}\b)/g;

/**
 * Scrubs contact-like values (emails, phone numbers) from search queries for privacy-safe logging.
 * Conforms to BRD § 4, § 7 and API SPECIFICATION § 4.1.
 */
export function scrubContactInfo(input: string): string {
  if (!input) return input;
  return input
    .replace(EMAIL_REGEX, '[REDACTED_EMAIL]')
    .replace(PHONE_REGEX, '[REDACTED_PHONE]');
}

/**
 * Validates product list query strictly.
 * Unknown filters trigger 422 VALIDATION_FAILED.
 * Conforms to API SPECIFICATION.md § 4.1 line 317.
 */
export function validateProductListQuery(raw: unknown): ProductListQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Query parameters must be a key-value object.',
    });
  }

  const query = raw as Record<string, unknown>;
  const knownKeys = new Set([
    'q',
    'categorySlug',
    'collectionSlug',
    'brandSlug',
    'tagSlug',
    'tag',
    'tags',
    'minPriceMinor',
    'maxPriceMinor',
    'inStock',
    'sort',
    'locale',
    'cursor',
    'limit',
  ]);

  const options: Record<string, string> = {};

  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || val === null || val === '') {
      continue;
    }

    const optMatch = key.match(OPTION_FILTER_REGEX);
    if (optMatch) {
      if (typeof val !== 'string' || !val.trim()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Option filter "${key}" must have a non-empty string value.`,
          details: [
            {
              field: key,
              code: 'INVALID_OPTION_VALUE',
              message: 'Value cannot be empty',
            },
          ],
        });
      }
      options[optMatch[1]] = val.trim();
      continue;
    }

    if (!knownKeys.has(key)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query filter "${key}". Unknown filters return 422.`,
        details: [
          {
            field: key,
            code: 'UNKNOWN_FILTER',
            message: 'Filter not permitted',
          },
        ],
      });
    }
  }

  if (Object.keys(options).length > 5) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Maximum five option filters allowed per request.',
      details: [
        {
          field: 'options',
          code: 'MAX_OPTION_FILTERS_EXCEEDED',
          message: 'At most 5 options',
        },
      ],
    });
  }

  // 1. q
  let q: string | undefined;
  if (query.q !== undefined && query.q !== null && query.q !== '') {
    if (typeof query.q !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Search query "q" must be a string.',
        details: [
          { field: 'q', code: 'INVALID_TYPE', message: 'Must be a string' },
        ],
      });
    }
    const cleanQ = query.q.trim();
    if (cleanQ.length < 2 || cleanQ.length > 100) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Search query "q" must be between 2 and 100 characters.',
        details: [
          {
            field: 'q',
            code: 'INVALID_LENGTH',
            message: 'Length must be 2..100',
          },
        ],
      });
    }
    q = cleanQ;
  }

  // 2. categorySlug, collectionSlug, brandSlug
  let categorySlug: string | undefined;
  if (query.categorySlug) {
    if (
      typeof query.categorySlug !== 'string' ||
      !SLUG_REGEX.test(query.categorySlug.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'categorySlug must be a valid lowercase URL slug.',
        details: [
          {
            field: 'categorySlug',
            code: 'INVALID_SLUG',
            message: 'Invalid slug',
          },
        ],
      });
    }
    categorySlug = query.categorySlug.trim();
  }

  let collectionSlug: string | undefined;
  if (query.collectionSlug) {
    if (
      typeof query.collectionSlug !== 'string' ||
      !SLUG_REGEX.test(query.collectionSlug.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'collectionSlug must be a valid lowercase URL slug.',
        details: [
          {
            field: 'collectionSlug',
            code: 'INVALID_SLUG',
            message: 'Invalid slug',
          },
        ],
      });
    }
    collectionSlug = query.collectionSlug.trim();
  }

  let brandSlug: string | undefined;
  if (query.brandSlug) {
    if (
      typeof query.brandSlug !== 'string' ||
      !SLUG_REGEX.test(query.brandSlug.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'brandSlug must be a valid lowercase URL slug.',
        details: [
          { field: 'brandSlug', code: 'INVALID_SLUG', message: 'Invalid slug' },
        ],
      });
    }
    brandSlug = query.brandSlug.trim();
  }

  // 2b. tagSlug / tag / tags
  let tagSlug: string | undefined;
  const rawTag = query.tagSlug ?? query.tag ?? query.tags;
  if (rawTag !== undefined && rawTag !== null && rawTag !== '') {
    if (typeof rawTag !== 'string' || !rawTag.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Tag parameter must be a non-empty string.',
        details: [
          { field: 'tag', code: 'INVALID_TAG', message: 'Invalid tag format' },
        ],
      });
    }
    const cleanTag = rawTag.trim().toLowerCase();
    if (!SLUG_REGEX.test(cleanTag)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Tag must be a valid slug (1..160 lowercase letters, numbers, or hyphens).',
        details: [
          { field: 'tag', code: 'INVALID_TAG_SLUG', message: 'Invalid tag format' },
        ],
      });
    }
    tagSlug = cleanTag;
  }

  // 3. minPriceMinor & maxPriceMinor
  let minPriceMinor: string | undefined;
  if (
    query.minPriceMinor !== undefined &&
    query.minPriceMinor !== null &&
    query.minPriceMinor !== ''
  ) {
    const str = String(query.minPriceMinor).trim();
    if (!MONEY_REGEX.test(str)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'minPriceMinor must be a non-negative integer in minor units.',
        details: [
          {
            field: 'minPriceMinor',
            code: 'INVALID_PRICE',
            message: 'Must be non-negative integer',
          },
        ],
      });
    }
    minPriceMinor = str;
  }

  let maxPriceMinor: string | undefined;
  if (
    query.maxPriceMinor !== undefined &&
    query.maxPriceMinor !== null &&
    query.maxPriceMinor !== ''
  ) {
    const str = String(query.maxPriceMinor).trim();
    if (!MONEY_REGEX.test(str)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'maxPriceMinor must be a non-negative integer in minor units.',
        details: [
          {
            field: 'maxPriceMinor',
            code: 'INVALID_PRICE',
            message: 'Must be non-negative integer',
          },
        ],
      });
    }
    maxPriceMinor = str;
  }

  if (minPriceMinor !== undefined && maxPriceMinor !== undefined) {
    if (BigInt(minPriceMinor) > BigInt(maxPriceMinor)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'minPriceMinor cannot be greater than maxPriceMinor.',
        details: [
          {
            field: 'minPriceMinor',
            code: 'INVALID_RANGE',
            message: 'minPriceMinor > maxPriceMinor',
          },
        ],
      });
    }
  }

  // 4. inStock
  let inStock: boolean | undefined;
  if (
    query.inStock !== undefined &&
    query.inStock !== null &&
    query.inStock !== ''
  ) {
    if (
      query.inStock === true ||
      query.inStock === 'true' ||
      query.inStock === '1'
    ) {
      inStock = true;
    } else if (
      query.inStock === false ||
      query.inStock === 'false' ||
      query.inStock === '0'
    ) {
      inStock = false;
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'inStock must be a boolean.',
        details: [
          {
            field: 'inStock',
            code: 'INVALID_BOOLEAN',
            message: 'Must be true or false',
          },
        ],
      });
    }
  }

  // 5. sort
  let sort: ProductSortKey = 'newest';
  if (query.sort !== undefined && query.sort !== null && query.sort !== '') {
    if (
      typeof query.sort !== 'string' ||
      !ALLOWED_SORT_KEYS.includes(query.sort as ProductSortKey)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `sort must be one of: ${ALLOWED_SORT_KEYS.join(', ')}.`,
        details: [
          { field: 'sort', code: 'INVALID_SORT', message: 'Invalid sort key' },
        ],
      });
    }
    sort = query.sort as ProductSortKey;
  }

  // 6. locale
  let locale: 'en' | 'bn' = 'en';
  if (
    query.locale !== undefined &&
    query.locale !== null &&
    query.locale !== ''
  ) {
    if (query.locale === 'en' || query.locale === 'bn') {
      locale = query.locale;
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'locale must be "en" or "bn".',
        details: [
          {
            field: 'locale',
            code: 'INVALID_LOCALE',
            message: 'Supported locales: en, bn',
          },
        ],
      });
    }
  }

  // 7. cursor
  let cursor: string | undefined;
  if (
    query.cursor !== undefined &&
    query.cursor !== null &&
    query.cursor !== ''
  ) {
    if (typeof query.cursor !== 'string' || query.cursor.length > 512) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'cursor must be a valid string <= 512 chars.',
        details: [
          {
            field: 'cursor',
            code: 'INVALID_CURSOR',
            message: 'Invalid cursor token',
          },
        ],
      });
    }
    cursor = query.cursor.trim();
  }

  // 8. limit
  let limit = 24;
  if (query.limit !== undefined && query.limit !== null && query.limit !== '') {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 48) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'limit must be an integer between 1 and 48.',
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: 'Limit bounds: 1..48',
          },
        ],
      });
    }
    limit = parsed;
  }

  return {
    q,
    categorySlug,
    collectionSlug,
    brandSlug,
    tagSlug,
    minPriceMinor,
    maxPriceMinor,
    inStock,
    sort,
    locale,
    cursor,
    limit,
    options,
  };
}

/**
 * Validates product filters query strictly.
 * Allows only locale and optional categorySlug.
 */
export function validateProductFiltersQuery(raw: unknown): ProductFiltersQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Query parameters must be a key-value object.',
    });
  }

  const query = raw as Record<string, unknown>;
  const allowedKeys = new Set(['locale', 'categorySlug']);

  for (const key of Object.keys(query)) {
    if (query[key] !== undefined && query[key] !== null && query[key] !== '') {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query filter "${key}".`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FILTER',
              message: 'Filter not permitted',
            },
          ],
        });
      }
    }
  }

  let locale: 'en' | 'bn' = 'en';
  if (
    query.locale !== undefined &&
    query.locale !== null &&
    query.locale !== ''
  ) {
    if (query.locale === 'en' || query.locale === 'bn') {
      locale = query.locale;
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'locale must be "en" or "bn".',
        details: [
          {
            field: 'locale',
            code: 'INVALID_LOCALE',
            message: 'Supported locales: en, bn',
          },
        ],
      });
    }
  }

  let categorySlug: string | undefined;
  if (query.categorySlug) {
    if (
      typeof query.categorySlug !== 'string' ||
      !SLUG_REGEX.test(query.categorySlug.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'categorySlug must be a valid lowercase URL slug.',
        details: [
          {
            field: 'categorySlug',
            code: 'INVALID_SLUG',
            message: 'Invalid slug',
          },
        ],
      });
    }
    categorySlug = query.categorySlug.trim();
  }

  return {
    locale,
    categorySlug,
  };
}
