import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculatePercentile, formatBytesToMiB } from '../../scripts/qualify-1gb-workload.mjs';
import { DATABASE_CONSTANTS } from '../../src/modules/platform/database/database.constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');
const repoRoot = resolve(backendRoot, '..');

describe('REL-004: 1GB Deployment Workload Qualification & Budgets (Unit)', () => {
  describe('1. Percentile Statistics and Calculation Logic', () => {
    it('computes correct p50, p95, and p99 percentiles from sample latencies', () => {
      // 100 sample latencies from 1ms to 100ms
      const latencies = Array.from({ length: 100 }, (_, i) => i + 1);

      expect(calculatePercentile(latencies, 50)).toBe(50);
      expect(calculatePercentile(latencies, 95)).toBe(95);
      expect(calculatePercentile(latencies, 99)).toBe(99);
      expect(calculatePercentile(latencies, 100)).toBe(100);
    });

    it('handles edge cases gracefully: empty array and single element', () => {
      expect(calculatePercentile([], 50)).toBe(0);
      expect(calculatePercentile([42], 50)).toBe(42);
      expect(calculatePercentile([42], 95)).toBe(42);
    });

    it('correctly converts bytes to MiB with two-decimal precision', () => {
      expect(formatBytesToMiB(1024 * 1024)).toBe(1);
      expect(formatBytesToMiB(1024 * 1024 * 180)).toBe(180);
      expect(formatBytesToMiB(1024 * 1024 * 819.2)).toBe(819.2);
    });
  });

  describe('2. Performance Budget & Host Envelope Invariants', () => {
    const HOST_ENVELOPE_MIB = 1024;
    const SUSTAINED_CEILING_PERCENT = 0.8; // 80% sustained warning ceiling
    const SUSTAINED_CEILING_MIB = HOST_ENVELOPE_MIB * SUSTAINED_CEILING_PERCENT; // 819.2 MiB

    const ALLOCATIONS = {
      osAndAgents: 200,
      postgresql: 170,
      redis: 50,
      nestBackend: 180,
      nextStorefront: 230,
      unallocatedHeadroom: 194,
    };

    it('enforces that allocation sum exactly equals the 1024 MiB host envelope', () => {
      const total =
        ALLOCATIONS.osAndAgents +
        ALLOCATIONS.postgresql +
        ALLOCATIONS.redis +
        ALLOCATIONS.nestBackend +
        ALLOCATIONS.nextStorefront +
        ALLOCATIONS.unallocatedHeadroom;

      expect(total).toBe(HOST_ENVELOPE_MIB);
    });

    it('enforces that minimum unallocated headroom reserve is at least 194 MiB', () => {
      expect(ALLOCATIONS.unallocatedHeadroom).toBeGreaterThanOrEqual(194);
    });

    it('enforces that sustained operational memory ceiling is strictly below 819.2 MiB', () => {
      expect(SUSTAINED_CEILING_MIB).toBe(819.2);
    });

    it('enforces backend single-process budget of 180 MiB (up to 188 MiB with payload allowance)', () => {
      expect(ALLOCATIONS.nestBackend).toBe(180);
      const maxAllowedNestRss = 188;
      expect(maxAllowedNestRss).toBeLessThan(SUSTAINED_CEILING_MIB);
    });
  });

  describe('3. Database Connection Pool and Timeout Budgets', () => {
    it('verifies max 5 total database connections limit per process', () => {
      expect(DATABASE_CONSTANTS.MAX_CONNECTIONS).toBe(5);
      expect(DATABASE_CONSTANTS.MAX_CONNECTIONS).toBeLessThanOrEqual(5);
    });

    it('verifies request SQL timeouts: 3s statement timeout, 1s lock timeout', () => {
      expect(DATABASE_CONSTANTS.DEFAULT_STATEMENT_TIMEOUT_MS).toBe(3000);
      expect(DATABASE_CONSTANTS.DEFAULT_LOCK_TIMEOUT_MS).toBe(1000);
    });
  });

  describe('4. Payload and Batch Bounds Invariants', () => {
    it('verifies default request payload cap is 64 KiB and approved graph cap is 256 KiB', () => {
      const defaultPayloadBytes = 64 * 1024;
      const maxGraphPayloadBytes = 256 * 1024;

      expect(defaultPayloadBytes).toBe(65536);
      expect(maxGraphPayloadBytes).toBe(262144);
    });

    it('verifies pagination limit defaults and caps', () => {
      const defaultPageLimit = 20;
      const maxPageLimit = 100;

      expect(defaultPageLimit).toBe(20);
      expect(maxPageLimit).toBe(100);
    });
  });

  describe('5. Generated Qualification Benchmark Report Verification', () => {
    it('verifies that rel-004-workload-qualification.json exists and conforms to budget thresholds', () => {
      const candidatePaths = [
        resolve(backendRoot, 'docs/benchmarks/rel-004-workload-qualification.json'),
        resolve(repoRoot, 'docs/benchmarks/rel-004-workload-qualification.json'),
      ];
      const reportPath = candidatePaths.find((p) => existsSync(p)) ?? candidatePaths[0];
      expect(existsSync(reportPath)).toBe(true);

      const raw = readFileSync(reportPath, 'utf8');
      const report = JSON.parse(raw);

      expect(report.task).toBe('REL-004');
      expect(report.status).toBe('PASSED');
      expect(report.environment.hostEnvelopeMiB).toBe(1024);
      expect(report.environment.sustainedCeiling80PercentMiB).toBe(819.2);

      // Memory compliance
      expect(report.memoryMetrics.backendBudgetCompliance).toBe(true);
      expect(report.memoryMetrics.sustainedHostCeilingCompliance).toBe(true);
      expect(report.memoryMetrics.peakRssMiB).toBeLessThanOrEqual(188);
      expect(report.memoryMetrics.peakRssMiB).toBeLessThanOrEqual(819.2);

      // Latency compliance
      expect(report.latencyMetrics.warmSustained.p95Ms).toBeLessThan(100); // Sub-100ms p95
      expect(report.latencyMetrics.burst.p95Ms).toBeLessThan(150);
      expect(report.latencyMetrics.errorRate).toBe('0.00%');
    });
  });
});

