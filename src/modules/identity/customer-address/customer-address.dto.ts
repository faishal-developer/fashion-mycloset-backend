import { DomainException } from '../../platform/errors/domain-exception.js';
import type { ErrorDetail } from '../../platform/filters/global-exception.filter.js';

export interface SavedAddressInput {
  label: string;
  recipientName: string;
  phone: string;
  countryCode: 'BD';
  district: string;
  area: string;
  addressLine: string;
  postalCode?: string | null;
  isDefault?: boolean;
}

export type SavedAddressPatchInput = Partial<SavedAddressInput>;

export interface SavedAddress {
  id: string;
  label: string;
  recipientName: string;
  phone: string;
  countryCode: string;
  district: string;
  area: string;
  addressLine: string;
  postalCode: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AddressQueryInput {
  cursor?: string;
  limit?: number;
}

const ALLOWED_ADDRESS_FIELDS = new Set([
  'label',
  'recipientName',
  'phone',
  'countryCode',
  'district',
  'area',
  'addressLine',
  'postalCode',
  'isDefault',
]);

const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Validates SavedAddressInput on creation (POST /api/v1/me/addresses).
 * Rejects unrecognized fields to prevent mass assignment.
 */
export function validateSavedAddressInput(raw: unknown): SavedAddressInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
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

  // Check for extraneous / forbidden fields
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ADDRESS_FIELDS.has(key)) {
      errors.push({
        field: key,
        code: 'FORBIDDEN_FIELD',
        message: `Field '${key}' is not allowed in address creation`,
      });
    }
  }

  // Required field checks
  if (
    typeof obj.label !== 'string' ||
    obj.label.trim().length === 0 ||
    obj.label.length > 50
  ) {
    errors.push({
      field: 'label',
      code: 'INVALID_LENGTH',
      message: 'Label is required and must be between 1 and 50 characters',
    });
  }

  if (
    typeof obj.recipientName !== 'string' ||
    obj.recipientName.trim().length === 0 ||
    obj.recipientName.length > 100
  ) {
    errors.push({
      field: 'recipientName',
      code: 'INVALID_LENGTH',
      message:
        'Recipient name is required and must be between 1 and 100 characters',
    });
  }

  if (
    typeof obj.phone !== 'string' ||
    !E164_PHONE_REGEX.test(obj.phone.trim())
  ) {
    errors.push({
      field: 'phone',
      code: 'INVALID_FORMAT',
      message: 'Phone must be a valid E.164 phone number',
    });
  }

  if (obj.countryCode !== 'BD') {
    errors.push({
      field: 'countryCode',
      code: 'INVALID_VALUE',
      message: 'Country code must strictly be "BD"',
    });
  }

  if (
    typeof obj.district !== 'string' ||
    obj.district.trim().length === 0 ||
    obj.district.length > 100
  ) {
    errors.push({
      field: 'district',
      code: 'INVALID_LENGTH',
      message: 'District is required and must be between 1 and 100 characters',
    });
  }

  if (
    typeof obj.area !== 'string' ||
    obj.area.trim().length === 0 ||
    obj.area.length > 150
  ) {
    errors.push({
      field: 'area',
      code: 'INVALID_LENGTH',
      message: 'Area is required and must be between 1 and 150 characters',
    });
  }

  if (
    typeof obj.addressLine !== 'string' ||
    obj.addressLine.trim().length < 5 ||
    obj.addressLine.length > 500
  ) {
    errors.push({
      field: 'addressLine',
      code: 'INVALID_LENGTH',
      message:
        'Address line is required and must be between 5 and 500 characters',
    });
  }

  if (obj.postalCode !== undefined && obj.postalCode !== null) {
    if (typeof obj.postalCode !== 'string' || obj.postalCode.length > 20) {
      errors.push({
        field: 'postalCode',
        code: 'INVALID_LENGTH',
        message: 'Postal code must be a string up to 20 characters',
      });
    }
  }

  if (obj.isDefault !== undefined && typeof obj.isDefault !== 'boolean') {
    errors.push({
      field: 'isDefault',
      code: 'INVALID_TYPE',
      message: 'isDefault must be a boolean',
    });
  }

  if (errors.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Address creation validation failed',
      details: errors,
    });
  }

  return {
    label: (obj.label as string).trim(),
    recipientName: (obj.recipientName as string).trim(),
    phone: (obj.phone as string).trim(),
    countryCode: 'BD',
    district: (obj.district as string).trim(),
    area: (obj.area as string).trim(),
    addressLine: (obj.addressLine as string).trim(),
    postalCode: obj.postalCode ? (obj.postalCode as string).trim() : null,
    isDefault: obj.isDefault === true,
  };
}

/**
 * Validates SavedAddressPatchInput (PATCH /api/v1/me/addresses/:addressId).
 */
export function validateSavedAddressPatchInput(
  raw: unknown,
): SavedAddressPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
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
  const keys = Object.keys(obj);

  if (keys.length === 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'At least one field must be provided to update',
      details: [
        {
          field: 'body',
          code: 'EMPTY_BODY',
          message: 'No fields provided for update',
        },
      ],
    });
  }

  const errors: ErrorDetail[] = [];

  for (const key of keys) {
    if (!ALLOWED_ADDRESS_FIELDS.has(key)) {
      errors.push({
        field: key,
        code: 'FORBIDDEN_FIELD',
        message: `Field '${key}' is not allowed in address update`,
      });
    }
  }

  const result: SavedAddressPatchInput = {};

  if (obj.label !== undefined) {
    if (
      typeof obj.label !== 'string' ||
      obj.label.trim().length === 0 ||
      obj.label.length > 50
    ) {
      errors.push({
        field: 'label',
        code: 'INVALID_LENGTH',
        message: 'Label must be between 1 and 50 characters',
      });
    } else {
      result.label = obj.label.trim();
    }
  }

  if (obj.recipientName !== undefined) {
    if (
      typeof obj.recipientName !== 'string' ||
      obj.recipientName.trim().length === 0 ||
      obj.recipientName.length > 100
    ) {
      errors.push({
        field: 'recipientName',
        code: 'INVALID_LENGTH',
        message: 'Recipient name must be between 1 and 100 characters',
      });
    } else {
      result.recipientName = obj.recipientName.trim();
    }
  }

  if (obj.phone !== undefined) {
    if (
      typeof obj.phone !== 'string' ||
      !E164_PHONE_REGEX.test(obj.phone.trim())
    ) {
      errors.push({
        field: 'phone',
        code: 'INVALID_FORMAT',
        message: 'Phone must be a valid E.164 phone number',
      });
    } else {
      result.phone = obj.phone.trim();
    }
  }

  if (obj.countryCode !== undefined) {
    if (obj.countryCode !== 'BD') {
      errors.push({
        field: 'countryCode',
        code: 'INVALID_VALUE',
        message: 'Country code must strictly be "BD"',
      });
    } else {
      result.countryCode = 'BD';
    }
  }

  if (obj.district !== undefined) {
    if (
      typeof obj.district !== 'string' ||
      obj.district.trim().length === 0 ||
      obj.district.length > 100
    ) {
      errors.push({
        field: 'district',
        code: 'INVALID_LENGTH',
        message: 'District must be between 1 and 100 characters',
      });
    } else {
      result.district = obj.district.trim();
    }
  }

  if (obj.area !== undefined) {
    if (
      typeof obj.area !== 'string' ||
      obj.area.trim().length === 0 ||
      obj.area.length > 150
    ) {
      errors.push({
        field: 'area',
        code: 'INVALID_LENGTH',
        message: 'Area must be between 1 and 150 characters',
      });
    } else {
      result.area = obj.area.trim();
    }
  }

  if (obj.addressLine !== undefined) {
    if (
      typeof obj.addressLine !== 'string' ||
      obj.addressLine.trim().length < 5 ||
      obj.addressLine.length > 500
    ) {
      errors.push({
        field: 'addressLine',
        code: 'INVALID_LENGTH',
        message: 'Address line must be between 5 and 500 characters',
      });
    } else {
      result.addressLine = obj.addressLine.trim();
    }
  }

  if (obj.postalCode !== undefined) {
    if (
      obj.postalCode !== null &&
      (typeof obj.postalCode !== 'string' || obj.postalCode.length > 20)
    ) {
      errors.push({
        field: 'postalCode',
        code: 'INVALID_LENGTH',
        message: 'Postal code must be a string up to 20 characters or null',
      });
    } else {
      result.postalCode = obj.postalCode ? obj.postalCode.trim() : null;
    }
  }

  if (obj.isDefault !== undefined) {
    if (typeof obj.isDefault !== 'boolean') {
      errors.push({
        field: 'isDefault',
        code: 'INVALID_TYPE',
        message: 'isDefault must be a boolean',
      });
    } else {
      result.isDefault = obj.isDefault;
    }
  }

  if (errors.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Address update validation failed',
      details: errors,
    });
  }

  return result;
}

/**
 * Validates query pagination parameters for address lists.
 */
export function validateAddressQueryInput(raw: unknown): AddressQueryInput {
  const query = (raw ?? {}) as Record<string, unknown>;
  const result: AddressQueryInput = {};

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
    if (!Number.isInteger(num) || num < 1 || num > 20) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Limit must be an integer between 1 and 20',
        details: [
          {
            field: 'limit',
            code: 'INVALID_RANGE',
            message: 'Limit must be 1..20',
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
