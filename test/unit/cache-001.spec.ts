import { describe, it, expect, beforeEach, vi } from 'vitest';
import { OpsCache001Service } from '../../src/modules/operations/cache-001.service.js';

describe('OpsCache001Service (Unit)', () => {
  let cacheService: OpsCache001Service;

  beforeEach(() => {
    cacheService = new OpsCache001Service();
  });

  describe('Bounded In-Memory Cache (8 MiB Ceiling & 256 KiB Entry Cap)', () => {
    it('stores and retrieves public cache items with hit=true on warm read', async () => {
      let loaderCalls = 0;
      const loader = async () => {
        loaderCalls++;
        return { message: 'hello', count: 42 };
      };

      // First call: cold read (miss)
      const res1 = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:item1:gen1',
        'C60',
        loader,
      );
      expect(res1.hit).toBe(false);
      expect(res1.value).toEqual({ message: 'hello', count: 42 });
      expect(res1.etag).toBeDefined();
      expect(loaderCalls).toBe(1);

      // Second call: warm read (hit)
      const res2 = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:item1:gen1',
        'C60',
        loader,
      );
      expect(res2.hit).toBe(true);
      expect(res2.value).toEqual({ message: 'hello', count: 42 });
      expect(res2.etag).toBe(res1.etag);
      expect(loaderCalls).toBe(1); // Loader was NOT called again
    });

    it('rejects single entry exceeding 256 KiB ceiling', async () => {
      // 300 KiB payload
      const hugeString = 'A'.repeat(300 * 1024);
      const loader = async () => ({ data: hugeString });

      // getOrSet shields the error on store and returns the loaded value, but entry is not cached
      const res = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:huge:gen1',
        'C60',
        loader,
      );
      expect(res.hit).toBe(false);

      // Subsequent call should still be a miss because the oversized item was rejected from cache
      const res2 = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:huge:gen1',
        'C60',
        loader,
      );
      expect(res2.hit).toBe(false);
    });

    it('evicts entries using LFU when total budget or entry count threshold is reached', async () => {
      // Configure cache with mock items
      for (let i = 0; i < 505; i++) {
        await cacheService.getOrSet(
          `b2c:v1:bn:catalog:item_${i}:gen1`,
          'C60',
          async () => ({ id: i }),
        );
      }

      const diag = cacheService.getDiagnostics();
      // Should not exceed maxEntries (500)
      expect(diag.entryCount).toBeLessThanOrEqual(500);
      expect(diag.totalBytes).toBeLessThanOrEqual(diag.maxBytes);
    });

    it('never caches private or sensitive responses with profile N', async () => {
      let loaderCalls = 0;
      const privateLoader = async () => {
        loaderCalls++;
        return { secret: 'user_token_123', cart: [1, 2] };
      };

      const res1 = await cacheService.getOrSet(
        'b2c:v1:bn:cart:user99:gen1',
        'N',
        privateLoader,
      );
      expect(res1.hit).toBe(false);
      expect(res1.profile).toBe('N');
      expect(loaderCalls).toBe(1);

      const res2 = await cacheService.getOrSet(
        'b2c:v1:bn:cart:user99:gen1',
        'N',
        privateLoader,
      );
      expect(res2.hit).toBe(false);
      expect(loaderCalls).toBe(2); // Must always re-execute loader
    });

    it('expires cached entries after TTL', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      let loaderCalls = 0;
      const loader = async () => {
        loaderCalls++;
        return { status: 'fresh' };
      };

      // Cache with C60 (60 seconds)
      const res1 = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:ttl_test:gen1',
        'C60',
        loader,
      );
      expect(res1.hit).toBe(false);
      expect(loaderCalls).toBe(1);

      // Advance clock by 30 seconds (still valid)
      vi.spyOn(Date, 'now').mockReturnValue(now + 30 * 1000);
      const res2 = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:ttl_test:gen1',
        'C60',
        loader,
      );
      expect(res2.hit).toBe(true);
      expect(loaderCalls).toBe(1);

      // Advance clock by 61 seconds (expired)
      vi.spyOn(Date, 'now').mockReturnValue(now + 61 * 1000);
      const res3 = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:ttl_test:gen1',
        'C60',
        loader,
      );
      expect(res3.hit).toBe(false);
      expect(loaderCalls).toBe(2);

      vi.restoreAllMocks();
    });
  });

  describe('Request Coalescing (Thundering Herd Protection)', () => {
    it('coalesces concurrent requests for the same uncached key into a single loader execution', async () => {
      let loaderCalls = 0;
      const slowLoader = async () => {
        loaderCalls++;
        await new Promise((res) => setTimeout(res, 50));
        return { title: 'Heavy Category Tree' };
      };

      // Launch 10 concurrent requests simultaneously
      const promises = Array.from({ length: 10 }).map(() =>
        cacheService.getOrSet(
          'b2c:v1:bn:catalog:slow_key:gen1',
          'C300',
          slowLoader,
        ),
      );

      const results = await Promise.all(promises);
      expect(results).toHaveLength(10);
      for (const r of results) {
        expect(r.value).toEqual({ title: 'Heavy Category Tree' });
      }

      // Crucial: Loader must only have been invoked ONCE despite 10 simultaneous calls
      expect(loaderCalls).toBe(1);
    });
  });

  describe('Uncached Baseline Driver', () => {
    it('always executes loader and returns strong ETag when driver is uncached', async () => {
      cacheService.setActiveDriver('uncached');
      let calls = 0;
      const loader = async () => {
        calls++;
        return { data: 'live_db_row' };
      };

      const res1 = await cacheService.getOrSet(
        'b2c:v1:bn:content:page1:gen1',
        'C300',
        loader,
      );
      expect(res1.hit).toBe(false);
      expect(calls).toBe(1);

      const res2 = await cacheService.getOrSet(
        'b2c:v1:bn:content:page1:gen1',
        'C300',
        loader,
      );
      expect(res2.hit).toBe(false);
      expect(calls).toBe(2);
    });
  });

  describe('Graceful Degradation & Resilience', () => {
    it('safely falls back to DB loader when Redis cache encounters connection failure', async () => {
      cacheService.setActiveDriver('redis_32mib');
      cacheService.setSimulateRedisFailure(true);

      let loaderCalled = false;
      const loader = async () => {
        loaderCalled = true;
        return { fallback: 'success' };
      };

      // Should not throw or crash; falls back gracefully
      const res = await cacheService.getOrSet(
        'b2c:v1:bn:catalog:degrade:gen1',
        'C60',
        loader,
      );
      expect(res.hit).toBe(false);
      expect(res.value).toEqual({ fallback: 'success' });
      expect(loaderCalled).toBe(true);

      cacheService.setSimulateRedisFailure(false);
    });

    it('runs degradation probe confirming zero 500s across 20 simulated failures', async () => {
      const probeResult = await cacheService.probeDegradation(20);
      expect(probeResult.safeDegradationVerified).toBe(true);
      expect(probeResult.error500Count).toBe(0);
      expect(probeResult.fallbackSuccessful).toBe(20);
      expect(probeResult.fallbackFailed).toBe(0);
      expect(probeResult.meanFallbackLatencyMs).toBeGreaterThan(0);
    });
  });

  describe('Benchmark & Decision Recommendation Engine (ADR-004)', () => {
    it('measures workload latency and returns valid percentiles and throughput', async () => {
      const bench = await cacheService.benchmarkWorkload(
        'storefront_bootstrap',
        'in_memory_8mib',
        10,
      );
      expect(bench.sampleCount).toBe(10);
      expect(bench.hitCount).toBe(9); // First is miss, remaining 9 are hits
      expect(bench.missCount).toBe(1);
      expect(bench.hitRatio).toBe(0.9);
      expect(bench.latencyMs.p50).toBeGreaterThanOrEqual(0);
      expect(bench.throughputOpsPerSec).toBeGreaterThan(0);
      expect(bench.dbQueriesExecuted).toBe(1);
    });

    it('generates full benchmark suite report recommending bounded 8 MiB in-process cache under ADR-004', async () => {
      const report = await cacheService.runBenchmarkSuite(5);
      expect(report.workloadResults.length).toBeGreaterThan(0);
      expect(report.resourceSnapshots.uncached).toBeDefined();
      expect(report.resourceSnapshots.in_memory_8mib).toBeDefined();
      expect(report.resourceSnapshots.redis_32mib).toBeDefined();
      expect(report.degradationProbe.safeDegradationVerified).toBe(true);

      // Decision check: recommends in_memory_8mib for 1GB host
      expect(report.selectedRecommendation.recommendedDriver).toBe(
        'in_memory_8mib',
      );
      expect(report.selectedRecommendation.governanceReference).toBe(
        'ADR-004 / GOV-002',
      );
      expect(
        report.selectedRecommendation.ceilingEnforcement.maxTotalBytes,
      ).toBe(8 * 1024 * 1024);
      expect(report.selectedRecommendation.approvedExceptionRequired).toBe(
        true,
      );
    });
  });

  describe('Diagnostics & Namespace Scoping', () => {
    it('returns live namespace stats and clears designated namespace', async () => {
      await cacheService.getOrSet(
        'b2c:v1:bn:catalog:prod1:gen1',
        'C60',
        async () => ({ name: 'P1' }),
      );
      await cacheService.getOrSet(
        'b2c:v1:bn:content:page1:gen1',
        'C300',
        async () => ({ name: 'C1' }),
      );

      const diag = cacheService.getDiagnostics();
      expect(diag.namespaces['catalog']).toBeDefined();
      expect(diag.namespaces['content']).toBeDefined();
      expect(diag.namespaces['catalog'].entryCount).toBe(1);

      // Clear only 'catalog' namespace
      const cleared = cacheService.clearNamespace('catalog');
      expect(cleared).toBe(1);

      const diagAfter = cacheService.getDiagnostics();
      expect(diagAfter.namespaces['catalog'].entryCount).toBe(0);
      expect(diagAfter.namespaces['content'].entryCount).toBe(1); // 'content' remains intact
    });
  });
});
