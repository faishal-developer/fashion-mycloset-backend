import type {
  NestFastifyApplication,
  FastifyAdapter,
} from '@nestjs/platform-fastify';
import { resolveRequestId } from './http/request-id.js';
import { applySecurityHeaders } from './http/security-headers.js';
import { parseAndValidateJson } from './http/json-parser.js';
import { GlobalExceptionFilter } from './filters/global-exception.filter.js';
import { PlatformValidationPipe } from './validation/validation.pipe.js';
import { StructuredLoggerService } from './logging/structured-logger.service.js';
import {
  recordRequestStartTime,
  createResponseLoggingHook,
} from './logging/logging.hook.js';
import { createCorsHook } from './http/cors.hook.js';
import { createCsrfHook } from './http/csrf.hook.js';
import { Ops008Service } from '../operations/ops-008.service.js';
import { createMaintenanceGateHook } from '../operations/ops-008.gate.js';

/**
 * Applies canonical application setup to a Nest Fastify application:
 * - Request correlation (X-Request-ID)
 * - Structured JSON logging & request completion logging
 * - Security & cache headers
 * - Exact-origin CORS & preflight handling
 * - CSRF & origin verification on mutations
 * - Strict JSON parser (duplicate keys & depth checks)
 * - Global exception filter (API Spec § 2.3 envelope)
 * - Platform validation pipe (unknown fields & primitive types)
 * - Global route prefix ('api/v1')
 */
export function setupApp(
  app: NestFastifyApplication,
  customLogger?: StructuredLoggerService,
): StructuredLoggerService {
  const fastify = app.getHttpAdapter().getInstance();
  const adapter = app.getHttpAdapter() as unknown as FastifyAdapter;

  const logger = customLogger ?? new StructuredLoggerService();
  app.useLogger(logger);

  fastify.addHook('onRequest', recordRequestStartTime);
  fastify.addHook('onRequest', resolveRequestId);
  fastify.addHook('onRequest', applySecurityHeaders);
  fastify.addHook('onRequest', createCorsHook());

  // Maintenance Gate: intercept requests before route processing and shared caches (OPS-008)
  try {
    const ops008 = app.get(Ops008Service, { strict: false });
    if (ops008) {
      fastify.addHook('onRequest', createMaintenanceGateHook(ops008));
    }
  } catch {
    // Ops008Service not present in lightweight test harnesses
  }

  fastify.addHook('onResponse', createResponseLoggingHook(logger));
  fastify.addHook('preHandler', createCsrfHook());

  // Enforce Content-Type: application/json on mutating requests with payloads (API Spec § 2.1)
  fastify.addHook('preValidation', (req, _reply, done) => {
    const method = req.method.toUpperCase();
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      const contentLength = req.headers['content-length'];
      const hasPayload =
        (typeof contentLength === 'string' &&
          parseInt(contentLength, 10) > 0) ||
        req.headers['transfer-encoding'] !== undefined;

      if (hasPayload) {
        const contentType = req.headers['content-type'] ?? '';
        if (!contentType.toLowerCase().startsWith('application/json')) {
          const err = new Error(
            'Unsupported Media Type: Content-Type must be application/json.',
          );
          (err as unknown as { statusCode: number; code: string }).statusCode =
            415;
          (err as unknown as { statusCode: number; code: string }).code =
            'UNSUPPORTED_MEDIA_TYPE';
          done(err);
          return;
        }
      }
    }
    done();
  });

  // Register strict JSON parser via adapter so Nest does not duplicate default parser
  // BodyLimit set to 256 KiB (262144 bytes) to accommodate complete homepage graph requests (API Spec § 10)
  // Default bodyLimit is governed by FastifyAdapter (64 KiB per API Spec § 2.2)
  adapter.useBodyParser(
    'application/json',
    false,
    { bodyLimit: 1048576 },
    (req: any, body: any, done: (err: Error | null, res?: any) => void) => {
      try {
        const text = Buffer.isBuffer(body)
          ? body.toString('utf-8')
          : String(body);
        const url = String(req?.url ?? '');
        const maxRouteBytes = url.startsWith('/api/v1/admin/media/upload')
          ? 1048576
          : 262144;
        if (Buffer.byteLength(text, 'utf8') > maxRouteBytes) {
          const err = new Error('Payload Too Large');
          (err as unknown as { statusCode: number; code: string }).statusCode =
            413;
          (err as unknown as { statusCode: number; code: string }).code =
            'PAYLOAD_TOO_LARGE';
          done(err, undefined);
          return;
        }
        const parsed = parseAndValidateJson(text);
        done(null, parsed);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalPipes(new PlatformValidationPipe());

  return logger;
}
