import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { BRAND_CONSTANTS, SLUG_REGEX, UUID_REGEX } from './brand.constants.js';

export interface ImageView {
  url: string;
  thumbnailUrl: string | null;
  width: number;
  height: number;
  alt: string;
  byteSize: number;
}

export interface BrandView {
  id: string;
  name: string;
  slug: string;
  logo: ImageView | null;
  description: string | null;
}

export interface AdminBrand {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  logoAssetId: string | null;
  status: 'active' | 'archived';
  logo: ImageView | null;
  productCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface BrandInput {
  name: string;
  slug: string;
  description?: string | null;
  logoAssetId?: string | null;
  status?: 'active' | 'archived';
}

export interface BrandPatchInput {
  name?: string;
  slug?: string;
  description?: string | null;
  logoAssetId?: string | null;
  status?: 'active' | 'archived';
}

export interface PublicBrandQuery {
  cursor?: string;
  limit?: number;
}

export interface AdminBrandQuery {
  cursor?: string;
  limit?: number;
  q?: string;
  status?: 'active' | 'archived';
}

export function validateBrandInput(raw: unknown): BrandInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Brand input must be a JSON object.',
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
  const allowedKeys = new Set([
    'name',
    'slug',
    'description',
    'logoAssetId',
    'status',
  ]);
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

  // Name
  if (typeof obj.name !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Brand name is required and must be a string.',
      details: [
        {
          field: 'name',
          code: 'INVALID_NAME',
          message: 'Brand name must be a string',
        },
      ],
    });
  }
  const name = obj.name.trim();
  if (
    name.length < BRAND_CONSTANTS.NAME_MIN_LENGTH ||
    name.length > BRAND_CONSTANTS.NAME_MAX_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Brand name must be between ${BRAND_CONSTANTS.NAME_MIN_LENGTH} and ${BRAND_CONSTANTS.NAME_MAX_LENGTH} characters.`,
      details: [
        {
          field: 'name',
          code: 'LENGTH_OUT_OF_RANGE',
          message: 'Name length out of range',
        },
      ],
    });
  }

  // Slug
  if (typeof obj.slug !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Brand slug is required and must be a string.',
      details: [
        {
          field: 'slug',
          code: 'INVALID_SLUG',
          message: 'Brand slug must be a string',
        },
      ],
    });
  }
  const slug = obj.slug.trim().toLowerCase();
  if (
    slug.length < BRAND_CONSTANTS.SLUG_MIN_LENGTH ||
    slug.length > BRAND_CONSTANTS.SLUG_MAX_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Brand slug must be between ${BRAND_CONSTANTS.SLUG_MIN_LENGTH} and ${BRAND_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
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
        'Brand slug must consist of lowercase alphanumeric words separated by hyphens.',
      details: [
        {
          field: 'slug',
          code: 'INVALID_SLUG_FORMAT',
          message: 'Invalid slug pattern',
        },
      ],
    });
  }

  // Description
  let description: string | null = null;
  if (obj.description !== undefined && obj.description !== null) {
    if (typeof obj.description !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Brand description must be a string or null.',
        details: [
          {
            field: 'description',
            code: 'INVALID_DESCRIPTION',
            message: 'Must be string',
          },
        ],
      });
    }
    const trimmedDesc = obj.description.trim();
    if (trimmedDesc.length > BRAND_CONSTANTS.DESCRIPTION_MAX_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Brand description cannot exceed ${BRAND_CONSTANTS.DESCRIPTION_MAX_LENGTH} characters.`,
        details: [
          {
            field: 'description',
            code: 'LENGTH_OUT_OF_RANGE',
            message: 'Description too long',
          },
        ],
      });
    }
    description = trimmedDesc.length > 0 ? trimmedDesc : null;
  }

  // Logo Asset ID
  let logoAssetId: string | null = null;
  if (obj.logoAssetId !== undefined && obj.logoAssetId !== null) {
    if (
      typeof obj.logoAssetId !== 'string' ||
      !UUID_REGEX.test(obj.logoAssetId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'logoAssetId must be a valid UUID or null.',
        details: [
          {
            field: 'logoAssetId',
            code: 'INVALID_UUID',
            message: 'Must be UUID',
          },
        ],
      });
    }
    logoAssetId = obj.logoAssetId;
  }

  // Status
  let status: 'active' | 'archived' = BRAND_CONSTANTS.DEFAULT_STATUS;
  if (obj.status !== undefined && obj.status !== null) {
    if (
      typeof obj.status !== 'string' ||
      !BRAND_CONSTANTS.ALLOWED_STATUSES.includes(obj.status as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status must be one of: ${BRAND_CONSTANTS.ALLOWED_STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    status = obj.status as 'active' | 'archived';
  }

  return {
    name,
    slug,
    description,
    logoAssetId,
    status,
  };
}

export function validateBrandPatchInput(raw: unknown): BrandPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Brand patch input must be a JSON object.',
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
  const allowedKeys = new Set([
    'name',
    'slug',
    'description',
    'logoAssetId',
    'status',
  ]);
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

  const output: BrandPatchInput = {};
  let fieldCount = 0;

  if (obj.name !== undefined) {
    if (typeof obj.name !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Brand name must be a string.',
        details: [
          { field: 'name', code: 'INVALID_NAME', message: 'Must be string' },
        ],
      });
    }
    const name = obj.name.trim();
    if (
      name.length < BRAND_CONSTANTS.NAME_MIN_LENGTH ||
      name.length > BRAND_CONSTANTS.NAME_MAX_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Brand name must be between ${BRAND_CONSTANTS.NAME_MIN_LENGTH} and ${BRAND_CONSTANTS.NAME_MAX_LENGTH} characters.`,
        details: [
          {
            field: 'name',
            code: 'LENGTH_OUT_OF_RANGE',
            message: 'Name length out of range',
          },
        ],
      });
    }
    output.name = name;
    fieldCount++;
  }

  if (obj.slug !== undefined) {
    if (typeof obj.slug !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Brand slug must be a string.',
        details: [
          { field: 'slug', code: 'INVALID_SLUG', message: 'Must be string' },
        ],
      });
    }
    const slug = obj.slug.trim().toLowerCase();
    if (
      slug.length < BRAND_CONSTANTS.SLUG_MIN_LENGTH ||
      slug.length > BRAND_CONSTANTS.SLUG_MAX_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Brand slug must be between ${BRAND_CONSTANTS.SLUG_MIN_LENGTH} and ${BRAND_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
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
          'Brand slug must consist of lowercase alphanumeric words separated by hyphens.',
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

  if (obj.description !== undefined) {
    if (obj.description === null) {
      output.description = null;
    } else if (typeof obj.description === 'string') {
      const trimmedDesc = obj.description.trim();
      if (trimmedDesc.length > BRAND_CONSTANTS.DESCRIPTION_MAX_LENGTH) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Brand description cannot exceed ${BRAND_CONSTANTS.DESCRIPTION_MAX_LENGTH} characters.`,
          details: [
            {
              field: 'description',
              code: 'LENGTH_OUT_OF_RANGE',
              message: 'Description too long',
            },
          ],
        });
      }
      output.description = trimmedDesc.length > 0 ? trimmedDesc : null;
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Brand description must be a string or null.',
        details: [
          {
            field: 'description',
            code: 'INVALID_DESCRIPTION',
            message: 'Must be string or null',
          },
        ],
      });
    }
    fieldCount++;
  }

  if (obj.logoAssetId !== undefined) {
    if (obj.logoAssetId === null) {
      output.logoAssetId = null;
    } else if (
      typeof obj.logoAssetId === 'string' &&
      UUID_REGEX.test(obj.logoAssetId)
    ) {
      output.logoAssetId = obj.logoAssetId;
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'logoAssetId must be a valid UUID or null.',
        details: [
          {
            field: 'logoAssetId',
            code: 'INVALID_UUID',
            message: 'Must be UUID or null',
          },
        ],
      });
    }
    fieldCount++;
  }

  if (obj.status !== undefined) {
    if (
      typeof obj.status !== 'string' ||
      !BRAND_CONSTANTS.ALLOWED_STATUSES.includes(obj.status as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status must be one of: ${BRAND_CONSTANTS.ALLOWED_STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    output.status = obj.status as 'active' | 'archived';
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

export function validatePublicBrandQuery(
  raw: Record<string, unknown>,
): PublicBrandQuery {
  let limit = BRAND_CONSTANTS.DEFAULT_PUBLIC_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > BRAND_CONSTANTS.MAX_PUBLIC_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${BRAND_CONSTANTS.MAX_PUBLIC_LIMIT}.`,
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

export function validateAdminBrandQuery(
  raw: Record<string, unknown>,
): AdminBrandQuery {
  let limit = BRAND_CONSTANTS.DEFAULT_ADMIN_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > BRAND_CONSTANTS.MAX_ADMIN_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${BRAND_CONSTANTS.MAX_ADMIN_LIMIT}.`,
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

  let status: 'active' | 'archived' | undefined;
  if (raw.status !== undefined && raw.status !== null) {
    if (
      typeof raw.status !== 'string' ||
      !BRAND_CONSTANTS.ALLOWED_STATUSES.includes(raw.status as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status filter must be one of: ${BRAND_CONSTANTS.ALLOWED_STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    status = raw.status as 'active' | 'archived';
  }

  return { cursor, limit, q, status };
}
