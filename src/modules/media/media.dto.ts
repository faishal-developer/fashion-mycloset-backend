import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  MEDIA_CONSTANTS,
  type MediaMimeType,
  type MediaPurpose,
  type MediaStatus,
} from './media.constants.js';
import { validateImageUrlFormat } from './image-validator.util.js';

export interface MediaLinkInput {
  purpose: MediaPurpose;
  imageUrl: string;
  mimeType: MediaMimeType;
  byteSize: number;
  width: number;
  height: number;
  thumbnailUrl?: string | null;
  thumbnailBytes?: number | null;
}

export interface MediaPatchInput {
  status: MediaStatus;
}

export interface MediaAdminQuery {
  cursor?: string;
  limit?: number;
  purpose?: MediaPurpose;
  status?: MediaStatus;
}

export interface MediaAsset {
  id: string;
  uploadedByUserId: string | null;
  purpose: MediaPurpose;
  imageUrl: string;
  thumbnailUrl: string | null;
  mimeType: MediaMimeType;
  byteSize: number;
  thumbnailBytes: number | null;
  width: number;
  height: number;
  status: MediaStatus;
  validatedAt: string;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const ALLOWED_MEDIA_LINK_KEYS = new Set([
  'purpose',
  'imageUrl',
  'mimeType',
  'byteSize',
  'width',
  'height',
  'thumbnailUrl',
  'thumbnailBytes',
]);

const ALLOWED_MEDIA_PATCH_KEYS = new Set(['status']);

/**
 * Validates MediaLinkInput payload according to API SPECIFICATION.md § 8.3 and BACKEND-DECISIONS.md § 7.
 */
export function validateMediaLinkInput(raw: unknown): MediaLinkInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Request body must be a JSON object.',
    });
  }

  const obj = raw as Record<string, unknown>;

  // Strict property hygiene: reject unrecognized keys
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_MEDIA_LINK_KEYS.has(key)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unrecognized property "${key}" in media link payload.`,
        details: [
          {
            field: key,
            code: 'UNRECOGNIZED_PROPERTY',
            message: `Unknown property ${key}`,
          },
        ],
      });
    }
  }

  // 1. purpose (required)
  if (!obj.purpose || typeof obj.purpose !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"purpose" is required and must be a string.',
      details: [
        {
          field: 'purpose',
          code: 'REQUIRED_FIELD',
          message: 'Missing purpose',
        },
      ],
    });
  }

  if (!MEDIA_CONSTANTS.PURPOSES.includes(obj.purpose as MediaPurpose)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid purpose "${obj.purpose}". Allowed values: ${MEDIA_CONSTANTS.PURPOSES.join(', ')}.`,
      details: [
        {
          field: 'purpose',
          code: 'INVALID_ENUM',
          message: 'Invalid media purpose',
        },
      ],
    });
  }
  const purpose = obj.purpose as MediaPurpose;

  // 2. imageUrl (required, HTTPS <= 2048)
  if (!obj.imageUrl || typeof obj.imageUrl !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"imageUrl" is required and must be a string.',
      details: [
        {
          field: 'imageUrl',
          code: 'REQUIRED_FIELD',
          message: 'Missing imageUrl',
        },
      ],
    });
  }
  validateImageUrlFormat(obj.imageUrl, 'imageUrl');
  const imageUrl = obj.imageUrl.trim();

  // 3. mimeType (required)
  if (!obj.mimeType || typeof obj.mimeType !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"mimeType" is required and must be a string.',
      details: [
        {
          field: 'mimeType',
          code: 'REQUIRED_FIELD',
          message: 'Missing mimeType',
        },
      ],
    });
  }

  if (!MEDIA_CONSTANTS.MIME_TYPES.includes(obj.mimeType as MediaMimeType)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid mimeType "${obj.mimeType}". Allowed values: ${MEDIA_CONSTANTS.MIME_TYPES.join(', ')}.`,
      details: [
        {
          field: 'mimeType',
          code: 'INVALID_ENUM',
          message: 'Unsupported MIME type',
        },
      ],
    });
  }
  const mimeType = obj.mimeType as MediaMimeType;

  // 4. byteSize (required, integer 1..200000)
  if (
    typeof obj.byteSize !== 'number' ||
    !Number.isInteger(obj.byteSize) ||
    obj.byteSize < 1 ||
    obj.byteSize > MEDIA_CONSTANTS.IMAGE_MAX_BYTES
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"byteSize" must be an integer between 1 and ${MEDIA_CONSTANTS.IMAGE_MAX_BYTES} bytes.`,
      details: [
        {
          field: 'byteSize',
          code: 'INVALID_BYTE_SIZE',
          message: `Must be integer between 1 and ${MEDIA_CONSTANTS.IMAGE_MAX_BYTES}`,
        },
      ],
    });
  }
  const byteSize = obj.byteSize;

  // 5. width and height (required, positive integers 1..4096)
  if (
    typeof obj.width !== 'number' ||
    !Number.isInteger(obj.width) ||
    obj.width < MEDIA_CONSTANTS.MIN_DIMENSION ||
    obj.width > MEDIA_CONSTANTS.MAX_DIMENSION
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"width" must be an integer between ${MEDIA_CONSTANTS.MIN_DIMENSION} and ${MEDIA_CONSTANTS.MAX_DIMENSION}.`,
      details: [
        {
          field: 'width',
          code: 'INVALID_DIMENSION',
          message: 'Invalid width dimension',
        },
      ],
    });
  }
  const width = obj.width;

  if (
    typeof obj.height !== 'number' ||
    !Number.isInteger(obj.height) ||
    obj.height < MEDIA_CONSTANTS.MIN_DIMENSION ||
    obj.height > MEDIA_CONSTANTS.MAX_DIMENSION
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"height" must be an integer between ${MEDIA_CONSTANTS.MIN_DIMENSION} and ${MEDIA_CONSTANTS.MAX_DIMENSION}.`,
      details: [
        {
          field: 'height',
          code: 'INVALID_DIMENSION',
          message: 'Invalid height dimension',
        },
      ],
    });
  }
  const height = obj.height;

  // 6. thumbnailUrl and thumbnailBytes (paired optional)
  let thumbnailUrl: string | null = null;
  let thumbnailBytes: number | null = null;

  const hasThumbnailUrl =
    'thumbnailUrl' in obj &&
    obj.thumbnailUrl !== null &&
    obj.thumbnailUrl !== undefined &&
    obj.thumbnailUrl !== '';

  const hasThumbnailBytes =
    'thumbnailBytes' in obj &&
    obj.thumbnailBytes !== null &&
    obj.thumbnailBytes !== undefined;

  if (hasThumbnailUrl && !hasThumbnailBytes) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        '"thumbnailBytes" must be provided when "thumbnailUrl" is present.',
      details: [
        {
          field: 'thumbnailBytes',
          code: 'DEPENDENCY_MISSING',
          message: 'thumbnailBytes is required when thumbnailUrl is set',
        },
      ],
    });
  }

  if (!hasThumbnailUrl && hasThumbnailBytes) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        '"thumbnailUrl" must be provided when "thumbnailBytes" is present.',
      details: [
        {
          field: 'thumbnailUrl',
          code: 'DEPENDENCY_MISSING',
          message: 'thumbnailUrl is required when thumbnailBytes is set',
        },
      ],
    });
  }

  if (hasThumbnailUrl && hasThumbnailBytes) {
    if (typeof obj.thumbnailUrl !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"thumbnailUrl" must be a string.',
        details: [
          {
            field: 'thumbnailUrl',
            code: 'INVALID_TYPE',
            message: 'Must be string',
          },
        ],
      });
    }
    validateImageUrlFormat(obj.thumbnailUrl, 'thumbnailUrl');
    thumbnailUrl = obj.thumbnailUrl.trim();

    if (
      typeof obj.thumbnailBytes !== 'number' ||
      !Number.isInteger(obj.thumbnailBytes) ||
      obj.thumbnailBytes < 1 ||
      obj.thumbnailBytes > MEDIA_CONSTANTS.THUMBNAIL_MAX_BYTES
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `"thumbnailBytes" must be an integer between 1 and ${MEDIA_CONSTANTS.THUMBNAIL_MAX_BYTES} bytes.`,
        details: [
          {
            field: 'thumbnailBytes',
            code: 'INVALID_BYTE_SIZE',
            message: `Must be integer between 1 and ${MEDIA_CONSTANTS.THUMBNAIL_MAX_BYTES}`,
          },
        ],
      });
    }
    thumbnailBytes = obj.thumbnailBytes;
  }

  return {
    purpose,
    imageUrl,
    mimeType,
    byteSize,
    width,
    height,
    thumbnailUrl,
    thumbnailBytes,
  };
}

/**
 * Validates MediaPatchInput payload.
 * Conforms to API SPECIFICATION.md § 8.3: only status is mutable.
 */
export function validateMediaPatchInput(raw: unknown): MediaPatchInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Request body must be a JSON object.',
    });
  }

  const obj = raw as Record<string, unknown>;

  if (Object.keys(obj).length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Patch body cannot be empty.',
      details: [
        { field: 'status', code: 'EMPTY_BODY', message: 'status is required' },
      ],
    });
  }

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_MEDIA_PATCH_KEYS.has(key)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Property "${key}" cannot be updated on a media asset. Media content and URLs are immutable.`,
        details: [
          {
            field: key,
            code: 'IMMUTABLE_PROPERTY',
            message: `Cannot update ${key}`,
          },
        ],
      });
    }
  }

  if (!obj.status || typeof obj.status !== 'string') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"status" is required and must be a string.',
      details: [
        { field: 'status', code: 'REQUIRED_FIELD', message: 'Missing status' },
      ],
    });
  }

  if (!MEDIA_CONSTANTS.STATUSES.includes(obj.status as MediaStatus)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid status "${obj.status}". Allowed values: ${MEDIA_CONSTANTS.STATUSES.join(', ')}.`,
      details: [
        {
          field: 'status',
          code: 'INVALID_ENUM',
          message: 'Invalid media status',
        },
      ],
    });
  }

  return { status: obj.status as MediaStatus };
}

/**
 * Validates admin media query parameters.
 */
export function validateMediaAdminQuery(raw: unknown): MediaAdminQuery {
  if (typeof raw !== 'object' || raw === null) {
    return { limit: MEDIA_CONSTANTS.DEFAULT_LIMIT };
  }

  const obj = raw as Record<string, unknown>;
  const result: MediaAdminQuery = {};

  if (
    'cursor' in obj &&
    obj.cursor !== undefined &&
    obj.cursor !== null &&
    obj.cursor !== ''
  ) {
    if (typeof obj.cursor !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: '"cursor" must be a string.',
        details: [
          { field: 'cursor', code: 'INVALID_TYPE', message: 'Must be string' },
        ],
      });
    }
    result.cursor = obj.cursor;
  }

  if (
    'limit' in obj &&
    obj.limit !== undefined &&
    obj.limit !== null &&
    obj.limit !== ''
  ) {
    const lim = Number(obj.limit);
    if (!Number.isInteger(lim) || lim < 1 || lim > MEDIA_CONSTANTS.MAX_LIMIT) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `"limit" must be an integer between 1 and ${MEDIA_CONSTANTS.MAX_LIMIT}.`,
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: `1..${MEDIA_CONSTANTS.MAX_LIMIT}`,
          },
        ],
      });
    }
    result.limit = lim;
  } else {
    result.limit = MEDIA_CONSTANTS.DEFAULT_LIMIT;
  }

  if (
    'purpose' in obj &&
    obj.purpose !== undefined &&
    obj.purpose !== null &&
    obj.purpose !== ''
  ) {
    if (
      typeof obj.purpose !== 'string' ||
      !MEDIA_CONSTANTS.PURPOSES.includes(obj.purpose as MediaPurpose)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid purpose "${obj.purpose}". Allowed values: ${MEDIA_CONSTANTS.PURPOSES.join(', ')}.`,
        details: [
          {
            field: 'purpose',
            code: 'INVALID_ENUM',
            message: 'Invalid purpose filter',
          },
        ],
      });
    }
    result.purpose = obj.purpose as MediaPurpose;
  }

  if (
    'status' in obj &&
    obj.status !== undefined &&
    obj.status !== null &&
    obj.status !== ''
  ) {
    if (
      typeof obj.status !== 'string' ||
      !MEDIA_CONSTANTS.STATUSES.includes(obj.status as MediaStatus)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid status "${obj.status}". Allowed values: ${MEDIA_CONSTANTS.STATUSES.join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_ENUM',
            message: 'Invalid status filter',
          },
        ],
      });
    }
    result.status = obj.status as MediaStatus;
  }

  return result;
}
