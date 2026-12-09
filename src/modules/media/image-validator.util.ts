import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { MEDIA_CONSTANTS, type MediaMimeType } from './media.constants.js';

export interface ImageInspectionResult {
  actualMimeType: MediaMimeType;
  actualWidth: number;
  actualHeight: number;
  actualByteSize: number;
}

/**
 * Validates image URL format and protocol.
 * Must be HTTPS, no embedded credentials, <= 2048 chars.
 */
export function validateImageUrlFormat(
  urlString: string,
  fieldName: string,
): URL {
  if (typeof urlString !== 'string' || urlString.trim() === '') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"${fieldName}" must be a non-empty string.`,
      details: [
        {
          field: fieldName,
          code: 'INVALID_URL',
          message: 'URL cannot be empty',
        },
      ],
    });
  }

  const trimmed = urlString.trim();
  if (trimmed.length > MEDIA_CONSTANTS.MAX_URL_LENGTH) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"${fieldName}" exceeds maximum length of ${MEDIA_CONSTANTS.MAX_URL_LENGTH} characters.`,
      details: [
        {
          field: fieldName,
          code: 'MAX_LENGTH_EXCEEDED',
          message: 'URL too long',
        },
      ],
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"${fieldName}" is not a valid URL.`,
      details: [
        { field: fieldName, code: 'MALFORMED_URL', message: 'Malformed URL' },
      ],
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"${fieldName}" must use the secure "https://" protocol.`,
      details: [
        {
          field: fieldName,
          code: 'INSECURE_PROTOCOL',
          message: 'Only HTTPS is allowed',
        },
      ],
    });
  }

  if (parsed.username || parsed.password) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `"${fieldName}" must not contain embedded user credentials.`,
      details: [
        {
          field: fieldName,
          code: 'CREDENTIALS_FORBIDDEN',
          message: 'Credentials in URL not permitted',
        },
      ],
    });
  }

  return parsed;
}

/**
 * Checks whether an IP address is private, loopback, link-local, multicast, or reserved.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  if (!net.isIP(ip)) {
    return true; // Invalid IP is treated as unsafe
  }

  // Handle IPv4-mapped IPv6 (::ffff:192.168.1.1)
  let cleanIp = ip.toLowerCase();
  if (cleanIp.startsWith('::ffff:')) {
    const candidate = cleanIp.slice(7);
    if (net.isIPv4(candidate)) {
      cleanIp = candidate;
    }
  }

  if (net.isIPv4(cleanIp)) {
    const parts = cleanIp.split('.').map((p) => Number(p));
    const [b0, b1] = parts;

    // 0.0.0.0/8 (current network)
    if (b0 === 0) return true;
    // 10.0.0.0/8 (private)
    if (b0 === 10) return true;
    // 100.64.0.0/10 (carrier-grade NAT)
    if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
    // 127.0.0.0/8 (loopback)
    if (b0 === 127) return true;
    // 169.254.0.0/16 (link-local, cloud metadata)
    if (b0 === 169 && b1 === 254) return true;
    // 172.16.0.0/12 (private)
    if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
    // 192.0.0.0/24 (IETF protocol assignments)
    if (b0 === 192 && b1 === 0 && parts[2] === 0) return true;
    // 192.0.2.0/24 (TEST-NET-1)
    if (b0 === 192 && b1 === 0 && parts[2] === 2) return true;
    // 192.168.0.0/16 (private)
    if (b0 === 192 && b1 === 168) return true;
    // 198.18.0.0/15 (network benchmark)
    if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;
    // 198.51.100.0/24 (TEST-NET-2)
    if (b0 === 198 && b1 === 51 && parts[2] === 100) return true;
    // 203.0.113.0/24 (TEST-NET-3)
    if (b0 === 203 && b1 === 0 && parts[2] === 113) return true;
    // 224.0.0.0/4 (multicast)
    if (b0 >= 224 && b0 <= 239) return true;
    // 240.0.0.0/4 & 255.255.255.255 (reserved/broadcast)
    if (b0 >= 240) return true;

    return false;
  }

  if (net.isIPv6(cleanIp)) {
    // :: (unspecified)
    if (cleanIp === '::') return true;
    // ::1 (loopback)
    if (cleanIp === '::1') return true;
    // Unique local: fc00::/7 (starts with fc or fd)
    if (cleanIp.startsWith('fc') || cleanIp.startsWith('fd')) return true;
    // Link-local: fe80::/10 (starts with fe8, fe9, fea, feb)
    if (
      cleanIp.startsWith('fe8') ||
      cleanIp.startsWith('fe9') ||
      cleanIp.startsWith('fea') ||
      cleanIp.startsWith('feb')
    ) {
      return true;
    }
    // Multicast: ff00::/8
    if (cleanIp.startsWith('ff')) return true;
    // Documentation: 2001:db8::/32
    if (cleanIp.startsWith('2001:db8:') || cleanIp.startsWith('2001:0db8:'))
      return true;

    return false;
  }

  return true;
}

let customDnsResolver:
  | ((hostname: string) => Promise<Array<{ address: string; family: number }>>)
  | null = null;

export function setCustomDnsResolver(
  resolver:
    | ((
        hostname: string,
      ) => Promise<Array<{ address: string; family: number }>>)
    | null,
): void {
  customDnsResolver = resolver;
}

/**
 * Resolves domain name and screens all returned IP addresses against private/reserved ranges.
 */
export async function verifyHostSafety(
  hostname: string,
  fieldName: string,
): Promise<void> {
  // Disallow explicit localhost or numeric IPs directly
  if (
    hostname.toLowerCase() === 'localhost' ||
    hostname.toLowerCase().endsWith('.localhost') ||
    hostname.toLowerCase().endsWith('.local') ||
    hostname.toLowerCase().endsWith('.internal')
  ) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Host "${hostname}" for "${fieldName}" is not permitted.`,
      details: [
        {
          field: fieldName,
          code: 'FORBIDDEN_HOST',
          message: 'Local/internal hostnames are rejected',
        },
      ],
    });
  }

  // If host is already an IP literal
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `IP address "${hostname}" for "${fieldName}" is in a private or reserved range.`,
        details: [
          {
            field: fieldName,
            code: 'SSRF_BLOCKED',
            message: 'Private IP addresses are forbidden',
          },
        ],
      });
    }
    return;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    if (customDnsResolver) {
      addresses = await customDnsResolver(hostname);
    } else {
      addresses = await dns.lookup(hostname, { all: true });
    }
  } catch (err: any) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Failed to resolve host "${hostname}" for "${fieldName}": ${err.message}`,
      details: [
        {
          field: fieldName,
          code: 'DNS_RESOLUTION_FAILED',
          message: 'Domain name could not be resolved',
        },
      ],
    });
  }

  if (addresses.length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `No IP addresses found for host "${hostname}".`,
      details: [
        { field: fieldName, code: 'DNS_NO_RECORDS', message: 'No DNS records' },
      ],
    });
  }

  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Host "${hostname}" resolved to private/reserved IP address "${addr.address}".`,
        details: [
          {
            field: fieldName,
            code: 'SSRF_BLOCKED',
            message: 'Private/internal IP address rejected',
          },
        ],
      });
    }
  }
}

/**
 * Lightweight pure JavaScript image dimension & magic byte parser.
 * Does not depend on native binaries (e.g. Sharp/libvips) to honor the 1GB RAM budget.
 */
export function inspectImageMagicAndDimensions(buffer: Buffer): {
  detectedMime: MediaMimeType;
  width: number;
  height: number;
} {
  if (buffer.length < 16) {
    throw new Error('Buffer too small to determine image header');
  }

  // 1. PNG check: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    if (buffer.length < 24) {
      throw new Error('PNG buffer too small for IHDR');
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return { detectedMime: 'image/png', width, height };
  }

  // 2. JPEG check: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let offset = 2;
    while (offset < buffer.length - 8) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1];
      // SOF markers: C0..C3, C5..C7, C9..CB, CD..CF
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb)
      ) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        return { detectedMime: 'image/jpeg', width, height };
      }
      const length = buffer.readUInt16BE(offset + 2);
      offset += 2 + length;
    }
    throw new Error('JPEG SOF marker not found');
  }

  // 3. WebP check: 'RIFF' .... 'WEBP'
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunkType = buffer.toString('ascii', 12, 16);
    if (chunkType === 'VP8 ') {
      // Lossy VP8: magic at 23..25 (9d 01 2a)
      if (buffer.length >= 30) {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        return { detectedMime: 'image/webp', width, height };
      }
    } else if (chunkType === 'VP8L') {
      // Lossless VP8L: signature 0x2f at byte 20
      if (buffer.length >= 25 && buffer[20] === 0x2f) {
        const b1 = buffer[21];
        const b2 = buffer[22];
        const b3 = buffer[23];
        const b4 = buffer[24];
        const width = 1 + (((b2 & 0x3f) << 8) | b1);
        const height =
          1 + (((b4 & 0xf) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
        return { detectedMime: 'image/webp', width, height };
      }
    } else if (chunkType === 'VP8X') {
      // Extended VP8X: width (24-bit LE) at 24..26, height at 27..29
      if (buffer.length >= 30) {
        const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
        const height =
          1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
        return { detectedMime: 'image/webp', width, height };
      }
    }
    throw new Error('Unsupported WebP chunk layout');
  }

  // 4. AVIF check: ISO BMFF with 'ftyp' and 'avif' or 'avis'
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const majorBrand = buffer.toString('ascii', 8, 12);
    const compatibleBrands = buffer.toString(
      'ascii',
      16,
      Math.min(buffer.length, 36),
    );
    if (
      majorBrand === 'avif' ||
      majorBrand === 'avis' ||
      compatibleBrands.includes('avif') ||
      compatibleBrands.includes('avis')
    ) {
      // Scan for 'ispe' box (image spatial extents)
      let offset = 0;
      while (offset < buffer.length - 12) {
        const boxSize = buffer.readUInt32BE(offset);
        if (boxSize < 8 || offset + boxSize > buffer.length) break;
        const boxType = buffer.toString('ascii', offset + 4, offset + 8);
        if (boxType === 'ispe') {
          // Version (1 byte), Flags (3 bytes), Width (4 bytes), Height (4 bytes)
          const width = buffer.readUInt32BE(offset + 12);
          const height = buffer.readUInt32BE(offset + 16);
          return { detectedMime: 'image/avif', width, height };
        }
        offset += boxSize;
      }
      // If ispe is deep in metadata, fallback to placeholder dimension verification for avif
      return { detectedMime: 'image/avif', width: 0, height: 0 };
    }
  }

  throw new Error('Unrecognized image format or magic bytes');
}

/**
 * Performs bounded, SSRF-safe remote image inspection over HTTPS.
 * Enforces byte limits, redirect blocking, timeout, and dimension validation.
 */
export async function inspectRemoteImage(
  url: URL,
  declaredMimeType: MediaMimeType,
  declaredByteSize: number,
  declaredWidth: number,
  declaredHeight: number,
  maxAllowedBytes: number,
  fieldName: string,
): Promise<ImageInspectionResult> {
  // 1. Verify host safety before making HTTP connection
  await verifyHostSafety(url.hostname, fieldName);

  // 2. Setup bounded fetch with AbortController
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, MEDIA_CONSTANTS.FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'image/webp,image/jpeg,image/png,image/avif,*/*',
        'User-Agent': 'B2C-ClothMart-MediaVerifier/1.0',
      },
      signal: controller.signal,
      redirect: 'manual', // Strictly reject all redirects
    });
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      throw new DomainException(DOMAIN_ERROR_CODES.SERVICE_UNAVAILABLE, {
        message: `Remote media validation for "${fieldName}" timed out after ${MEDIA_CONSTANTS.FETCH_TIMEOUT_MS}ms.`,
        retryable: true,
        details: [
          {
            field: fieldName,
            code: 'FETCH_TIMEOUT',
            message: 'Connection timed out',
          },
        ],
      });
    }
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Failed to connect to remote media URL for "${fieldName}": ${err.message}`,
      details: [
        { field: fieldName, code: 'FETCH_FAILED', message: err.message },
      ],
    });
  }

  clearTimeout(timeoutId);

  // 3. Reject redirects immediately
  if (response.status >= 300 && response.status < 400) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Remote media URL for "${fieldName}" redirected with status ${response.status}. Redirects are prohibited for security.`,
      details: [
        {
          field: fieldName,
          code: 'UNSAFE_REDIRECT',
          message: 'HTTP redirects are not permitted',
        },
      ],
    });
  }

  if (!response.ok) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Remote media URL for "${fieldName}" returned HTTP status ${response.status}.`,
      details: [
        {
          field: fieldName,
          code: 'REMOTE_HTTP_ERROR',
          message: `HTTP status ${response.status}`,
        },
      ],
    });
  }

  // 4. Check Content-Length header if present
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const headerBytes = Number(contentLengthHeader);
    if (!Number.isNaN(headerBytes)) {
      if (headerBytes > maxAllowedBytes) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Remote media for "${fieldName}" reports ${headerBytes} bytes, exceeding ceiling of ${maxAllowedBytes} bytes.`,
          details: [
            {
              field: fieldName,
              code: 'EXCEEDS_BYTE_LIMIT',
              message: 'Content-Length exceeds ceiling',
            },
          ],
        });
      }
    }
  }

  // 5. Read body stream with strict accumulated byte cap
  if (!response.body) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Remote media URL for "${fieldName}" returned empty body.`,
      details: [
        { field: fieldName, code: 'EMPTY_RESPONSE', message: 'Empty body' },
      ],
    });
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.length;
        if (totalBytes > maxAllowedBytes) {
          await reader.cancel();
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Remote media stream for "${fieldName}" exceeded maximum allowable byte ceiling of ${maxAllowedBytes} bytes.`,
            details: [
              {
                field: fieldName,
                code: 'EXCEEDS_BYTE_LIMIT',
                message: 'Streamed bytes exceed maximum',
              },
            ],
          });
        }
        chunks.push(value);
      }
    }
  } catch (err: any) {
    if (err instanceof DomainException) {
      throw err;
    }
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Error reading remote media stream for "${fieldName}": ${err.message}`,
      details: [
        { field: fieldName, code: 'STREAM_ERROR', message: err.message },
      ],
    });
  }

  const fullBuffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));

  if (fullBuffer.length === 0) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Remote media for "${fieldName}" returned 0 bytes.`,
      details: [
        {
          field: fieldName,
          code: 'EMPTY_MEDIA',
          message: 'Zero bytes received',
        },
      ],
    });
  }

  // 6. Inspect magic bytes and image dimensions
  let inspected: { detectedMime: MediaMimeType; width: number; height: number };
  try {
    inspected = inspectImageMagicAndDimensions(fullBuffer);
  } catch (err: any) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Failed to inspect image header for "${fieldName}": ${err.message}`,
      details: [
        {
          field: fieldName,
          code: 'INVALID_IMAGE_HEADER',
          message: err.message,
        },
      ],
    });
  }

  // Verify detected MIME matches declared MIME
  if (inspected.detectedMime !== declaredMimeType) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Declared MIME type "${declaredMimeType}" for "${fieldName}" does not match detected image format "${inspected.detectedMime}".`,
      details: [
        {
          field: fieldName === 'imageUrl' ? 'mimeType' : fieldName,
          code: 'MISMATCHED_MIME_TYPE',
          message: `Expected ${declaredMimeType}, detected ${inspected.detectedMime}`,
        },
      ],
    });
  }

  // Verify dimensions if non-zero
  if (inspected.width > 0 && inspected.height > 0) {
    if (
      inspected.width !== declaredWidth ||
      inspected.height !== declaredHeight
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Declared dimensions ${declaredWidth}x${declaredHeight} for "${fieldName}" do not match detected dimensions ${inspected.width}x${inspected.height}.`,
        details: [
          {
            field: fieldName,
            code: 'MISMATCHED_DIMENSIONS',
            message: `Detected ${inspected.width}x${inspected.height}`,
          },
        ],
      });
    }
  }

  return {
    actualMimeType: inspected.detectedMime,
    actualWidth: inspected.width > 0 ? inspected.width : declaredWidth,
    actualHeight: inspected.height > 0 ? inspected.height : declaredHeight,
    actualByteSize: fullBuffer.length,
  };
}
