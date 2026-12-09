import { describe, it, expect, beforeAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { OperationsModule } from '../../src/modules/operations/operations.module.js';
import { Grow001Service } from '../../src/modules/operations/grow-001.service.js';
import type { SystemTelemetrySnapshot } from '../../src/modules/operations/grow-001.types.js';

describe('GROW-001: Growth Telemetry Evaluator (Integration)', () => {
  let service: Grow001Service;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [OperationsModule],
    }).compile();

    service = moduleRef.get(Grow001Service);
  });

  it('resolves Grow001Service from OperationsModule dependency injection container', () => {
    expect(service).toBeDefined();
    expect(typeof service.evaluateTelemetry).toBe('function');
    expect(typeof service.validateFuturePaymentWebhook).toBe('function');
  });

  it('evaluates current live runtime memory against the 188 MiB standalone budget', () => {
    const mem = process.memoryUsage();
    const liveSnapshot: SystemTelemetrySnapshot = {
      timestamp: new Date().toISOString(),
      processRssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      hostMemoryLimitBytes: 1024 * 1024 * 1024,
      dbPoolActiveCount: 1,
      dbPoolWaitingCount: 0,
      dbPoolWaitAvgMs: 5,
      diskUsedBytes: 2 * 1024 * 1024 * 1024,
      diskTotalBytes: 10 * 1024 * 1024 * 1024,
      lastNightlyJobCompletionDhakaHour: 2,
    };

    const report = service.evaluateTelemetry(liveSnapshot);

    expect(report).toHaveProperty('evaluatedAt');
    expect(report).toHaveProperty('overallStatus');
    expect(report.governanceNote).toContain('smallest measured fix');
    expect(report.scalingRecommended).toBe(false);
  });

  it('generates an audited breach report when multiple resource boundaries are crossed simultaneously', () => {
    const multiBreachSnapshot: SystemTelemetrySnapshot = {
      timestamp: new Date().toISOString(),
      processRssBytes: 165 * 1024 * 1024, // 165 MiB (breach > 150.4)
      heapUsedBytes: 110 * 1024 * 1024,
      hostMemoryLimitBytes: 1024 * 1024 * 1024,
      dbPoolActiveCount: 5,
      dbPoolWaitingCount: 3,
      dbPoolWaitAvgMs: 400, // 400ms (breach > 250ms)
      diskUsedBytes: 8.5 * 1024 * 1024 * 1024, // 85% (breach > 70%)
      diskTotalBytes: 10 * 1024 * 1024 * 1024,
      lastNightlyJobCompletionDhakaHour: 5, // 05:00 (breach >= 04:00)
    };

    const report = service.evaluateTelemetry(multiBreachSnapshot);

    expect(report.overallStatus).toBe('breach');
    expect(report.alerts.length).toBe(4);

    const metrics = report.alerts.map((a) => a.metric);
    expect(metrics).toContain('memory');
    expect(metrics).toContain('db_pool');
    expect(metrics).toContain('disk');
    expect(metrics).toContain('job_window');

    // Invariant: all breach alerts mandate formal ADR
    for (const alert of report.alerts) {
      expect(alert.severity).toBe('breach');
      expect(alert.adrRequired).toBe(true);
      expect(alert.recommendedMinimalIntervention.length).toBeGreaterThan(15);
    }
  });
});
