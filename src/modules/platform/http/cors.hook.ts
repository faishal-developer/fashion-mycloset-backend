import type {
  FastifyRequest,
  FastifyReply,
  HookHandlerDoneFunction,
} from 'fastify';
import { loadSecurityConfig } from './security.config.js';

const ALLOWED_CORS_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD';

const ALLOWED_CORS_HEADERS = [
  'Content-Type',
  'Authorization',
  'Idempotency-Key',
  'X-Request-ID',
  'X-CSRF-Token',
  'X-Conversation-Token',
  'X-Guest-Order-Token',
  'X-Machine-Token',
  'X-Machine-Timestamp',
  'X-Machine-Signature',
  'If-None-Match',
  'If-Match',
].join(', ');

const EXPOSED_CORS_HEADERS =
  'ETag, X-Request-ID, Retry-After, X-Conversation-Token, Idempotency-Replayed, Location';

/**
 * Fastify onRequest hook implementing exact-origin CORS and preflight handling.
 *
 * Enforces:
 * 1. Exact match against approved origins list (never wildcard '*' with credentials).
 * 2. Reflects Access-Control-Allow-Origin and Access-Control-Allow-Credentials: true.
 * 3. Appends 'Vary: Origin' to prevent cache poisoning on intermediate proxies.
 * 4. Responds to OPTIONS preflight with 204 and zero business side effects.
 */
export function createCorsHook(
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
    const rawOrigin = req.headers.origin;

    if (typeof rawOrigin === 'string' && rawOrigin.trim() !== '') {
      const normalizedOrigin = rawOrigin.toLowerCase().trim();

      if (allowedOrigins.has(normalizedOrigin)) {
        reply.header('Access-Control-Allow-Origin', rawOrigin);
        reply.header('Access-Control-Allow-Credentials', 'true');
        reply.header('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS);
        reply.header('Vary', 'Origin');

        // Handle CORS preflight
        if (req.method.toUpperCase() === 'OPTIONS') {
          reply.header('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
          reply.header('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
          reply.header('Access-Control-Max-Age', '86400'); // 24 hours
          void reply.status(204).send();
          return;
        }
      } else {
        // If unapproved origin makes an OPTIONS preflight request, reject with 403
        if (req.method.toUpperCase() === 'OPTIONS') {
          void reply.status(403).send({
            error: {
              code: 'PERMISSION_DENIED',
              message: 'Untrusted cross-origin request',
            },
          });
          return;
        }
      }
    }

    done();
  };
}
