import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  COLLECTION_CONSTANTS,
  SLUG_REGEX,
  UUID_REGEX,
} from './brand.constants.js';
import type { LocalizedText } from './category.dto.js';
import type { ImageView } from './brand.dto.js';

export { LocalizedText };

export interface CollectionView {
  id: string;
  slug: string;
  name: string;
  description: string | null;
}

export interface AdminCollection {
  id: string;
  slug: string;
  name: LocalizedText;
  description: LocalizedText;
  status: 'draft' | 'published' | 'archived';
  productCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionInput {
  slug: string;
  name: LocalizedText;
  description?: LocalizedText;
  status?: 'draft' | 'published' | 'archived';
}

export interface CollectionPatchInput {
  slug?: string;
  name?: LocalizedText;
  description?: LocalizedText;
  status?: 'draft' | 'published' | 'archived';
}

export interface CollectionProductItemInput {
  productId: string;
  sortOrder: number;
}

export interface CollectionProductsInput {
  items: CollectionProductItemInput[];
}

export interface CollectionProductCard {
  id: string;
  slug: string;
  title: string;
  brand: { id: string; name: string; slug: string } | null;
  primaryCategory: { id: string; slug: string; name: string };
  image: ImageView | null;
  priceFromMinor: string;
  compareAtMinor: string | null;
  currency: string;
  inStock: boolean;
  ratingSummary: { average: number; count: number } | null;
  sortOrder: number;
}

export interface PublicCollectionQuery {
  locale?: 'en' | 'bn';
  cursor?: string;
  limit?: number;
}

export interface AdminCollectionQuery {
  cursor?: string;
  limit?: number;
  q?: string;
  status?: 'draft' | 'published' | 'archived';
}

export interface CollectionProductQuery {
  cursor?: string;
  limit?: number;
}

function validateLocalizedName(raw: unknown): LocalizedText {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Collection name must be a LocalizedText object with "en" and optionally "bn".',
      details: [
        {
          field: 'name',
          code: 'INVALID_LOCALIZED_TEXT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedLocales = new Set(['en', 'bn']);
  for (const k of Object.keys(obj)) {
    if (!allowedLocales.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown locale key in name: "${k}". Only "en" and "bn" are supported.`,
        details: [
          {
            field: `name.${k}`,
            code: 'UNKNOWN_LOCALE',
            message: 'Unknown locale',
          },
        ],
      });
    }
  }

  if (typeof obj.en !== 'string' || obj.en.trim().length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'English name (en) is required for collection.',
      details: [
        {
          field: 'name.en',
          code: 'REQUIRED_FIELD',
          message: 'English name required',
        },
      ],
    });
  }

  const en = obj.en.trim();
  if (
    en.length < COLLECTION_CONSTANTS.NAME_MIN_LENGTH ||
    en.length > COLLECTION_CONSTANTS.NAME_MAX_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Collection name (en) must be between ${COLLECTION_CONSTANTS.NAME_MIN_LENGTH} and ${COLLECTION_CONSTANTS.NAME_MAX_LENGTH} characters.`,
      details: [
        {
          field: 'name.en',
          code: 'LENGTH_OUT_OF_RANGE',
          message: 'Length out of range',
        },
      ],
    });
  }

  const result: LocalizedText = { en };

  if (obj.bn !== undefined && obj.bn !== null) {
    if (typeof obj.bn !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Bengali name (bn) must be a string.',
        details: [
          { field: 'name.bn', code: 'INVALID_TYPE', message: 'Must be string' },
        ],
      });
    }
    const bn = obj.bn.trim();
    if (bn.length > 0) {
      if (bn.length > COLLECTION_CONSTANTS.NAME_MAX_LENGTH) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Collection name (bn) cannot exceed ${COLLECTION_CONSTANTS.NAME_MAX_LENGTH} characters.`,
          details: [
            {
              field: 'name.bn',
              code: 'LENGTH_OUT_OF_RANGE',
              message: 'Length out of range',
            },
          ],
        });
      }
      result.bn = bn;
    }
  }

  return result;
}

function validateLocalizedDescription(raw: unknown): LocalizedText {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Collection description must be a LocalizedText object.',
      details: [
        {
          field: 'description',
          code: 'INVALID_LOCALIZED_TEXT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedLocales = new Set(['en', 'bn']);
  for (const k of Object.keys(obj)) {
    if (!allowedLocales.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown locale key in description: "${k}". Only "en" and "bn" are supported.`,
        details: [
          {
            field: `description.${k}`,
            code: 'UNKNOWN_LOCALE',
            message: 'Unknown locale',
          },
        ],
      });
    }
  }

  const result: LocalizedText = {};

  if (obj.en !== undefined && obj.en !== null) {
    if (typeof obj.en !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'English description must be a string.',
        details: [
          {
            field: 'description.en',
            code: 'INVALID_TYPE',
            message: 'Must be string',
          },
        ],
      });
    }
    const en = obj.en.trim();
    if (en.length > COLLECTION_CONSTANTS.DESCRIPTION_MAX_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `English description cannot exceed ${COLLECTION_CONSTANTS.DESCRIPTION_MAX_LENGTH} characters.`,
        details: [
          {
            field: 'description.en',
            code: 'LENGTH_OUT_OF_RANGE',
            message: 'Length out of range',
          },
        ],
      });
    }
    if (en.length > 0) {
      result.en = en;
    }
  }

  if (obj.bn !== undefined && obj.bn !== null) {
    if (typeof obj.bn !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Bengali description must be a string.',
        details: [
          {
            field: 'description.bn',
            code: 'INVALID_TYPE',
            message: 'Must be string',
          },
        ],
      });
    }
    const bn = obj.bn.trim();
    if (bn.length > COLLECTION_CONSTANTS.DESCRIPTION_MAX_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Bengali description cannot exceed ${COLLECTION_CONSTANTS.DESCRIPTION_MAX_LENGTH} characters.`,
        details: [
          {
            field: 'description.bn',
            code: 'LENGTH_OUT_OF_RANGE',
            message: 'Length out of range',
          },
        ],
      });
    }
    if (bn.length > 0) {
      result.bn = bn;
    }
  }

  return result;
}

export function validateCollectionInput(raw: unknown): CollectionInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Collection input must be a JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_OBJECT',
          message: 'Payload must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['slug', 'name', 'description', 'status']);
  const unknownKeys = Object.keys(obj).filter((k) => !allowedKeys.has(k));
  if (unknownKeys.length > 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Unknown fields in payload: ${unknownKeys.join(', ')}`,
      details: unknownKeys.map((key) => ({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Field "${key}" is not recognized`,
      })),
    });
  }

  // Slug
  if (typeof obj.slug !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Collection slug is required and must be a string.',
      details: [
        {
          field: 'slug',
          code: 'INVALID_SLUG',
          message: 'Slug must be a string',
        },
      ],
    });
  }
  const slug = obj.slug.trim().toLowerCase();
  if (
    slug.length < COLLECTION_CONSTANTS.SLUG_MIN_LENGTH ||
    slug.length > COLLECTION_CONSTANTS.SLUG_MAX_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Collection slug must be between ${COLLECTION_CONSTANTS.SLUG_MIN_LENGTH} and ${COLLECTION_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
      details: [
        {
          field: 'slug',
          code: 'LENGTH_OUT_OF_RANGE',
          message: 'Slug length out of range',
        },
      ],
    });
  }
  if (!SLUG_REGEX.test(slug)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Collection slug must consist of lowercase alphanumeric words separated by hyphens.',
      details: [
        {
          field: 'slug',
          code: 'INVALID_SLUG_FORMAT',
          message: 'Invalid slug pattern',
        },
      ],
    });
  }

  // Name
  const name = validateLocalizedName(obj.name);

  // Description
  let description: LocalizedText | undefined;
  if (obj.description !== undefined && obj.description !== null) {
    description = validateLocalizedDescription(obj.description);
  }

  // Status
  let status: 'draft' | 'published' | 'archived' =
    COLLECTION_CONSTANTS.DEFAULT_STATUS;
  if (obj.status !== undefined && obj.status !== null) {
    if (
      typeof obj.status !== 'string' ||
      !COLLECTION_CONSTANTS.ALLOWED_STATUSES.includes(obj.status as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status must be one of: ${COLLECTION_CONSTANTS.ALLOWED_STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    status = obj.status as 'draft' | 'published' | 'archived';
  }

  return {
    slug,
    name,
    description,
    status,
  };
}

export function validateCollectionPatchInput(
  raw: unknown,
): CollectionPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Collection patch input must be a JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_OBJECT',
          message: 'Payload must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['slug', 'name', 'description', 'status']);
  const unknownKeys = Object.keys(obj).filter((k) => !allowedKeys.has(k));
  if (unknownKeys.length > 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Unknown fields in payload: ${unknownKeys.join(', ')}`,
      details: unknownKeys.map((key) => ({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Field "${key}" is not recognized`,
      })),
    });
  }

  const output: CollectionPatchInput = {};
  let fieldCount = 0;

  if (obj.slug !== undefined) {
    if (typeof obj.slug !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Collection slug must be a string.',
        details: [
          {
            field: 'slug',
            code: 'INVALID_SLUG',
            message: 'Slug must be a string',
          },
        ],
      });
    }
    const slug = obj.slug.trim().toLowerCase();
    if (
      slug.length < COLLECTION_CONSTANTS.SLUG_MIN_LENGTH ||
      slug.length > COLLECTION_CONSTANTS.SLUG_MAX_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Collection slug must be between ${COLLECTION_CONSTANTS.SLUG_MIN_LENGTH} and ${COLLECTION_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
        details: [
          {
            field: 'slug',
            code: 'LENGTH_OUT_OF_RANGE',
            message: 'Slug length out of range',
          },
        ],
      });
    }
    if (!SLUG_REGEX.test(slug)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Collection slug must consist of lowercase alphanumeric words separated by hyphens.',
        details: [
          {
            field: 'slug',
            code: 'INVALID_SLUG_FORMAT',
            message: 'Invalid slug pattern',
          },
        ],
      });
    }
    output.slug = slug;
    fieldCount++;
  }

  if (obj.name !== undefined) {
    output.name = validateLocalizedName(obj.name);
    fieldCount++;
  }

  if (obj.description !== undefined) {
    if (obj.description === null) {
      output.description = {};
    } else {
      output.description = validateLocalizedDescription(obj.description);
    }
    fieldCount++;
  }

  if (obj.status !== undefined) {
    if (
      typeof obj.status !== 'string' ||
      !COLLECTION_CONSTANTS.ALLOWED_STATUSES.includes(obj.status as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status must be one of: ${COLLECTION_CONSTANTS.ALLOWED_STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    output.status = obj.status as 'draft' | 'published' | 'archived';
    fieldCount++;
  }

  if (fieldCount === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'At least one editable field must be provided in PATCH request.',
      details: [
        { field: 'body', code: 'EMPTY_PATCH', message: 'No fields provided' },
      ],
    });
  }

  return output;
}

export function validateCollectionProductsInput(
  raw: unknown,
): CollectionProductsInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Collection products payload must be a JSON object containing "items" array.',
      details: [
        { field: 'body', code: 'INVALID_OBJECT', message: 'Must be an object' },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.items)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"items" must be an array of product membership specifications.',
      details: [
        { field: 'items', code: 'INVALID_ITEMS', message: 'Must be an array' },
      ],
    });
  }

  if (obj.items.length > COLLECTION_CONSTANTS.MAX_MEMBERS) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `A collection cannot contain more than ${COLLECTION_CONSTANTS.MAX_MEMBERS} products.`,
      details: [
        {
          field: 'items',
          code: 'LIMIT_EXCEEDED',
          message: `Max ${COLLECTION_CONSTANTS.MAX_MEMBERS} items allowed`,
        },
      ],
    });
  }

  const items: CollectionProductItemInput[] = [];
  const seenProductIds = new Set<string>();

  for (let i = 0; i < obj.items.length; i++) {
    const item = obj.items[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} must be an object with "productId" and "sortOrder".`,
        details: [
          {
            field: `items[${i}]`,
            code: 'INVALID_ITEM',
            message: 'Must be an object',
          },
        ],
      });
    }

    const { productId, sortOrder } = item as Record<string, unknown>;

    if (typeof productId !== 'string' || !UUID_REGEX.test(productId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} has invalid "productId". Must be a valid UUID.`,
        details: [
          {
            field: `items[${i}].productId`,
            code: 'INVALID_UUID',
            message: 'Must be UUID',
          },
        ],
      });
    }

    if (seenProductIds.has(productId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Duplicate productId "${productId}" at index ${i}. Each product can only be added once.`,
        details: [
          {
            field: `items[${i}].productId`,
            code: 'DUPLICATE_PRODUCT',
            message: 'Duplicate product in collection',
          },
        ],
      });
    }
    seenProductIds.add(productId);

    if (
      sortOrder === undefined ||
      sortOrder === null ||
      typeof sortOrder !== 'number' ||
      !Number.isInteger(sortOrder) ||
      sortOrder < 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} has invalid "sortOrder". Must be an integer >= 0.`,
        details: [
          {
            field: `items[${i}].sortOrder`,
            code: 'INVALID_SORT_ORDER',
            message: 'Must be integer >= 0',
          },
        ],
      });
    }

    items.push({ productId, sortOrder });
  }

  return { items };
}

export function validatePublicCollectionQuery(
  raw: Record<string, unknown>,
): PublicCollectionQuery {
  let locale: 'en' | 'bn' = 'en';
  if (raw.locale !== undefined) {
    if (raw.locale === 'bn') {
      locale = 'bn';
    } else if (raw.locale === 'en') {
      locale = 'en';
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Locale must be either "en" or "bn".',
        details: [
          {
            field: 'locale',
            code: 'INVALID_LOCALE',
            message: 'Only en or bn supported',
          },
        ],
      });
    }
  }

  let limit = COLLECTION_CONSTANTS.DEFAULT_PUBLIC_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > COLLECTION_CONSTANTS.MAX_PUBLIC_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${COLLECTION_CONSTANTS.MAX_PUBLIC_LIMIT}.`,
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: 'Limit out of range',
          },
        ],
      });
    }
    limit = parsed;
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined) {
    if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'cursor must be a non-empty string.',
        details: [
          {
            field: 'cursor',
            code: 'INVALID_CURSOR',
            message: 'Must be string',
          },
        ],
      });
    }
    cursor = raw.cursor.trim();
  }

  return { locale, cursor, limit };
}

export function validateAdminCollectionQuery(
  raw: Record<string, unknown>,
): AdminCollectionQuery {
  let limit = COLLECTION_CONSTANTS.DEFAULT_ADMIN_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > COLLECTION_CONSTANTS.MAX_ADMIN_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${COLLECTION_CONSTANTS.MAX_ADMIN_LIMIT}.`,
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: 'Limit out of range',
          },
        ],
      });
    }
    limit = parsed;
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined) {
    if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'cursor must be a non-empty string.',
        details: [
          {
            field: 'cursor',
            code: 'INVALID_CURSOR',
            message: 'Must be string',
          },
        ],
      });
    }
    cursor = raw.cursor.trim();
  }

  let q: string | undefined;
  if (raw.q !== undefined && raw.q !== null) {
    if (typeof raw.q !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Search query "q" must be a string.',
        details: [{ field: 'q', code: 'INVALID_Q', message: 'Must be string' }],
      });
    }
    const trimmed = raw.q.trim();
    if (trimmed.length > 0) {
      q = trimmed;
    }
  }

  let status: 'draft' | 'published' | 'archived' | undefined;
  if (raw.status !== undefined && raw.status !== null) {
    if (
      typeof raw.status !== 'string' ||
      !COLLECTION_CONSTANTS.ALLOWED_STATUSES.includes(raw.status as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status filter must be one of: ${COLLECTION_CONSTANTS.ALLOWED_STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    status = raw.status as 'draft' | 'published' | 'archived';
  }

  return { cursor, limit, q, status };
}

export function validateCollectionProductQuery(
  raw: Record<string, unknown>,
): CollectionProductQuery {
  let limit = COLLECTION_CONSTANTS.DEFAULT_ADMIN_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > COLLECTION_CONSTANTS.MAX_ADMIN_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${COLLECTION_CONSTANTS.MAX_ADMIN_LIMIT}.`,
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: 'Limit out of range',
          },
        ],
      });
    }
    limit = parsed;
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined) {
    if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'cursor must be a non-empty string.',
        details: [
          {
            field: 'cursor',
            code: 'INVALID_CURSOR',
            message: 'Must be string',
          },
        ],
      });
    }
    cursor = raw.cursor.trim();
  }

  return { cursor, limit };
}
