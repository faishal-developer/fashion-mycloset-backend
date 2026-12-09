import { createHmac } from 'node:crypto';

const DEFAULT_FALLBACK_THROTTLE_SECRET =
  'development-insecure-throttle-hmac-secret-change-in-production-min32bytes';

export function getThrottleSecret(): string {
  const secret = process.env.THROTTLE_SECRET || process.env.CSRF_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security configuration error: THROTTLE_SECRET or CSRF_SECRET must be configured in production.',
      );
    }
    return DEFAULT_FALLBACK_THROTTLE_SECRET;
  }
  return secret;
}

/**
 * Checks whether an IP address belongs to standard private/loopback/link-local ranges.
 */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost'
  ) {
    return true;
  }
  // IPv4 private & link-local ranges
  if (
    /^10\./.test(normalized) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(normalized) ||
    /^192\.168\./.test(normalized) ||
    /^127\./.test(normalized) ||
    /^169\.254\./.test(normalized)
  ) {
    return true;
  }
  // IPv6 private (ULA) & link-local ranges
  if (
    /^fc[0-9a-f]{2}:/i.test(normalized) ||
    /^fd[0-9a-f]{2}:/i.test(normalized) ||
    /^fe80:/i.test(normalized)
  ) {
    return true;
  }
  return false;
}

/**
 * Normalizes an IP address, stripping IPv4-mapped IPv6 prefixes and trimming whitespace.
 */
export function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

/**
 * Computes a keyed pseudonymous HMAC-SHA256 subject hash.
 *
 * Guarantees:
 * - Scoped: Identical subjects under different scopes produce disjoint hashes.
 * - Keyed: Raw IP addresses and contact identifiers cannot be reversed from the hash.
 * - Deterministic: Produces identical hash for identical scope + subject.
 */
export function computeKeyedSubjectHash(
  scope: string,
  subject: string,
  secret?: string,
): string {
  const hmacSecret = secret || getThrottleSecret();
  const normalizedSubject = subject.trim().toLowerCase();
  return createHmac('sha256', hmacSecret)
    .update(`${scope}:${normalizedSubject}`)
    .digest('hex');
}

/**
 * Extracts and normalizes the client IP address with proxy-trust controls.
 *
 * Anti-Spoofing Rules:
 * - If trustProxy is false, socket remoteAddress is strictly used; X-Forwarded-For is IGNORED.
 * - If trustProxy is true, parses X-Forwarded-For and returns the first (client) hop.
 */
export function extractClientIp(
  headers: Record<string, string | string[] | undefined>,
  socketRemoteAddress?: string,
  trustProxy = false,
): string {
  if (!trustProxy) {
    return normalizeIp(socketRemoteAddress || '127.0.0.1');
  }

  const rawForwarded = headers['x-forwarded-for'];
  if (rawForwarded) {
    const forwardedStr = Array.isArray(rawForwarded)
      ? rawForwarded[0]
      : rawForwarded;
    if (forwardedStr && typeof forwardedStr === 'string') {
      const parts = forwardedStr
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
        if (parts.length > 0) {
          // Walk from right to left (most recent reverse proxy hops)
          // Skip trusted internal/private reverse proxy hops to extract real public client IP.
          for (let i = parts.length - 1; i >= 0; i--) {
            const part = parts[i];
            if (!part) continue;
            if (!isPrivateOrLoopbackIp(part)) {
              return normalizeIp(part);
            }
          }
          // If all hops are private (e.g., purely internal or staging VPC), return the first hop
          const first = parts[0];
          if (first) {
            return normalizeIp(first);
          }
        }
      }
    }

    return normalizeIp(socketRemoteAddress || '127.0.0.1');
  }
