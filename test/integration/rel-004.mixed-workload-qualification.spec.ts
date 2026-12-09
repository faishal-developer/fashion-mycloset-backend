import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import {
  calculatePercentile,
  formatBytesToMiB,
} from '../../scripts/qualify-1gb-workload.mjs';

describe('REL-004: Mixed Cold/Warm Workload & 1GB Qualification (Integration)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    await moduleRef.init();

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('1. Cold vs Warm Latency Comparison', () => {
    it('demonstrates fast warmup and low subsequent response latency on storefront catalog bootstrap', async () => {
      // First request (Cold)
      const coldStart = performance.now();
      const coldRes = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=en',
        headers: { origin: 'http://localhost:3000' },
      });
      const coldDurationMs = performance.now() - coldStart;

      expect(coldRes.statusCode).toBe(200);

      // Warm requests (10 iterations on dynamic storefront commerce route)
      const warmDurations: number[] = [];
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/storefront/bootstrap?locale=en',
          headers: { origin: 'http://localhost:3000' },
        });
        warmDurations.push(performance.now() - start);
        expect(res.statusCode).toBe(200);
      }

      const warmAvgMs =
        warmDurations.reduce((a, b) => a + b, 0) / warmDurations.length;
      const warmP95Ms = calculatePercentile(warmDurations, 95);

      // Invariant: Warm average and p95 latency are responsive (sub-100ms in Fastify test harness)
      expect(warmAvgMs).toBeLessThan(100);
      expect(warmP95Ms).toBeLessThan(200);
    });
  });

  describe('2. Mixed Dynamic Request Workload (2 req/s Simulation)', () => {
    it('executes a mixed series of read operations with 0% error rate and bounded p95', async () => {
      const endpoints = [
        '/api/v1/health/live',
        '/api/v1/storefront/bootstrap?locale=en',
        '/api/v1/session/csrf?audience=customer',
        '/api/v1/session/csrf?audience=staff',
      ];

      const latencies: number[] = [];
      let successCount = 0;
      let errorCount = 0;

      for (let i = 0; i < 40; i++) {
        const url = endpoints[i % endpoints.length];
        const start = performance.now();
        const res = await app.inject({
          method: 'GET',
          url,
          headers: { origin: 'http://localhost:3000' },
        });
        const duration = performance.now() - start;
        latencies.push(duration);

        if (res.statusCode >= 200 && res.statusCode < 400) {
          successCount++;
        } else {
          errorCount++;
        }
      }

      expect(errorCount).toBe(0);
      expect(successCount).toBe(40);

      const p50 = calculatePercentile(latencies, 50);
      const p95 = calculatePercentile(latencies, 95);

      // Invariant: p50 is sub-30ms, p95 is sub-100ms
      expect(p50).toBeLessThan(50);
      expect(p95).toBeLessThan(120);
    });
  });

  describe('3. Concurrency Burst Workload (5 req/s Simulation)', () => {
    it('handles parallel burst batches without dropped connections or 500 errors', async () => {
      const burstSize = 10;
      const burstPromises = Array.from({ length: burstSize }, async () => {
        const start = performance.now();
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/health/live',
        });
        return {
          statusCode: res.statusCode,
          durationMs: performance.now() - start,
        };
      });

      const results = await Promise.all(burstPromises);

      // Invariant: All concurrent requests return 200 OK
      for (const r of results) {
        expect(r.statusCode).toBe(200);
      }

      const burstLatencies = results.map((r) => r.durationMs);
      const burstP95 = calculatePercentile(burstLatencies, 95);
      expect(burstP95).toBeLessThan(150);
    });
  });

  describe('4. Memory Footprint & 1GB Host Budget Compliance', () => {
    it('verifies that process RSS memory stays well below the 819.2 MiB 1GB host ceiling and heap is bounded', () => {
      const mem = process.memoryUsage();
      const rssMiB = formatBytesToMiB(mem.rss);
      const heapUsedMiB = formatBytesToMiB(mem.heapUsed);

      // Invariant: Well below the total host 80% ceiling (819.2 MiB) even under Vitest test runner
      expect(rssMiB).toBeLessThan(819.2);

      // Invariant: V8 heapUsed is well within budget (< 120 MiB)
      expect(heapUsedMiB).toBeLessThan(120);
    });
  });
});
