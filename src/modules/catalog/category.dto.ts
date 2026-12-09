import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  DEFAULT_PUBLIC_CHILDREN_LIMIT,
  MAX_PUBLIC_CHILDREN_LIMIT,
  DEFAULT_ADMIN_CATEGORY_LIMIT,
  MAX_ADMIN_CATEGORY_LIMIT,
} from './category.constants.js';

export interface LocalizedText {
  en?: string;
  bn?: string;
}

export interface SeoMetadata {
  title?: string;
  description?: string;
  primaryKeyword?: string;
  secondaryKeywords?: string[];
}

export interface LocalizedSeo {
  en?: SeoMetadata;
  bn?: SeoMetadata;
}

export interface CategoryCreateInput {
  parentId: string;
  slug: string;
  name: LocalizedText;
  description?: LocalizedText;
  seo?: LocalizedSeo;
  sortOrder?: number;
}

export interface CategoryPatchInput {
  parentId?: string;
  slug?: string;
  name?: LocalizedText;
  description?: LocalizedText;
  seo?: LocalizedSeo;
  sortOrder?: number;
}

export interface CategoryArchiveInput {
  reason: string;
}

export interface CategoryNode {
  id: string;
  rootKey: string | null;
  slug: string;
  name: string;
  sortOrder: number;
  depth: number;
  hasChildren: boolean;
  children?: CategoryNode[];
}

export interface AdminCategory {
  id: string;
  parentId: string | null;
  rootKey: string | null;
  slug: string;
  name: LocalizedText;
  description: LocalizedText;
  seo: LocalizedSeo;
  sortOrder: number;
  status: 'active' | 'archived';
  revision: number;
  depth: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminCategoryNode extends AdminCategory {
  children: AdminCategoryNode[];
}

export interface CategoryAdminTree {
  roots: AdminCategoryNode[];
  totalNodes: number;
}

export interface PublicChildrenQuery {
  locale?: 'en' | 'bn';
  cursor?: string;
  limit?: number;
}

export interface AdminCategoryQuery {
  locale?: 'en' | 'bn';
  includeArchived?: boolean;
  parentId?: string;
  cursor?: string;
  limit?: number;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_LOCALES = new Set(['en', 'bn']);

const ALLOWED_CREATE_KEYS = new Set([
  'parentId',
  'slug',
  'name',
  'description',
  'seo',
  'sortOrder',
]);

const ALLOWED_PATCH_KEYS = new Set([
  'parentId',
  'slug',
  'name',
  'description',
  'seo',
  'sortOrder',
]);

export function validateLocalizedText(
  value: unknown,
  fieldName: string,
  options: { requiredLocale?: 'en' | 'bn'; maxLength?: number },
): LocalizedText {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `${fieldName} must be an object with locale keys (e.g., en, bn).`,
      details: [
        {
          field: fieldName,
          code: 'INVALID_OBJECT',
          message: 'Invalid localized text object',
        },
      ],
    });
  }

  const obj = value as Record<string, unknown>;
  const maxLength = options.maxLength ?? 120;

  for (const [key, val] of Object.entries(obj)) {
    if (!ALLOWED_LOCALES.has(key)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown locale key "${key}" in ${fieldName}. Only "en" and "bn" are supported.`,
        details: [
          {
            field: `${fieldName}.${key}`,
            code: 'UNSUPPORTED_LOCALE',
            message: 'Unsupported locale',
          },
        ],
      });
    }

    if (val !== undefined && val !== null) {
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${key} must be a non-empty string.`,
          details: [
            {
              field: `${fieldName}.${key}`,
              code: 'EMPTY_STRING',
              message: 'String cannot be empty',
            },
          ],
        });
      }
      if (val.length > maxLength) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${key} exceeds maximum length of ${maxLength} characters.`,
          details: [
            {
              field: `${fieldName}.${key}`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: `Length exceeds ${maxLength}`,
            },
          ],
        });
      }
    }
  }

  if (options.requiredLocale) {
    const requiredVal = obj[options.requiredLocale];
    if (typeof requiredVal !== 'string' || requiredVal.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName}.${options.requiredLocale} is required and cannot be empty.`,
        details: [
          {
            field: `${fieldName}.${options.requiredLocale}`,
            code: 'REQUIRED_FIELD_MISSING',
            message: 'Mandatory locale string missing',
          },
        ],
      });
    }
  }

  return {
    en: typeof obj.en === 'string' ? obj.en.trim() : undefined,
    bn: typeof obj.bn === 'string' ? obj.bn.trim() : undefined,
  };
}

export function validateLocalizedSeo(
  value: unknown,
  fieldName = 'seo',
): LocalizedSeo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `${fieldName} must be an object with locale keys.`,
      details: [
        {
          field: fieldName,
          code: 'INVALID_OBJECT',
          message: 'Invalid SEO object',
        },
      ],
    });
  }

  const obj = value as Record<string, unknown>;
  const result: LocalizedSeo = {};

  for (const [locale, val] of Object.entries(obj)) {
    if (!ALLOWED_LOCALES.has(locale)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown locale key "${locale}" in ${fieldName}.`,
        details: [
          {
            field: `${fieldName}.${locale}`,
            code: 'UNSUPPORTED_LOCALE',
            message: 'Unsupported locale',
          },
        ],
      });
    }

    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName}.${locale} must be an object.`,
        details: [
          {
            field: `${fieldName}.${locale}`,
            code: 'INVALID_OBJECT',
            message: 'Invalid SEO metadata',
          },
        ],
      });
    }

    const seoObj = val as Record<string, unknown>;
    const seoMeta: SeoMetadata = {};

    if (seoObj.title !== undefined && seoObj.title !== null) {
      if (typeof seoObj.title !== 'string' || seoObj.title.length > 70) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${locale}.title must be a string up to 70 characters.`,
          details: [
            {
              field: `${fieldName}.${locale}.title`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: 'Title exceeds 70 chars',
            },
          ],
        });
      }
      seoMeta.title = seoObj.title.trim();
    }

    if (seoObj.description !== undefined && seoObj.description !== null) {
      if (
        typeof seoObj.description !== 'string' ||
        seoObj.description.length > 180
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${locale}.description must be a string up to 180 characters.`,
          details: [
            {
              field: `${fieldName}.${locale}.description`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: 'Description exceeds 180 chars',
            },
          ],
        });
      }
      seoMeta.description = seoObj.description.trim();
    }

    if (seoObj.primaryKeyword !== undefined && seoObj.primaryKeyword !== null) {
      if (
        typeof seoObj.primaryKeyword !== 'string' ||
        seoObj.primaryKeyword.length > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${locale}.primaryKeyword must be a string up to 100 characters.`,
          details: [
            {
              field: `${fieldName}.${locale}.primaryKeyword`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: 'Keyword exceeds 100 chars',
            },
          ],
        });
      }
      seoMeta.primaryKeyword = seoObj.primaryKeyword.trim();
    }

    if (
      seoObj.secondaryKeywords !== undefined &&
      seoObj.secondaryKeywords !== null
    ) {
      if (!Array.isArray(seoObj.secondaryKeywords)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${locale}.secondaryKeywords must be an array of strings.`,
          details: [
            {
              field: `${fieldName}.${locale}.secondaryKeywords`,
              code: 'INVALID_ARRAY',
              message: 'Must be an array',
            },
          ],
        });
      }
      if (seoObj.secondaryKeywords.length > 10) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName}.${locale}.secondaryKeywords cannot exceed 10 strings.`,
          details: [
            {
              field: `${fieldName}.${locale}.secondaryKeywords`,
              code: 'MAX_ITEMS_EXCEEDED',
              message: 'Max 10 keywords',
            },
          ],
        });
      }
      seoMeta.secondaryKeywords = [];
      for (const kw of seoObj.secondaryKeywords) {
        if (
          typeof kw !== 'string' ||
          kw.trim().length === 0 ||
          kw.length > 100
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Each item in ${fieldName}.${locale}.secondaryKeywords must be a non-empty string up to 100 characters.`,
            details: [
              {
                field: `${fieldName}.${locale}.secondaryKeywords`,
                code: 'MAX_LENGTH_EXCEEDED',
                message: 'Keyword invalid length',
              },
            ],
          });
        }
        seoMeta.secondaryKeywords.push(kw.trim());
      }
    }

    result[locale as 'en' | 'bn'] = seoMeta;
  }

  return result;
}

export function validateCategoryCreateInput(
  body: unknown,
): CategoryCreateInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Request body must be a JSON object.',
    });
  }

  const raw = body as Record<string, unknown>;
  const unexpectedKeys = Object.keys(raw).filter(
    (k) => !ALLOWED_CREATE_KEYS.has(k),
  );
  if (unexpectedKeys.length > 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Unknown or disallowed properties: ${unexpectedKeys.join(', ')}`,
      details: unexpectedKeys.map((k) => ({
        field: k,
        code: 'UNEXPECTED_PROPERTY',
        message: 'Disallowed property in category creation',
      })),
    });
  }

  // 1. parentId is strictly required (No 5th root!)
  if (
    !raw.parentId ||
    typeof raw.parentId !== 'string' ||
    !UUID_REGEX.test(raw.parentId)
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'parentId is required and must be a valid UUID. Fifth root categories are prohibited.',
      details: [
        {
          field: 'parentId',
          code: 'REQUIRED_FIELD_MISSING',
          message: 'Valid parentId UUID is required',
        },
      ],
    });
  }

  // 2. slug is required
  if (
    !raw.slug ||
    typeof raw.slug !== 'string' ||
    !SLUG_REGEX.test(raw.slug) ||
    raw.slug.length > 160
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'slug is required, must be lowercase alphanumeric with hyphens, and at most 160 characters.',
      details: [
        {
          field: 'slug',
          code: 'INVALID_SLUG',
          message: 'Invalid slug format or length',
        },
      ],
    });
  }

  // 3. name is required
  const name = validateLocalizedText(raw.name, 'name', {
    requiredLocale: 'en',
    maxLength: 120,
  });

  // 4. description is optional
  const description =
    raw.description !== undefined && raw.description !== null
      ? validateLocalizedText(raw.description, 'description', {
          maxLength: 2000,
        })
      : { en: '', bn: '' };

  // 5. seo is optional
  const seo =
    raw.seo !== undefined && raw.seo !== null
      ? validateLocalizedSeo(raw.seo, 'seo')
      : {};

  // 6. sortOrder is optional
  let sortOrder = 0;
  if (raw.sortOrder !== undefined && raw.sortOrder !== null) {
    if (
      typeof raw.sortOrder !== 'number' ||
      !Number.isInteger(raw.sortOrder) ||
      raw.sortOrder < 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'sortOrder must be a non-negative integer.',
        details: [
          {
            field: 'sortOrder',
            code: 'INVALID_SORT_ORDER',
            message: 'Must be non-negative integer',
          },
        ],
      });
    }
    sortOrder = raw.sortOrder;
  }

  return {
    parentId: raw.parentId.trim().toLowerCase(),
    slug: raw.slug.trim().toLowerCase(),
    name,
    description,
    seo,
    sortOrder,
  };
}

export function validateCategoryPatchInput(body: unknown): CategoryPatchInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Request body must be a JSON object.',
    });
  }

  const raw = body as Record<string, unknown>;
  const unexpectedKeys = Object.keys(raw).filter(
    (k) => !ALLOWED_PATCH_KEYS.has(k),
  );
  if (unexpectedKeys.length > 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Unknown or disallowed properties: ${unexpectedKeys.join(', ')}`,
      details: unexpectedKeys.map((k) => ({
        field: k,
        code: 'UNEXPECTED_PROPERTY',
        message: 'Disallowed property in category patch',
      })),
    });
  }

  if (Object.keys(raw).length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Category patch request body cannot be empty.',
    });
  }

  const result: CategoryPatchInput = {};

  if (raw.parentId !== undefined) {
    if (
      raw.parentId === null ||
      typeof raw.parentId !== 'string' ||
      !UUID_REGEX.test(raw.parentId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'parentId cannot be null or empty; root reparenting and fifth roots are prohibited.',
        details: [
          {
            field: 'parentId',
            code: 'INVALID_PARENT_ID',
            message: 'Invalid parentId UUID',
          },
        ],
      });
    }
    result.parentId = raw.parentId.trim().toLowerCase();
  }

  if (raw.slug !== undefined) {
    if (
      typeof raw.slug !== 'string' ||
      !SLUG_REGEX.test(raw.slug) ||
      raw.slug.length > 160
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'slug must be lowercase alphanumeric with hyphens, up to 160 characters.',
        details: [
          {
            field: 'slug',
            code: 'INVALID_SLUG',
            message: 'Invalid slug format or length',
          },
        ],
      });
    }
    result.slug = raw.slug.trim().toLowerCase();
  }

  if (raw.name !== undefined) {
    result.name = validateLocalizedText(raw.name, 'name', {
      requiredLocale: 'en',
      maxLength: 120,
    });
  }

  if (raw.description !== undefined) {
    result.description = validateLocalizedText(raw.description, 'description', {
      maxLength: 2000,
    });
  }

  if (raw.seo !== undefined) {
    result.seo = validateLocalizedSeo(raw.seo, 'seo');
  }

  if (raw.sortOrder !== undefined) {
    if (
      typeof raw.sortOrder !== 'number' ||
      !Number.isInteger(raw.sortOrder) ||
      raw.sortOrder < 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'sortOrder must be a non-negative integer.',
        details: [
          {
            field: 'sortOrder',
            code: 'INVALID_SORT_ORDER',
            message: 'Must be non-negative integer',
          },
        ],
      });
    }
    result.sortOrder = raw.sortOrder;
  }

  return result;
}

export function validateCategoryArchiveInput(
  body: unknown,
): CategoryArchiveInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Request body must be a JSON object.',
    });
  }

  const raw = body as Record<string, unknown>;
  if (
    typeof raw.reason !== 'string' ||
    raw.reason.trim().length < 3 ||
    raw.reason.trim().length > 500
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'reason is required and must be between 3 and 500 characters.',
      details: [
        {
          field: 'reason',
          code: 'INVALID_LENGTH',
          message: 'Must be between 3 and 500 characters',
        },
      ],
    });
  }

  return {
    reason: raw.reason.trim(),
  };
}

export function validatePublicChildrenQuery(
  query: Record<string, unknown>,
): PublicChildrenQuery {
  const result: PublicChildrenQuery = {};

  if (query.locale !== undefined) {
    const loc = String(query.locale).trim();
    if (loc === 'en' || loc === 'bn') {
      result.locale = loc;
    }
  }

  if (query.cursor !== undefined && typeof query.cursor === 'string') {
    result.cursor = query.cursor.trim();
  }

  if (query.limit !== undefined) {
    const parsed = Number(query.limit);
    if (!Number.isNaN(parsed) && parsed > 0) {
      result.limit = Math.min(Math.floor(parsed), MAX_PUBLIC_CHILDREN_LIMIT);
    } else {
      result.limit = DEFAULT_PUBLIC_CHILDREN_LIMIT;
    }
  } else {
    result.limit = DEFAULT_PUBLIC_CHILDREN_LIMIT;
  }

  return result;
}

export function validateAdminCategoryQuery(
  query: Record<string, unknown>,
): AdminCategoryQuery {
  const result: AdminCategoryQuery = {};

  if (query.locale !== undefined) {
    const loc = String(query.locale).trim();
    if (loc === 'en' || loc === 'bn') {
      result.locale = loc;
    }
  }

  if (query.includeArchived !== undefined) {
    result.includeArchived =
      query.includeArchived === 'true' || query.includeArchived === true;
  }

  if (
    query.parentId !== undefined &&
    typeof query.parentId === 'string' &&
    query.parentId.trim()
  ) {
    const pid = query.parentId.trim();
    if (!UUID_REGEX.test(pid)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'parentId must be a valid UUID.',
      });
    }
    result.parentId = pid.toLowerCase();
  }

  if (query.cursor !== undefined && typeof query.cursor === 'string') {
    result.cursor = query.cursor.trim();
  }

  if (query.limit !== undefined) {
    const parsed = Number(query.limit);
    if (!Number.isNaN(parsed) && parsed > 0) {
      result.limit = Math.min(Math.floor(parsed), MAX_ADMIN_CATEGORY_LIMIT);
    } else {
      result.limit = DEFAULT_ADMIN_CATEGORY_LIMIT;
    }
  } else {
    result.limit = DEFAULT_ADMIN_CATEGORY_LIMIT;
  }

  return result;
}
