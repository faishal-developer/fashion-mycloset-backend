import {
  isCanonicalUuid,
  isMoney,
  isSignedMoney,
  isUnitCost,
  isCurrency,
  isDhakaDate,
} from './primitives.js';
import type { ValidatorFn } from './validation.pipe.js';

export function validateMoney(): ValidatorFn {
  return (value: unknown) => {
    if (!isMoney(value)) {
      return {
        valid: false,
        code: 'INVALID_MONEY',
        message:
          'Value must be a non-negative integer string in minor units (e.g. "150000").',
      };
    }
    return { valid: true };
  };
}

export function validateSignedMoney(): ValidatorFn {
  return (value: unknown) => {
    if (!isSignedMoney(value)) {
      return {
        valid: false,
        code: 'INVALID_SIGNED_MONEY',
        message:
          'Value must be a valid signed integer string fitting 64-bit integer.',
      };
    }
    return { valid: true };
  };
}

export function validateUnitCost(): ValidatorFn {
  return (value: unknown) => {
    if (!isUnitCost(value)) {
      return {
        valid: false,
        code: 'INVALID_UNIT_COST',
        message:
          'Value must be a decimal string in minor units with at most 6 decimal places (0..99999999999999.999999).',
      };
    }
    return { valid: true };
  };
}

export function validateCanonicalUuid(): ValidatorFn {
  return (value: unknown) => {
    if (!isCanonicalUuid(value)) {
      return {
        valid: false,
        code: 'INVALID_UUID',
        message: 'Value must be a canonical lowercase UUID string.',
      };
    }
    return { valid: true };
  };
}

export function validateCurrency(): ValidatorFn {
  return (value: unknown) => {
    if (!isCurrency(value)) {
      return {
        valid: false,
        code: 'UNSUPPORTED_CURRENCY',
        message: 'Currency must be "BDT" at launch.',
      };
    }
    return { valid: true };
  };
}

export function validateDhakaDate(): ValidatorFn {
  return (value: unknown) => {
    if (!isDhakaDate(value)) {
      return {
        valid: false,
        code: 'INVALID_DATE',
        message: 'Date must be formatted as YYYY-MM-DD.',
      };
    }
    return { valid: true };
  };
}

export function validateQuantity(min = 1, max = 100): ValidatorFn {
  return (value: unknown) => {
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    ) {
      return {
        valid: false,
        code: 'INVALID_QUANTITY',
        message: `Quantity must be an integer between ${min} and ${max}.`,
      };
    }
    return { valid: true };
  };
}
