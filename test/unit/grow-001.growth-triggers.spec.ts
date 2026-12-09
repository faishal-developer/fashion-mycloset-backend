import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { Grow001Service } from '../../src/modules/operations/grow-001.service.js';
import type {
  SystemTelemetrySnapshot,
  FutureGatewayWebhookPayload,
} from '../../src/modules/operations/grow-001.types.js';

describe('GROW-001 Growth Triggers & Measured Scaling Unit Suite', () => {
  let service: Grow001Service;

  beforeEach(() => {
    service = new Grow001Service();
  });

  const baseSnapshot: SystemTelemetrySnapshot = {
    timestamp: new Date().toISOString(),
    processRssBytes: 50 * 1024 * 1024, // 50 MiB (nominal)
    heapUsedBytes: 25 * 1024 * 1024,
    hostMemoryLimitBytes: 1024 * 1024 * 1024,
    dbPoolActiveCount: 2,
    dbPoolWaitingCount: 0,
    dbPoolWaitAvgMs: 15,
    diskUsedBytes: 3 * 1024 * 1024 * 1024, // 3 GB (30%)
    diskTotalBytes: 10 * 1024 * 1024 * 1024, // 10 GB
    lastNightlyJobDurationMs: 600_000,
    lastNightlyJobCompletionDhakaHour: 2,
  };

  it('evaluates nominal telemetry with zero alerts and no scaling recommended', () => {
    const report = service.evaluateTelemetry(baseSnapshot);

    expect(report.overallStatus).toBe('nominal');
    expect(report.alerts).toHaveLength(0);
    expect(report.scalingRecommended).toBe(false);
    expect(report.governanceNote).toContain('smallest measured fix');
  });

  it('triggers memory breach when process RSS exceeds 80% budget (150.4 MiB)', () => {
    const highMemorySnapshot: SystemTelemetrySnapshot = {
      ...baseSnapshot,
      processRssBytes: 160 * 1024 * 1024, // 160 MiB > 150.4 MiB
    };

    const report = service.evaluateTelemetry(highMemorySnapshot);

    expect(report.overallStatus).toBe('breach');
    const memoryAlert = report.alerts.find((a) => a.metric === 'memory');
    expect(memoryAlert).toBeDefined();
    expect(memoryAlert?.severity).toBe('breach');
    expect(memoryAlert?.adrRequired).toBe(true);
    expect(memoryAlert?.recommendedMinimalIntervention).toContain(
      'Inspect heap profiles',
    );
  });

  it('triggers database pool breach when queue wait exceeds 250 ms', () => {
    const poolSpikeSnapshot: SystemTelemetrySnapshot = {
      ...baseSnapshot,
      dbPoolWaitAvgMs: 320,
    };

    const report = service.evaluateTelemetry(poolSpikeSnapshot);

    expect(report.overallStatus).toBe('breach');
    const poolAlert = report.alerts.find((a) => a.metric === 'db_pool');
    expect(poolAlert).toBeDefined();
    expect(poolAlert?.severity).toBe('breach');
    expect(poolAlert?.adrRequired).toBe(true);
    expect(poolAlert?.recommendedMinimalIntervention).toContain(
      'Audit connection release',
    );
  });

  it('triggers disk storage breach when utilization exceeds 70% threshold', () => {
    const highDiskSnapshot: SystemTelemetrySnapshot = {
      ...baseSnapshot,
      diskUsedBytes: 7.5 * 1024 * 1024 * 1024, // 75%
      diskTotalBytes: 10 * 1024 * 1024 * 1024,
    };

    const report = service.evaluateTelemetry(highDiskSnapshot);

    expect(report.overallStatus).toBe('breach');
    const diskAlert = report.alerts.find((a) => a.metric === 'disk');
    expect(diskAlert).toBeDefined();
    expect(diskAlert?.severity).toBe('breach');
    expect(diskAlert?.adrRequired).toBe(true);
    expect(diskAlert?.recommendedMinimalIntervention).toContain(
      'Trigger retention window enforcement',
    );
  });

  it('triggers nightly job window breach when batch completes at or after 04:00 Dhaka', () => {
    const lateJobSnapshot: SystemTelemetrySnapshot = {
      ...baseSnapshot,
      lastNightlyJobCompletionDhakaHour: 4, // 04:00 cutoff
    };

    const report = service.evaluateTelemetry(lateJobSnapshot);

    expect(report.overallStatus).toBe('breach');
    const jobAlert = report.alerts.find((a) => a.metric === 'job_window');
    expect(jobAlert).toBeDefined();
    expect(jobAlert?.severity).toBe('breach');
    expect(jobAlert?.adrRequired).toBe(true);
    expect(jobAlert?.recommendedMinimalIntervention).toContain(
      'Tune batch chunk size',
    );
  });

  describe('Future Payment Gateway Webhook Invariants (ADR-014)', () => {
    const secretKey = 'test-secret-gateway-key-32-chars!!';
    const currentTimeMs = 1730534400000;
    const consumedNonces = new Set<string>(['already-consumed-nonce-1']);

    const createValidPayload = (): FutureGatewayWebhookPayload => {
      const base = {
        gatewayName: 'bkash' as const,
        merchantId: 'MERCHANT-BK-001',
        orderNumber: 'ORD-2026-0001',
        paymentReference: 'TRX-99887766',
        amountMinor: '150000',
        currency: 'BDT' as const,
        timestamp: currentTimeMs,
        nonce: 'fresh-unique-nonce-1234',
      };

      const canonicalString = [
        base.gatewayName,
        base.merchantId,
        base.orderNumber,
        base.paymentReference,
        base.amountMinor,
        base.currency,
        base.timestamp,
        base.nonce,
      ].join('|');

      const signature = createHmac('sha256', secretKey)
        .update(canonicalString)
        .digest('hex');

      return {
        ...base,
        signature,
      };
    };

    it('approves legitimate webhook with valid HMAC signature and integer minor units', () => {
      const payload = createValidPayload();
      const result = service.validateFuturePaymentWebhook(
        payload,
        secretKey,
        consumedNonces,
        currentTimeMs,
      );

      expect(result.isValid).toBe(true);
      expect(result.failureReason).toBeUndefined();
    });

    it('rejects foreign currency webhooks', () => {
      const payload = {
        ...createValidPayload(),
        currency: 'USD' as any,
      };

      const result = service.validateFuturePaymentWebhook(
        payload,
        secretKey,
        consumedNonces,
        currentTimeMs,
      );

      expect(result.isValid).toBe(false);
      expect(result.failureReason).toBe('INVALID_CURRENCY');
    });

    it('rejects floating-point or negative amounts', () => {
      const payload = {
        ...createValidPayload(),
        amountMinor: '1500.50',
      };

      const result = service.validateFuturePaymentWebhook(
        payload,
        secretKey,
        consumedNonces,
        currentTimeMs,
      );

      expect(result.isValid).toBe(false);
      expect(result.failureReason).toBe('INVALID_AMOUNT_MINOR');
    });

    it('rejects expired webhooks exceeding 5-minute clock skew window', () => {
      const payload = createValidPayload();
      const sixMinutesLater = currentTimeMs + 360_000;

      const result = service.validateFuturePaymentWebhook(
        payload,
        secretKey,
        consumedNonces,
        sixMinutesLater,
      );

      expect(result.isValid).toBe(false);
      expect(result.failureReason).toBe('TIMESTAMP_EXPIRED');
    });

    it('rejects replayed webhooks using an already consumed nonce', () => {
      const payload = {
        ...createValidPayload(),
        nonce: 'already-consumed-nonce-1',
      };

      const result = service.validateFuturePaymentWebhook(
        payload,
        secretKey,
        consumedNonces,
        currentTimeMs,
      );

      expect(result.isValid).toBe(false);
      expect(result.failureReason).toBe('REPLAY_DETECTED');
    });

    it('rejects tampered payloads with signature mismatch', () => {
      const payload = {
        ...createValidPayload(),
        signature:
          'deadbeef00112233445566778899aabbccddeeff00112233445566778899aabb',
      };

      const result = service.validateFuturePaymentWebhook(
        payload,
        secretKey,
        consumedNonces,
        currentTimeMs,
      );

      expect(result.isValid).toBe(false);
      expect(result.failureReason).toBe('SIGNATURE_MISMATCH');
    });
  });
});
