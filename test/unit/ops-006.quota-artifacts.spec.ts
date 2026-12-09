import { describe, it, expect, beforeEach } from 'vitest';
import {
  Ops006Service,
  ExpiredArtifactsJobHandler,
  LogStorageAuditJobHandler,
} from '../../src/modules/operations/ops-006.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';
import type { JobExecutionContext } from '../../src/modules/operations/jobs/job.types.js';

describe('OPS-006: Expired Artifacts, Log/Storage Byte Caps and Quota Degradation Unit Tests', () => {
  let ops006Service: Ops006Service;
  let expiredArtifactsHandler: ExpiredArtifactsJobHandler;
  let logStorageAuditHandler: LogStorageAuditJobHandler;

  beforeEach(() => {
    const mockDb = {
      isConfigured: () => false,
      query: async () => ({ rows: [] }),
    } as unknown as DatabaseService;
    ops006Service = new Ops006Service(mockDb);
    expiredArtifactsHandler = new ExpiredArtifactsJobHandler(ops006Service);
    logStorageAuditHandler = new LogStorageAuditJobHandler(ops006Service);
  });

  describe('Storage Capacity & Quota Degradation', () => {
    it('reports NORMAL degradation level at default 40% usage', () => {
      const status = ops006Service.getCapacityStatus();
      expect(status.level).toBe('NORMAL');
      expect(status.percentage).toBe(40);
      expect(status.allowHeavyExports).toBe(true);
      expect(status.allowOptionalIntake).toBe(true);
      expect(status.allowOrders).toBe(true);
      expect(status.alertMessage).toBeNull();
    });

    it('transitions to WARNING at 70% usage', () => {
      ops006Service.setSimulatedStorage(100, 72); // 72%
      const status = ops006Service.getCapacityStatus();
      expect(status.level).toBe('WARNING');
      expect(status.allowHeavyExports).toBe(true);
      expect(status.allowOrders).toBe(true);
      expect(status.alertMessage).toContain('Storage warning (>= 70%)');
    });

    it('transitions to DEFERRED at 80% usage and blocks heavy exports', () => {
      ops006Service.setSimulatedStorage(100, 83); // 83%
      const status = ops006Service.getCapacityStatus();
      expect(status.level).toBe('DEFERRED');
      expect(status.allowHeavyExports).toBe(false);
      expect(status.allowOptionalIntake).toBe(true);
      expect(status.allowOrders).toBe(true);

      expect(() => ops006Service.assertCanAcceptHeavyExport()).toThrow(
        DomainException,
      );
      try {
        ops006Service.assertCanAcceptHeavyExport();
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.CAPACITY_LIMIT);
      }
    });

    it('transitions to CRITICAL at 90% usage and blocks optional intake', () => {
      ops006Service.setSimulatedStorage(100, 92); // 92%
      const status = ops006Service.getCapacityStatus();
      expect(status.level).toBe('CRITICAL');
      expect(status.allowHeavyExports).toBe(false);
      expect(status.allowOptionalIntake).toBe(false);
      expect(status.allowOrders).toBe(true);

      expect(() => ops006Service.assertCanAcceptOptionalIntake()).toThrow(
        DomainException,
      );
      try {
        ops006Service.assertCanAcceptOptionalIntake();
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.CAPACITY_LIMIT);
      }
    });

    it('transitions to EXHAUSTED at 100% usage and halts orders with controlled 503', () => {
      ops006Service.setSimulatedStorage(100, 100); // 100%
      const status = ops006Service.getCapacityStatus();
      expect(status.level).toBe('EXHAUSTED');
      expect(status.allowOrders).toBe(false);

      expect(() => ops006Service.assertCanAcceptOrders()).toThrow(
        DomainException,
      );
      try {
        ops006Service.assertCanAcceptOrders();
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.SERVICE_UNAVAILABLE);
      }
    });
  });

  describe('Expired Artifacts Cleanup', () => {
    it('prunes OTP challenge secrets for verified/expired challenges while preserving challenge records', () => {
      const summary = ops006Service.cleanupExpiredArtifacts();
      expect(summary.prunedOtpChallenges).toBe(2);

      // otp-1 (verified) and otp-2 (expired) have their secrets redacted
      const otp1 = ops006Service.getOtpChallenge('otp-1');
      expect(otp1?.secretHash).toBeNull();
      expect(otp1?.otpCode).toBeNull();
      expect(otp1?.recipient).toBe('+8801700000001');

      const otp2 = ops006Service.getOtpChallenge('otp-2');
      expect(otp2?.secretHash).toBeNull();
      expect(otp2?.otpCode).toBeNull();

      // otp-3 (pending, active) retains its secret
      const otp3 = ops006Service.getOtpChallenge('otp-3');
      expect(otp3?.secretHash).toBe('hash-secret-999999');
    });

    it('purges abandoned guest carts older than 30 days while preserving converted carts and linked orders', () => {
      const summary = ops006Service.cleanupExpiredArtifacts();
      expect(summary.expiredGuestCarts).toBe(1);
      expect(summary.preservedLinkedCarts).toBe(1);

      // Abandoned guest cart deleted
      expect(ops006Service.getCart('cart-abandoned-guest')).toBeUndefined();

      // Converted guest cart preserved
      const converted = ops006Service.getCart('cart-converted-guest');
      expect(converted).toBeDefined();
      expect(converted?.orderId).toBe('order-linked-uuid-1');

      // Active guest cart preserved
      expect(ops006Service.getCart('cart-active-guest')).toBeDefined();
    });

    it('marks report exports older than 24 hours as expired', () => {
      const summary = ops006Service.cleanupExpiredArtifacts();
      expect(summary.expiredReportFiles).toBe(1);

      const oldReport = ops006Service.getReportFile('report-old');
      expect(oldReport?.status).toBe('expired');

      const freshReport = ops006Service.getReportFile('report-fresh');
      expect(freshReport?.status).toBe('ready');
    });
  });

  describe('Log Storage & Rotation Audit', () => {
    it('rotates oldest log segments when total exceeds 200 MiB and preserves security audit segments', () => {
      // Initially 22 chunks = 220 MiB (exceeding 200 MiB)
      expect(ops006Service.getLogSegmentsCount()).toBe(22);

      const summary = ops006Service.executeLogStorageAudit();
      expect(summary.rotatedSegments).toBe(2); // 2 segments rotated (20 MiB freed -> 200 MiB)
      expect(summary.auditEventsPreserved).toBe(1); // Security audit segment preserved
      expect(ops006Service.getLogSegmentsCount()).toBe(20);
    });
  });

  describe('Job Handlers Integration', () => {
    it('ExpiredArtifactsJobHandler runs executeChunk and updates checkpoint', async () => {
      const mockContext: JobExecutionContext = {
        runId: 'run-expired-artifacts-1',
        jobKey: 'expired_artifacts',
        handlerKey: 'expired_artifacts',
        workerId: 'worker-1',
        correlationId: 'corr-1',
        fencingToken: '1',
        batchSize: 200,
        parameters: {},
        checkpoint: {},
        isCancellationRequested: () => false,
      };

      const result = await expiredArtifactsHandler.executeChunk(mockContext);
      expect(result.isFinished).toBe(true);
      expect(result.checkpoint).toHaveProperty('summary');
      expect(result.checkpoint).toHaveProperty('lastRunAt');
    });

    it('LogStorageAuditJobHandler runs executeChunk and updates checkpoint', async () => {
      const mockContext: JobExecutionContext = {
        runId: 'run-log-audit-1',
        jobKey: 'log_storage_audit',
        handlerKey: 'log_storage_audit',
        workerId: 'worker-1',
        correlationId: 'corr-2',
        fencingToken: '1',
        batchSize: 200,
        parameters: {},
        checkpoint: {},
        isCancellationRequested: () => false,
      };

      const result = await logStorageAuditHandler.executeChunk(mockContext);
      expect(result.isFinished).toBe(true);
      expect(result.checkpoint).toHaveProperty('summary');
      expect(result.checkpoint).toHaveProperty('lastRunAt');
    });
  });
});
