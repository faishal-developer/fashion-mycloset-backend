import type { FastifyRequest, FastifyReply } from 'fastify';
import type { StructuredLoggerService } from './structured-logger.service.js';

declare module 'fastify' {
  interface FastifyRequest {
    startTime?: number;
  }
}

/**
 * Fastify onRequest hook to record start time for duration calculation.
 */
export function recordRequestStartTime(
  req: FastifyRequest,
  _reply: FastifyReply,
  done: () => void,
): void {
  req.startTime = Date.now();
  done();
}

/**
 * Creates Fastify onResponse hook to emit a single structured JSON log line per completed request.
 * - API SPECIFICATION.md § 15.3 (Log one sanitized structured outcome centrally)
 */
export function createResponseLoggingHook(
  logger: StructuredLoggerService,
): (req: FastifyRequest, reply: FastifyReply, done: () => void) => void {
  return (req: FastifyRequest, reply: FastifyReply, done: () => void) => {
    const statusCode = reply.statusCode;
    const durationMs = req.startTime ? Date.now() - req.startTime : 0;
    const method = req.method;
    const url = req.url;
    const requestId = req.requestId;

    const level =
      statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
    const code =
      statusCode >= 500
        ? 'INTERNAL_SERVER_ERROR'
        : statusCode >= 400
          ? 'CLIENT_REQUEST_ERROR'
          : 'REQUEST_COMPLETED';

    logger.logStructured(
      level,
      `${method} ${url} responded with ${statusCode}`,
      {
        module: 'http',
        requestId,
        code,
        status: statusCode,
        durationMs,
        context: {
          method,
          url,
          ip: req.ip,
        },
      },
    );

    done();
  };
}
