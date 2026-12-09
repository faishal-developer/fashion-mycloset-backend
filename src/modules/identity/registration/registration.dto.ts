import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  CURRENT_TERMS_VERSION,
  type RegistrationInput,
  type RegistrationVerifyInput,
} from './registration.types.js';

const ALLOWED_REGISTRATION_FIELDS = new Set([
  'displayName',
  'password',
  'contact',
  'locale',
]);

const ALLOWED_CONTACT_FIELDS = new Set(['channel', 'value']);

const ALLOWED_VERIFY_FIELDS = new Set(['code', 'acceptedTermsVersion']);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SIX_DIGIT_OTP_REGEX = /^\d{6}$/;

/**
 * Validates RegistrationInput conforming strictly to API SPECIFICATION.md § 3.3:
 * - displayName: 1..100
 * - password: 12..128
 * - contact: { channel: 'email' | 'sms', value: string }
 * - locale?: string
 * - No role, audience, status, or verification flags allowed in body.
 */
export function validateRegistrationInput(body: unknown): RegistrationInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a JSON object',
      details: [
        {
          field: 'body',
          code: 'INVALID_TYPE',
          message: 'Expected JSON object',
        },
      ],
    });
  }

  const record = body as Record<string, unknown>;

  // Reject unexpected or injected fields
  for (const key of Object.keys(record)) {
    if (!ALLOWED_REGISTRATION_FIELDS.has(key)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Disallowed field in registration input: ${key}`,
        details: [
          {
            field: key,
            code: 'DISALLOWED_FIELD',
            message:
              'Injected roles, privileges or status flags are not permitted',
          },
        ],
      });
    }
  }

  // 1. displayName validation (1..100)
  const displayName = record.displayName;
  if (typeof displayName !== 'string' || !displayName.trim()) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Display name is required',
      details: [
        {
          field: 'displayName',
          code: 'REQUIRED',
          message: 'Display name must be a non-empty string',
        },
      ],
    });
  }

  const trimmedDisplayName = displayName.trim();
  if (trimmedDisplayName.length < 1 || trimmedDisplayName.length > 100) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Display name must be between 1 and 100 characters',
      details: [
        {
          field: 'displayName',
          code: 'INVALID_LENGTH',
          message: 'Display name must be between 1 and 100 characters',
        },
      ],
    });
  }

  // 2. password validation (12..128)
  const password = record.password;
  if (typeof password !== 'string') {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Password is required',
      details: [
        {
          field: 'password',
          code: 'REQUIRED',
          message: 'Password must be provided',
        },
      ],
    });
  }

  if (password.length < 12 || password.length > 128) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Password must be between 12 and 128 characters',
      details: [
        {
          field: 'password',
          code: 'INVALID_LENGTH',
          message: 'Password must be between 12 and 128 characters',
        },
      ],
    });
  }

  // 3. contact validation
  const contact = record.contact;
  if (!contact || typeof contact !== 'object' || Array.isArray(contact)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Contact object is required',
      details: [
        {
          field: 'contact',
          code: 'REQUIRED',
          message: 'Contact must be an object with channel and value',
        },
      ],
    });
  }

  const contactRecord = contact as Record<string, unknown>;
  for (const cKey of Object.keys(contactRecord)) {
    if (!ALLOWED_CONTACT_FIELDS.has(cKey)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Disallowed field in contact: ${cKey}`,
        details: [
          {
            field: `contact.${cKey}`,
            code: 'DISALLOWED_FIELD',
            message: 'Extra fields in contact object are not permitted',
          },
        ],
      });
    }
  }

  const channel = contactRecord.channel;
  if (channel !== 'email' && channel !== 'sms') {
    throw new DomainException('VALIDATION_FAILED', {
      message: "Contact channel must be either 'email' or 'sms'",
      details: [
        {
          field: 'contact.channel',
          code: 'INVALID_VALUE',
          message: "Channel must be 'email' or 'sms'",
        },
      ],
    });
  }

  const value = contactRecord.value;
  if (typeof value !== 'string' || !value.trim()) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Contact value is required',
      details: [
        {
          field: 'contact.value',
          code: 'REQUIRED',
          message: 'Contact value must be a non-empty string',
        },
      ],
    });
  }

  const trimmedValue = value.trim();
  if (channel === 'email') {
    if (!EMAIL_REGEX.test(trimmedValue)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid email address format',
        details: [
          {
            field: 'contact.value',
            code: 'INVALID_EMAIL',
            message: 'Must be a valid email address',
          },
        ],
      });
    }
  } else {
    // Basic phone characters check (digits, plus, dashes, spaces)
    const cleanDigits = trimmedValue.replace(/[\s\-()]/g, '');
    if (cleanDigits.length < 8 || cleanDigits.length > 16) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid phone number format',
        details: [
          {
            field: 'contact.value',
            code: 'INVALID_PHONE',
            message: 'Phone number must be between 8 and 16 digits',
          },
        ],
      });
    }
  }

  // 4. locale validation (optional)
  let locale: string | undefined;
  if (record.locale !== undefined) {
    if (typeof record.locale !== 'string' || !record.locale.trim()) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Locale must be a string',
        details: [
          {
            field: 'locale',
            code: 'INVALID_TYPE',
            message: 'Locale must be a string',
          },
        ],
      });
    }
    locale = record.locale.trim().slice(0, 10);
  }

  return {
    displayName: trimmedDisplayName,
    password,
    contact: {
      channel,
      value: trimmedValue,
    },
    locale: locale || 'en',
  };
}

/**
 * Validates RegistrationVerifyInput conforming strictly to API SPECIFICATION.md § 3.3:
 * - code: exactly 6 numeric digits
 * - acceptedTermsVersion: 1..64 chars matching current terms
 */
export function validateRegistrationVerifyInput(
  body: unknown,
): RegistrationVerifyInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a JSON object',
      details: [
        {
          field: 'body',
          code: 'INVALID_TYPE',
          message: 'Expected JSON object',
        },
      ],
    });
  }

  const record = body as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!ALLOWED_VERIFY_FIELDS.has(key)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Disallowed field in verification input: ${key}`,
        details: [
          {
            field: key,
            code: 'DISALLOWED_FIELD',
            message: 'Extra fields in verification body are not permitted',
          },
        ],
      });
    }
  }

  // 1. code validation (6 digits)
  const code = record.code;
  if (typeof code !== 'string' || !code.trim()) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Verification code is required',
      details: [
        {
          field: 'code',
          code: 'REQUIRED',
          message: 'Verification code must be provided',
        },
      ],
    });
  }

  const trimmedCode = code.trim();
  if (!SIX_DIGIT_OTP_REGEX.test(trimmedCode)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Verification code must be exactly 6 numeric digits',
      details: [
        {
          field: 'code',
          code: 'INVALID_CODE',
          message: 'Verification code must consist of exactly 6 digits',
        },
      ],
    });
  }

  // 2. acceptedTermsVersion validation
  const acceptedTermsVersion = record.acceptedTermsVersion;
  if (
    typeof acceptedTermsVersion !== 'string' ||
    !acceptedTermsVersion.trim()
  ) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Accepted terms version is required',
      details: [
        {
          field: 'acceptedTermsVersion',
          code: 'REQUIRED',
          message: 'Terms version acceptance must be provided',
        },
      ],
    });
  }

  const trimmedTerms = acceptedTermsVersion.trim();
  if (trimmedTerms.length < 1 || trimmedTerms.length > 64) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Accepted terms version must be between 1 and 64 characters',
      details: [
        {
          field: 'acceptedTermsVersion',
          code: 'INVALID_LENGTH',
          message: 'Terms version string must be between 1 and 64 characters',
        },
      ],
    });
  }

  if (trimmedTerms !== CURRENT_TERMS_VERSION) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Accepted terms version does not match current active policy',
      details: [
        {
          field: 'acceptedTermsVersion',
          code: 'TERMS_VERSION_MISMATCH',
          message: `Expected current terms version '${CURRENT_TERMS_VERSION}'`,
        },
      ],
    });
  }

  return {
    code: trimmedCode,
    acceptedTermsVersion: trimmedTerms,
  };
}
