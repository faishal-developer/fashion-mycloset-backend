import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');
const repoRoot = resolve(backendRoot, '..');

describe('REL-005: Deploy, Migration, Rollback Runbooks and Alert Policies (Unit)', () => {
  describe('1. Production Runbook Artifact Existence and Completeness', () => {
    it('verifies deployment and migration runbook exists with required operational sections', () => {
      const candidatePaths = [
        resolve(backendRoot, 'docs/runbooks/deploy-and-migration.md'),
        resolve(repoRoot, 'docs/runbooks/deploy-and-migration.md'),
      ];
      const runbookPath = candidatePaths.find((p) => existsSync(p)) ?? candidatePaths[0];
      expect(existsSync(runbookPath)).toBe(true);

      const content = readFileSync(runbookPath, 'utf8');

      // Key procedural requirements
      expect(content).toContain('Pre-Deployment Verification');
      expect(content).toContain(
        'Engage Controlled Maintenance Window (OPS-008)',
      );
      expect(content).toContain('Execute Database Migrations');
      expect(content).toContain('Internal Readiness Probe');
      expect(content).toContain('Critical Path Smoke Tests');
      expect(content).toContain('Controlled Reopen');
      expect(content).toContain('Post-Deployment Telemetry Observation');
      expect(content).toContain('releases/previous');
    });

    it('verifies rollback and recovery runbook exists with required recovery sections', () => {
      const candidatePaths = [
        resolve(backendRoot, 'docs/runbooks/rollback-and-reopen.md'),
        resolve(repoRoot, 'docs/runbooks/rollback-and-reopen.md'),
      ];
      const runbookPath = candidatePaths.find((p) => existsSync(p)) ?? candidatePaths[0];
      expect(existsSync(runbookPath)).toBe(true);

      const content = readFileSync(runbookPath, 'utf8');

      // Key procedural requirements
      expect(content).toContain('Incident Detection & Rollback Criteria');
      expect(content).toContain('Fast Application Rollback (Code Revert)');
      expect(content).toContain(
        'Database Restore Procedure (OPS-011 Isolated Recovery)',
      );
      expect(content).toContain('Quarantine External Side Effects');
      expect(content).toContain('Execute Restore Drill to Sandbox');
      expect(content).toContain('Controlled Reopen & Owner Notification');
    });
  });

  describe('2. Alert Trigger & Threshold Policies', () => {
    interface BackupRun {
      completedAt: Date;
      status: 'verified' | 'failed';
    }

    interface ScheduledJobStatus {
      jobKey: string;
      lastSuccessAt: Date;
      intervalMinutes: number;
    }

    const evaluateBackupAlert = (
      lastBackup: BackupRun | null,
      now: Date,
    ): { alert: boolean; severity?: string; reason?: string } => {
      if (!lastBackup || lastBackup.status !== 'verified') {
        return {
          alert: true,
          severity: 'CRITICAL',
          reason: 'No verified backup exists',
        };
      }
      const ageHours =
        (now.getTime() - lastBackup.completedAt.getTime()) / (1000 * 60 * 60);
      if (ageHours > 26) {
        return {
          alert: true,
          severity: 'HIGH',
          reason: `Backup is overdue (${Math.round(ageHours)} hours old, threshold is 26h)`,
        };
      }
      return { alert: false };
    };

    const evaluateJobOverdueAlert = (
      job: ScheduledJobStatus,
      now: Date,
    ): { alert: boolean; severity?: string } => {
      const overdueMinutes =
        (now.getTime() - job.lastSuccessAt.getTime()) / (1000 * 60) -
        job.intervalMinutes;
      if (overdueMinutes > 60) {
        return { alert: true, severity: 'HIGH' };
      }
      return { alert: false };
    };

    it('triggers HIGH alert when latest backup is older than 26 hours', () => {
      const now = new Date('2026-11-02T12:00:00Z');
      const freshBackup: BackupRun = {
        completedAt: new Date('2026-11-02T02:00:00Z'), // 10h old
        status: 'verified',
      };
      expect(evaluateBackupAlert(freshBackup, now).alert).toBe(false);

      const overdueBackup: BackupRun = {
        completedAt: new Date('2026-11-01T08:00:00Z'), // 28h old (> 26h threshold)
        status: 'verified',
      };
      const alert = evaluateBackupAlert(overdueBackup, now);
      expect(alert.alert).toBe(true);
      expect(alert.severity).toBe('HIGH');
      expect(alert.reason).toMatch(/overdue.*28 hours old/i);
    });

    it('triggers CRITICAL alert when no verified backup exists', () => {
      const now = new Date();
      const failedBackup: BackupRun = {
        completedAt: new Date(),
        status: 'failed',
      };
      const alert = evaluateBackupAlert(failedBackup, now);
      expect(alert.alert).toBe(true);
      expect(alert.severity).toBe('CRITICAL');
    });

    it('triggers alert when a critical job is overdue by > 60 minutes', () => {
      const now = new Date('2026-11-02T12:00:00Z');
      const job: ScheduledJobStatus = {
        jobKey: 'daily_analytics_rollup',
        lastSuccessAt: new Date('2026-11-02T09:00:00Z'), // 180 min ago
        intervalMinutes: 60, // Expected every 60 min -> 120 min overdue (> 60m)
      };

      const alert = evaluateJobOverdueAlert(job, now);
      expect(alert.alert).toBe(true);
      expect(alert.severity).toBe('HIGH');
    });
  });

  describe('3. Quiet Window Bypass and Secret Redaction Policies', () => {
    const isQuietHourDhaka = (date: Date): boolean => {
      // Dhaka is UTC+6
      const dhakaHour = (date.getUTCHours() + 6) % 24;
      // Quiet window: 00:00 - 06:00
      return dhakaHour >= 0 && dhakaHour < 6;
    };

    const shouldDispatchImmediately = (
      severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
      date: Date,
    ): boolean => {
      // CRITICAL alerts always bypass quiet window; non-critical are buffered during quiet window
      if (severity === 'CRITICAL') return true;
      return !isQuietHourDhaka(date);
    };

    it('bypasses quiet window for CRITICAL incident alerts at any hour', () => {
      // 03:00 Dhaka time (21:00 UTC previous day)
      const quietTime = new Date('2026-11-02T21:00:00Z');
      expect(isQuietHourDhaka(quietTime)).toBe(true);

      // Non-critical alert is suppressed during quiet hours
      expect(shouldDispatchImmediately('MEDIUM', quietTime)).toBe(false);

      // CRITICAL alert immediately bypasses quiet window
      expect(shouldDispatchImmediately('CRITICAL', quietTime)).toBe(true);
    });

    it('scrubs database connection strings, bearer tokens, and secrets from alert notifications', () => {
      const rawAlert =
        'Incident: Database connection failed. Details: postgresql://admin:SuperSecretPass123@db.internal:5432/clothmart?ssl=true. Auth: Bearer eyJhbGciOiJIUzI1Ni...';

      const sanitizeAlert = (text: string): string => {
        return text
          .replace(/postgresql:\/\/[^@]+@/g, 'postgresql://[REDACTED]@')
          .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [REDACTED]');
      };

      const sanitized = sanitizeAlert(rawAlert);
      expect(sanitized).not.toContain('SuperSecretPass123');
      expect(sanitized).not.toContain('eyJhbGciOiJIUzI1Ni');
      expect(sanitized).toContain(
        'postgresql://[REDACTED]@db.internal:5432/clothmart?ssl=true',
      );
      expect(sanitized).toContain('Bearer [REDACTED]');
    });
  });
});
