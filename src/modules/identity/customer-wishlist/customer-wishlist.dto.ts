import { DomainException } from '../../platform/errors/domain-exception.js';
import type { ErrorDetail } from '../../platform/filters/global-exception.filter.js';

export interface ImageView {
  url: string;
  thumbnailUrl: string | null;
  width: number;
  height: number;
}

export interface ProductCard {
  id: string;
  slug: string;
  title: string;
  brand: { id: string; name: string; slug: string } | null;
  primaryCategory: { id: string; slug: string; name: string };
  image: ImageView | null;
  priceFromMinor: number;
  compareAtMinor: number | null;
  currency: string;
  inStock: boolean;
  ratingSummary: { average: number; count: number } | null;
}

export interface WishlistEntry {
  id: string;
  product: ProductCard;
  variantId: string | null;
  createdAt: string;
}

export interface WishlistPutInput {
  variantId?: string | null;
}

export interface WishlistQueryInput {
  cursor?: string;
  limit?: number;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_WISHLIST_PUT_FIELDS = new Set(['variantId']);

/**
 * Validates PUT /api/v1/me/wishlist/:productId body.
 */
export function validateWishlistPutInput(raw: unknown): WishlistPutInput {
  if (raw === undefined || raw === null || raw === '') {
    return { variantId: null };
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a JSON object',
      details: [
        {
          field: 'body',
          code: 'INVALID_TYPE',
          message: 'Body must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const errors: ErrorDetail[] = [];

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_WISHLIST_PUT_FIELDS.has(key)) {
      errors.push({
        field: key,
        code: 'FORBIDDEN_FIELD',
        message: `Field '${key}' is not allowed in wishlist item body`,
      });
    }
  }

  let variantId: string | null = null;
  if (obj.variantId !== undefined && obj.variantId !== null) {
    if (typeof obj.variantId !== 'string' || !UUID_REGEX.test(obj.variantId)) {
      errors.push({
        field: 'variantId',
        code: 'INVALID_FORMAT',
        message: 'variantId must be a valid UUID or null',
      });
    } else {
      variantId = obj.variantId;
    }
  }

  if (errors.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Wishlist input validation failed',
      details: errors,
    });
  }

  return { variantId };
}

/**
 * Validates query pagination parameters for wishlist.
 */
export function validateWishlistQueryInput(raw: unknown): WishlistQueryInput {
  const query = (raw ?? {}) as Record<string, unknown>;
  const result: WishlistQueryInput = {};

  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || query.cursor.length === 0) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Cursor must be a non-empty string if provided',
        details: [
          {
            field: 'cursor',
            code: 'INVALID_FORMAT',
            message: 'Invalid cursor',
          },
        ],
      });
    }
    result.cursor = query.cursor;
  }

  if (query.limit !== undefined) {
    const num = Number(query.limit);
    if (!Number.isInteger(num) || num < 1 || num > 50) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Limit must be an integer between 1 and 50',
        details: [
          {
            field: 'limit',
            code: 'INVALID_RANGE',
            message: 'Limit must be 1..50',
          },
        ],
      });
    }
    result.limit = num;
  } else {
    result.limit = 20;
  }

  return result;
}
