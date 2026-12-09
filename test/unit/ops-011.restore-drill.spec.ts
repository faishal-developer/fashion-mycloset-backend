import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Ops010Service } from '../../src/modules/operations/ops-010.service.js';
import { Ops011Service } from '../../src/modules/operations/ops-011.service.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('Ops011Service (Unit)', () => {
  let ops010Service: Ops010Service;
  let ops011Service: Ops011Service;
  let mockDb: any;
  let mockOps007Service: any;

  beforeEach(() => {
    mockDb = {
      isConfigured: () => false,
      query: vi.fn().mockResolvedValue({ rows: [] }),
    };
    mockOps007Service = {
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
    };

    ops010Service = new Ops010Service(mockDb, mockOps007Service);
    ops011Service = new Ops011Service(mockDb, ops010Service, mockOps007Service);
  });

  describe('1. Isolated Sandbox Restore Drill Execution (Technical §17.3)', () => {
    it('successfully rehearses isolated restore on a verified backup and verifies control totals', async () => {
      // Setup verified backup
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      expect(backup.status).toBe('verified');

      const drillResult = await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: 'operator-123',
        reason:
          'Quarterly isolated restore rehearsal and side-effect dedup drill',
      });

      expect(drillResult.drillId).toBeDefined();
      expect(drillResult.backupId).toBe(backup.id);
      expect(drillResult.status).toBe('succeeded');
      expect(drillResult.readabilityStatus).toBe('healthy');
      expect(drillResult.targetDatabase).toContain('sandbox://');
      expect(drillResult.discrepancies).toEqual([]);

      // Control totals verified
      expect(drillResult.controlTotals.ordersCount).toBeGreaterThan(0);
      expect(drillResult.controlTotals.totalOrderAmountMinor).toBeGreaterThan(
        0,
      );
      expect(drillResult.controlTotals.inventorySkusCount).toBeGreaterThan(0);
      expect(drillResult.controlTotals.staffRolesCount).toBeGreaterThan(0);
      expect(drillResult.controlTotals.checksumVerified).toBe(true);

      // Audit event emitted
      expect(mockOps007Service.recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'backup.restore_drill_completed',
          resourceIdentity: backup.backupKey,
        }),
      );
    });

    it('enforces side-effect pausing and source deduplication proof (Technical §17.3)', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      const drillResult = await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: 'operator-audit',
        reason: 'Protected recovery rehearsal',
      });

      const sideEffects = drillResult.sideEffectReconciliation;
      expect(sideEffects.pausedEffectsCount).toBe(4);
      expect(sideEffects.pausedEffectsList).toEqual([
        'outbox_notifications',
        'sms_otp',
        'payment_refunds',
        'courier_booking',
      ]);
      expect(sideEffects.blindReplayBlockedCount).toBeGreaterThan(0);
      expect(sideEffects.dedupProofVerified).toBe(true);
      expect(sideEffects.reconciledOrdersCount).toBe(
        drillResult.controlTotals.ordersCount,
      );
    });

    it('measures realistic RPO and RTO metrics', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      const drillResult = await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: 'operator-456',
        reason: 'RTO and RPO validation',
      });

      expect(drillResult.measuredRtoMinutes).toBeGreaterThanOrEqual(1);
      expect(drillResult.measuredRtoMinutes).toBeLessThanOrEqual(60); // Must be well within the <= 4 hours target
      expect(drillResult.measuredRpoHours).toBeGreaterThanOrEqual(0);
      expect(drillResult.measuredRpoHours).toBeLessThanOrEqual(24); // Must be within <= 24 hours target
    });

    it('persists restored_test_at and restore_result in backup record', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      expect(backup.restoredTestAt).toBeNull();

      const drillResult = await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: 'operator-789',
        reason: 'Persistence test',
      });

      const updatedBackup = await ops010Service.getBackupById(backup.id);
      expect(updatedBackup.restoredTestAt).toBe(drillResult.restoredAt);
      expect(updatedBackup.sanitizedRestoreResult).toBeDefined();
      expect((updatedBackup.sanitizedRestoreResult as any).drillId).toBe(
        drillResult.drillId,
      );
    });
  });

  describe('2. Invariants & Safety Enforcement', () => {
    it('strictly rejects restore drill on an unverified backup (status = uploaded)', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: false,
      });
      expect(backup.status).toBe('uploaded');

      await expect(
        ops011Service.runRestoreDrill({
          backupId: backup.id,
          operatorId: 'operator-1',
          reason: 'Test unverified backup rejection',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.VALIDATION_FAILED,
      });
    });

    it('strictly rejects restore drill when backup ID does not exist', async () => {
      await expect(
        ops011Service.runRestoreDrill({
          backupId: 'non-existent-backup-id',
          operatorId: 'operator-1',
          reason: 'Test non-existent backup',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.NOT_FOUND,
      });
    });

    it('strictly forbids running restore drills against a live production database URI', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      await expect(
        ops011Service.runRestoreDrill({
          backupId: backup.id,
          targetDatabaseUri:
            'postgresql://clothmart_prod_user:secret@live-primary-db:5432/clothmart_production',
          operatorId: 'rogue-operator',
          reason: 'Dangerous attempt against live DB',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.PERMISSION_DENIED,
      });
    });

    it('fails safely if archive checksum mismatch is detected in storage', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      const storage = ops010Service.getStorageAdapter();

      // Tamper storage payload
      await storage.putObject(
        backup.backupKey,
        Buffer.from('tampered_backup_bytes'),
      );

      await expect(
        ops011Service.runRestoreDrill({
          backupId: backup.id,
          operatorId: 'operator-1',
          reason: 'Tampered storage retrieval test',
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.INTERNAL_ERROR,
      });
    });

    it('does not leak database credentials, passwords, or encryption keys in the drill result', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      const drillResult = await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: 'operator-leak-check',
        reason: 'Credential leak safety check',
      });

      const serialized = JSON.stringify(drillResult);
      expect(serialized).not.toContain('password');
      expect(serialized).not.toContain('BACKUP_ENCRYPTION_KEY');
      expect(serialized).not.toContain('secret');
      expect(serialized).not.toContain('aws_access_key');
    });
  });

  describe('3. Restore Drill Metadata Retrieval', () => {
    it('retrieves previously recorded drill result', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      const drillResult = await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: 'operator-1',
        reason: 'Initial drill',
      });

      const retrieved = await ops011Service.getRestoreDrillResult(backup.id);
      expect(retrieved.drillId).toBe(drillResult.drillId);
      expect(retrieved.backupId).toBe(backup.id);
      expect(retrieved.status).toBe('succeeded');
    });

    it('throws 404 NOT_FOUND if no restore drill has been performed for the backup', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      await expect(
        ops011Service.getRestoreDrillResult(backup.id),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.NOT_FOUND,
      });
    });
  });
});
