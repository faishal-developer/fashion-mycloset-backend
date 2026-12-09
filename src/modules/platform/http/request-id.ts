import { randomUUID } from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

declare module 'fastify' {
  interface FastifyRequest {
    requestId: string;
  }
}

/**
 * Validates incoming X-Request-ID or generates a new RFC 4122 UUID v4.
 * Attaches the validated ID to request and response header.
 */
export function resolveRequestId(
  req: FastifyRequest,
  reply: FastifyReply,
  done: () => void,
): void {
  const headerValue = req.headers['x-request-id'];
  let requestId: string;

  if (typeof headerValue === 'string' && UUID_V4_REGEX.test(headerValue)) {
    requestId = headerValue.toLowerCase();
  } else {
    requestId = randomUUID();
  }

  req.requestId = requestId;
  // Also attach to Node incoming message for NestJS context compatibility
  (req.raw as unknown as { requestId: string }).requestId = requestId;

  reply.header('x-request-id', requestId);
  done();
}
