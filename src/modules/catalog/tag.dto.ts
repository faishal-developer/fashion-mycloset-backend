import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { TAG_CONSTANTS, SLUG_REGEX } from './brand.constants.js';
import type { LocalizedText } from './category.dto.js';

export { LocalizedText };

export interface Tag {
  id: string;
  slug: string;
  label: LocalizedText;
  createdAt: string;
}

export interface TagInput {
  slug: string;
  label: LocalizedText;
}

export interface TagPatchInput {
  slug?: string;
  label?: LocalizedText;
}

export interface AdminTagQuery {
  cursor?: string;
  limit?: number;
  q?: string;
}

function validateLocalizedLabel(raw: unknown): LocalizedText {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Tag label must be a LocalizedText object with "en" and optionally "bn".',
      details: [
        {
          field: 'label',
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
        message: `Unknown locale key in label: "${k}". Only "en" and "bn" are supported.`,
        details: [
          {
            field: `label.${k}`,
            code: 'UNKNOWN_LOCALE',
            message: 'Unknown locale',
          },
        ],
      });
    }
  }

  if (typeof obj.en !== 'string' || obj.en.trim().length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'English label (en) is required for tag.',
      details: [
        {
          field: 'label.en',
          code: 'REQUIRED_FIELD',
          message: 'English label required',
        },
      ],
    });
  }

  const en = obj.en.trim();
  if (en.length > TAG_CONSTANTS.LABEL_MAX_LENGTH) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Tag label (en) cannot exceed ${TAG_CONSTANTS.LABEL_MAX_LENGTH} characters.`,
      details: [
        {
          field: 'label.en',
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
        message: 'Bengali label (bn) must be a string.',
        details: [
          {
            field: 'label.bn',
            code: 'INVALID_TYPE',
            message: 'Must be string',
          },
        ],
      });
    }
    const bn = obj.bn.trim();
    if (bn.length > 0) {
      if (bn.length > TAG_CONSTANTS.LABEL_MAX_LENGTH) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Tag label (bn) cannot exceed ${TAG_CONSTANTS.LABEL_MAX_LENGTH} characters.`,
          details: [
            {
              field: 'label.bn',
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

export function validateTagInput(raw: unknown): TagInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Tag input must be a JSON object.',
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
  const allowedKeys = new Set(['slug', 'label']);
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

  if (typeof obj.slug !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Tag slug is required and must be a string.',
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
    slug.length < TAG_CONSTANTS.SLUG_MIN_LENGTH ||
    slug.length > TAG_CONSTANTS.SLUG_MAX_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Tag slug must be between ${TAG_CONSTANTS.SLUG_MIN_LENGTH} and ${TAG_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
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
        'Tag slug must consist of lowercase alphanumeric words separated by hyphens.',
      details: [
        {
          field: 'slug',
          code: 'INVALID_SLUG_FORMAT',
          message: 'Invalid slug pattern',
        },
      ],
    });
  }

  const label = validateLocalizedLabel(obj.label);

  return { slug, label };
}

export function validateTagPatchInput(raw: unknown): TagPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Tag patch input must be a JSON object.',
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
  const allowedKeys = new Set(['slug', 'label']);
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

  const output: TagPatchInput = {};
  let fieldCount = 0;

  if (obj.slug !== undefined) {
    if (typeof obj.slug !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Tag slug must be a string.',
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
      slug.length < TAG_CONSTANTS.SLUG_MIN_LENGTH ||
      slug.length > TAG_CONSTANTS.SLUG_MAX_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Tag slug must be between ${TAG_CONSTANTS.SLUG_MIN_LENGTH} and ${TAG_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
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
          'Tag slug must consist of lowercase alphanumeric words separated by hyphens.',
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

  if (obj.label !== undefined) {
    output.label = validateLocalizedLabel(obj.label);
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

export function validateAdminTagQuery(
  raw: Record<string, unknown>,
): AdminTagQuery {
  let limit = TAG_CONSTANTS.DEFAULT_ADMIN_LIMIT;
  if (raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > TAG_CONSTANTS.MAX_ADMIN_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${TAG_CONSTANTS.MAX_ADMIN_LIMIT}.`,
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

  return { cursor, limit, q };
}
