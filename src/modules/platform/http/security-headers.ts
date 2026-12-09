import type { FastifyRequest, FastifyReply } from 'fastify';

/**
 * Applies baseline security, transport, and caching headers:
 * - Cache-Control: private, no-store (default for non-public API responses)
 * - X-Content-Type-Options: nosniff
 * - X-Frame-Options: DENY (clickjacking defense)
 * - Strict-Transport-Security: max-age=31536000; includeSubDomains (HSTS)
 * - Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; object-src 'none' (CSP)
 * - Referrer-Policy: strict-origin-when-cross-origin
 */
export function applySecurityHeaders(
  _req: FastifyRequest,
  reply: FastifyReply,
  done: () => void,
): void {
  // Only set default cache-control if not already explicitly configured by handler
  if (!reply.hasHeader('cache-control')) {
    reply.header('cache-control', 'private, no-store');
  }
  reply.header('x-content-type-options', 'nosniff');
  reply.header('x-frame-options', 'DENY');
  reply.header(
    'strict-transport-security',
    'max-age=31536000; includeSubDomains',
  );
  reply.header(
    'content-security-policy',
    "default-src 'self'; frame-ancestors 'none'; object-src 'none'",
  );
  reply.header('referrer-policy', 'strict-origin-when-cross-origin');
  done();
}
