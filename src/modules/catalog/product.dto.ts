import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  PRODUCT_CONSTANTS,
  UUID_REGEX,
  SLUG_REGEX,
  SKU_REGEX,
  YOUTUBE_ID_REGEX,
  MONEY_REGEX,
} from './product.constants.js';

export interface ProductTranslationInput {
  title: string;
  slug: string;
  description: string;
  material?: string | null;
  seoTitle?: string | null;
  metaDescription?: string | null;
  primaryKeyword?: string | null;
  secondaryKeywords?: string[];
}

export interface VariantInput {
  sku: string;
  priceMinor: string;
  compareAtMinor?: string | null;
  weightGrams?: number | null;
  lowStockThreshold?: number;
  optionValues?: Array<{ optionCode: string; valueCode: string }>;
}

export interface ProductCreateInput {
  translations: {
    en: ProductTranslationInput;
    bn?: ProductTranslationInput;
  };
  primaryCategoryId: string;
  defaultVariant: VariantInput;
  brandId?: string | null;
  additionalCategoryIds?: string[];
  specifications?: Record<string, string>;
  baseCostMinor?: string;
  tagIds?: string[];
  youtubeUrl?: string | null;
  videoThumbnailAssetId?: string | null;
  youtubeVideoId?: string | null; // Parsed from youtubeUrl
}

export interface ProductPatchInput {
  translations?: {
    en?: Partial<ProductTranslationInput>;
    bn?: Partial<ProductTranslationInput>;
  };
  primaryCategoryId?: string;
  brandId?: string | null;
  additionalCategoryIds?: string[];
  specifications?: Record<string, string>;
  baseCostMinor?: string;
  tagIds?: string[];
  youtubeUrl?: string | null;
  videoThumbnailAssetId?: string | null;
  youtubeVideoId?: string | null; // Parsed from youtubeUrl
}

export interface AdminProductQuery {
  cursor?: string;
  limit: number;
  q?: string;
  slug?: string;
  sku?: string;
  status?: 'draft' | 'published' | 'archived';
  categoryId?: string;
}

export interface AdminProductSummary {
  id: string;
  title: string;
  skuSummary: string;
  status: 'draft' | 'published' | 'archived';
  primaryImage: {
    assetId: string;
    imageUrl: string;
    thumbnailUrl: string | null;
    alt: Record<string, string>;
  } | null;
  primaryCategoryId: string;
  revision: number;
  updatedAt: string;
}

export interface AdminProductVariant {
  id: string;
  sku: string;
  priceMinor: string;
  compareAtMinor: string | null;
  weightGrams: number | null;
  lowStockThreshold: number;
  status: 'active' | 'archived';
  optionSignature: string;
  revision: number;
}

export interface AdminProductMediaItem {
  id: string;
  assetId: string;
  variantId: string | null;
  alt: Record<string, string>;
  sortOrder: number;
  isPrimary: boolean;
}

export interface AdminProductLinkItem {
  id?: string;
  relatedProductId: string;
  kind: 'related' | 'complementary';
  sortOrder: number;
}

import type { AdminProductOption } from './variant.dto.js';

export interface AdminProduct {
  id: string;
  brandId: string | null;
  primaryCategoryId: string;
  additionalCategoryIds?: string[];
  tagIds?: string[];
  status: 'draft' | 'published' | 'archived';
  baseCostMinor?: string;
  specifications: Record<string, unknown>;
  youtubeVideoId: string | null;
  videoThumbnailAssetId: string | null;
  revision: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  translations?: Record<
    string,
    {
      title: string;
      slug: string;
      description: string;
      material: string | null;
      seoTitle: string | null;
      metaDescription: string | null;
      primaryKeyword: string | null;
      secondaryKeywords: string[];
    }
  >;
  defaultVariant?: AdminProductVariant | null;
  options?: AdminProductOption[];
  variants?: AdminProductVariant[];
  media?: AdminProductMediaItem[];
  links: AdminProductLinkItem[];
  completenessWarnings?: string[];
}

import { parseYouTubeVideoId } from '../media/youtube.util.js';
export { parseYouTubeVideoId };

/**
 * Validates a single product translation input.
 */
export function validateProductTranslationInput(
  raw: unknown,
  locale: string,
  isPartial = false,
): ProductTranslationInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Translation for locale "${locale}" must be an object.`,
      details: [
        {
          field: `translations.${locale}`,
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const result: Partial<ProductTranslationInput> = {};

  // Title
  if (!isPartial || 'title' in obj) {
    if (typeof obj.title !== 'string' || obj.title.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" title is required and cannot be empty.`,
        details: [
          {
            field: `translations.${locale}.title`,
            code: 'REQUIRED_FIELD',
            message: 'Title is required',
          },
        ],
      });
    }
    if (obj.title.trim().length > PRODUCT_CONSTANTS.TITLE_MAX_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" title exceeds max length of ${PRODUCT_CONSTANTS.TITLE_MAX_LENGTH} characters.`,
        details: [
          {
            field: `translations.${locale}.title`,
            code: 'MAX_LENGTH_EXCEEDED',
            message: `Max ${PRODUCT_CONSTANTS.TITLE_MAX_LENGTH} chars`,
          },
        ],
      });
    }
    result.title = obj.title.trim();
  }

  // Slug
  if (!isPartial || 'slug' in obj) {
    if (typeof obj.slug !== 'string' || obj.slug.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" slug is required.`,
        details: [
          {
            field: `translations.${locale}.slug`,
            code: 'REQUIRED_FIELD',
            message: 'Slug is required',
          },
        ],
      });
    }
    const cleanSlug = obj.slug.trim().toLowerCase();
    if (cleanSlug.length > PRODUCT_CONSTANTS.SLUG_MAX_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" slug exceeds max length of ${PRODUCT_CONSTANTS.SLUG_MAX_LENGTH} characters.`,
        details: [
          {
            field: `translations.${locale}.slug`,
            code: 'MAX_LENGTH_EXCEEDED',
            message: `Max ${PRODUCT_CONSTANTS.SLUG_MAX_LENGTH} chars`,
          },
        ],
      });
    }
    if (!SLUG_REGEX.test(cleanSlug)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" slug must consist of lowercase alphanumeric words separated by single hyphens.`,
        details: [
          {
            field: `translations.${locale}.slug`,
            code: 'INVALID_SLUG_FORMAT',
            message: 'Must be kebab-case',
          },
        ],
      });
    }
    result.slug = cleanSlug;
  }

  // Description
  if (!isPartial || 'description' in obj) {
    if (
      typeof obj.description !== 'string' ||
      obj.description.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" description is required.`,
        details: [
          {
            field: `translations.${locale}.description`,
            code: 'REQUIRED_FIELD',
            message: 'Description is required',
          },
        ],
      });
    }
    const descBytes = Buffer.byteLength(obj.description, 'utf8');
    if (descBytes > PRODUCT_CONSTANTS.DESCRIPTION_MAX_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" description exceeds max size of 12 KiB (${PRODUCT_CONSTANTS.DESCRIPTION_MAX_BYTES} bytes). Got ${descBytes} bytes.`,
        details: [
          {
            field: `translations.${locale}.description`,
            code: 'MAX_BYTES_EXCEEDED',
            message: 'Max 12 KiB',
          },
        ],
      });
    }
    result.description = obj.description.trim();
  }

  // Material (optional)
  if ('material' in obj) {
    if (
      obj.material === null ||
      obj.material === undefined ||
      obj.material === ''
    ) {
      result.material = null;
    } else if (typeof obj.material === 'string') {
      if (obj.material.trim().length > PRODUCT_CONSTANTS.MATERIAL_MAX_LENGTH) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Translation "${locale}" material exceeds max length of ${PRODUCT_CONSTANTS.MATERIAL_MAX_LENGTH} characters.`,
          details: [
            {
              field: `translations.${locale}.material`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.MATERIAL_MAX_LENGTH} chars`,
            },
          ],
        });
      }
      result.material = obj.material.trim();
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" material must be a string or null.`,
        details: [
          {
            field: `translations.${locale}.material`,
            code: 'INVALID_TYPE',
            message: 'Must be string or null',
          },
        ],
      });
    }
  } else if (!isPartial) {
    result.material = null;
  }

  // SEO Title (optional)
  if ('seoTitle' in obj) {
    if (
      obj.seoTitle === null ||
      obj.seoTitle === undefined ||
      obj.seoTitle === ''
    ) {
      result.seoTitle = null;
    } else if (typeof obj.seoTitle === 'string') {
      if (obj.seoTitle.trim().length > PRODUCT_CONSTANTS.SEO_TITLE_MAX_LENGTH) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Translation "${locale}" seoTitle exceeds max length of ${PRODUCT_CONSTANTS.SEO_TITLE_MAX_LENGTH} characters.`,
          details: [
            {
              field: `translations.${locale}.seoTitle`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.SEO_TITLE_MAX_LENGTH} chars`,
            },
          ],
        });
      }
      result.seoTitle = obj.seoTitle.trim();
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" seoTitle must be a string or null.`,
        details: [
          {
            field: `translations.${locale}.seoTitle`,
            code: 'INVALID_TYPE',
            message: 'Must be string or null',
          },
        ],
      });
    }
  } else if (!isPartial) {
    result.seoTitle = null;
  }

  // Meta Description (optional)
  if ('metaDescription' in obj) {
    if (
      obj.metaDescription === null ||
      obj.metaDescription === undefined ||
      obj.metaDescription === ''
    ) {
      result.metaDescription = null;
    } else if (typeof obj.metaDescription === 'string') {
      if (
        obj.metaDescription.trim().length >
        PRODUCT_CONSTANTS.META_DESCRIPTION_MAX_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Translation "${locale}" metaDescription exceeds max length of ${PRODUCT_CONSTANTS.META_DESCRIPTION_MAX_LENGTH} characters.`,
          details: [
            {
              field: `translations.${locale}.metaDescription`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.META_DESCRIPTION_MAX_LENGTH} chars`,
            },
          ],
        });
      }
      result.metaDescription = obj.metaDescription.trim();
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" metaDescription must be a string or null.`,
        details: [
          {
            field: `translations.${locale}.metaDescription`,
            code: 'INVALID_TYPE',
            message: 'Must be string or null',
          },
        ],
      });
    }
  } else if (!isPartial) {
    result.metaDescription = null;
  }

  // Primary Keyword (optional)
  if ('primaryKeyword' in obj) {
    if (
      obj.primaryKeyword === null ||
      obj.primaryKeyword === undefined ||
      obj.primaryKeyword === ''
    ) {
      result.primaryKeyword = null;
    } else if (typeof obj.primaryKeyword === 'string') {
      if (
        obj.primaryKeyword.trim().length >
        PRODUCT_CONSTANTS.PRIMARY_KEYWORD_MAX_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Translation "${locale}" primaryKeyword exceeds max length of ${PRODUCT_CONSTANTS.PRIMARY_KEYWORD_MAX_LENGTH} characters.`,
          details: [
            {
              field: `translations.${locale}.primaryKeyword`,
              code: 'MAX_LENGTH_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.PRIMARY_KEYWORD_MAX_LENGTH} chars`,
            },
          ],
        });
      }
      result.primaryKeyword = obj.primaryKeyword.trim();
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" primaryKeyword must be a string or null.`,
        details: [
          {
            field: `translations.${locale}.primaryKeyword`,
            code: 'INVALID_TYPE',
            message: 'Must be string or null',
          },
        ],
      });
    }
  } else if (!isPartial) {
    result.primaryKeyword = null;
  }

  // Secondary Keywords (optional array)
  if ('secondaryKeywords' in obj) {
    if (obj.secondaryKeywords === null || obj.secondaryKeywords === undefined) {
      result.secondaryKeywords = [];
    } else if (Array.isArray(obj.secondaryKeywords)) {
      if (
        obj.secondaryKeywords.length >
        PRODUCT_CONSTANTS.SECONDARY_KEYWORDS_MAX_COUNT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Translation "${locale}" secondaryKeywords cannot contain more than ${PRODUCT_CONSTANTS.SECONDARY_KEYWORDS_MAX_COUNT} items.`,
          details: [
            {
              field: `translations.${locale}.secondaryKeywords`,
              code: 'MAX_COUNT_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.SECONDARY_KEYWORDS_MAX_COUNT} items`,
            },
          ],
        });
      }
      const keywords: string[] = [];
      for (let i = 0; i < obj.secondaryKeywords.length; i++) {
        const item = obj.secondaryKeywords[i];
        if (typeof item !== 'string' || item.trim().length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Translation "${locale}" secondaryKeywords at index ${i} must be a non-empty string.`,
            details: [
              {
                field: `translations.${locale}.secondaryKeywords[${i}]`,
                code: 'INVALID_ITEM',
                message: 'Must be non-empty string',
              },
            ],
          });
        }
        if (
          item.trim().length > PRODUCT_CONSTANTS.SECONDARY_KEYWORD_MAX_LENGTH
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Translation "${locale}" secondaryKeyword at index ${i} exceeds max length of ${PRODUCT_CONSTANTS.SECONDARY_KEYWORD_MAX_LENGTH} characters.`,
            details: [
              {
                field: `translations.${locale}.secondaryKeywords[${i}]`,
                code: 'MAX_LENGTH_EXCEEDED',
                message: `Max ${PRODUCT_CONSTANTS.SECONDARY_KEYWORD_MAX_LENGTH} chars`,
              },
            ],
          });
        }
        keywords.push(item.trim());
      }
      result.secondaryKeywords = keywords;
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Translation "${locale}" secondaryKeywords must be an array of strings.`,
        details: [
          {
            field: `translations.${locale}.secondaryKeywords`,
            code: 'INVALID_TYPE',
            message: 'Must be array',
          },
        ],
      });
    }
  } else if (!isPartial) {
    result.secondaryKeywords = [];
  }

  return result as ProductTranslationInput;
}

/**
 * Validates a variant input (such as defaultVariant at product creation).
 */
export function validateVariantInput(raw: unknown): VariantInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'defaultVariant must be an object with "sku" and "priceMinor".',
      details: [
        {
          field: 'defaultVariant',
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;

  // SKU
  if (typeof obj.sku !== 'string' || obj.sku.trim().length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Variant "sku" is required and cannot be empty.',
      details: [
        {
          field: 'defaultVariant.sku',
          code: 'REQUIRED_FIELD',
          message: 'SKU is required',
        },
      ],
    });
  }
  const cleanSku = obj.sku.trim();
  if (cleanSku.length > PRODUCT_CONSTANTS.SKU_MAX_LENGTH) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Variant "sku" exceeds max length of ${PRODUCT_CONSTANTS.SKU_MAX_LENGTH} characters.`,
      details: [
        {
          field: 'defaultVariant.sku',
          code: 'MAX_LENGTH_EXCEEDED',
          message: `Max ${PRODUCT_CONSTANTS.SKU_MAX_LENGTH} chars`,
        },
      ],
    });
  }
  if (!SKU_REGEX.test(cleanSku)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Variant "sku" must contain only alphanumeric characters, hyphens, underscores, dots, or slashes.',
      details: [
        {
          field: 'defaultVariant.sku',
          code: 'INVALID_FORMAT',
          message: 'Alphanumeric, -, _, ., / only',
        },
      ],
    });
  }

  // priceMinor
  if (
    typeof obj.priceMinor !== 'string' ||
    !MONEY_REGEX.test(obj.priceMinor.trim())
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Variant "priceMinor" is required and must be a non-negative integer string.',
      details: [
        {
          field: 'defaultVariant.priceMinor',
          code: 'INVALID_MONEY',
          message: 'Non-negative integer string required',
        },
      ],
    });
  }
  const cleanPrice = obj.priceMinor.trim();

  // compareAtMinor
  let cleanCompareAt: string | null = null;
  if (
    'compareAtMinor' in obj &&
    obj.compareAtMinor !== null &&
    obj.compareAtMinor !== undefined
  ) {
    if (
      typeof obj.compareAtMinor !== 'string' ||
      !MONEY_REGEX.test(obj.compareAtMinor.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Variant "compareAtMinor" must be a non-negative integer string or null.',
        details: [
          {
            field: 'defaultVariant.compareAtMinor',
            code: 'INVALID_MONEY',
            message: 'Non-negative integer string required',
          },
        ],
      });
    }
    cleanCompareAt = obj.compareAtMinor.trim();
    if (BigInt(cleanCompareAt) < BigInt(cleanPrice)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'compareAtMinor cannot be less than current priceMinor selling price.',
        details: [
          {
            field: 'defaultVariant.compareAtMinor',
            code: 'BELOW_SELLING_PRICE',
            message: 'compareAtMinor cannot be lower than priceMinor',
          },
        ],
      });
    }
  }

  // weightGrams
  let cleanWeight: number | null = null;
  if (
    'weightGrams' in obj &&
    obj.weightGrams !== null &&
    obj.weightGrams !== undefined
  ) {
    if (
      typeof obj.weightGrams !== 'number' ||
      !Number.isInteger(obj.weightGrams) ||
      obj.weightGrams < PRODUCT_CONSTANTS.WEIGHT_GRAMS_MIN ||
      obj.weightGrams > PRODUCT_CONSTANTS.WEIGHT_GRAMS_MAX
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `weightGrams must be an integer between ${PRODUCT_CONSTANTS.WEIGHT_GRAMS_MIN} and ${PRODUCT_CONSTANTS.WEIGHT_GRAMS_MAX}.`,
        details: [
          {
            field: 'defaultVariant.weightGrams',
            code: 'OUT_OF_RANGE',
            message: '0..100000 range',
          },
        ],
      });
    }
    cleanWeight = obj.weightGrams;
  }

  // lowStockThreshold
  let cleanThreshold = 0;
  if (
    'lowStockThreshold' in obj &&
    obj.lowStockThreshold !== null &&
    obj.lowStockThreshold !== undefined
  ) {
    if (
      typeof obj.lowStockThreshold !== 'number' ||
      !Number.isInteger(obj.lowStockThreshold) ||
      obj.lowStockThreshold < PRODUCT_CONSTANTS.LOW_STOCK_THRESHOLD_MIN ||
      obj.lowStockThreshold > PRODUCT_CONSTANTS.LOW_STOCK_THRESHOLD_MAX
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `lowStockThreshold must be an integer between ${PRODUCT_CONSTANTS.LOW_STOCK_THRESHOLD_MIN} and ${PRODUCT_CONSTANTS.LOW_STOCK_THRESHOLD_MAX}.`,
        details: [
          {
            field: 'defaultVariant.lowStockThreshold',
            code: 'OUT_OF_RANGE',
            message: '0..10000 range',
          },
        ],
      });
    }
    cleanThreshold = obj.lowStockThreshold;
  }

  return {
    sku: cleanSku,
    priceMinor: cleanPrice,
    compareAtMinor: cleanCompareAt,
    weightGrams: cleanWeight,
    lowStockThreshold: cleanThreshold,
  };
}

/**
 * Validates specifications dictionary (typed JSON map, <= 40 keys, total <= 8 KiB).
 */
export function validateSpecifications(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'specifications must be a JSON object map of key-value strings.',
      details: [
        {
          field: 'specifications',
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > PRODUCT_CONSTANTS.SPECIFICATIONS_MAX_KEYS) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `specifications cannot exceed ${PRODUCT_CONSTANTS.SPECIFICATIONS_MAX_KEYS} attributes. Got ${keys.length}.`,
      details: [
        {
          field: 'specifications',
          code: 'MAX_KEYS_EXCEEDED',
          message: `Max ${PRODUCT_CONSTANTS.SPECIFICATIONS_MAX_KEYS} keys`,
        },
      ],
    });
  }

  const result: Record<string, string> = {};
  for (const k of keys) {
    if (
      k.length === 0 ||
      k.length > PRODUCT_CONSTANTS.SPECIFICATIONS_KEY_MAX_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `specifications key "${k}" must be 1..${PRODUCT_CONSTANTS.SPECIFICATIONS_KEY_MAX_LENGTH} characters.`,
        details: [
          {
            field: `specifications.${k}`,
            code: 'INVALID_KEY_LENGTH',
            message: '1..64 chars',
          },
        ],
      });
    }
    const val = obj[k];
    if (
      typeof val !== 'string' ||
      val.trim().length === 0 ||
      val.trim().length > PRODUCT_CONSTANTS.SPECIFICATIONS_VALUE_MAX_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `specifications value for key "${k}" must be a non-empty string <= ${PRODUCT_CONSTANTS.SPECIFICATIONS_VALUE_MAX_LENGTH} characters.`,
        details: [
          {
            field: `specifications.${k}`,
            code: 'INVALID_VALUE',
            message: '1..500 chars',
          },
        ],
      });
    }
    result[k] = val.trim();
  }

  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (bytes > PRODUCT_CONSTANTS.SPECIFICATIONS_MAX_BYTES) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `specifications payload exceeds max size of 8 KiB (${PRODUCT_CONSTANTS.SPECIFICATIONS_MAX_BYTES} bytes). Got ${bytes} bytes.`,
      details: [
        {
          field: 'specifications',
          code: 'MAX_BYTES_EXCEEDED',
          message: 'Max 8 KiB',
        },
      ],
    });
  }

  return result;
}

/**
 * Validates ProductCreate input.
 */
export function validateProductCreateInput(raw: unknown): ProductCreateInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Product creation payload must be a JSON object.',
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

  // Check unknown top-level properties
  const allowedFields = new Set([
    'translations',
    'primaryCategoryId',
    'defaultVariant',
    'brandId',
    'additionalCategoryIds',
    'specifications',
    'baseCostMinor',
    'tagIds',
    'youtubeUrl',
    'videoThumbnailAssetId',
  ]);
  for (const k of Object.keys(obj)) {
    if (!allowedFields.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property "${k}" is not permitted in ProductCreate.`,
        details: [
          { field: k, code: 'UNKNOWN_FIELD', message: 'Field not allowed' },
        ],
      });
    }
  }

  // 1. Translations (en is required; bn is optional; unknown rejected)
  if (
    !obj.translations ||
    typeof obj.translations !== 'object' ||
    Array.isArray(obj.translations)
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Product "translations" object is required.',
      details: [
        {
          field: 'translations',
          code: 'REQUIRED_FIELD',
          message: 'translations object is required',
        },
      ],
    });
  }

  const transObj = obj.translations as Record<string, unknown>;
  for (const loc of Object.keys(transObj)) {
    if (loc !== 'en' && loc !== 'bn') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown locale "${loc}" in translations. Supported locales are "en" and "bn".`,
        details: [
          {
            field: `translations.${loc}`,
            code: 'UNKNOWN_LOCALE',
            message: 'Locale not supported',
          },
        ],
      });
    }
  }

  if (!transObj.en) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Launch locale translation ("en") is required at product creation.',
      details: [
        {
          field: 'translations.en',
          code: 'REQUIRED_FIELD',
          message: 'en translation required',
        },
      ],
    });
  }

  const enTranslation = validateProductTranslationInput(
    transObj.en,
    'en',
    false,
  );
  const bnTranslation = transObj.bn
    ? validateProductTranslationInput(transObj.bn, 'bn', false)
    : undefined;

  // 2. primaryCategoryId
  if (
    typeof obj.primaryCategoryId !== 'string' ||
    !UUID_REGEX.test(obj.primaryCategoryId.trim())
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"primaryCategoryId" is required and must be a valid UUID.',
      details: [
        {
          field: 'primaryCategoryId',
          code: 'INVALID_UUID',
          message: 'Must be UUID',
        },
      ],
    });
  }
  const primaryCategoryId = obj.primaryCategoryId.trim();

  // 3. defaultVariant
  const defaultVariant = validateVariantInput(obj.defaultVariant);

  // 4. brandId (optional)
  let brandId: string | null = null;
  if ('brandId' in obj && obj.brandId !== null && obj.brandId !== undefined) {
    if (
      typeof obj.brandId !== 'string' ||
      !UUID_REGEX.test(obj.brandId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"brandId" must be a valid UUID or null.',
        details: [
          {
            field: 'brandId',
            code: 'INVALID_UUID',
            message: 'Must be UUID or null',
          },
        ],
      });
    }
    brandId = obj.brandId.trim();
  }

  // 5. additionalCategoryIds (optional, max 10)
  let additionalCategoryIds: string[] = [];
  if (
    'additionalCategoryIds' in obj &&
    obj.additionalCategoryIds !== null &&
    obj.additionalCategoryIds !== undefined
  ) {
    if (!Array.isArray(obj.additionalCategoryIds)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"additionalCategoryIds" must be an array of category UUIDs.',
        details: [
          {
            field: 'additionalCategoryIds',
            code: 'INVALID_TYPE',
            message: 'Must be array',
          },
        ],
      });
    }
    if (
      obj.additionalCategoryIds.length >
      PRODUCT_CONSTANTS.ADDITIONAL_CATEGORIES_MAX
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `A product cannot have more than ${PRODUCT_CONSTANTS.ADDITIONAL_CATEGORIES_MAX} additional categories.`,
        details: [
          {
            field: 'additionalCategoryIds',
            code: 'LIMIT_EXCEEDED',
            message: `Max ${PRODUCT_CONSTANTS.ADDITIONAL_CATEGORIES_MAX}`,
          },
        ],
      });
    }
    const catSet = new Set<string>();
    for (let i = 0; i < obj.additionalCategoryIds.length; i++) {
      const cId = obj.additionalCategoryIds[i];
      if (typeof cId !== 'string' || !UUID_REGEX.test(cId.trim())) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `additionalCategoryIds at index ${i} is not a valid UUID.`,
          details: [
            {
              field: `additionalCategoryIds[${i}]`,
              code: 'INVALID_UUID',
              message: 'Must be UUID',
            },
          ],
        });
      }
      const trimmed = cId.trim();
      if (trimmed === primaryCategoryId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'primaryCategoryId cannot also be included in additionalCategoryIds.',
          details: [
            {
              field: `additionalCategoryIds[${i}]`,
              code: 'DUPLICATE_PRIMARY_CATEGORY',
              message: 'Cannot duplicate primary category',
            },
          ],
        });
      }
      if (catSet.has(trimmed)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate category ID "${trimmed}" in additionalCategoryIds.`,
          details: [
            {
              field: `additionalCategoryIds[${i}]`,
              code: 'DUPLICATE_CATEGORY',
              message: 'Duplicate category ID',
            },
          ],
        });
      }
      catSet.add(trimmed);
      additionalCategoryIds.push(trimmed);
    }
  }

  // 6. specifications (optional)
  const specifications =
    'specifications' in obj &&
    obj.specifications !== undefined &&
    obj.specifications !== null
      ? validateSpecifications(obj.specifications)
      : {};

  // 7. baseCostMinor (optional)
  let baseCostMinor: string | undefined = undefined;
  if (
    'baseCostMinor' in obj &&
    obj.baseCostMinor !== undefined &&
    obj.baseCostMinor !== null
  ) {
    if (
      typeof obj.baseCostMinor !== 'string' ||
      !MONEY_REGEX.test(obj.baseCostMinor.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"baseCostMinor" must be a non-negative integer string.',
        details: [
          {
            field: 'baseCostMinor',
            code: 'INVALID_MONEY',
            message: 'Must be non-negative integer string',
          },
        ],
      });
    }
    baseCostMinor = obj.baseCostMinor.trim();
  }

  // 8. tagIds (optional, max 20)
  let tagIds: string[] = [];
  if ('tagIds' in obj && obj.tagIds !== null && obj.tagIds !== undefined) {
    if (!Array.isArray(obj.tagIds)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"tagIds" must be an array of tag UUIDs.',
        details: [
          { field: 'tagIds', code: 'INVALID_TYPE', message: 'Must be array' },
        ],
      });
    }
    if (obj.tagIds.length > PRODUCT_CONSTANTS.TAGS_MAX) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `A product cannot have more than ${PRODUCT_CONSTANTS.TAGS_MAX} tags.`,
        details: [
          {
            field: 'tagIds',
            code: 'LIMIT_EXCEEDED',
            message: `Max ${PRODUCT_CONSTANTS.TAGS_MAX}`,
          },
        ],
      });
    }
    const tagSet = new Set<string>();
    for (let i = 0; i < obj.tagIds.length; i++) {
      const tId = obj.tagIds[i];
      if (typeof tId !== 'string' || !UUID_REGEX.test(tId.trim())) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `tagIds at index ${i} is not a valid UUID.`,
          details: [
            {
              field: `tagIds[${i}]`,
              code: 'INVALID_UUID',
              message: 'Must be UUID',
            },
          ],
        });
      }
      const trimmed = tId.trim();
      if (tagSet.has(trimmed)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate tag ID "${trimmed}" in tagIds.`,
          details: [
            {
              field: `tagIds[${i}]`,
              code: 'DUPLICATE_TAG',
              message: 'Duplicate tag ID',
            },
          ],
        });
      }
      tagSet.add(trimmed);
      tagIds.push(trimmed);
    }
  }

  // 9. youtubeUrl (optional)
  let youtubeUrl: string | null = null;
  let youtubeVideoId: string | null = null;
  if (
    'youtubeUrl' in obj &&
    obj.youtubeUrl !== undefined &&
    obj.youtubeUrl !== null
  ) {
    if (typeof obj.youtubeUrl !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"youtubeUrl" must be a string or null.',
        details: [
          {
            field: 'youtubeUrl',
            code: 'INVALID_TYPE',
            message: 'Must be string or null',
          },
        ],
      });
    }
    youtubeUrl = obj.youtubeUrl.trim();
    youtubeVideoId = parseYouTubeVideoId(youtubeUrl);
  }

  // 10. videoThumbnailAssetId (optional, requires youtubeVideoId)
  let videoThumbnailAssetId: string | null = null;
  if (
    'videoThumbnailAssetId' in obj &&
    obj.videoThumbnailAssetId !== undefined &&
    obj.videoThumbnailAssetId !== null
  ) {
    if (
      typeof obj.videoThumbnailAssetId !== 'string' ||
      !UUID_REGEX.test(obj.videoThumbnailAssetId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"videoThumbnailAssetId" must be a valid UUID or null.',
        details: [
          {
            field: 'videoThumbnailAssetId',
            code: 'INVALID_UUID',
            message: 'Must be UUID or null',
          },
        ],
      });
    }
    videoThumbnailAssetId = obj.videoThumbnailAssetId.trim();
    if (!youtubeVideoId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          '"videoThumbnailAssetId" cannot be set without a valid youtubeUrl / youtube video.',
        details: [
          {
            field: 'videoThumbnailAssetId',
            code: 'DEPENDENCY_MISSING',
            message: 'Requires youtubeUrl',
          },
        ],
      });
    }
  }

  return {
    translations: {
      en: enTranslation,
      bn: bnTranslation,
    },
    primaryCategoryId,
    defaultVariant,
    brandId,
    additionalCategoryIds,
    specifications,
    baseCostMinor,
    tagIds,
    youtubeUrl,
    videoThumbnailAssetId,
    youtubeVideoId,
  };
}

/**
 * Validates ProductPatch input.
 */
export function validateProductPatchInput(raw: unknown): ProductPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Product patch payload must be a JSON object.',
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

  // Check unknown top-level properties
  const allowedFields = new Set([
    'translations',
    'primaryCategoryId',
    'brandId',
    'additionalCategoryIds',
    'specifications',
    'baseCostMinor',
    'tagIds',
    'youtubeUrl',
    'videoThumbnailAssetId',
  ]);
  for (const k of Object.keys(obj)) {
    if (!allowedFields.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Property "${k}" cannot be modified via ProductPatch.`,
        details: [
          {
            field: k,
            code: 'FORBIDDEN_OR_UNKNOWN_FIELD',
            message: 'Field not editable',
          },
        ],
      });
    }
  }

  const result: ProductPatchInput = {};

  // 1. Translations (optional)
  if (
    'translations' in obj &&
    obj.translations !== undefined &&
    obj.translations !== null
  ) {
    if (
      typeof obj.translations !== 'object' ||
      Array.isArray(obj.translations)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"translations" must be an object.',
        details: [
          {
            field: 'translations',
            code: 'INVALID_OBJECT',
            message: 'Must be object',
          },
        ],
      });
    }
    const transObj = obj.translations as Record<string, unknown>;
    result.translations = {};

    for (const loc of Object.keys(transObj)) {
      if (loc !== 'en' && loc !== 'bn') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown locale "${loc}" in translations.`,
          details: [
            {
              field: `translations.${loc}`,
              code: 'UNKNOWN_LOCALE',
              message: 'Locale not supported',
            },
          ],
        });
      }
      result.translations[loc as 'en' | 'bn'] = validateProductTranslationInput(
        transObj[loc],
        loc,
        true, // partial update allowed
      );
    }
  }

  // 2. primaryCategoryId (optional)
  if ('primaryCategoryId' in obj && obj.primaryCategoryId !== undefined) {
    if (
      typeof obj.primaryCategoryId !== 'string' ||
      !UUID_REGEX.test(obj.primaryCategoryId.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"primaryCategoryId" must be a valid UUID.',
        details: [
          {
            field: 'primaryCategoryId',
            code: 'INVALID_UUID',
            message: 'Must be UUID',
          },
        ],
      });
    }
    result.primaryCategoryId = obj.primaryCategoryId.trim();
  }

  // 3. brandId (optional, null clears)
  if ('brandId' in obj && obj.brandId !== undefined) {
    if (obj.brandId === null) {
      result.brandId = null;
    } else if (
      typeof obj.brandId === 'string' &&
      UUID_REGEX.test(obj.brandId.trim())
    ) {
      result.brandId = obj.brandId.trim();
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"brandId" must be a valid UUID or null.',
        details: [
          {
            field: 'brandId',
            code: 'INVALID_UUID',
            message: 'Must be UUID or null',
          },
        ],
      });
    }
  }

  // 4. additionalCategoryIds (optional)
  if (
    'additionalCategoryIds' in obj &&
    obj.additionalCategoryIds !== undefined
  ) {
    if (obj.additionalCategoryIds === null) {
      result.additionalCategoryIds = [];
    } else if (Array.isArray(obj.additionalCategoryIds)) {
      if (
        obj.additionalCategoryIds.length >
        PRODUCT_CONSTANTS.ADDITIONAL_CATEGORIES_MAX
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `A product cannot have more than ${PRODUCT_CONSTANTS.ADDITIONAL_CATEGORIES_MAX} additional categories.`,
          details: [
            {
              field: 'additionalCategoryIds',
              code: 'LIMIT_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.ADDITIONAL_CATEGORIES_MAX}`,
            },
          ],
        });
      }
      const catSet = new Set<string>();
      result.additionalCategoryIds = [];
      for (let i = 0; i < obj.additionalCategoryIds.length; i++) {
        const cId = obj.additionalCategoryIds[i];
        if (typeof cId !== 'string' || !UUID_REGEX.test(cId.trim())) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `additionalCategoryIds at index ${i} is not a valid UUID.`,
            details: [
              {
                field: `additionalCategoryIds[${i}]`,
                code: 'INVALID_UUID',
                message: 'Must be UUID',
              },
            ],
          });
        }
        const trimmed = cId.trim();
        if (result.primaryCategoryId && trimmed === result.primaryCategoryId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'primaryCategoryId cannot also be included in additionalCategoryIds.',
            details: [
              {
                field: `additionalCategoryIds[${i}]`,
                code: 'DUPLICATE_PRIMARY_CATEGORY',
                message: 'Cannot duplicate primary category',
              },
            ],
          });
        }
        if (catSet.has(trimmed)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Duplicate category ID "${trimmed}" in additionalCategoryIds.`,
            details: [
              {
                field: `additionalCategoryIds[${i}]`,
                code: 'DUPLICATE_CATEGORY',
                message: 'Duplicate category ID',
              },
            ],
          });
        }
        catSet.add(trimmed);
        result.additionalCategoryIds.push(trimmed);
      }
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"additionalCategoryIds" must be an array of category UUIDs.',
        details: [
          {
            field: 'additionalCategoryIds',
            code: 'INVALID_TYPE',
            message: 'Must be array',
          },
        ],
      });
    }
  }

  // 5. specifications (optional)
  if ('specifications' in obj && obj.specifications !== undefined) {
    if (obj.specifications === null) {
      result.specifications = {};
    } else {
      result.specifications = validateSpecifications(obj.specifications);
    }
  }

  // 6. baseCostMinor (optional)
  if ('baseCostMinor' in obj && obj.baseCostMinor !== undefined) {
    if (
      typeof obj.baseCostMinor !== 'string' ||
      !MONEY_REGEX.test(obj.baseCostMinor.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"baseCostMinor" must be a non-negative integer string.',
        details: [
          {
            field: 'baseCostMinor',
            code: 'INVALID_MONEY',
            message: 'Must be non-negative integer string',
          },
        ],
      });
    }
    result.baseCostMinor = obj.baseCostMinor.trim();
  }

  // 7. tagIds (optional)
  if ('tagIds' in obj && obj.tagIds !== undefined) {
    if (obj.tagIds === null) {
      result.tagIds = [];
    } else if (Array.isArray(obj.tagIds)) {
      if (obj.tagIds.length > PRODUCT_CONSTANTS.TAGS_MAX) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `A product cannot have more than ${PRODUCT_CONSTANTS.TAGS_MAX} tags.`,
          details: [
            {
              field: 'tagIds',
              code: 'LIMIT_EXCEEDED',
              message: `Max ${PRODUCT_CONSTANTS.TAGS_MAX}`,
            },
          ],
        });
      }
      const tagSet = new Set<string>();
      result.tagIds = [];
      for (let i = 0; i < obj.tagIds.length; i++) {
        const tId = obj.tagIds[i];
        if (typeof tId !== 'string' || !UUID_REGEX.test(tId.trim())) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `tagIds at index ${i} is not a valid UUID.`,
            details: [
              {
                field: `tagIds[${i}]`,
                code: 'INVALID_UUID',
                message: 'Must be UUID',
              },
            ],
          });
        }
        const trimmed = tId.trim();
        if (tagSet.has(trimmed)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Duplicate tag ID "${trimmed}" in tagIds.`,
            details: [
              {
                field: `tagIds[${i}]`,
                code: 'DUPLICATE_TAG',
                message: 'Duplicate tag ID',
              },
            ],
          });
        }
        tagSet.add(trimmed);
        result.tagIds.push(trimmed);
      }
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"tagIds" must be an array of tag UUIDs.',
        details: [
          { field: 'tagIds', code: 'INVALID_TYPE', message: 'Must be array' },
        ],
      });
    }
  }

  // 8. youtubeUrl (optional, null clears)
  if ('youtubeUrl' in obj && obj.youtubeUrl !== undefined) {
    if (obj.youtubeUrl === null || obj.youtubeUrl === '') {
      result.youtubeUrl = null;
      result.youtubeVideoId = null;
    } else if (typeof obj.youtubeUrl === 'string') {
      result.youtubeUrl = obj.youtubeUrl.trim();
      result.youtubeVideoId = parseYouTubeVideoId(result.youtubeUrl);
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"youtubeUrl" must be a string or null.',
        details: [
          {
            field: 'youtubeUrl',
            code: 'INVALID_TYPE',
            message: 'Must be string or null',
          },
        ],
      });
    }
  }

  // 9. videoThumbnailAssetId (optional, null clears)
  if (
    'videoThumbnailAssetId' in obj &&
    obj.videoThumbnailAssetId !== undefined
  ) {
    if (obj.videoThumbnailAssetId === null) {
      result.videoThumbnailAssetId = null;
    } else if (
      typeof obj.videoThumbnailAssetId === 'string' &&
      UUID_REGEX.test(obj.videoThumbnailAssetId.trim())
    ) {
      result.videoThumbnailAssetId = obj.videoThumbnailAssetId.trim();
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"videoThumbnailAssetId" must be a valid UUID or null.',
        details: [
          {
            field: 'videoThumbnailAssetId',
            code: 'INVALID_UUID',
            message: 'Must be UUID or null',
          },
        ],
      });
    }
  }

  return result;
}

/**
 * Validates AdminProductQuery parameters.
 */
export function validateAdminProductQuery(
  raw: Record<string, unknown>,
): AdminProductQuery {
  let limit: number = PRODUCT_CONSTANTS.DEFAULT_LIMIT;
  if ('limit' in raw && raw.limit !== undefined) {
    const parsed = Number(raw.limit);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > PRODUCT_CONSTANTS.MAX_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Limit must be an integer between 1 and ${PRODUCT_CONSTANTS.MAX_LIMIT}.`,
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: `1..${PRODUCT_CONSTANTS.MAX_LIMIT} range`,
          },
        ],
      });
    }
    limit = parsed;
  }

  let status: 'draft' | 'published' | 'archived' | undefined = undefined;
  if ('status' in raw && raw.status !== undefined && raw.status !== '') {
    const s = String(raw.status).trim();
    if (s !== 'draft' && s !== 'published' && s !== 'archived') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Status must be one of: "draft", "published", "archived".',
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Invalid status',
          },
        ],
      });
    }
    status = s;
  }

  let categoryId: string | undefined = undefined;
  if (
    'categoryId' in raw &&
    raw.categoryId !== undefined &&
    raw.categoryId !== ''
  ) {
    const c = String(raw.categoryId).trim();
    if (!UUID_REGEX.test(c)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'categoryId must be a valid UUID.',
        details: [
          {
            field: 'categoryId',
            code: 'INVALID_UUID',
            message: 'Must be UUID',
          },
        ],
      });
    }
    categoryId = c;
  }

  let cursor: string | undefined = undefined;
  if (
    'cursor' in raw &&
    typeof raw.cursor === 'string' &&
    raw.cursor.trim().length > 0
  ) {
    cursor = raw.cursor.trim();
  }

  let q: string | undefined = undefined;
  if ('q' in raw && typeof raw.q === 'string' && raw.q.trim().length > 0) {
    q = raw.q.trim();
  }

  let slug: string | undefined = undefined;
  if (
    'slug' in raw &&
    typeof raw.slug === 'string' &&
    raw.slug.trim().length > 0
  ) {
    slug = raw.slug.trim().toLowerCase();
  }

  let sku: string | undefined = undefined;
  if (
    'sku' in raw &&
    typeof raw.sku === 'string' &&
    raw.sku.trim().length > 0
  ) {
    sku = raw.sku.trim();
  }

  return {
    cursor,
    limit,
    q,
    slug,
    sku,
    status,
    categoryId,
  };
}

// ============================================================================
// CAT-005 DTOs: Media Binding, Publishing, Archiving, Public Projections
// ============================================================================

export interface ProductMediaItemInput {
  assetId: string;
  variantId?: string | null;
  alt: Record<string, string>;
  sortOrder: number;
  isPrimary: boolean;
}

export interface ProductMediaInput {
  items: ProductMediaItemInput[];
}

export interface ProductPublishInput {
  reason?: string;
}

export interface ProductArchiveInput {
  reason: string;
}

export interface ImageView {
  url: string;
  thumbnailUrl: string | null;
  width: number;
  height: number;
  alt: string;
  byteSize: number;
}

export interface VideoView {
  youtubeId: string;
  youtubeUrl: string;
  thumbnail: ImageView | null;
}

export interface PublicVariant {
  id: string;
  sku: string;
  options: Array<{ code: string; valueCode: string; label: string }>;
  priceMinor: string;
  compareAtMinor: string | null;
  available: boolean;
  weightGrams: number | null;
}

export interface ProductCard {
  id: string;
  slug: string;
  title: string;
  brand: { id: string; name: string; slug: string } | null;
  primaryCategory: { id: string; slug: string; name: string };
  image: ImageView | null;
  priceFromMinor: string;
  compareAtMinor: string | null;
  currency: 'BDT';
  inStock: boolean;
  requiresSize?: boolean;
  ratingSummary: { averageRating: number; reviewCount: number } | null;
}

export interface ProductDetail extends ProductCard {
  description: string;
  material: string | null;
  specifications: Record<string, string>;
  images: ImageView[];
  requiresSize: boolean;
  options: Array<{
    id: string;
    code: string;
    label: string;
    values: Array<{
      id: string;
      code: string;
      label: string;
      sortOrder: number;
    }>;
  }>;
  variants: PublicVariant[];
  relatedProducts: ProductCard[];
  seo: {
    title: string | null;
    description: string | null;
    primaryKeyword: string | null;
    secondaryKeywords: string[];
  };
  video: VideoView | null;
}

export function validateProductMediaInput(raw: unknown): ProductMediaInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Product media input must be a JSON object.',
      details: [
        { field: 'body', code: 'INVALID_OBJECT', message: 'Expected object' },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['items']);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property "${key}" in media payload.`,
        details: [
          {
            field: key,
            code: 'UNKNOWN_PROPERTY',
            message: 'Property not allowed',
          },
        ],
      });
    }
  }

  if (!Array.isArray(obj.items)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Property "items" must be an array.',
      details: [
        { field: 'items', code: 'INVALID_ARRAY', message: 'Expected array' },
      ],
    });
  }

  if (obj.items.length > 12) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'A product may have at most 12 photos.',
      details: [
        {
          field: 'items',
          code: 'MAX_MEDIA_EXCEEDED',
          message: 'Maximum 12 photos allowed',
        },
      ],
    });
  }

  const items: ProductMediaItemInput[] = [];
  let primaryCount = 0;

  for (let i = 0; i < obj.items.length; i++) {
    const rawItem = obj.items[i];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} must be an object.`,
        details: [
          {
            field: `items[${i}]`,
            code: 'INVALID_OBJECT',
            message: 'Expected object',
          },
        ],
      });
    }

    const itemObj = rawItem as Record<string, unknown>;
    const itemAllowed = new Set([
      'assetId',
      'variantId',
      'alt',
      'sortOrder',
      'isPrimary',
    ]);
    for (const k of Object.keys(itemObj)) {
      if (!itemAllowed.has(k)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property "${k}" in items[${i}].`,
          details: [
            {
              field: `items[${i}].${k}`,
              code: 'UNKNOWN_PROPERTY',
              message: 'Property not allowed',
            },
          ],
        });
      }
    }

    // assetId
    if (
      !itemObj.assetId ||
      typeof itemObj.assetId !== 'string' ||
      !UUID_REGEX.test(itemObj.assetId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items[${i}].assetId must be a valid UUID.`,
        details: [
          {
            field: `items[${i}].assetId`,
            code: 'INVALID_UUID',
            message: 'Must be UUID',
          },
        ],
      });
    }

    // variantId (optional)
    let variantId: string | null = null;
    if (itemObj.variantId !== undefined && itemObj.variantId !== null) {
      if (
        typeof itemObj.variantId !== 'string' ||
        !UUID_REGEX.test(itemObj.variantId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}].variantId must be a valid UUID or null.`,
          details: [
            {
              field: `items[${i}].variantId`,
              code: 'INVALID_UUID',
              message: 'Must be UUID',
            },
          ],
        });
      }
      variantId = itemObj.variantId;
    }

    // alt (LocalizedText)
    if (
      !itemObj.alt ||
      typeof itemObj.alt !== 'object' ||
      Array.isArray(itemObj.alt)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items[${i}].alt must be a localized text object.`,
        details: [
          {
            field: `items[${i}].alt`,
            code: 'INVALID_OBJECT',
            message: 'Expected localized object',
          },
        ],
      });
    }
    const altObj = itemObj.alt as Record<string, unknown>;
    if (typeof altObj.en !== 'string' || !altObj.en.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items[${i}].alt.en is required and must be non-empty.`,
        details: [
          {
            field: `items[${i}].alt.en`,
            code: 'REQUIRED',
            message: 'English alt required',
          },
        ],
      });
    }
    const alt: Record<string, string> = { en: altObj.en.trim() };
    if (typeof altObj.bn === 'string' && altObj.bn.trim()) {
      alt.bn = altObj.bn.trim();
    }

    // sortOrder
    const sortOrderNum = Number(itemObj.sortOrder);
    if (!Number.isInteger(sortOrderNum) || sortOrderNum < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items[${i}].sortOrder must be a non-negative integer.`,
        details: [
          {
            field: `items[${i}].sortOrder`,
            code: 'INVALID_SORT_ORDER',
            message: 'Must be integer >= 0',
          },
        ],
      });
    }

    // isPrimary
    if (typeof itemObj.isPrimary !== 'boolean') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items[${i}].isPrimary must be a boolean.`,
        details: [
          {
            field: `items[${i}].isPrimary`,
            code: 'INVALID_BOOLEAN',
            message: 'Must be boolean',
          },
        ],
      });
    }

    if (itemObj.isPrimary && !variantId) {
      primaryCount++;
    }

    items.push({
      assetId: itemObj.assetId,
      variantId,
      alt,
      sortOrder: sortOrderNum,
      isPrimary: itemObj.isPrimary,
    });
  }

  // Exactly one primary if photos exist (API Spec § 8.1 line 632)
  if (items.length > 0 && primaryCount !== 1) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Product media gallery must have exactly one primary image without variant binding (found ${primaryCount}).`,
      details: [
        {
          field: 'items',
          code: 'EXACTLY_ONE_PRIMARY_REQUIRED',
          message: 'Exactly 1 primary required',
        },
      ],
    });
  }

  return { items };
}

export function validateProductPublishInput(raw: unknown): ProductPublishInput {
  if (raw === undefined || raw === null || raw === '') {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Publish payload must be an object.',
      details: [
        { field: 'body', code: 'INVALID_OBJECT', message: 'Expected object' },
      ],
    });
  }
  const obj = raw as Record<string, unknown>;
  let reason: string | undefined;
  if ('reason' in obj && obj.reason !== undefined && obj.reason !== null) {
    if (typeof obj.reason !== 'string' || obj.reason.length > 500) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason must be a string up to 500 characters.',
        details: [
          { field: 'reason', code: 'INVALID_REASON', message: 'Max 500 chars' },
        ],
      });
    }
    reason = obj.reason.trim();
  }
  return { reason };
}

export function validateProductArchiveInput(raw: unknown): ProductArchiveInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Archive payload must be an object with a reason.',
      details: [
        { field: 'body', code: 'INVALID_OBJECT', message: 'Expected object' },
      ],
    });
  }
  const obj = raw as Record<string, unknown>;
  if (!obj.reason || typeof obj.reason !== 'string' || !obj.reason.trim()) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'reason is required for archiving a product.',
      details: [
        { field: 'reason', code: 'REQUIRED', message: 'Reason required' },
      ],
    });
  }
  const reason = obj.reason.trim();
  if (reason.length > 500) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'reason must not exceed 500 characters.',
      details: [
        { field: 'reason', code: 'LENGTH_EXCEEDED', message: 'Max 500 chars' },
      ],
    });
  }
  return { reason };
}
