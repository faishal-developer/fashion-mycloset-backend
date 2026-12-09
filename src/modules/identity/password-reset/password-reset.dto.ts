import { DomainException } from '../../platform/errors/domain-exception.js';
import type { ErrorDetail } from '../../platform/filters/global-exception.filter.js';

export interface ValidationErrorDetail extends ErrorDetail {
  field: string;
  code: string;
  message: string;
}

export interface PasswordResetRequestInput {
  identifier: string;
}

export interface ResetPasswordInput {
  challengeId: string;
  code: string;
  newPassword: string;
}

export interface PasswordResetChallengeResponse {
  challengeId: string;
  expiresAt: string;
  resendAfterSeconds: number;
  deliveryState: 'accepted';
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SIX_DIGIT_REGEX = /^\d{6}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_SIMPLE_REGEX = /^(?:\+?8801|01)\d{9}$/;

const ALLOWED_RESET_REQUEST_FIELDS = new Set(['identifier']);
const ALLOWED_RESET_PASSWORD_FIELDS = new Set([
  'challengeId',
  'code',
  'newPassword',
]);

/**
 * Validates request payload for POST /auth/password-reset-requests
 * Conforms to API SPECIFICATION.md § 3.3
 */
export function validatePasswordResetRequestInput(
  raw: unknown,
): PasswordResetRequestInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_TYPE',
          message: 'Expected JSON object.',
        },
      ],
    });
  }

  const record = raw as Record<string, unknown>;
  const details: ValidationErrorDetail[] = [];

  for (const key of Object.keys(record)) {
    if (!ALLOWED_RESET_REQUEST_FIELDS.has(key)) {
      details.push({
        field: key,
        code: 'DISALLOWED_FIELD',
        message: `Unexpected property "${key}" is not permitted.`,
      });
    }
  }

  const rawIdentifier = record.identifier;
  let identifier = '';

  if (typeof rawIdentifier !== 'string' || rawIdentifier.trim() === '') {
    details.push({
      field: 'identifier',
      code: 'REQUIRED',
      message: 'Identifier is required.',
    });
  } else {
    identifier = rawIdentifier.trim();
    if (identifier.length > 255) {
      details.push({
        field: 'identifier',
        code: 'MAX_LENGTH_EXCEEDED',
        message: 'Identifier must not exceed 255 characters.',
      });
    } else if (
      !EMAIL_REGEX.test(identifier) &&
      !PHONE_SIMPLE_REGEX.test(identifier.replace(/[\s-]/g, ''))
    ) {
      details.push({
        field: 'identifier',
        code: 'INVALID_FORMAT',
        message: 'Identifier must be a valid email or phone number.',
      });
    }
  }

  if (details.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Password reset request validation failed.',
      details,
    });
  }

  return { identifier };
}

/**
 * Validates request payload for POST /auth/password-resets
 * Conforms to API SPECIFICATION.md § 3.3
 */
export function validateResetPasswordInput(raw: unknown): ResetPasswordInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_TYPE',
          message: 'Expected JSON object.',
        },
      ],
    });
  }

  const record = raw as Record<string, unknown>;
  const details: ValidationErrorDetail[] = [];

  for (const key of Object.keys(record)) {
    if (!ALLOWED_RESET_PASSWORD_FIELDS.has(key)) {
      details.push({
        field: key,
        code: 'DISALLOWED_FIELD',
        message: `Unexpected property "${key}" is not permitted.`,
      });
    }
  }

  const rawChallengeId = record.challengeId;
  let challengeId = '';
  if (typeof rawChallengeId !== 'string' || !UUID_REGEX.test(rawChallengeId)) {
    details.push({
      field: 'challengeId',
      code: 'INVALID_UUID',
      message: 'challengeId must be a valid UUID.',
    });
  } else {
    challengeId = rawChallengeId;
  }

  const rawCode = record.code;
  let code = '';
  if (typeof rawCode !== 'string' || !SIX_DIGIT_REGEX.test(rawCode.trim())) {
    details.push({
      field: 'code',
      code: 'INVALID_FORMAT',
      message: 'Verification code must be exactly 6 digits.',
    });
  } else {
    code = rawCode.trim();
  }

  const rawPassword = record.newPassword;
  let newPassword = '';
  if (
    typeof rawPassword !== 'string' ||
    rawPassword.length < 12 ||
    rawPassword.length > 128
  ) {
    details.push({
      field: 'newPassword',
      code: 'INVALID_LENGTH',
      message: 'newPassword must be between 12 and 128 characters.',
    });
  } else {
    newPassword = rawPassword;
  }

  if (details.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Password reset validation failed.',
      details,
    });
  }

  return {
    challengeId,
    code,
    newPassword,
  };
}
