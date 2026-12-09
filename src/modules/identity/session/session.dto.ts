import { DomainException } from '../../platform/errors/domain-exception.js';
import type { AuthAudience } from '../token/token.types.js';

export interface AuthSessionItem {
  readonly id: string;
  readonly audience: AuthAudience;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastSeenAt: string | null;
  readonly current: boolean;
}

export interface PasswordChangeInput {
  readonly currentPassword: string;
  readonly newPassword: string;
}

export interface SessionQuery {
  readonly cursor?: string;
  readonly limit?: number;
}

const ALLOWED_PASSWORD_CHANGE_FIELDS = new Set([
  'currentPassword',
  'newPassword',
]);

/**
 * Validates PasswordChangeInput strictly conforming to API SPECIFICATION.md § 3.3.
 * R currentPassword, newPassword (12..128 chars); rejects unexpected fields.
 */
export function validatePasswordChangeInput(
  body: unknown,
): PasswordChangeInput {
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
    if (!ALLOWED_PASSWORD_CHANGE_FIELDS.has(key)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Disallowed field in password change input: ${key}`,
        details: [
          {
            field: key,
            code: 'DISALLOWED_FIELD',
            message: `Field '${key}' is not permitted in password change body`,
          },
        ],
      });
    }
  }

  const currentPassword = record.currentPassword;
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'currentPassword is required',
      details: [
        {
          field: 'currentPassword',
          code: 'REQUIRED',
          message: 'currentPassword must be a non-empty string',
        },
      ],
    });
  }

  if (currentPassword.length < 12 || currentPassword.length > 128) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'currentPassword must be between 12 and 128 characters',
      details: [
        {
          field: 'currentPassword',
          code: 'LENGTH_OUT_OF_BOUNDS',
          message:
            'currentPassword length must be between 12 and 128 characters',
        },
      ],
    });
  }

  const newPassword = record.newPassword;
  if (typeof newPassword !== 'string' || !newPassword) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'newPassword is required',
      details: [
        {
          field: 'newPassword',
          code: 'REQUIRED',
          message: 'newPassword must be a non-empty string',
        },
      ],
    });
  }

  if (newPassword.length < 12 || newPassword.length > 128) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'newPassword must be between 12 and 128 characters',
      details: [
        {
          field: 'newPassword',
          code: 'LENGTH_OUT_OF_BOUNDS',
          message: 'newPassword length must be between 12 and 128 characters',
        },
      ],
    });
  }

  return {
    currentPassword,
    newPassword,
  };
}

/**
 * Validates and parses query parameters for session list pagination.
 */
export function validateSessionQuery(query: unknown): SessionQuery {
  if (!query || typeof query !== 'object') {
    return {};
  }

  const record = query as Record<string, unknown>;
  let cursor: string | undefined;
  let limit: number | undefined;

  if (typeof record.cursor === 'string' && record.cursor.trim()) {
    cursor = record.cursor.trim();
  }

  if (
    record.limit !== undefined &&
    record.limit !== null &&
    record.limit !== ''
  ) {
    const parsed = Number(record.limit);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 50) {
      limit = parsed;
    } else {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid limit parameter: must be integer between 1 and 50',
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: 'limit must be an integer between 1 and 50',
          },
        ],
      });
    }
  }

  return { cursor, limit };
}
