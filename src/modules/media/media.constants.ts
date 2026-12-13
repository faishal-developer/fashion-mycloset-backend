/**
 * Media Constants and Validation Bounds
 * Conforms to BRD § 6, TECHNICAL SPECIFICATION.md § 7.2, and API SPECIFICATION.md § 8.3.
 */

export const MEDIA_CONSTANTS = {
  // Byte caps
  IMAGE_MAX_BYTES: 512000, // 500 KB (500 * 1024 bytes) max for primary image
  THUMBNAIL_MAX_BYTES: 50000, // 50 KB max for optional thumbnail

  // Dimension caps
  MAX_DIMENSION: 4096, // Maximum width or height
  MIN_DIMENSION: 1,

  // URL bounds
  MAX_URL_LENGTH: 2048,

  // Network fetch bounds
  FETCH_TIMEOUT_MS: 5000, // 5-second fetch timeout for remote validation
  MAX_HEADER_SAMPLE_BYTES: 4096, // 4 KB sample for magic byte / header sniffing

  // Pagination defaults
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,

  // Purpose allowlist
  PURPOSES: [
    'product',
    'brand',
    'banner',
    'review',
    'video_thumbnail',
  ] as const,

  // MIME type allowlist
  MIME_TYPES: ['image/webp', 'image/jpeg', 'image/png', 'image/avif'] as const,

  // Status allowlist
  STATUSES: ['ready', 'published', 'archived'] as const,
} as const;

export type MediaPurpose = (typeof MEDIA_CONSTANTS.PURPOSES)[number];
export type MediaMimeType = (typeof MEDIA_CONSTANTS.MIME_TYPES)[number];
export type MediaStatus = (typeof MEDIA_CONSTANTS.STATUSES)[number];

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
