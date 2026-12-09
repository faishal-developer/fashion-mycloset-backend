import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/modules/platform/setup.js';
import { TestDomainErrorsController } from './fixtures/fnd-003-test.controller.js';
import { StructuredLoggerService } from '../src/modules/platform/logging/structured-logger.service.js';

describe('FND-003 Redacted Diagnostics and Stable Domain Error Catalog (e2e)', () => {
  let app: NestFastifyApplication;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let loggedEntries: string[] = [];

  beforeEach(async () => {
    loggedEntries = [];
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        loggedEntries.push(String(chunk));
        return true;
      });
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        loggedEntries.push(String(chunk));
        return true;
      });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [TestDomainErrorsController],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );
    const logger = new StructuredLoggerService('debug');
    setupApp(app, logger);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  describe('Domain Error Catalog & DomainException Envelopes', () => {
    it('returns 404 NOT_FOUND envelope with non-retryable status', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/test-domain-errors/not-found',
      });

      expect(response.statusCode).toBe(404);
      const body = response.json();
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.message).toBe('The requested resource was not found.');
      expect(body.error.retryable).toBe(false);
      expect(body.error.requestId).toBeDefined();
      expect(response.headers['x-request-id']).toBe(body.error.requestId);
    });

    it('returns 409 STOCK_UNAVAILABLE with custom message and structured details', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/test-domain-errors/stock-unavailable',
      });

      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.error.code).toBe('STOCK_UNAVAILABLE');
      expect(body.error.message).toBe(
        'Product variant size M is out of stock.',
      );
      expect(body.error.details).toEqual([
        {
          field: 'sku',
          code: 'STOCK_EXHAUSTED',
          message: 'SKU CLOTH-M is out of stock.',
        },
      ]);
    });

    it('returns 429 RATE_LIMITED with retryable: true', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/test-domain-errors/rate-limited',
      });

      expect(response.statusCode).toBe(429);
      const body = response.json();
      expect(body.error.code).toBe('RATE_LIMITED');
      expect(body.error.retryable).toBe(true);
    });

    it('returns 503 MAINTENANCE_ACTIVE with retryable: true', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/test-domain-errors/maintenance',
      });

      expect(response.statusCode).toBe(503);
      const body = response.json();
      expect(body.error.code).toBe('MAINTENANCE_ACTIVE');
      expect(body.error.retryable).toBe(true);
    });
  });

  describe('Structured Request Logging & Redaction', () => {
    it('emits a single structured JSON log line per completed request with correlation ID', async () => {
      loggedEntries = [];
      const customRequestId = '11111111-2222-4333-8444-555555555555';

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
        headers: {
          'x-request-id': customRequestId,
        },
      });

      expect(response.statusCode).toBe(200);

      // Find HTTP completion log entry
      const logLine = loggedEntries.find((entry) => {
        try {
          const parsed = JSON.parse(entry.trim());
          return (
            parsed.requestId === customRequestId && parsed.module === 'http'
          );
        } catch {
          return false;
        }
      });

      expect(logLine).toBeDefined();
      const parsedLog = JSON.parse(logLine!.trim());
      expect(parsedLog.level).toBe('info');
      expect(parsedLog.service).toBe('backend');
      expect(parsedLog.status).toBe(200);
      expect(typeof parsedLog.durationMs).toBe('number');
      expect(parsedLog.requestId).toBe(customRequestId);
      expect(parsedLog.timestamp).toBeDefined();
    });

    it('redacts sensitive headers from logs and prevents log injection', async () => {
      loggedEntries = [];
      const customRequestId = '22222222-3333-4444-8555-666666666666';

      await app.inject({
        method: 'GET',
        url: '/api/v1/test-domain-errors/echo-query?param=clean',
        headers: {
          'x-request-id': customRequestId,
          authorization: 'Bearer super-secret-jwt-token',
          cookie: 'session=secret-session-id',
          'x-machine-token': 'super-secret-machine-key',
          'x-custom-header': 'safe-header-value\r\nInjected: line',
        },
      });

      // Ensure secrets are NEVER printed in raw logged entries
      const allLogs = loggedEntries.join('\n');
      expect(allLogs).not.toContain('super-secret-jwt-token');
      expect(allLogs).not.toContain('secret-session-id');
      expect(allLogs).not.toContain('super-secret-machine-key');
      expect(allLogs).not.toContain('Injected: line');
    });
  });
});
