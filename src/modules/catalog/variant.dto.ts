import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  PRODUCT_CONSTANTS,
  SKU_REGEX,
  MONEY_REGEX,
} from './product.constants.js';

export const OPTION_CODE_REGEX = /^[a-z0-9_-]{1,40}$/;
export const MAX_OPTION_GROUPS = 10;
export const MAX_VALUES_PER_OPTION = 50;
export const MAX_WEIGHT_GRAMS = 100000;
export const MAX_LOW_STOCK_THRESHOLD = 10000;

export interface LocalizedLabelInput {
  en: string;
  bn?: string;
}

export interface OptionValueDefinitionInput {
  code: string;
  label: LocalizedLabelInput;
  sortOrder: number;
}

export interface OptionDefinitionInput {
  code: string;
  label: LocalizedLabelInput;
  sortOrder: number;
  values: OptionValueDefinitionInput[];
}

export interface ProductOptionsInput {
  options: OptionDefinitionInput[];
}

export interface VariantOptionValueInput {
  optionCode: string;
  valueCode: string;
}

export interface VariantInput {
  sku: string;
  priceMinor: string;
  compareAtMinor?: string | null;
  weightGrams?: number | null;
  lowStockThreshold?: number;
  optionValues?: VariantOptionValueInput[];
}

export interface VariantPatchInput {
  sku?: string;
  priceMinor?: string;
  compareAtMinor?: string | null;
  weightGrams?: number | null;
  lowStockThreshold?: number;
  status?: 'active' | 'archived';
  optionValues?: VariantOptionValueInput[];
}

export interface AdminOptionValue {
  id: string;
  code: string;
  label: Record<string, string>;
  sortOrder: number;
}

export interface AdminProductOption {
  id: string;
  code: string;
  label: Record<string, string>;
  sortOrder: number;
  values: AdminOptionValue[];
}

export interface AdminVariant {
  id: string;
  productId: string;
  sku: string;
  priceMinor: string;
  compareAtMinor: string | null;
  weightGrams: number | null;
  lowStockThreshold: number;
  status: 'active' | 'archived';
  optionSignature: string;
  optionValues: Array<{
    optionId: string;
    optionCode: string;
    valueId: string;
    valueCode: string;
    optionLabel: Record<string, string>;
    valueLabel: Record<string, string>;
  }>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

function validateLocalizedLabel(
  label: unknown,
  fieldPrefix: string,
): LocalizedLabelInput {
  if (!label || typeof label !== 'object' || Array.isArray(label)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `${fieldPrefix}.label must be an object with localized strings.`,
      details: [
        {
          field: `${fieldPrefix}.label`,
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const labelObj = label as Record<string, unknown>;
  const allowedLocales = new Set(['en', 'bn']);
  for (const k of Object.keys(labelObj)) {
    if (!allowedLocales.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown locale "${k}" in ${fieldPrefix}.label. Allowed: en, bn.`,
        details: [
          {
            field: `${fieldPrefix}.label.${k}`,
            code: 'UNKNOWN_LOCALE',
            message: 'Unknown locale',
          },
        ],
      });
    }
  }

  if (typeof labelObj.en !== 'string' || labelObj.en.trim() === '') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `${fieldPrefix}.label.en is required and must be a non-empty string.`,
      details: [
        {
          field: `${fieldPrefix}.label.en`,
          code: 'REQUIRED_FIELD',
          message: 'Launch locale required',
        },
      ],
    });
  }

  if (labelObj.en.trim().length > 120) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `${fieldPrefix}.label.en exceeds 120 characters limit.`,
      details: [
        {
          field: `${fieldPrefix}.label.en`,
          code: 'MAX_LENGTH_EXCEEDED',
          message: 'Exceeds 120 chars',
        },
      ],
    });
  }

  let bn: string | undefined;
  if (labelObj.bn !== undefined && labelObj.bn !== null) {
    if (typeof labelObj.bn !== 'string' || labelObj.bn.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldPrefix}.label.bn must be a non-empty string when provided.`,
        details: [
          {
            field: `${fieldPrefix}.label.bn`,
            code: 'INVALID_TYPE',
            message: 'Must be a non-empty string',
          },
        ],
      });
    }
    if (labelObj.bn.trim().length > 120) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldPrefix}.label.bn exceeds 120 characters limit.`,
        details: [
          {
            field: `${fieldPrefix}.label.bn`,
            code: 'MAX_LENGTH_EXCEEDED',
            message: 'Exceeds 120 chars',
          },
        ],
      });
    }
    bn = labelObj.bn.trim();
  }

  return {
    en: labelObj.en.trim(),
    bn,
  };
}

export function validateProductOptionsInput(raw: unknown): ProductOptionsInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Product options payload must be an object with an "options" array.',
      details: [
        {
          field: 'options',
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const payload = raw as Record<string, unknown>;
  const allowedKeys = new Set(['options']);
  for (const k of Object.keys(payload)) {
    if (!allowedKeys.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property "${k}" in options payload.`,
        details: [
          { field: k, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
        ],
      });
    }
  }

  if (!Array.isArray(payload.options)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"options" must be an array of option definitions.',
      details: [
        {
          field: 'options',
          code: 'INVALID_ARRAY',
          message: 'Must be an array',
        },
      ],
    });
  }

  if (payload.options.length > MAX_OPTION_GROUPS) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `A product cannot have more than ${MAX_OPTION_GROUPS} option dimensions.`,
      details: [
        {
          field: 'options',
          code: 'MAX_ITEMS_EXCEEDED',
          message: `Max ${MAX_OPTION_GROUPS} option groups`,
        },
      ],
    });
  }

  const seenOptionCodes = new Set<string>();
  const validatedOptions: OptionDefinitionInput[] = [];

  for (let i = 0; i < payload.options.length; i++) {
    const rawOpt = payload.options[i];
    const prefix = `options[${i}]`;

    if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix} must be an object.`,
        details: [
          {
            field: prefix,
            code: 'INVALID_OBJECT',
            message: 'Must be an object',
          },
        ],
      });
    }

    const optObj = rawOpt as Record<string, unknown>;
    const allowedOptKeys = new Set(['code', 'label', 'sortOrder', 'values']);
    for (const k of Object.keys(optObj)) {
      if (!allowedOptKeys.has(k)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property "${k}" in ${prefix}.`,
          details: [
            {
              field: `${prefix}.${k}`,
              code: 'UNKNOWN_FIELD',
              message: 'Unknown property',
            },
          ],
        });
      }
    }

    if (
      typeof optObj.code !== 'string' ||
      !OPTION_CODE_REGEX.test(optObj.code.trim().toLowerCase())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix}.code must be 1..40 lowercase alphanumeric chars with hyphens/underscores.`,
        details: [
          {
            field: `${prefix}.code`,
            code: 'INVALID_FORMAT',
            message: 'Invalid option code format',
          },
        ],
      });
    }

    const code = optObj.code.trim().toLowerCase();
    if (seenOptionCodes.has(code)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Duplicate option code "${code}" at ${prefix}.`,
        details: [
          {
            field: `${prefix}.code`,
            code: 'DUPLICATE_OPTION_CODE',
            message: 'Duplicate option code',
          },
        ],
      });
    }
    seenOptionCodes.add(code);

    const label = validateLocalizedLabel(optObj.label, prefix);

    if (
      typeof optObj.sortOrder !== 'number' ||
      !Number.isInteger(optObj.sortOrder) ||
      optObj.sortOrder < 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix}.sortOrder must be a non-negative integer.`,
        details: [
          {
            field: `${prefix}.sortOrder`,
            code: 'INVALID_INTEGER',
            message: 'Must be non-negative integer',
          },
        ],
      });
    }

    if (!Array.isArray(optObj.values) || optObj.values.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix}.values must be a non-empty array of option values.`,
        details: [
          {
            field: `${prefix}.values`,
            code: 'MIN_ITEMS_NOT_MET',
            message: 'Option must have at least one value',
          },
        ],
      });
    }

    if (optObj.values.length > MAX_VALUES_PER_OPTION) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix}.values exceeds the limit of ${MAX_VALUES_PER_OPTION} values per option group.`,
        details: [
          {
            field: `${prefix}.values`,
            code: 'MAX_ITEMS_EXCEEDED',
            message: `Max ${MAX_VALUES_PER_OPTION} values`,
          },
        ],
      });
    }

    const seenValueCodes = new Set<string>();
    const validatedValues: OptionValueDefinitionInput[] = [];

    for (let j = 0; j < optObj.values.length; j++) {
      const rawVal = optObj.values[j];
      const valPrefix = `${prefix}.values[${j}]`;

      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${valPrefix} must be an object.`,
          details: [
            {
              field: valPrefix,
              code: 'INVALID_OBJECT',
              message: 'Must be an object',
            },
          ],
        });
      }

      const valObj = rawVal as Record<string, unknown>;
      const allowedValKeys = new Set(['code', 'label', 'sortOrder']);
      for (const k of Object.keys(valObj)) {
        if (!allowedValKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown property "${k}" in ${valPrefix}.`,
            details: [
              {
                field: `${valPrefix}.${k}`,
                code: 'UNKNOWN_FIELD',
                message: 'Unknown property',
              },
            ],
          });
        }
      }

      if (
        typeof valObj.code !== 'string' ||
        !OPTION_CODE_REGEX.test(valObj.code.trim().toLowerCase())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${valPrefix}.code must be 1..40 lowercase alphanumeric chars with hyphens/underscores.`,
          details: [
            {
              field: `${valPrefix}.code`,
              code: 'INVALID_FORMAT',
              message: 'Invalid value code format',
            },
          ],
        });
      }

      const valCode = valObj.code.trim().toLowerCase();
      if (seenValueCodes.has(valCode)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate value code "${valCode}" in option "${code}".`,
          details: [
            {
              field: `${valPrefix}.code`,
              code: 'DUPLICATE_VALUE_CODE',
              message: 'Duplicate value code',
            },
          ],
        });
      }
      seenValueCodes.add(valCode);

      const valLabel = validateLocalizedLabel(valObj.label, valPrefix);

      if (
        typeof valObj.sortOrder !== 'number' ||
        !Number.isInteger(valObj.sortOrder) ||
        valObj.sortOrder < 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${valPrefix}.sortOrder must be a non-negative integer.`,
          details: [
            {
              field: `${valPrefix}.sortOrder`,
              code: 'INVALID_INTEGER',
              message: 'Must be non-negative integer',
            },
          ],
        });
      }

      validatedValues.push({
        code: valCode,
        label: valLabel,
        sortOrder: valObj.sortOrder,
      });
    }

    validatedOptions.push({
      code,
      label,
      sortOrder: optObj.sortOrder,
      values: validatedValues,
    });
  }

  return { options: validatedOptions };
}

export function validateVariantOptionValues(
  rawValues: unknown,
  fieldPrefix: string = 'optionValues',
): VariantOptionValueInput[] {
  if (rawValues === undefined || rawValues === null) {
    return [];
  }

  if (!Array.isArray(rawValues)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `${fieldPrefix} must be an array of option-value pairs.`,
      details: [
        {
          field: fieldPrefix,
          code: 'INVALID_ARRAY',
          message: 'Must be an array',
        },
      ],
    });
  }

  const seenOptionCodes = new Set<string>();
  const validated: VariantOptionValueInput[] = [];

  for (let i = 0; i < rawValues.length; i++) {
    const rawPair = rawValues[i];
    const prefix = `${fieldPrefix}[${i}]`;

    if (!rawPair || typeof rawPair !== 'object' || Array.isArray(rawPair)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix} must be an object.`,
        details: [
          {
            field: prefix,
            code: 'INVALID_OBJECT',
            message: 'Must be an object',
          },
        ],
      });
    }

    const pairObj = rawPair as Record<string, unknown>;
    const allowedKeys = new Set(['optionCode', 'valueCode']);
    for (const k of Object.keys(pairObj)) {
      if (!allowedKeys.has(k)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property "${k}" in ${prefix}.`,
          details: [
            {
              field: `${prefix}.${k}`,
              code: 'UNKNOWN_FIELD',
              message: 'Unknown property',
            },
          ],
        });
      }
    }

    if (
      typeof pairObj.optionCode !== 'string' ||
      !OPTION_CODE_REGEX.test(pairObj.optionCode.trim().toLowerCase())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix}.optionCode must be 1..40 lowercase alphanumeric chars with hyphens/underscores.`,
        details: [
          {
            field: `${prefix}.optionCode`,
            code: 'INVALID_FORMAT',
            message: 'Invalid option code',
          },
        ],
      });
    }

    if (
      typeof pairObj.valueCode !== 'string' ||
      !OPTION_CODE_REGEX.test(pairObj.valueCode.trim().toLowerCase())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${prefix}.valueCode must be 1..40 lowercase alphanumeric chars with hyphens/underscores.`,
        details: [
          {
            field: `${prefix}.valueCode`,
            code: 'INVALID_FORMAT',
            message: 'Invalid value code',
          },
        ],
      });
    }

    const optionCode = pairObj.optionCode.trim().toLowerCase();
    const valueCode = pairObj.valueCode.trim().toLowerCase();

    if (seenOptionCodes.has(optionCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Duplicate option axis "${optionCode}" in ${fieldPrefix}. Exactly one value allowed per option dimension.`,
        details: [
          {
            field: `${prefix}.optionCode`,
            code: 'DUPLICATE_OPTION_AXIS',
            message: 'Duplicate axis',
          },
        ],
      });
    }
    seenOptionCodes.add(optionCode);

    validated.push({ optionCode, valueCode });
  }

  return validated;
}

export function validateVariantInput(raw: unknown): VariantInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Variant payload must be an object.',
      details: [
        {
          field: 'variant',
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const payload = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'sku',
    'priceMinor',
    'compareAtMinor',
    'weightGrams',
    'lowStockThreshold',
    'optionValues',
  ]);

  for (const k of Object.keys(payload)) {
    if (!allowedKeys.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property "${k}" in variant payload.`,
        details: [
          { field: k, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
        ],
      });
    }
  }

  // SKU validation
  if (typeof payload.sku !== 'string' || !SKU_REGEX.test(payload.sku.trim())) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Variant sku is required and must be 1..80 alphanumeric characters with hyphens/underscores.',
      details: [
        { field: 'sku', code: 'INVALID_SKU', message: 'Invalid SKU format' },
      ],
    });
  }
  const sku = payload.sku.trim();

  // Price validation
  if (
    typeof payload.priceMinor !== 'string' ||
    !MONEY_REGEX.test(payload.priceMinor.trim())
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Variant priceMinor is required and must be a non-negative integer string in minor units.',
      details: [
        {
          field: 'priceMinor',
          code: 'INVALID_PRICE',
          message: 'Must be a non-negative integer string',
        },
      ],
    });
  }
  const priceMinor = payload.priceMinor.trim();

  // CompareAt validation
  let compareAtMinor: string | null = null;
  if (payload.compareAtMinor !== undefined && payload.compareAtMinor !== null) {
    if (
      typeof payload.compareAtMinor !== 'string' ||
      !MONEY_REGEX.test(payload.compareAtMinor.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Variant compareAtMinor must be a non-negative integer string in minor units.',
        details: [
          {
            field: 'compareAtMinor',
            code: 'INVALID_PRICE',
            message: 'Must be a non-negative integer string',
          },
        ],
      });
    }
    compareAtMinor = payload.compareAtMinor.trim();
    if (BigInt(compareAtMinor) < BigInt(priceMinor)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Variant compareAtMinor cannot be less than priceMinor.',
        details: [
          {
            field: 'compareAtMinor',
            code: 'COMPARE_AT_LESS_THAN_PRICE',
            message: 'Cannot be less than price',
          },
        ],
      });
    }
  }

  // Weight validation
  let weightGrams: number | null = null;
  if (payload.weightGrams !== undefined && payload.weightGrams !== null) {
    if (
      typeof payload.weightGrams !== 'number' ||
      !Number.isInteger(payload.weightGrams) ||
      payload.weightGrams < 0 ||
      payload.weightGrams > MAX_WEIGHT_GRAMS
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Variant weightGrams must be an integer between 0 and ${MAX_WEIGHT_GRAMS}.`,
        details: [
          {
            field: 'weightGrams',
            code: 'INVALID_WEIGHT',
            message: `Must be 0..${MAX_WEIGHT_GRAMS}`,
          },
        ],
      });
    }
    weightGrams = payload.weightGrams;
  }

  // Low stock threshold
  let lowStockThreshold = 0;
  if (
    payload.lowStockThreshold !== undefined &&
    payload.lowStockThreshold !== null
  ) {
    if (
      typeof payload.lowStockThreshold !== 'number' ||
      !Number.isInteger(payload.lowStockThreshold) ||
      payload.lowStockThreshold < 0 ||
      payload.lowStockThreshold > MAX_LOW_STOCK_THRESHOLD
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Variant lowStockThreshold must be an integer between 0 and ${MAX_LOW_STOCK_THRESHOLD}.`,
        details: [
          {
            field: 'lowStockThreshold',
            code: 'INVALID_THRESHOLD',
            message: `Must be 0..${MAX_LOW_STOCK_THRESHOLD}`,
          },
        ],
      });
    }
    lowStockThreshold = payload.lowStockThreshold;
  }

  // Option values
  const optionValues = validateVariantOptionValues(
    payload.optionValues,
    'optionValues',
  );

  return {
    sku,
    priceMinor,
    compareAtMinor,
    weightGrams,
    lowStockThreshold,
    optionValues,
  };
}

export function validateVariantPatchInput(raw: unknown): VariantPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Variant patch payload must be an object.',
      details: [
        {
          field: 'variant',
          code: 'INVALID_OBJECT',
          message: 'Must be an object',
        },
      ],
    });
  }

  const payload = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'sku',
    'priceMinor',
    'compareAtMinor',
    'weightGrams',
    'lowStockThreshold',
    'status',
    'optionValues',
  ]);

  for (const k of Object.keys(payload)) {
    if (!allowedKeys.has(k)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property "${k}" in variant patch payload.`,
        details: [
          { field: k, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
        ],
      });
    }
  }

  const result: VariantPatchInput = {};

  if (payload.sku !== undefined) {
    if (
      typeof payload.sku !== 'string' ||
      !SKU_REGEX.test(payload.sku.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Variant sku must be 1..80 alphanumeric characters with hyphens/underscores.',
        details: [
          { field: 'sku', code: 'INVALID_SKU', message: 'Invalid SKU format' },
        ],
      });
    }
    result.sku = payload.sku.trim();
  }

  if (payload.priceMinor !== undefined) {
    if (
      typeof payload.priceMinor !== 'string' ||
      !MONEY_REGEX.test(payload.priceMinor.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Variant priceMinor must be a non-negative integer string in minor units.',
        details: [
          {
            field: 'priceMinor',
            code: 'INVALID_PRICE',
            message: 'Must be a non-negative integer string',
          },
        ],
      });
    }
    result.priceMinor = payload.priceMinor.trim();
  }

  if (payload.compareAtMinor !== undefined) {
    if (payload.compareAtMinor === null) {
      result.compareAtMinor = null;
    } else {
      if (
        typeof payload.compareAtMinor !== 'string' ||
        !MONEY_REGEX.test(payload.compareAtMinor.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Variant compareAtMinor must be a non-negative integer string or null.',
          details: [
            {
              field: 'compareAtMinor',
              code: 'INVALID_PRICE',
              message: 'Must be non-negative integer string or null',
            },
          ],
        });
      }
      result.compareAtMinor = payload.compareAtMinor.trim();
    }
  }

  if (payload.weightGrams !== undefined) {
    if (payload.weightGrams === null) {
      result.weightGrams = null;
    } else {
      if (
        typeof payload.weightGrams !== 'number' ||
        !Number.isInteger(payload.weightGrams) ||
        payload.weightGrams < 0 ||
        payload.weightGrams > MAX_WEIGHT_GRAMS
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Variant weightGrams must be an integer between 0 and ${MAX_WEIGHT_GRAMS} or null.`,
          details: [
            {
              field: 'weightGrams',
              code: 'INVALID_WEIGHT',
              message: `Must be 0..${MAX_WEIGHT_GRAMS} or null`,
            },
          ],
        });
      }
      result.weightGrams = payload.weightGrams;
    }
  }

  if (payload.lowStockThreshold !== undefined) {
    if (
      typeof payload.lowStockThreshold !== 'number' ||
      !Number.isInteger(payload.lowStockThreshold) ||
      payload.lowStockThreshold < 0 ||
      payload.lowStockThreshold > MAX_LOW_STOCK_THRESHOLD
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Variant lowStockThreshold must be an integer between 0 and ${MAX_LOW_STOCK_THRESHOLD}.`,
        details: [
          {
            field: 'lowStockThreshold',
            code: 'INVALID_THRESHOLD',
            message: `Must be 0..${MAX_LOW_STOCK_THRESHOLD}`,
          },
        ],
      });
    }
    result.lowStockThreshold = payload.lowStockThreshold;
  }

  if (payload.status !== undefined) {
    if (payload.status !== 'active' && payload.status !== 'archived') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Variant status must be either "active" or "archived".',
        details: [
          {
            field: 'status',
            code: 'INVALID_STATUS',
            message: 'Must be active or archived',
          },
        ],
      });
    }
    result.status = payload.status;
  }

  if (payload.optionValues !== undefined) {
    result.optionValues = validateVariantOptionValues(
      payload.optionValues,
      'optionValues',
    );
  }

  return result;
}
