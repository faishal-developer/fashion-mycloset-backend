import { DomainException } from '../../platform/errors/domain-exception.js';
import type { ErrorDetail } from '../../platform/filters/global-exception.filter.js';

export interface CustomerPreferences {
  preferredLocale?: string;
  marketingEmail?: boolean;
  marketingSms?: boolean;
}

export interface CustomerVerifiedContacts {
  email?: string;
  phone?: string;
}

export interface CustomerProfileResponse {
  id: string;
  displayName: string;
  locale: string;
  preferences: CustomerPreferences;
  verifiedContacts: CustomerVerifiedContacts;
  createdAt: string;
  updatedAt: string;
}

export interface ProfilePatchInput {
  displayName?: string;
  locale?: string;
  preferences?: CustomerPreferences;
}

const ALLOWED_LOCALES = new Set(['en', 'bn']);
const ALLOWED_PREFERENCE_KEYS = new Set([
  'preferredLocale',
  'marketingEmail',
  'marketingSms',
]);

const FORBIDDEN_PATCH_FIELDS = new Set([
  'id',
  'userId',
  'user_id',
  'email',
  'phone',
  'password',
  'passwordHash',
  'password_hash',
  'verifiedContacts',
  'verified_contacts',
  'emailVerifiedAt',
  'email_verified_at',
  'phoneVerifiedAt',
  'phone_verified_at',
  'status',
  'role',
  'roles',
  'permission',
  'permissions',
  'authRevision',
  'auth_revision',
  'createdAt',
  'created_at',
  'updatedAt',
  'updated_at',
]);

/**
 * Validates and normalizes customer profile patch payload conforming to
 * API SPECIFICATION.md § 5 (ProfilePatch):
 * - Optional displayName 1..100
 * - Optional locale (en | bn)
 * - Optional preferences <= 2 KiB with keys preferredLocale, marketingEmail, marketingSms
 * - Strictly rejects forbidden/protected properties and mass assignment attempts.
 */
export function validateProfilePatchInput(data: unknown): ProfilePatchInput {
  const details: ErrorDetail[] = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a valid JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'Expected a non-array JSON object',
        },
      ],
    });
  }

  const raw = data as Record<string, unknown>;
  const keys = Object.keys(raw);

  if (keys.length === 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Profile patch body cannot be empty.',
      details: [
        {
          field: 'body',
          code: 'EMPTY_PATCH',
          message: 'At least one permitted field must be provided for update',
        },
      ],
    });
  }

  // Check for forbidden or unknown properties
  for (const key of keys) {
    if (FORBIDDEN_PATCH_FIELDS.has(key)) {
      details.push({
        field: key,
        code: 'PROTECTED_FIELD',
        message: `Field '${key}' is protected and cannot be modified via profile patch`,
      });
    } else if (
      key !== 'displayName' &&
      key !== 'locale' &&
      key !== 'preferences'
    ) {
      details.push({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Unknown field '${key}' is not permitted in profile patch`,
      });
    }
  }

  const result: ProfilePatchInput = {};

  // Validate displayName
  if ('displayName' in raw) {
    if (typeof raw.displayName !== 'string') {
      details.push({
        field: 'displayName',
        code: 'INVALID_TYPE',
        message: 'displayName must be a string',
      });
    } else {
      const trimmed = raw.displayName.trim();
      if (trimmed.length < 1 || trimmed.length > 100) {
        details.push({
          field: 'displayName',
          code: 'INVALID_LENGTH',
          message: 'displayName must be between 1 and 100 characters',
        });
      } else {
        result.displayName = trimmed;
      }
    }
  }

  // Validate locale
  if ('locale' in raw) {
    if (typeof raw.locale !== 'string') {
      details.push({
        field: 'locale',
        code: 'INVALID_TYPE',
        message: 'locale must be a string',
      });
    } else {
      const normalizedLocale = raw.locale.trim().toLowerCase();
      if (!ALLOWED_LOCALES.has(normalizedLocale)) {
        details.push({
          field: 'locale',
          code: 'INVALID_LOCALE',
          message: `locale must be one of: ${Array.from(ALLOWED_LOCALES).join(', ')}`,
        });
      } else {
        result.locale = normalizedLocale;
      }
    }
  }

  // Validate preferences
  if ('preferences' in raw) {
    if (
      !raw.preferences ||
      typeof raw.preferences !== 'object' ||
      Array.isArray(raw.preferences)
    ) {
      details.push({
        field: 'preferences',
        code: 'INVALID_TYPE',
        message: 'preferences must be a JSON object',
      });
    } else {
      const serialized = JSON.stringify(raw.preferences);
      if (Buffer.byteLength(serialized, 'utf8') > 2048) {
        details.push({
          field: 'preferences',
          code: 'PAYLOAD_TOO_LARGE',
          message:
            'preferences payload exceeds the maximum allowed size of 2048 bytes (2 KiB)',
        });
      } else {
        const prefObj = raw.preferences as Record<string, unknown>;
        const validPrefs: CustomerPreferences = {};

        for (const [pKey, pVal] of Object.entries(prefObj)) {
          if (!ALLOWED_PREFERENCE_KEYS.has(pKey)) {
            details.push({
              field: `preferences.${pKey}`,
              code: 'DISALLOWED_KEY',
              message: `Disallowed preference key '${pKey}'. Permitted keys: preferredLocale, marketingEmail, marketingSms`,
            });
            continue;
          }

          if (pKey === 'preferredLocale') {
            if (typeof pVal !== 'string') {
              details.push({
                field: 'preferences.preferredLocale',
                code: 'INVALID_TYPE',
                message: 'preferredLocale must be a string',
              });
            } else {
              const norm = pVal.trim().toLowerCase();
              if (!ALLOWED_LOCALES.has(norm)) {
                details.push({
                  field: 'preferences.preferredLocale',
                  code: 'INVALID_LOCALE',
                  message: `preferredLocale must be one of: ${Array.from(ALLOWED_LOCALES).join(', ')}`,
                });
              } else {
                validPrefs.preferredLocale = norm;
              }
            }
          } else if (pKey === 'marketingEmail') {
            if (typeof pVal !== 'boolean') {
              details.push({
                field: 'preferences.marketingEmail',
                code: 'INVALID_TYPE',
                message: 'marketingEmail must be a boolean',
              });
            } else {
              validPrefs.marketingEmail = pVal;
            }
          } else if (pKey === 'marketingSms') {
            if (typeof pVal !== 'boolean') {
              details.push({
                field: 'preferences.marketingSms',
                code: 'INVALID_TYPE',
                message: 'marketingSms must be a boolean',
              });
            } else {
              validPrefs.marketingSms = pVal;
            }
          }
        }

        result.preferences = validPrefs;
      }
    }
  }

  if (details.length > 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Profile patch input validation failed',
      details,
    });
  }

  return result;
}
