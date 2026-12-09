import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Ops007Service } from '../../src/modules/operations/ops-007.service.js';
import { Ops006Service } from '../../src/modules/operations/ops-006.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';
import { LAUNCH_OPERATIONAL_LIMITS_CEILINGS } from '../../src/modules/operations/ops-007.types.js';

describe('OPS-007: Operational Settings, Incidents, Audit & Triggers (Unit)', () => {
  let service: Ops007Service;
  let mockDb: any;
  let mockOps006Service: any;

  beforeEach(() => {
    mockDb = {
      isConfigured: () => false,
      query: async () => ({ rows: [] }),
    };

    mockOps006Service = {
      getCapacityStatus: () => ({
        level: 'NORMAL',
        totalBytes: 1073741824,
        usedBytes: 536870912,
        freeBytes: 536870912,
        utilizationPercent: 50,
      }),
    };

    service = new Ops007Service(
      mockDb as DatabaseService,
      mockOps006Service as Ops006Service,
    );
  });

  describe('1. Operational Limits (Tighten Only, Security Floor Invariant)', () => {
    it('initializes with launch default ceilings', () => {
      const limits = service.getOperationalLimits();
      expect(limits.schemaVersion).toBe(1);
      expect(limits.revision).toBe(1);
      expect(limits.limits).toEqual(LAUNCH_OPERATIONAL_LIMITS_CEILINGS);
      expect(limits.deploymentOwned.maxDatabasePool).toBe(5);
    });

    it('allows tightening limits within 1..launchCeiling', async () => {
      const updated = await service.updateOperationalLimits(
        {
          schemaVersion: 1,
          limits: {
            registrationContactPer15Min: 2, // tightened from 3
            loginIdentifierFailuresPer15Min: 3, // tightened from 5
            cartContextPerMinute: 30, // tightened from 60
          },
          reason: 'Tightened abuse floors under DDoS alert',
        },
        { role: 'owner' },
        randomUUID(),
      );

      expect(updated.revision).toBe(2);
      expect(updated.limits.registrationContactPer15Min).toBe(2);
      expect(updated.limits.loginIdentifierFailuresPer15Min).toBe(3);
      expect(updated.limits.cartContextPerMinute).toBe(30);
      expect(updated.reason).toBe('Tightened abuse floors under DDoS alert');
    });

    it('rejects loosening limits beyond launch ceiling with 422 VALIDATION_FAILED', async () => {
      await expect(
        service.updateOperationalLimits(
          {
            schemaVersion: 1,
            limits: {
              registrationContactPer15Min: 4, // Ceiling is 3
            },
            reason: 'Attempted loosening',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);

      try {
        await service.updateOperationalLimits(
          {
            schemaVersion: 1,
            limits: {
              cartContextPerMinute: 100, // Ceiling is 60
            },
            reason: 'Attempted loosening',
          },
          { role: 'owner' },
        );
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.message).toContain('Cannot loosen operational limit');
      }
    });

    it('rejects values less than 1 or non-integers', async () => {
      await expect(
        service.updateOperationalLimits(
          {
            schemaVersion: 1,
            limits: {
              placementContextPerMinute: 0,
            },
            reason: 'Invalid 0 limit',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);

      await expect(
        service.updateOperationalLimits(
          {
            schemaVersion: 1,
            limits: {
              quoteContextPerMinute: 3.5 as any,
            },
            reason: 'Invalid decimal limit',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });

    it('rejects unknown limit keys', async () => {
      await expect(
        service.updateOperationalLimits(
          {
            schemaVersion: 1,
            limits: {
              unknownHackerLimit: 50,
            } as any,
            reason: 'Injected key',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });

    it('requires a non-empty reason for operational limits update', async () => {
      await expect(
        service.updateOperationalLimits(
          {
            schemaVersion: 1,
            limits: {
              adminStaffPerMinute: 30,
            },
            reason: '   ',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });
  });

  describe('2. Logging Policy & Ephemeral Debug <= 30min', () => {
    it('initializes with default production policy', () => {
      const policy = service.getLoggingPolicy();
      expect(policy.globalLevel).toBe('info');
      expect(policy.successfulReadSampleRate).toBe(0.05);
      expect(policy.slowRequestMs).toBe(1000);
      expect(policy.slowQueryMs).toBe(200);
      expect(policy.retentionDays).toBe(7);
      expect(policy.byteCap).toBe(209715200);
      expect(policy.quietHours.enabled).toBe(true);
      expect(policy.quietHours.start).toBe('23:00');
      expect(policy.quietHours.end).toBe('06:00');
    });

    it('allows setting debug for a module with valid debugExpiresAt <= 30 min', async () => {
      const validExpiry = new Date(Date.now() + 25 * 60 * 1000).toISOString(); // 25 min
      const updated = await service.updateLoggingPolicy(
        {
          globalLevel: 'info',
          moduleLevels: {
            orders: {
              level: 'debug',
              debugExpiresAt: validExpiry,
            },
          },
          reason: 'Investigating checkout latency spike',
        },
        { role: 'owner' },
        randomUUID(),
      );

      expect(updated.moduleLevels.orders.level).toBe('debug');
      expect(updated.moduleLevels.orders.debugExpiresAt).toBe(validExpiry);
      expect(service.getEffectiveLogLevel('orders')).toBe('debug');
    });

    it('rejects debug without debugExpiresAt with 422 VALIDATION_FAILED', async () => {
      await expect(
        service.updateLoggingPolicy(
          {
            globalLevel: 'info',
            moduleLevels: {
              orders: {
                level: 'debug',
              },
            },
            reason: 'Permanent debug attempt',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });

    it('rejects debug with debugExpiresAt > 30 minutes in the future', async () => {
      const excessiveExpiry = new Date(
        Date.now() + 45 * 60 * 1000,
      ).toISOString(); // 45 min
      try {
        await service.updateLoggingPolicy(
          {
            globalLevel: 'info',
            moduleLevels: {
              catalog: {
                level: 'debug',
                debugExpiresAt: excessiveExpiry,
              },
            },
            reason: 'Over-extended debug session',
          },
          { role: 'owner' },
        );
        expect.unreachable('Should have thrown');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.message).toContain('cannot exceed 30 minutes');
      }
    });

    it('automatically falls back to globalLevel when debugExpiresAt has elapsed', async () => {
      // 1 minute in the future
      const shortExpiry = new Date(Date.now() + 1000).toISOString();
      await service.updateLoggingPolicy(
        {
          globalLevel: 'info',
          moduleLevels: {
            marketing: {
              level: 'debug',
              debugExpiresAt: shortExpiry,
            },
          },
          reason: 'Short debug',
        },
        { role: 'owner' },
      );

      expect(service.getEffectiveLogLevel('marketing')).toBe('debug');

      // Simulate time passage by setting debugExpiresAt in past
      const pastExpiry = new Date(Date.now() - 5000).toISOString();
      (
        service as any
      ).loggingPolicyState.moduleLevels.marketing.debugExpiresAt = pastExpiry;

      // Without background cron, effective log level must fall back to globalLevel!
      expect(service.getEffectiveLogLevel('marketing')).toBe('info');
    });

    it('rejects unknown modules or invalid thresholds', async () => {
      await expect(
        service.updateLoggingPolicy(
          {
            globalLevel: 'info',
            moduleLevels: {
              nonExistentModule: { level: 'info' },
            } as any,
            reason: 'Unknown module',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);

      await expect(
        service.updateLoggingPolicy(
          {
            globalLevel: 'info',
            slowRequestMs: 50, // min is 100
            reason: 'Too low',
          },
          { role: 'owner' },
        ),
      ).rejects.toThrowError(DomainException);
    });
  });

  describe('3. Diagnostics Logs & Path Injection Defense', () => {
    it('accepts approved log sources', () => {
      const logs = service.getSanitizedLogs({ source: 'backend-app' });
      expect(logs.items.length).toBeGreaterThan(0);
      expect(logs.items[0].service).toBeDefined();
    });

    it('rejects unapproved log sources with 422 VALIDATION_FAILED', () => {
      try {
        service.getSanitizedLogs({ source: 'unauthorized-source' });
        expect.unreachable('Should fail');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.message).toContain('Invalid log source');
      }
    });

    it('strictly forbids path traversal attempts (e.g. ../../etc/passwd)', () => {
      try {
        service.getSanitizedLogs({ source: '../../etc/passwd' });
        expect.unreachable('Should fail');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
      }
    });

    it('rejects log query window greater than 24 hours', () => {
      const from = new Date('2026-11-01T00:00:00Z').toISOString();
      const to = new Date('2026-11-02T01:00:00Z').toISOString(); // 25 hours
      try {
        service.getSanitizedLogs({ source: 'backend-app', from, to });
        expect.unreachable('Should fail');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.message).toContain('cannot exceed 24 hours');
      }
    });

    it('appends and redacts diagnostic log entries', () => {
      service.appendLogEntry({
        timestamp: new Date().toISOString(),
        severity: 'info',
        service: 'backend-app',
        module: 'orders',
        code: 'ORDER_SUBMITTED',
        requestId: randomUUID(),
        messageRedacted: 'Order submitted with password123\nnewline injection',
      });

      const logs = service.getSanitizedLogs({
        source: 'backend-app',
        limit: 1,
      });
      expect(logs.items[0].messageRedacted).not.toContain('\n');
    });
  });

  describe('4. Error Groups & Incident Tracking', () => {
    it('records and deduplicates repeated error incidents', async () => {
      const incidentData = {
        service: 'backend',
        module: 'orders',
        errorCode: 'CHECKOUT_PAYMENT_FAILED',
        severity: 'error' as const,
        sample: {
          orderId: randomUUID(),
          password: 'SecretPassword123!',
          phone: '+8801711111111',
          attemptCount: 1,
        },
      };

      const group1 = await service.recordIncident(incidentData);
      expect(group1.occurrenceCount).toBe(1);
      expect(group1.status).toBe('open');
      expect((group1.sampleRedacted as any).password).toBe('[REDACTED]');
      expect((group1.sampleRedacted as any).phone).toBe('[REDACTED]');

      // Duplicate occurrence
      const group2 = await service.recordIncident(incidentData);
      expect(group2.id).toBe(group1.id);
      expect(group2.occurrenceCount).toBe(2);
    });

    it('patches error group status and assignment without counter rewrite', async () => {
      const incident = await service.recordIncident({
        service: 'backend',
        module: 'fulfillment',
        errorCode: 'COURIER_SYNC_TIMEOUT',
        severity: 'warn',
        sample: { attempt: 3 },
      });

      const staffId = randomUUID();
      const patched = await service.patchErrorGroup(
        incident.id,
        {
          status: 'resolved',
          assignedStaffId: staffId,
          reason: 'Manual courier reconciliation completed',
        },
        { role: 'operations_lead' },
        staffId,
      );

      expect(patched.status).toBe('resolved');
      expect(patched.resolvedAt).not.toBeNull();
      expect(patched.assignedStaffId).toBe(staffId);
      expect(patched.occurrenceCount).toBe(1); // Counter preserved!
    });
  });

  describe('5. Technical § 15.5 Alert Triggers & Quiet Window Bypass', () => {
    it('triggers backup_overdue when backup is older than 26 hours (bypasses quiet window)', async () => {
      // 28 hours ago
      const overdueBackup = new Date(
        Date.now() - 28 * 3600 * 1000,
      ).toISOString();
      service.setMockLastBackupAt(overdueBackup);

      const alerts = await service.evaluateAlertTriggers();
      const backupAlert = alerts.find((a) => a.trigger === 'backup_overdue');

      expect(backupAlert).toBeDefined();
      expect(backupAlert?.severity).toBe('critical');
      expect(backupAlert?.quietWindowBypassed).toBe(true);
      expect(backupAlert?.runbookUrl).toBe('runbooks/backup-recovery.md');
      expect(backupAlert?.active).toBe(true);
    });

    it('triggers critical_job_late when job is late (bypasses quiet window)', async () => {
      service.setMockCriticalJobLate('nightly_reconciliation');

      const alerts = await service.evaluateAlertTriggers();
      const jobAlert = alerts.find((a) => a.trigger === 'critical_job_late');

      expect(jobAlert).toBeDefined();
      expect(jobAlert?.severity).toBe('critical');
      expect(jobAlert?.quietWindowBypassed).toBe(true);
    });

    it('triggers inventory_mismatch alert (bypasses quiet window)', async () => {
      service.setMockInventoryMismatch(true);

      const alerts = await service.evaluateAlertTriggers();
      const invAlert = alerts.find((a) => a.trigger === 'inventory_mismatch');

      expect(invAlert).toBeDefined();
      expect(invAlert?.severity).toBe('critical');
      expect(invAlert?.quietWindowBypassed).toBe(true);
    });

    it('triggers storage_pressure (critical at >= 90%, warning at 80%)', async () => {
      // Set storage to 92%
      mockOps006Service.getCapacityStatus = () => ({
        level: 'CRITICAL',
        totalBytes: 1000,
        usedBytes: 920,
        freeBytes: 80,
        utilizationPercent: 92,
      });

      const alerts = await service.evaluateAlertTriggers();
      const storageAlert = alerts.find((a) => a.trigger === 'storage_pressure');

      expect(storageAlert).toBeDefined();
      expect(storageAlert?.severity).toBe('critical');
      expect(storageAlert?.quietWindowBypassed).toBe(true);
    });

    it('triggers low_volume_checkout_failure after >= 3 checkout failures in 15m', async () => {
      service.recordCheckoutFailure();
      service.recordCheckoutFailure();
      let alerts = await service.evaluateAlertTriggers();
      expect(
        alerts.find((a) => a.trigger === 'low_volume_checkout_failure'),
      ).toBeUndefined();

      // Third failure triggers alert
      service.recordCheckoutFailure();
      alerts = await service.evaluateAlertTriggers();
      const checkoutAlert = alerts.find(
        (a) => a.trigger === 'low_volume_checkout_failure',
      );
      expect(checkoutAlert).toBeDefined();
      expect(checkoutAlert?.severity).toBe('error');
    });

    it('suppresses non-critical alerts in quiet window while critical alerts bypass', async () => {
      // Mock in quiet window
      service.isInQuietWindow = () => true;

      // 1. Warning storage (non-critical)
      mockOps006Service.getCapacityStatus = () => ({
        level: 'WARNING',
        totalBytes: 1000,
        usedBytes: 820,
        freeBytes: 180,
        utilizationPercent: 82,
      });

      // 2. Critical backup
      service.setMockLastBackupAt(
        new Date(Date.now() - 30 * 3600 * 1000).toISOString(),
      );

      const alerts = await service.evaluateAlertTriggers();

      const warningStorageAlert = alerts.find(
        (a) => a.trigger === 'storage_pressure',
      );
      const criticalBackupAlert = alerts.find(
        (a) => a.trigger === 'backup_overdue',
      );

      // Warning storage alert is suppressed (active: false)
      expect(warningStorageAlert?.active).toBe(false);
      // Critical backup alert bypasses quiet window (active: true)
      expect(criticalBackupAlert?.active).toBe(true);
    });
  });

  describe('6. Operations Summary Response', () => {
    it('returns sanitized operations summary with zero secret leaks', async () => {
      const summary = await service.getOperationsSummary();

      expect(summary.observedAt).toBeDefined();
      expect(summary.capacityState).toBe('NORMAL');
      expect(summary.memory.heapUsedBytes).toBeGreaterThan(0);
      expect(summary.storage.utilizationPercent).toBe(50);
      expect(summary.databasePool.total).toBe(5);
      expect(summary.cache.hitRatio).toBeGreaterThan(0);

      // Verify NO env or DB secrets
      const json = JSON.stringify(summary);
      expect(json).not.toContain('DATABASE_URL');
      expect(json).not.toContain('postgres://');
      expect(json).not.toContain('password');
      expect(json).not.toContain('JWT_SECRET');
    });
  });
});
