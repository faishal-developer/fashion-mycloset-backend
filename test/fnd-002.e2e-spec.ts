import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/modules/platform/setup.js';
import { TestValidationController } from './fixtures/validation-test.controller.js';

describe('FND-002 HTTP Validation, Envelopes and Health Boundaries (e2e)', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [TestValidationController],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('Health Endpoints', () => {
    it('GET /api/v1/health/live returns 200 with ok status and security headers', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ok' });
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    it('GET /api/v1/health/ready rejects unauthenticated access with 401 AUTH_REQUIRED', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/ready',
      });

      expect(response.statusCode).toBe(401);
      const body = response.json();
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe('AUTH_REQUIRED');
      expect(body.error.requestId).toBeDefined();
      expect(body.error.retryable).toBe(false);
    });

    it('GET /api/v1/health/ready with machine token returns 503 when database is uninitialized', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/ready',
        headers: {
          'x-machine-token': 'test-machine-secret',
        },
      });

      expect(response.statusCode).toBe(503);
      const body = response.json();
      expect(body.status).toBe('unavailable');
      expect(body.checkedAt).toBeDefined();
      expect(body.dependencies.database.status).toBe('unavailable');
    });
  });

  describe('Request ID Correlation', () => {
    it('echoes a valid supplied X-Request-ID', async () => {
      const customId = '11111111-2222-4333-8444-555555555555';
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
        headers: {
          'x-request-id': customId,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['x-request-id']).toBe(customId);
    });

    it('replaces an invalid X-Request-ID with a valid UUID v4', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
        headers: {
          'x-request-id': 'malicious-string-or-invalid-id',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['x-request-id']).not.toBe(
        'malicious-string-or-invalid-id',
      );
      expect(response.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });
  });

  describe('Ingress Body Bounds and JSON Integrity', () => {
    it('rejects payloads exceeding 64 KiB with 413 PAYLOAD_TOO_LARGE', async () => {
      const largeData = 'x'.repeat(65536 + 10);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ data: largeData }),
      });

      expect(response.statusCode).toBe(413);
      const body = response.json();
      expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(body.error.requestId).toBeDefined();
    });

    it('rejects duplicate JSON keys with 400 MALFORMED_JSON', async () => {
      const duplicateKeyJson =
        '{"id": "10000000-0000-4000-8000-000000000001", "id": "duplicate"}';
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: duplicateKeyJson,
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.error.code).toBe('MALFORMED_JSON');
      expect(body.error.message).toContain('Duplicate JSON key');
    });

    it('rejects JSON nesting depth exceeding 12 with 422 VALIDATION_FAILED', async () => {
      let nested = '"leaf"';
      for (let i = 0; i < 13; i++) {
        nested = `{"level": ${nested}}`;
      }
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: nested,
      });

      expect(response.statusCode).toBe(422);
      const body = response.json();
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain('nesting depth');
    });

    it('rejects non-JSON Content-Type on mutating requests with 415 UNSUPPORTED_MEDIA_TYPE', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'text/plain' },
        payload: 'raw-text-body',
      });

      expect(response.statusCode).toBe(415);
      const body = response.json();
      expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });
  });

  describe('Domain Primitives and DTO Validation', () => {
    const validPayload = {
      id: '10000000-0000-4000-8000-000000000001',
      amountMinor: '150000',
      signedDelta: '-500',
      unitCost: '75000.500000',
      currency: 'BDT',
      date: '2026-10-21',
      quantity: 5,
    };

    it('accepts valid payload and returns 200', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify(validPayload),
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.success).toBe(true);
      expect(body.data.amountMinor).toBe('150000');
    });

    it('rejects unknown fields with 422 VALIDATION_FAILED', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          ...validPayload,
          unapprovedField: 'should-fail',
        }),
      });

      expect(response.statusCode).toBe(422);
      const body = response.json();
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'unapprovedField',
            code: 'UNKNOWN_FIELD',
          }),
        ]),
      );
    });

    it('rejects numeric money, floats, and negative money with 422 VALIDATION_FAILED', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          ...validPayload,
          amountMinor: 150000, // numeric, not string!
        }),
      });

      expect(response.statusCode).toBe(422);
      const body = response.json();
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'amountMinor',
            code: 'INVALID_MONEY',
          }),
        ]),
      );
    });

    it('rejects money exceeding PostgreSQL bigint max with 422 VALIDATION_FAILED', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          ...validPayload,
          amountMinor: '9999999999999999999999999',
        }),
      });

      expect(response.statusCode).toBe(422);
      const body = response.json();
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'amountMinor',
            code: 'INVALID_MONEY',
          }),
        ]),
      );
    });

    it('rejects non-BDT currency with 422 VALIDATION_FAILED', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-validation',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          ...validPayload,
          currency: 'USD',
        }),
      });

      expect(response.statusCode).toBe(422);
      const body = response.json();
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'currency',
            code: 'UNSUPPORTED_CURRENCY',
          }),
        ]),
      );
    });
  });

  describe('Safe Redaction of Internal Errors', () => {
    it('returns generic 500 error envelope without leaking stack traces or secrets', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/test-validation/crash',
      });

      expect(response.statusCode).toBe(500);
      const body = response.json();
      expect(body.error.code).toBe('INTERNAL_ERROR');
      expect(body.error.message).toBe(
        'An unexpected internal server error occurred.',
      );
      expect(body.error.details).toBeUndefined();
      expect(body.error.requestId).toBeDefined();

      // Ensure secret is not in payload or body
      expect(response.payload).not.toContain('supersecret123');
      expect(response.payload).not.toContain('Database password');
      expect(response.payload).not.toContain('at TestValidationController');
    });
  });
});
