import { DomainException } from '../../platform/errors/domain-exception.js';

export interface LoginInput {
  readonly identifier: string;
  readonly password: string;
}

const ALLOWED_LOGIN_FIELDS = new Set(['identifier', 'password']);

/**
 * Validates LoginInput strictly conforming to:
 * - API SPECIFICATION.md § 3.3
 * - R identifier normalized email/phone; R password (12..128 chars); no role, audience or verification flags in body.
 */
export function validateLoginInput(body: unknown): LoginInput {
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

  // Check for disallowed extra fields (security rule: no role, audience or verification flags in body)
  for (const key of Object.keys(record)) {
    if (!ALLOWED_LOGIN_FIELDS.has(key)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Disallowed field in login input: ${key}`,
        details: [
          {
            field: key,
            code: 'DISALLOWED_FIELD',
            message:
              'Role, audience, or other flags are not permitted in login body',
          },
        ],
      });
    }
  }

  const identifier = record.identifier;
  if (typeof identifier !== 'string' || !identifier.trim()) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Identifier is required',
      details: [
        {
          field: 'identifier',
          code: 'REQUIRED',
          message: 'Identifier must be a non-empty string',
        },
      ],
    });
  }

  const trimmedIdentifier = identifier.trim();
  if (trimmedIdentifier.length < 3 || trimmedIdentifier.length > 128) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Identifier length must be between 3 and 128 characters',
      details: [
        {
          field: 'identifier',
          code: 'INVALID_LENGTH',
          message: 'Length out of allowed range (3..128)',
        },
      ],
    });
  }

  const password = record.password;
  if (typeof password !== 'string') {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Password is required',
      details: [
        {
          field: 'password',
          code: 'REQUIRED',
          message: 'Password must be a string',
        },
      ],
    });
  }

  if (password.length < 12 || password.length > 128) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Password length must be between 12 and 128 characters',
      details: [
        {
          field: 'password',
          code: 'INVALID_LENGTH',
          message: 'Password must be between 12 and 128 characters',
        },
      ],
    });
  }

  return {
    identifier: trimmedIdentifier,
    password,
  };
}
