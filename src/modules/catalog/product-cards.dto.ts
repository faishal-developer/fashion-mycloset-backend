import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { UUID_REGEX } from './product.constants.js';
import type { ProductCard } from './product.dto.js';

export interface ProductCardsResolveInput {
  ids: string[];
}

export interface ProductCardsQuery {
  locale: 'en' | 'bn';
}

export interface RecommendationsQuery {
  limit: number;
  locale: 'en' | 'bn';
}

export interface RecommendationView {
  basis: 'purchase_category' | 'bestseller_fallback';
  asOf: string;
  products: ProductCard[];
}

/**
 * Validates POST /catalog/product-cards request body.
 * - Must be an object with strictly allowlisted "ids" property.
 * - ids must be an array of 1..20 valid UUIDs.
 * - Conforms to API SPECIFICATION § 4.1 line 309 & § 6 line 446.
 */
export function validateProductCardsInput(
  raw: unknown,
): ProductCardsResolveInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Request body must be a JSON object containing an "ids" array.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'JSON object required',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['ids']);
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property in request body: "${k}". Only "ids" is allowed.`,
        details: [
          {
            field: k,
            code: 'UNRECOGNIZED_PROPERTY',
            message: 'Unknown property',
          },
        ],
      });
    }
  }

  if (!obj.ids || !Array.isArray(obj.ids)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'ids must be an array of UUIDs.',
      details: [
        { field: 'ids', code: 'INVALID_TYPE', message: 'Array expected' },
      ],
    });
  }

  if (obj.ids.length < 1 || obj.ids.length > 20) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `ids array must contain between 1 and 20 UUIDs. Received ${obj.ids.length}.`,
      details: [
        {
          field: 'ids',
          code: 'OUT_OF_BOUNDS',
          message: 'Must contain between 1 and 20 items',
        },
      ],
    });
  }

  const validatedIds: string[] = [];
  for (let i = 0; i < obj.ids.length; i++) {
    const item = obj.ids[i];
    if (typeof item !== 'string' || !UUID_REGEX.test(item.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid UUID at index ${i}: "${String(item)}".`,
        details: [
          {
            field: `ids[${i}]`,
            code: 'INVALID_UUID',
            message: 'Valid UUID required',
          },
        ],
      });
    }
    validatedIds.push(item.trim());
  }

  return { ids: validatedIds };
}

/**
 * Validates query parameters for POST /catalog/product-cards.
 */
export function validateProductCardsQuery(raw: unknown): ProductCardsQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { locale: 'en' };
  }

  const query = raw as Record<string, unknown>;
  const allowedKeys = new Set(['locale']);
  for (const k of Object.keys(query)) {
    if (!allowedKeys.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameter: "${k}". Allowed: locale.`,
        details: [
          {
            field: k,
            code: 'UNRECOGNIZED_QUERY_PARAM',
            message: 'Unknown query param',
          },
        ],
      });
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

  return { locale };
}

/**
 * Validates query parameters for GET /me/recommendations.
 * - limit: optional integer 1..8 (default 8).
 * - locale: optional 'en' | 'bn' (default 'en').
 * - Unknown parameters return 422.
 */
export function validateRecommendationsQuery(
  raw: unknown,
): RecommendationsQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { limit: 8, locale: 'en' };
  }

  const query = raw as Record<string, unknown>;
  const allowedKeys = new Set(['limit', 'locale']);
  for (const k of Object.keys(query)) {
    if (!allowedKeys.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown query parameter: "${k}". Allowed: limit, locale.`,
        details: [
          {
            field: k,
            code: 'UNRECOGNIZED_QUERY_PARAM',
            message: 'Unknown query param',
          },
        ],
      });
    }
  }

  let limit = 8;
  if (query.limit !== undefined && query.limit !== null && query.limit !== '') {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'limit must be an integer between 1 and 8.',
        details: [
          {
            field: 'limit',
            code: 'OUT_OF_BOUNDS',
            message: 'limit must be between 1 and 8',
          },
        ],
      });
    }
    limit = parsed;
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

  return { limit, locale };
}
