import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { YOUTUBE_ID_REGEX } from './media.constants.js';

/**
 * Parses YouTube video ID from various standard YouTube URL formats or a raw 11-character video ID.
 * Conforms to BRD § 6, TECHNICAL SPECIFICATION.md § 7.2, and ERD constraints:
 *   - products_youtube_video_id_check: ^[A-Za-z0-9_-]{11}$
 *
 * Supported formats:
 *   - https://www.youtube.com/watch?v=ID (including query parameters like &t=..., &feature=...)
 *   - https://youtube.com/watch?v=ID
 *   - https://m.youtube.com/watch?v=ID
 *   - https://youtu.be/ID
 *   - https://www.youtube.com/embed/ID
 *   - https://www.youtube.com/shorts/ID
 *   - https://www.youtube.com/live/ID
 *   - Raw 11-character ID
 */
export function parseYouTubeVideoId(
  input: string | null | undefined,
): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  const str = input.trim();
  if (str === '') {
    return null;
  }

  // Direct 11-char ID
  if (YOUTUBE_ID_REGEX.test(str)) {
    return str;
  }

  try {
    const url = new URL(str);
    const host = url.hostname.toLowerCase();
    const protocol = url.protocol.toLowerCase();

    // Must be HTTP or HTTPS
    if (protocol !== 'https:' && protocol !== 'http:') {
      throw new Error('Unsupported protocol');
    }

    if (host === 'youtu.be') {
      const id = url.pathname.slice(1).split('/')[0];
      if (id && YOUTUBE_ID_REGEX.test(id)) {
        return id;
      }
    } else if (
      host === 'www.youtube.com' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      if (url.pathname === '/watch') {
        const id = url.searchParams.get('v');
        if (id && YOUTUBE_ID_REGEX.test(id)) {
          return id;
        }
      } else if (url.pathname.startsWith('/embed/')) {
        const id = url.pathname.slice(7).split('/')[0];
        if (id && YOUTUBE_ID_REGEX.test(id)) {
          return id;
        }
      } else if (url.pathname.startsWith('/shorts/')) {
        const id = url.pathname.slice(8).split('/')[0];
        if (id && YOUTUBE_ID_REGEX.test(id)) {
          return id;
        }
      } else if (url.pathname.startsWith('/live/')) {
        const id = url.pathname.slice(6).split('/')[0];
        if (id && YOUTUBE_ID_REGEX.test(id)) {
          return id;
        }
      }
    }
  } catch {
    // Malformed URL or non-matching scheme
  }

  throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
    message:
      'Invalid YouTube URL or video ID format. Must be an 11-character identifier or valid YouTube link.',
    details: [
      {
        field: 'youtubeUrl',
        code: 'INVALID_YOUTUBE_URL',
        message: 'Invalid YouTube format',
      },
    ],
  });
}

/**
 * Builds the canonical public watch URL for a validated YouTube video ID.
 */
export function buildCanonicalYouTubeUrl(videoId: string): string {
  if (!YOUTUBE_ID_REGEX.test(videoId)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid YouTube video ID "${videoId}".`,
      details: [
        {
          field: 'videoId',
          code: 'INVALID_YOUTUBE_ID',
          message: 'Must be 11 characters',
        },
      ],
    });
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * Builds the canonical embed URL for click-to-load video players.
 */
export function buildCanonicalYouTubeEmbedUrl(videoId: string): string {
  if (!YOUTUBE_ID_REGEX.test(videoId)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Invalid YouTube video ID "${videoId}".`,
      details: [
        {
          field: 'videoId',
          code: 'INVALID_YOUTUBE_ID',
          message: 'Must be 11 characters',
        },
      ],
    });
  }
  return `https://www.youtube.com/embed/${videoId}`;
}
