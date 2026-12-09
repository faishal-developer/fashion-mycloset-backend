import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  SystemTelemetrySnapshot,
  GrowthEvaluationReport,
  GrowthTriggerAlert,
  GrowthTriggerSeverity,
  FutureGatewayWebhookPayload,
  WebhookValidationResult,
} from './grow-001.types.js';

@Injectable()
export class Grow001Service {
  private readonly logger = new Logger(Grow001Service.name);

  // Operational thresholds from ADR-014 and Technical § 20.1
  private readonly MEMORY_STANDALONE_BUDGET_BYTES = 188 * 1024 * 1024; // 188 MiB
  private readonly MEMORY_BREACH_THRESHOLD_BYTES = 150.4 * 1024 * 1024; // 80% of 188 MiB
  private readonly MEMORY_WARNING_THRESHOLD_BYTES = 131.6 * 1024 * 1024; // 70% of 188 MiB

  private readonly POOL_WAIT_BREACH_MS = 250;
  private readonly POOL_WAIT_WARNING_MS = 100;

  private readonly DISK_BREACH_RATIO = 0.7; // 70% utilization
  private readonly DISK_WARNING_RATIO = 0.6;

  private readonly JOB_CUTOFF_DHAKA_HOUR = 4; // 04:00 Asia/Dhaka cutoff

  /**
   * Evaluates a system telemetry snapshot against approved growth threshold boundaries.
   * Enforces the architectural rule: "Propose smallest measured fix and ADR before
   * adding a worker, instance, gateway, search, AI or ledger."
   */
  evaluateTelemetry(snapshot: SystemTelemetrySnapshot): GrowthEvaluationReport {
    const alerts: GrowthTriggerAlert[] = [];

    // 1. Evaluate Process Memory (RSS)
    if (snapshot.processRssBytes >= this.MEMORY_BREACH_THRESHOLD_BYTES) {
      alerts.push({
        metric: 'memory',
        severity: 'breach',
        observedValue: snapshot.processRssBytes,
        thresholdValue: this.MEMORY_BREACH_THRESHOLD_BYTES,
        message: `Process RSS (${(snapshot.processRssBytes / 1024 / 1024).toFixed(1)} MiB) exceeds 80% budget threshold.`,
        recommendedMinimalIntervention:
          'Inspect heap profiles, adjust Fastify body limits, trigger buffer release or restart before requesting host RAM upgrade. Requires ADR if hardware upgrade requested.',
        adrRequired: true,
      });
    } else if (
      snapshot.processRssBytes >= this.MEMORY_WARNING_THRESHOLD_BYTES
    ) {
      alerts.push({
        metric: 'memory',
        severity: 'warning',
        observedValue: snapshot.processRssBytes,
        thresholdValue: this.MEMORY_WARNING_THRESHOLD_BYTES,
        message: `Process RSS (${(snapshot.processRssBytes / 1024 / 1024).toFixed(1)} MiB) exceeds 70% warning threshold.`,
        recommendedMinimalIntervention:
          'Monitor memory growth trends and check garbage collection pause times.',
        adrRequired: false,
      });
    }

    // 2. Evaluate Database Connection Pool
    if (snapshot.dbPoolWaitAvgMs >= this.POOL_WAIT_BREACH_MS) {
      alerts.push({
        metric: 'db_pool',
        severity: 'breach',
        observedValue: snapshot.dbPoolWaitAvgMs,
        thresholdValue: this.POOL_WAIT_BREACH_MS,
        message: `Database pool queue wait (${snapshot.dbPoolWaitAvgMs} ms) breached 250ms threshold.`,
        recommendedMinimalIntervention:
          'Audit connection release in repositories, optimize slow query plans and indexes before expanding pool or spinning up read replica.',
        adrRequired: true,
      });
    } else if (
      snapshot.dbPoolWaitAvgMs >= this.POOL_WAIT_WARNING_MS ||
      snapshot.dbPoolWaitingCount > 0
    ) {
      alerts.push({
        metric: 'db_pool',
        severity: 'warning',
        observedValue: snapshot.dbPoolWaitAvgMs,
        thresholdValue: this.POOL_WAIT_WARNING_MS,
        message: `Database pool queue wait (${snapshot.dbPoolWaitAvgMs} ms) approaching latency limit.`,
        recommendedMinimalIntervention:
          'Verify connection pool release in recent transactional queries.',
        adrRequired: false,
      });
    }

    // 3. Evaluate Local Storage / Disk Quota
    const diskRatio =
      snapshot.diskTotalBytes > 0
        ? snapshot.diskUsedBytes / snapshot.diskTotalBytes
        : 0;
    if (diskRatio >= this.DISK_BREACH_RATIO) {
      alerts.push({
        metric: 'disk',
        severity: 'breach',
        observedValue: Math.round(diskRatio * 100),
        thresholdValue: Math.round(this.DISK_BREACH_RATIO * 100),
        message: `Disk storage utilization (${(diskRatio * 100).toFixed(1)}%) breached 70% threshold.`,
        recommendedMinimalIntervention:
          'Trigger retention window enforcement (OPS-005) and rotate uncompressed audit logs (OPS-006) before ordering disk expansion.',
        adrRequired: true,
      });
    } else if (diskRatio >= this.DISK_WARNING_RATIO) {
      alerts.push({
        metric: 'disk',
        severity: 'warning',
        observedValue: Math.round(diskRatio * 100),
        thresholdValue: Math.round(this.DISK_WARNING_RATIO * 100),
        message: `Disk storage utilization (${(diskRatio * 100).toFixed(1)}%) exceeds 60% warning threshold.`,
        recommendedMinimalIntervention:
          'Schedule proactive log rotation and inspect temporary scratch directories.',
        adrRequired: false,
      });
    }

    // 4. Evaluate Nightly Job Window
    if (
      snapshot.lastNightlyJobCompletionDhakaHour !== undefined &&
      snapshot.lastNightlyJobCompletionDhakaHour >= this.JOB_CUTOFF_DHAKA_HOUR
    ) {
      alerts.push({
        metric: 'job_window',
        severity: 'breach',
        observedValue: snapshot.lastNightlyJobCompletionDhakaHour,
        thresholdValue: this.JOB_CUTOFF_DHAKA_HOUR,
        message: `Nightly batch completion at ${snapshot.lastNightlyJobCompletionDhakaHour}:00 breached 04:00 Asia/Dhaka window cutoff.`,
        recommendedMinimalIntervention:
          'Tune batch chunk size and query batching before adding an asynchronous background worker process.',
        adrRequired: true,
      });
    }

    // Derive overall status
    const hasBreach = alerts.some((a) => a.severity === 'breach');
    const hasWarning = alerts.some((a) => a.severity === 'warning');
    const overallStatus: GrowthTriggerSeverity = hasBreach
      ? 'breach'
      : hasWarning
        ? 'warning'
        : 'nominal';

    return {
      evaluatedAt: new Date().toISOString(),
      overallStatus,
      alerts,
      scalingRecommended: false, // Invariant: empirical investigation & smallest measured fix precedes scaling
      governanceNote:
        'All growth decisions must name the observed bottleneck, alternatives, cost, rollback, security, and tests. Always propose smallest measured fix and ADR before adding a worker, instance, gateway, search, AI or ledger. No architecture rewritten merely from forecast.',
    };
  }

  /**
   * Validates future payment gateway webhooks (bKash/Nagad/SSLCommerz) according to
   * strict security invariants: full HMAC signature, merchant account, integer poisha currency,
   * timestamp freshness, and replay nonce deduplication.
   */
  validateFuturePaymentWebhook(
    payload: FutureGatewayWebhookPayload,
    secretKey: string,
    consumedNonces: Set<string>,
    currentTimeMs = Date.now(),
  ): WebhookValidationResult {
    // 1. Currency validation
    if (payload.currency !== 'BDT') {
      return { isValid: false, failureReason: 'INVALID_CURRENCY' };
    }

    // 2. Integer minor unit validation (no floats)
    if (!/^\d+$/.test(payload.amountMinor) || payload.amountMinor === '0') {
      return { isValid: false, failureReason: 'INVALID_AMOUNT_MINOR' };
    }

    // 3. Timestamp freshness (max 5 minutes skew: 300,000 ms)
    const skew = Math.abs(currentTimeMs - payload.timestamp);
    if (skew > 300_000) {
      return { isValid: false, failureReason: 'TIMESTAMP_EXPIRED' };
    }

    // 4. Nonce deduplication (anti-replay)
    if (consumedNonces.has(payload.nonce)) {
      return { isValid: false, failureReason: 'REPLAY_DETECTED' };
    }

    // 5. Cryptographic HMAC-SHA256 signature verification
    const canonicalString = [
      payload.gatewayName,
      payload.merchantId,
      payload.orderNumber,
      payload.paymentReference,
      payload.amountMinor,
      payload.currency,
      payload.timestamp,
      payload.nonce,
    ].join('|');

    const expectedSignature = createHmac('sha256', secretKey)
      .update(canonicalString)
      .digest('hex');

    const signatureBuffer = Buffer.from(payload.signature, 'hex');
    const expectedBuffer = Buffer.from(expectedSignature, 'hex');

    if (
      signatureBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(signatureBuffer, expectedBuffer)
    ) {
      return { isValid: false, failureReason: 'SIGNATURE_MISMATCH' };
    }

    return { isValid: true };
  }
}
