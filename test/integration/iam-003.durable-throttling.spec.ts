import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Controller, Get, UseGuards } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  isDatabaseReachable,
  requireTestDatabase,
  closeSharedTestDatabase,
} from '../database/db-test-harness.js';
import { DurableThrottlerService } from '../../src/modules/identity/throttling/durable-throttler.service.js';
import {
  DurableThrottlerGuard,
  ApplyThrottle,
} from '../../src/modules/identity/throttling/durable-throttler.guard.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { AppModule } from '../../src/app.module.js';
import { IdentityModule } from '../../src/modules/identity/identity.module.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

@Controller('test-throttled')
@UseGuards(DurableThrottlerGuard)
class TestThrottledController {
  @Get('action')
  @ApplyThrottle({
    scope: 'test.http.endpoint',
    maxAttempts: 2,
    windowSeconds: 60,
    cooldownSeconds: 60,
  })
  performAction(): { success: boolean } {
    return { success: true };
  }
}

describe('IAM-003: Durable Abuse Limits and Throttling Integration', () => {
  let dbAvailable = false;
  let db: DatabaseService | null = null;
  let throttlerService: DurableThrottlerService;
  let app: NestFastifyApplication | null = null;

  const identityMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0002_identity_domain.sql',
  );

  beforeAll(async () => {
    dbAvailable = await isDatabaseReachable();
    if (dbAvailable) {
      db = await requireTestDatabase();
      throttlerService = new DurableThrottlerService(db);
    }

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, IdentityModule],
      controllers: [TestThrottledController],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    await closeSharedTestDatabase();
  });

  describe('Static Schema Invariants', () => {
    it('verifies 0002_identity_domain.sql declares security_throttles with unique and check constraints', () => {
      expect(existsSync(identityMigrationPath)).toBe(true);
      const sql = readFileSync(identityMigrationPath, 'utf8');

      expect(sql).toContain('CREATE TABLE IF NOT EXISTS security_throttles');
      expect(sql).toContain(
        'CONSTRAINT security_throttles_scope_subject_window_unique UNIQUE (scope, subject_hash, window_start)',
      );
      expect(sql).toContain(
        'CONSTRAINT security_throttles_window_check CHECK (window_end > window_start AND attempts >= 0)',
      );
      expect(sql).toContain(
        'CREATE INDEX IF NOT EXISTS security_throttles_window_end_idx ON security_throttles (window_end);',
      );
    });
  });

  describe('PostgreSQL Durable Counter Invariants', () => {
    it('enforces sequential attempt thresholds and sets blocked_until upon breach', async () => {
      if (!dbAvailable || !db) return;

      const testSubject = `subject-seq-${Date.now()}@example.com`;
      const testPolicy = {
        scope: 'test.sequential',
        maxAttempts: 3,
        windowSeconds: 300,
        cooldownSeconds: 120,
      };

      // 1st attempt
      const res1 = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(res1.allowed).toBe(true);
      expect(res1.currentAttempts).toBe(1);

      // 2nd attempt
      const res2 = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(res2.allowed).toBe(true);
      expect(res2.currentAttempts).toBe(2);

      // 3rd attempt (threshold)
      const res3 = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(res3.allowed).toBe(true);
      expect(res3.currentAttempts).toBe(3);

      // 4th attempt (breach)
      const res4 = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(res4.allowed).toBe(false);
      expect(res4.currentAttempts).toBe(4);
      expect(res4.retryAfterSeconds).toBeGreaterThan(0);
      expect(res4.blockedUntil).toBeDefined();

      // Subsequent checkOnly confirms active block without incrementing
      const checkRes = await throttlerService.checkOnly(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(checkRes.allowed).toBe(false);
      expect(checkRes.retryAfterSeconds).toBeGreaterThan(0);

      // assertAllowed throws DomainException(RATE_LIMITED)
      await expect(
        throttlerService.assertAllowed(
          testPolicy.scope,
          testSubject,
          testPolicy,
        ),
      ).rejects.toThrow(DomainException);
    });

    it('enforces atomic concurrent increments without lost updates', async () => {
      if (!dbAvailable || !db) return;

      const testSubject = `subject-race-${Date.now()}@example.com`;
      const testPolicy = {
        scope: 'test.concurrency.race',
        maxAttempts: 25,
        windowSeconds: 300,
        cooldownSeconds: 300,
      };

      // Launch 10 parallel increments concurrently
      const concurrentIncrements = Array.from({ length: 10 }).map(() =>
        throttlerService.incrementAndCheck(
          testPolicy.scope,
          testSubject,
          testPolicy,
        ),
      );

      const results = await Promise.all(concurrentIncrements);
      for (const res of results) {
        expect(res.allowed).toBe(true);
      }

      // Check final attempt count: must be exactly 10
      const finalCheck = await throttlerService.checkOnly(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(finalCheck.currentAttempts).toBe(10);

      // Next increment will see 11
      const nextInc = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(nextInc.currentAttempts).toBe(11);
    });

    it('preserves active block across simulated service restarts', async () => {
      if (!dbAvailable || !db) return;

      const testSubject = `subject-restart-${Date.now()}@example.com`;
      const testPolicy = {
        scope: 'test.restart',
        maxAttempts: 1,
        windowSeconds: 300,
        cooldownSeconds: 60,
      };

      // 1st attempt passes
      await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      // 2nd attempt breaches limit
      const breach = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(breach.allowed).toBe(false);

      // Simulate a server restart: construct a brand new service instance
      const freshService = new DurableThrottlerService(db);

      // Verify that the new service instance immediately honors the durable active block
      const restartCheck = await freshService.checkOnly(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(restartCheck.allowed).toBe(false);
      expect(restartCheck.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('resets attempts cleanly on demand upon successful authentication', async () => {
      if (!dbAvailable || !db) return;

      const testSubject = `subject-reset-${Date.now()}@example.com`;
      const testPolicy = {
        scope: 'test.reset',
        maxAttempts: 2,
        windowSeconds: 300,
        cooldownSeconds: 300,
      };

      await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      await throttlerService.reset(testPolicy.scope, testSubject);

      const afterReset = await throttlerService.incrementAndCheck(
        testPolicy.scope,
        testSubject,
        testPolicy,
      );
      expect(afterReset.currentAttempts).toBe(1);
    });
  });

  describe('DurableThrottlerGuard HTTP Integration', () => {
    it('permits requests within quota and returns 429 RATE_LIMITED with Retry-After on limit breach', async () => {
      if (!app) return;

      // 1st request -> 200 OK
      const res1 = await app.inject({
        method: 'GET',
        url: '/api/v1/test-throttled/action',
      });
      expect(res1.statusCode).toBe(200);

      // 2nd request -> 200 OK (reaches maxAttempts 2)
      const res2 = await app.inject({
        method: 'GET',
        url: '/api/v1/test-throttled/action',
      });
      expect(res2.statusCode).toBe(200);

      // 3rd request -> 429 RATE_LIMITED with Retry-After header
      const res3 = await app.inject({
        method: 'GET',
        url: '/api/v1/test-throttled/action',
      });
      expect(res3.statusCode).toBe(429);
      expect(res3.headers['retry-after']).toBeDefined();

      const body = JSON.parse(res3.payload);
      const err = body.error ?? body;
      expect(err.code).toBe('RATE_LIMITED');
      expect(err.retryable).toBe(true);
    });
  });
});
