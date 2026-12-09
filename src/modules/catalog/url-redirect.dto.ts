import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

export const REDIRECT_CONSTANTS = {
  MAX_PATH_LENGTH: 512,
  DEFAULT_STATUS_CODE: 301 as const,
  ALLOWED_STATUS_CODES: [301, 308] as const,
  DEFAULT_LIMIT: 25,
  MAX_LIMIT: 100,
  ALLOWED_LOCALES: ['en', 'bn'] as const,
};

export interface RedirectInput {
  locale: string;
  oldPath: string;
  newPath: string;
  statusCode: 301 | 308;
}

export interface RedirectView {
  id: string;
  locale: string;
  oldPath: string;
  newPath: string;
  statusCode: number;
  createdAt: string;
}

export interface RedirectListQuery {
  cursor?: string;
  limit: number;
  locale?: string;
}

export interface PathResolution {
  kind: 'canonical' | 'redirect' | 'not_found';
  path: string;
  statusCode: 200 | 301 | 308 | 404;
  targetPath: string | null;
  contentRevision: string;
}

/**
 * Normalizes a relative URL path:
 * - Ensures starts with '/'
 * - Strips trailing '/' (except root '/')
 * - Rejects query strings, fragments, and empty strings
 */
export function normalizePath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== 'string') {
    return '';
  }
  let path = rawPath.trim();
  if (path.includes('?') || path.includes('#')) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Path must not contain query parameters or fragments.',
      details: [
        {
          field: 'path',
          code: 'QUERY_OR_FRAGMENT_NOT_ALLOWED',
          message: 'No query or fragment allowed',
        },
      ],
    });
  }

  // Reject open redirect attempts or absolute URIs
  if (path.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'External URLs and protocol-relative paths are not permitted.',
      details: [
        {
          field: 'path',
          code: 'OPEN_REDIRECT_NOT_PERMITTED',
          message: 'Local paths only',
        },
      ],
    });
  }

  if (!path.startsWith('/')) {
    path = `/${path}`;
  }

  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }

  return path;
}

/**
 * Validates RedirectInput according to API SPECIFICATION § 8.1 line 639
 */
export function validateRedirectInput(raw: unknown): RedirectInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Redirect input must be a JSON object.',
      details: [
        { field: 'body', code: 'INVALID_OBJECT', message: 'Expected object' },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['locale', 'oldPath', 'newPath', 'statusCode']);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown property "${key}" in redirect payload.`,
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

  // 1. Locale
  if (!obj.locale || typeof obj.locale !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'locale is required and must be a string.',
      details: [
        { field: 'locale', code: 'REQUIRED', message: 'Locale required' },
      ],
    });
  }
  const locale = obj.locale.trim().toLowerCase();
  if (!REDIRECT_CONSTANTS.ALLOWED_LOCALES.includes(locale as any)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid locale "${locale}". Allowed: ${REDIRECT_CONSTANTS.ALLOWED_LOCALES.join(', ')}.`,
      details: [
        {
          field: 'locale',
          code: 'INVALID_LOCALE',
          message: 'Unsupported locale',
        },
      ],
    });
  }

  // 2. oldPath
  if (!obj.oldPath || typeof obj.oldPath !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'oldPath is required and must be a string.',
      details: [
        { field: 'oldPath', code: 'REQUIRED', message: 'oldPath required' },
      ],
    });
  }
  const oldPath = normalizePath(obj.oldPath);
  if (
    oldPath.length === 0 ||
    oldPath.length > REDIRECT_CONSTANTS.MAX_PATH_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `oldPath must be between 1 and ${REDIRECT_CONSTANTS.MAX_PATH_LENGTH} characters.`,
      details: [
        {
          field: 'oldPath',
          code: 'LENGTH_OUT_OF_BOUNDS',
          message: 'Invalid length',
        },
      ],
    });
  }

  // 3. newPath
  if (!obj.newPath || typeof obj.newPath !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'newPath is required and must be a string.',
      details: [
        { field: 'newPath', code: 'REQUIRED', message: 'newPath required' },
      ],
    });
  }
  const newPath = normalizePath(obj.newPath);
  if (
    newPath.length === 0 ||
    newPath.length > REDIRECT_CONSTANTS.MAX_PATH_LENGTH
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `newPath must be between 1 and ${REDIRECT_CONSTANTS.MAX_PATH_LENGTH} characters.`,
      details: [
        {
          field: 'newPath',
          code: 'LENGTH_OUT_OF_BOUNDS',
          message: 'Invalid length',
        },
      ],
    });
  }

  // 4. Self-redirect check
  if (oldPath === newPath) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'oldPath and newPath cannot be identical (self-redirect prohibited).',
      details: [
        {
          field: 'newPath',
          code: 'SELF_REDIRECT_PROHIBITED',
          message: 'Identical paths',
        },
      ],
    });
  }

  // 5. statusCode
  let statusCode: 301 | 308 = REDIRECT_CONSTANTS.DEFAULT_STATUS_CODE;
  if (obj.statusCode !== undefined && obj.statusCode !== null) {
    const codeNum = Number(obj.statusCode);
    if (!REDIRECT_CONSTANTS.ALLOWED_STATUS_CODES.includes(codeNum as any)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'statusCode must be 301 (Moved Permanently) or 308 (Permanent Redirect).',
        details: [
          {
            field: 'statusCode',
            code: 'INVALID_STATUS_CODE',
            message: 'Must be 301 or 308',
          },
        ],
      });
    }
    statusCode = codeNum as 301 | 308;
  }

  return {
    locale,
    oldPath,
    newPath,
    statusCode,
  };
}

export function validateRedirectListQuery(
  raw: Record<string, unknown>,
): RedirectListQuery {
  let limit = REDIRECT_CONSTANTS.DEFAULT_LIMIT;
  if (raw.limit !== undefined && raw.limit !== null) {
    const parsedLimit = Number(raw.limit);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > REDIRECT_CONSTANTS.MAX_LIMIT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `limit must be an integer between 1 and ${REDIRECT_CONSTANTS.MAX_LIMIT}.`,
        details: [
          { field: 'limit', code: 'INVALID_LIMIT', message: 'Out of bounds' },
        ],
      });
    }
    limit = parsedLimit;
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined && raw.cursor !== null) {
    if (typeof raw.cursor !== 'string' || !raw.cursor.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'cursor must be a non-empty string.',
        details: [
          {
            field: 'cursor',
            code: 'INVALID_CURSOR',
            message: 'Invalid cursor format',
          },
        ],
      });
    }
    cursor = raw.cursor.trim();
  }

  let locale: string | undefined;
  if (raw.locale !== undefined && raw.locale !== null) {
    if (typeof raw.locale !== 'string' || !raw.locale.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'locale must be a string.',
        details: [
          {
            field: 'locale',
            code: 'INVALID_LOCALE',
            message: 'Invalid locale',
          },
        ],
      });
    }
    locale = raw.locale.trim().toLowerCase();
  }

  return { cursor, limit, locale };
}
