import { describe, it, expect } from 'vitest';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';
import {
  parseYouTubeVideoId,
  buildCanonicalYouTubeUrl,
  buildCanonicalYouTubeEmbedUrl,
} from '../../src/modules/media/youtube.util.js';
import {
  validateImageUrlFormat,
  isPrivateOrReservedIp,
  inspectImageMagicAndDimensions,
} from '../../src/modules/media/image-validator.util.js';
import {
  validateMediaLinkInput,
  validateMediaPatchInput,
  validateMediaAdminQuery,
} from '../../src/modules/media/media.dto.js';

describe('MED-001: YouTube Normalization and Image Link Validation (Unit Tests)', () => {
  describe('1. YouTube Normalization Utility', () => {
    it('parses standard watch URL with query params', () => {
      const id = parseYouTubeVideoId(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses standard watch URL stripping tracking and timestamp query params', () => {
      const id = parseYouTubeVideoId(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&feature=shared&si=abcdef12345',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses naked domain youtube.com watch URL', () => {
      const id = parseYouTubeVideoId('https://youtube.com/watch?v=dQw4w9WgXcQ');
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses mobile web m.youtube.com watch URL', () => {
      const id = parseYouTubeVideoId(
        'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses music.youtube.com watch URL', () => {
      const id = parseYouTubeVideoId(
        'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses short link youtu.be URL', () => {
      const id = parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=10');
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses embed URL', () => {
      const id = parseYouTubeVideoId(
        'https://www.youtube.com/embed/dQw4w9WgXcQ',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses shorts URL', () => {
      const id = parseYouTubeVideoId(
        'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses live URL', () => {
      const id = parseYouTubeVideoId(
        'https://www.youtube.com/live/dQw4w9WgXcQ',
      );
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('parses raw 11-character video ID', () => {
      const id = parseYouTubeVideoId('dQw4w9WgXcQ');
      expect(id).toBe('dQw4w9WgXcQ');
    });

    it('returns null for undefined, null, or empty string', () => {
      expect(parseYouTubeVideoId(undefined)).toBeNull();
      expect(parseYouTubeVideoId(null)).toBeNull();
      expect(parseYouTubeVideoId('')).toBeNull();
      expect(parseYouTubeVideoId('   ')).toBeNull();
    });

    it('rejects invalid YouTube domains (e.g. vimeo.com, attacker.com)', () => {
      expect(() =>
        parseYouTubeVideoId('https://vimeo.com/12345678901'),
      ).toThrow(DomainException);
      expect(() =>
        parseYouTubeVideoId('https://attacker.com/watch?v=dQw4w9WgXcQ'),
      ).toThrow(DomainException);
    });

    it('rejects malicious schemes (javascript:, file:, data:)', () => {
      expect(() => parseYouTubeVideoId('javascript:alert(1)')).toThrow(
        DomainException,
      );
      expect(() => parseYouTubeVideoId('file:///etc/passwd')).toThrow(
        DomainException,
      );
      expect(() => parseYouTubeVideoId('data:text/html,test')).toThrow(
        DomainException,
      );
    });

    it('rejects video IDs with invalid length or special characters', () => {
      expect(() => parseYouTubeVideoId('tooShort')).toThrow(DomainException);
      expect(() => parseYouTubeVideoId('wayTooLongVideoIdentifier123')).toThrow(
        DomainException,
      );
      expect(() => parseYouTubeVideoId('invalid$char!')).toThrow(
        DomainException,
      );
    });

    it('builds canonical watch URL', () => {
      const url = buildCanonicalYouTubeUrl('dQw4w9WgXcQ');
      expect(url).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    });

    it('builds canonical embed URL for click-to-load players', () => {
      const embedUrl = buildCanonicalYouTubeEmbedUrl('dQw4w9WgXcQ');
      expect(embedUrl).toBe('https://www.youtube.com/embed/dQw4w9WgXcQ');
    });
  });

  describe('2. Image URL Format Validation', () => {
    it('accepts valid HTTPS image URLs', () => {
      const parsed = validateImageUrlFormat(
        'https://cdn.example.com/images/shirt.webp',
        'imageUrl',
      );
      expect(parsed.protocol).toBe('https:');
      expect(parsed.hostname).toBe('cdn.example.com');
    });

    it('rejects HTTP protocol', () => {
      expect(() =>
        validateImageUrlFormat(
          'http://cdn.example.com/images/shirt.webp',
          'imageUrl',
        ),
      ).toThrow(DomainException);
    });

    it('rejects URLs with embedded credentials', () => {
      expect(() =>
        validateImageUrlFormat(
          'https://user:password@cdn.example.com/pic.jpg',
          'imageUrl',
        ),
      ).toThrow(DomainException);
    });

    it('rejects URLs exceeding 2048 characters', () => {
      const longPath = 'a'.repeat(2050);
      expect(() =>
        validateImageUrlFormat(
          `https://cdn.example.com/${longPath}.jpg`,
          'imageUrl',
        ),
      ).toThrow(DomainException);
    });
  });

  describe('3. SSRF and IP Range Blocklist', () => {
    it('detects IPv4 loopback addresses (127.0.0.0/8)', () => {
      expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('127.255.255.254')).toBe(true);
    });

    it('detects IPv4 private addresses (10/8, 172.16/12, 192.168/16)', () => {
      expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('10.254.1.1')).toBe(true);
      expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('172.31.255.254')).toBe(true);
      expect(isPrivateOrReservedIp('192.168.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('192.168.1.100')).toBe(true);
    });

    it('detects IPv4 link-local (169.254.0.0/16)', () => {
      expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
      expect(isPrivateOrReservedIp('169.254.1.1')).toBe(true);
    });

    it('detects IPv4 broadcast, current network, and multicast', () => {
      expect(isPrivateOrReservedIp('0.0.0.0')).toBe(true);
      expect(isPrivateOrReservedIp('255.255.255.255')).toBe(true);
      expect(isPrivateOrReservedIp('224.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('240.0.0.1')).toBe(true);
    });

    it('detects IPv6 loopback, local, and multicast', () => {
      expect(isPrivateOrReservedIp('::1')).toBe(true);
      expect(isPrivateOrReservedIp('::')).toBe(true);
      expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
      expect(isPrivateOrReservedIp('fd12:3456::1')).toBe(true);
      expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
      expect(isPrivateOrReservedIp('ff02::1')).toBe(true);
    });

    it('detects IPv4-mapped IPv6 private addresses', () => {
      expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('::ffff:192.168.1.1')).toBe(true);
      expect(isPrivateOrReservedIp('::ffff:10.0.0.5')).toBe(true);
    });

    it('allows valid public IP addresses', () => {
      expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
      expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
      expect(isPrivateOrReservedIp('104.16.123.96')).toBe(false);
      expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
    });
  });

  describe('4. Image Magic Bytes & Dimension Parsing', () => {
    it('detects valid PNG headers and parses width/height from IHDR', () => {
      // Create minimal PNG header (8 bytes magic + 4 length + 4 IHDR + 4 width + 4 height)
      const pngBuffer = Buffer.alloc(32);
      // Magic bytes: 89 50 4E 47 0D 0A 1A 0A
      pngBuffer.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      pngBuffer.write('IHDR', 12, 'ascii');
      pngBuffer.writeUInt32BE(800, 16); // Width = 800
      pngBuffer.writeUInt32BE(600, 20); // Height = 600

      const inspected = inspectImageMagicAndDimensions(pngBuffer);
      expect(inspected.detectedMime).toBe('image/png');
      expect(inspected.width).toBe(800);
      expect(inspected.height).toBe(600);
    });

    it('detects valid JPEG headers and parses dimensions from SOF marker', () => {
      // Minimal JPEG header with SOF0 marker
      const jpegBuffer = Buffer.alloc(40);
      jpegBuffer[0] = 0xff;
      jpegBuffer[1] = 0xd8;
      jpegBuffer[2] = 0xff;
      jpegBuffer[3] = 0xe0; // APP0
      jpegBuffer.writeUInt16BE(16, 4); // APP0 length

      // SOF0 marker
      jpegBuffer[20] = 0xff;
      jpegBuffer[21] = 0xc0; // SOF0
      jpegBuffer.writeUInt16BE(15, 22); // SOF0 length
      jpegBuffer[24] = 8; // Precision
      jpegBuffer.writeUInt16BE(1080, 25); // Height = 1080
      jpegBuffer.writeUInt16BE(1920, 27); // Width = 1920

      const inspected = inspectImageMagicAndDimensions(jpegBuffer);
      expect(inspected.detectedMime).toBe('image/jpeg');
      expect(inspected.width).toBe(1920);
      expect(inspected.height).toBe(1080);
    });

    it('detects valid WebP VP8 headers and parses dimensions', () => {
      const webpBuffer = Buffer.alloc(36);
      webpBuffer.write('RIFF', 0, 'ascii');
      webpBuffer.writeUInt32LE(28, 4);
      webpBuffer.write('WEBP', 8, 'ascii');
      webpBuffer.write('VP8 ', 12, 'ascii');
      webpBuffer.writeUInt32LE(16, 16); // Chunk size
      // VP8 magic bytes at 23..25: 9D 01 2A
      webpBuffer[23] = 0x9d;
      webpBuffer[24] = 0x01;
      webpBuffer[25] = 0x2a;
      // 14-bit width = 1200, 14-bit height = 900
      webpBuffer.writeUInt16LE(1200, 26);
      webpBuffer.writeUInt16LE(900, 28);

      const inspected = inspectImageMagicAndDimensions(webpBuffer);
      expect(inspected.detectedMime).toBe('image/webp');
      expect(inspected.width).toBe(1200);
      expect(inspected.height).toBe(900);
    });

    it('rejects corrupt or unrecognized magic bytes', () => {
      const junkBuffer = Buffer.from(
        'This is not an image file at all! Junk content here.',
      );
      expect(() => inspectImageMagicAndDimensions(junkBuffer)).toThrow();
    });
  });

  describe('5. MediaLinkInput DTO Validation', () => {
    it('validates a complete valid MediaLinkInput without thumbnail', () => {
      const valid = validateMediaLinkInput({
        purpose: 'product',
        imageUrl: 'https://cdn.example.com/products/polo.webp',
        mimeType: 'image/webp',
        byteSize: 125000,
        width: 1200,
        height: 1200,
      });

      expect(valid.purpose).toBe('product');
      expect(valid.imageUrl).toBe('https://cdn.example.com/products/polo.webp');
      expect(valid.byteSize).toBe(125000);
      expect(valid.thumbnailUrl).toBeNull();
      expect(valid.thumbnailBytes).toBeNull();
    });

    it('validates a complete valid MediaLinkInput with paired thumbnail', () => {
      const valid = validateMediaLinkInput({
        purpose: 'video_thumbnail',
        imageUrl: 'https://cdn.example.com/products/thumb-main.jpg',
        mimeType: 'image/jpeg',
        byteSize: 85000,
        width: 800,
        height: 450,
        thumbnailUrl: 'https://cdn.example.com/products/thumb-small.jpg',
        thumbnailBytes: 25000,
      });

      expect(valid.thumbnailUrl).toBe(
        'https://cdn.example.com/products/thumb-small.jpg',
      );
      expect(valid.thumbnailBytes).toBe(25000);
    });

    it('rejects unpaired thumbnail properties', () => {
      // thumbnailUrl without thumbnailBytes
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/img.png',
          mimeType: 'image/png',
          byteSize: 50000,
          width: 500,
          height: 500,
          thumbnailUrl: 'https://cdn.example.com/thumb.png',
        }),
      ).toThrow(DomainException);

      // thumbnailBytes without thumbnailUrl
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/img.png',
          mimeType: 'image/png',
          byteSize: 50000,
          width: 500,
          height: 500,
          thumbnailBytes: 15000,
        }),
      ).toThrow(DomainException);
    });

    it('rejects byteSize exceeding 200,000 bytes', () => {
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/huge.webp',
          mimeType: 'image/webp',
          byteSize: 200001,
          width: 1000,
          height: 1000,
        }),
      ).toThrow(DomainException);
    });

    it('rejects thumbnailBytes exceeding 50,000 bytes', () => {
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/img.webp',
          mimeType: 'image/webp',
          byteSize: 100000,
          width: 1000,
          height: 1000,
          thumbnailUrl: 'https://cdn.example.com/thumb.webp',
          thumbnailBytes: 50001,
        }),
      ).toThrow(DomainException);
    });

    it('rejects dimensions exceeding 4096', () => {
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/img.webp',
          mimeType: 'image/webp',
          byteSize: 100000,
          width: 5000,
          height: 1000,
        }),
      ).toThrow(DomainException);
    });

    it('rejects unsupported MIME types (e.g. image/gif, image/svg+xml)', () => {
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/anim.gif',
          mimeType: 'image/gif' as any,
          byteSize: 50000,
          width: 500,
          height: 500,
        }),
      ).toThrow(DomainException);
    });

    it('rejects unrecognized payload properties', () => {
      expect(() =>
        validateMediaLinkInput({
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/img.webp',
          mimeType: 'image/webp',
          byteSize: 50000,
          width: 500,
          height: 500,
          arbitraryProperty: 'not-allowed',
        }),
      ).toThrow(DomainException);
    });
  });

  describe('6. MediaPatchInput DTO Validation', () => {
    it('accepts valid status values', () => {
      expect(validateMediaPatchInput({ status: 'ready' })).toEqual({
        status: 'ready',
      });
      expect(validateMediaPatchInput({ status: 'published' })).toEqual({
        status: 'published',
      });
      expect(validateMediaPatchInput({ status: 'archived' })).toEqual({
        status: 'archived',
      });
    });

    it('rejects invalid status values', () => {
      expect(() => validateMediaPatchInput({ status: 'unknown' })).toThrow(
        DomainException,
      );
    });

    it('rejects attempts to overwrite immutable URL or metadata', () => {
      expect(() =>
        validateMediaPatchInput({
          status: 'published',
          imageUrl: 'https://cdn.example.com/new.jpg',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateMediaPatchInput({
          status: 'published',
          byteSize: 100,
        }),
      ).toThrow(DomainException);
    });
  });

  describe('7. MediaAdminQuery Validation', () => {
    it('sets default limit and parses filters', () => {
      const q = validateMediaAdminQuery({
        purpose: 'product',
        status: 'ready',
        limit: '50',
        cursor: 'some-cursor',
      });

      expect(q.purpose).toBe('product');
      expect(q.status).toBe('ready');
      expect(q.limit).toBe(50);
      expect(q.cursor).toBe('some-cursor');
    });

    it('rejects limit exceeding 100', () => {
      expect(() => validateMediaAdminQuery({ limit: 101 })).toThrow(
        DomainException,
      );
    });
  });
});
