import type {
  FastifyRequest,
  FastifyReply,
  HookHandlerDoneFunction,
} from 'fastify';
import { DomainException } from '../errors/domain-exception.js';
import { CsrfService } from '../../identity/csrf/csrf.service.js';
import { loadSecurityConfig } from './security.config.js';

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Fastify preHandler hook enforcing CSRF token and origin policy on state-changing requests.
 *
 * Enforces API SPECIFICATION.md § 3.1:
 * - Requires X-CSRF-Token on all browser mutations (including anonymous ones).
 * - Validates Origin/Referer against approved origins.
 * - Exempts safe methods (GET, HEAD, OPTIONS) and machine HMAC endpoints.
 */
export function createCsrfHook(
  csrfService = new CsrfService(),
  customAllowedOrigins?: readonly string[],
): (
  req: FastifyRequest,
  reply: FastifyReply,
  done: HookHandlerDoneFunction,
) => void {
  const config = loadSecurityConfig();
  const allowedOrigins = new Set(
    (customAllowedOrigins ?? config.corsAllowedOrigins).map((o) =>
      o.toLowerCase().trim(),
    ),
  );

  return (
    req: FastifyRequest,
    reply: FastifyReply,
    done: HookHandlerDoneFunction,
  ) => {
    const method = req.method.toUpperCase();

    // 1. Safe methods are exempt from CSRF tokens
    if (!MUTATING_HTTP_METHODS.has(method)) {
      done();
      return;
    }

    // 2. Machine HMAC endpoints, test fixtures, and telemetry intake marked CSRF: N are exempt
    if (
      req.url.includes('/internal/dispatcher') ||
      req.url.includes('/test-validation') ||
      req.url.includes('/tracking/') ||
      req.url.includes('/diagnostics/browser-events')
    ) {
      done();
      return;
    }

    // 3. Origin / Referer validation for browser mutations
    const rawOrigin = req.headers.origin;
    const rawReferer = req.headers.referer;

    let requestOrigin: string | undefined;

    if (typeof rawOrigin === 'string' && rawOrigin.trim() !== '') {
      requestOrigin = rawOrigin.toLowerCase().trim();
    } else if (typeof rawReferer === 'string' && rawReferer.trim() !== '') {
      try {
        requestOrigin = new URL(rawReferer).origin.toLowerCase().trim();
      } catch {
        // Invalid referer URL format
      }
    }

    if (requestOrigin && !allowedOrigins.has(requestOrigin)) {
      const err = new DomainException('CSRF_INVALID', {
        message: 'Untrusted cross-origin mutation request',
      });
      done(err);
      return;
    }

    // 4. Validate X-CSRF-Token header
    const rawCsrfHeader = req.headers['x-csrf-token'];
    const csrfToken =
      typeof rawCsrfHeader === 'string' ? rawCsrfHeader.trim() : undefined;

    if (!csrfToken) {
      const err = new DomainException('CSRF_INVALID', {
        message: 'CSRF token is missing from mutating request',
      });
      done(err);
      return;
    }

    try {
      csrfService.verifyToken(csrfToken);
      done();
    } catch (err) {
      done(err as Error);
    }
  };
}
