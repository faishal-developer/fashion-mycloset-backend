import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  Ops010Service,
  BackupJobHandler,
  BackupVerifyJobHandler,
} from '../../src/modules/operations/ops-010.service.js';
import { Ops007Service } from '../../src/modules/operations/ops-007.service.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('Ops010Service (Unit)', () => {
  let ops010Service: Ops010Service;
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
  });

  describe('1. Encrypted Off-Host Backup Creation (Technical §17.1)', () => {
    it('creates an encrypted backup with AES-256-GCM and verifies upload checksum', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      expect(backup.id).toBeDefined();
      expect(backup.backupKey).toMatch(/^backup_\d+_[a-f0-9]+$/);
      expect(backup.encrypted).toBe(true); // Must satisfy CHECK (encrypted = TRUE)
      expect(backup.status).toBe('verified');
      expect(backup.checksum).toBeDefined();
      expect(backup.byteSize).toBeGreaterThan(0);
      expect(backup.uploadedAt).toBeDefined();
      expect(backup.verifiedAt).toBeDefined();
      expect(backup.mediaManifest.itemsCount).toBeGreaterThan(0);

      // Verify audit event recorded
      expect(mockOps007Service.recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'backup.verified' }),
      );
    });

    it('enforces secret isolation: encryption key and credentials are never in backup record or view', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      const view = await ops010Service.getBackupById(backup.id);

      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain('password');
      expect(serialized).not.toContain('secret');
      expect(serialized).not.toContain('encryptionKey');
      expect(serialized).not.toContain('AWS_SECRET_ACCESS_KEY');
      expect(view.storageTarget).toBe(
        `external://primary-offhost/backups/${backup.backupKey}`,
      );
    });
  });

  describe('2. Post-Upload Verification (Technical §17.1)', () => {
    it('verifies archive readability and valid schema header', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: false,
      });
      expect(backup.status).toBe('uploaded');
      expect(backup.verifiedAt).toBeNull();

      const verified = await ops010Service.verifyBackup(backup.id);
      expect(verified.status).toBe('verified');
      expect(verified.verifiedAt).toBeDefined();
      expect(verified.restoreResult?.verificationPassed).toBe(true);
    });

    it('fails verification and marks backup as failed when checksum is corrupted', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: false,
      });
      const storage = ops010Service.getStorageAdapter();

      // Corrupt the uploaded archive bytes in storage
      await storage.putObject(
        backup.backupKey,
        Buffer.from('corrupted_archive_data'),
      );

      await expect(ops010Service.verifyBackup(backup.id)).rejects.toMatchObject(
        {
          code: DOMAIN_ERROR_CODES.INTERNAL_ERROR,
        },
      );

      const failedBackup = await ops010Service.getBackupById(backup.id);
      expect(failedBackup.status).toBe('failed');
      expect(failedBackup.sanitizedRestoreResult?.verificationPassed).toBe(
        false,
      );
    });
  });

  describe('3. Cancellation & Window Cutoff Handling', () => {
    it('safely aborts backup when cancellation is requested, preserving previous recovery points', async () => {
      // 1. Establish verified baseline recovery point
      const baseline = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      expect(baseline.status).toBe('verified');

      // 2. Run second backup with cancellation flag
      await expect(
        ops010Service.createBackup(null, {
          isCancellationRequested: () => true,
        }),
      ).rejects.toMatchObject({
        code: DOMAIN_ERROR_CODES.CONFLICT,
      });

      // 3. Baseline verified recovery point remains untouched and verified
      const baselineCheck = await ops010Service.getBackupById(baseline.id);
      expect(baselineCheck.status).toBe('verified');
    });
  });

  describe('4. Retention Pruning & Protected Floor (ERD Rules)', () => {
    it('prunes expired backups but preserves the last verified recovery point', async () => {
      // Create older verified backup that is expired
      const oldVerified = await ops010Service.createBackup(null, {
        autoVerify: true,
        retentionDays: -1, // Expired yesterday
      });

      // Create old failed backup
      const oldFailed = await ops010Service.createBackup(null, {
        autoVerify: false,
        retentionDays: -1,
      });
      await ops010Service.abortBackup(oldFailed.id, 'Timeout');

      // Run prune
      const pruneResult = await ops010Service.pruneExpiredBackups();

      // Old failed backup is pruned (expired)
      const failedCheck = await ops010Service.getBackupById(oldFailed.id);
      expect(failedCheck.status).toBe('expired');

      // CRITICAL PROTECTED FLOOR: The only verified backup MUST NOT be pruned!
      const verifiedCheck = await ops010Service.getBackupById(oldVerified.id);
      expect(verifiedCheck.status).toBe('verified'); // PRESERVED!
      expect(pruneResult.preservedLastVerifiedId).toBe(oldVerified.id);
    });
  });

  describe('5. Registered Job Handlers', () => {
    it('BackupJobHandler executes chunk and finishes with verified backup checkpoint', async () => {
      const handler = new BackupJobHandler(ops010Service);
      const mockContext: any = {
        runId: 'job-run-123',
        isCancellationRequested: () => false,
      };

      const result = await handler.executeChunk(mockContext);
      expect(result.isFinished).toBe(true);
      expect(result.processedCount).toBe(1);
      expect(result.checkpoint.backupId).toBeDefined();

      const backup = await ops010Service.getBackupById(
        result.checkpoint.backupId,
      );
      expect(backup.status).toBe('verified');
      expect(backup.jobRunId).toBe('job-run-123');
    });

    it('BackupVerifyJobHandler executes chunk and verifies unverified uploaded backups', async () => {
      const unverified = await ops010Service.createBackup(null, {
        autoVerify: false,
      });
      expect(unverified.status).toBe('uploaded');

      const handler = new BackupVerifyJobHandler(ops010Service);
      const mockContext: any = {
        runId: 'verify-run-456',
        isCancellationRequested: () => false,
      };

      const result = await handler.executeChunk(mockContext);
      expect(result.isFinished).toBe(true);
      expect(result.checkpoint.verifiedBackupId).toBe(unverified.id);

      const verified = await ops010Service.getBackupById(unverified.id);
      expect(verified.status).toBe('verified');
    });
  });
});
