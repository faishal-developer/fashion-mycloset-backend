import { describe, it, expect, beforeEach } from 'vitest';
import { Ops004CronService } from '../../src/modules/operations/ops-004.cron.service.js';
import { Ops004Service } from '../../src/modules/operations/ops-004.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('OPS-004: Schedules, Maintenance Window and Runtime Controls Unit Tests', () => {
  let cronService: Ops004CronService;
  let opsService: Ops004Service;

  beforeEach(() => {
    cronService = new Ops004CronService();
    const mockDb = {
      isConfigured: () => false,
      query: async () => ({ rows: [] }),
    } as unknown as DatabaseService;
    opsService = new Ops004Service(mockDb, cronService);
  });

  describe('5-Field Cron Parser and Calculator', () => {
    it('validates standard 5-field minute cron expressions', () => {
      expect(cronService.isValidCronExpression('0 3 * * *')).toBe(true);
      expect(cronService.isValidCronExpression('20 3 * * *')).toBe(true);
      expect(cronService.isValidCronExpression('0 6 * * 0')).toBe(true);
      expect(cronService.isValidCronExpression('*/15 * * * *')).toBe(true);
      expect(cronService.isValidCronExpression('1-5 4 * * 1-5')).toBe(true);
    });

    it('rejects invalid cron expressions', () => {
      expect(cronService.isValidCronExpression('')).toBe(false);
      expect(cronService.isValidCronExpression('* * * *')).toBe(false); // 4 fields
      expect(cronService.isValidCronExpression('* * * * * *')).toBe(false); // 6 fields
      expect(cronService.isValidCronExpression('60 * * * *')).toBe(false); // minute 60
      expect(cronService.isValidCronExpression('* 25 * * *')).toBe(false); // hour 25
      expect(cronService.isValidCronExpression('* * 32 * *')).toBe(false); // dom 32
      expect(cronService.isValidCronExpression('* * * 13 *')).toBe(false); // month 13
      expect(cronService.isValidCronExpression('* * * * 7')).toBe(false); // dow 7
      expect(cronService.isValidCronExpression('abc * * * *')).toBe(false);
    });

    it('validates IANA timezones', () => {
      expect(cronService.isValidTimezone('Asia/Dhaka')).toBe(true);
      expect(cronService.isValidTimezone('UTC')).toBe(true);
      expect(cronService.isValidTimezone('America/New_York')).toBe(true);
      expect(cronService.isValidTimezone('Europe/London')).toBe(true);
      expect(cronService.isValidTimezone('Invalid/TimeZone')).toBe(false);
      expect(cronService.isValidTimezone('')).toBe(false);
    });

    it('computes next 5 occurrences deterministically in target timezone', () => {
      const fixedBase = new Date('2026-11-01T00:00:00.000Z');
      const res = cronService.getNextOccurrences(
        '0 3 * * *',
        'Asia/Dhaka',
        5,
        fixedBase,
      );

      expect(res.utcInstants).toHaveLength(5);
      expect(res.localStrings).toHaveLength(5);
      // Dhaka is UTC+6, so 03:00 Dhaka is 21:00 UTC previous day
      for (const localStr of res.localStrings) {
        expect(localStr).toContain('03:00:00 Asia/Dhaka');
      }
    });

    it('generates schedule preview and detects hours outside maintenance window', () => {
      const preview = cronService.generatePreview(
        '0 14 * * *', // 14:00 Dhaka
        'Asia/Dhaka',
        { startHour: 3, endHour: 7, timezone: 'Asia/Dhaka' },
        new Date('2026-11-01T00:00:00.000Z'),
      );

      expect(preview.valid).toBe(true);
      expect(preview.nextOccurrences).toHaveLength(5);
      expect(preview.warnings.length).toBeGreaterThan(0);
      expect(preview.warnings[0]).toContain(
        'outside the configured maintenance window',
      );
      expect(preview.estimatedDependencyState.windowOverlap).toBe(false);
    });

    it('generates schedule preview with zero warnings for inside-window schedules', () => {
      const preview = cronService.generatePreview(
        '30 4 * * *', // 04:30 Dhaka
        'Asia/Dhaka',
        { startHour: 3, endHour: 7, timezone: 'Asia/Dhaka' },
        new Date('2026-11-01T00:00:00.000Z'),
      );

      expect(preview.valid).toBe(true);
      expect(preview.warnings).toHaveLength(0);
      expect(preview.estimatedDependencyState.windowOverlap).toBe(true);
    });
  });

  describe('Maintenance Window Management', () => {
    it('retrieves default maintenance window 03:00-07:00 Asia/Dhaka', () => {
      const window = opsService.getMaintenanceWindow();
      expect(window.timezone).toBe('Asia/Dhaka');
      expect(window.startHour).toBe(3);
      expect(window.endHour).toBe(7);
      expect(window.revision).toBe(1);
      expect(window.etag).toBe('W/"mw-1"');
    });

    it('updates maintenance window with valid parameters and increments revision', () => {
      const updated = opsService.updateMaintenanceWindow(
        {
          timezone: 'Asia/Dhaka',
          startHour: 2,
          endHour: 6,
          reason: 'Adjusting window earlier for seasonal catalog refresh',
        },
        '00000000-0000-0000-0000-000000000001',
      );

      expect(updated.startHour).toBe(2);
      expect(updated.endHour).toBe(6);
      expect(updated.revision).toBe(2);
      expect(updated.etag).toBe('W/"mw-2"');
    });

    it('rejects window where startHour >= endHour or duration exceeds 8 hours', () => {
      expect(() =>
        opsService.updateMaintenanceWindow(
          {
            timezone: 'Asia/Dhaka',
            startHour: 5,
            endHour: 5,
            reason: 'Zero duration',
          },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).toThrow(DomainException);

      expect(() =>
        opsService.updateMaintenanceWindow(
          {
            timezone: 'Asia/Dhaka',
            startHour: 1,
            endHour: 11, // 10 hours
            reason: 'Excessive duration',
          },
          '00000000-0000-0000-0000-000000000001',
        ),
      ).toThrow(DomainException);
    });
  });

  describe('Runtime Controls Management', () => {
    it('retrieves default runtime controls with fixed heavyConcurrency 1', () => {
      const controls = opsService.getRuntimeControls();
      expect(controls.dispatcherIntervalSeconds).toBe(15);
      expect(controls.watchdogIntervalSeconds).toBe(60);
      expect(controls.outboxRetryIntervalSeconds).toBe(10);
      expect(controls.heavyConcurrency).toBe(1);
      expect(controls.revision).toBe(1);
      expect(controls.etag).toBe('W/"rc-1"');
    });

    it('patches runtime controls within safe bounds', () => {
      const patched = opsService.patchRuntimeControls(
        {
          dispatcherIntervalSeconds: 30,
          watchdogIntervalSeconds: 120,
          outboxRetryIntervalSeconds: 20,
          reason: 'Reducing polling frequency during daytime load',
        },
        '00000000-0000-0000-0000-000000000001',
      );

      expect(patched.dispatcherIntervalSeconds).toBe(30);
      expect(patched.watchdogIntervalSeconds).toBe(120);
      expect(patched.outboxRetryIntervalSeconds).toBe(20);
      expect(patched.heavyConcurrency).toBe(1);
      expect(patched.revision).toBe(2);
      expect(patched.etag).toBe('W/"rc-2"');
    });

    it('rejects runtime controls exceeding safe lower or upper bounds', () => {
      // Dispatcher must be 5..60
      expect(() =>
        opsService.patchRuntimeControls(
          { dispatcherIntervalSeconds: 2, reason: 'Too fast' },
          'staff-1',
        ),
      ).toThrow(DomainException);

      expect(() =>
        opsService.patchRuntimeControls(
          { dispatcherIntervalSeconds: 70, reason: 'Too slow' },
          'staff-1',
        ),
      ).toThrow(DomainException);

      // Watchdog must be 30..300
      expect(() =>
        opsService.patchRuntimeControls(
          { watchdogIntervalSeconds: 10, reason: 'Too fast' },
          'staff-1',
        ),
      ).toThrow(DomainException);

      // Outbox retry must be 10..60
      expect(() =>
        opsService.patchRuntimeControls(
          { outboxRetryIntervalSeconds: 5, reason: 'Too fast' },
          'staff-1',
        ),
      ).toThrow(DomainException);
    });
  });

  describe('Catalog Job Registrations & Schedule Modifications', () => {
    it('seeds and lists all 10 registered catalog jobs', () => {
      const { items, total } = opsService.listJobs();
      expect(total).toBe(10);
      expect(items).toHaveLength(10);

      const keys = items.map((j) => j.jobKey);
      expect(keys).toContain('cod_review');
      expect(keys).toContain('daily_rollup');
      expect(keys).toContain('rankings');
      expect(keys).toContain('backup');
      expect(keys).toContain('backup_verify');
      expect(keys).toContain('retention');
      expect(keys).toContain('expired_artifacts');
      expect(keys).toContain('sitemap');
      expect(keys).toContain('log_storage_audit');
      expect(keys).toContain('restore_drill');
    });

    it('retrieves single job definition with next 5 occurrences and ETag', () => {
      const { job, etag } = opsService.getJobByKey('backup');
      expect(job.jobKey).toBe('backup');
      expect(job.concurrencyGroup).toBe('maintenance');
      expect(job.nextOccurrences).toHaveLength(5);
      expect(etag).toBe('W/"job-backup-1"');
    });

    it('patches job schedule, increments config revision and updates nextRunAt', () => {
      const { job, etag } = opsService.patchJobSchedule(
        'retention',
        {
          cronExpression: '45 5 * * *',
          batchSize: 150,
          reason: 'Shift retention cleanup 15 minutes later',
        },
        '00000000-0000-0000-0000-000000000001',
      );

      expect(job.cronExpression).toBe('45 5 * * *');
      expect(job.batchSize).toBe(150);
      expect(job.configRevision).toBe(2);
      expect(etag).toBe('W/"job-retention-2"');
    });

    it('rejects patch when If-Match ETag mismatches', () => {
      expect(() =>
        opsService.patchJobSchedule(
          'retention',
          {
            batchSize: 100,
            reason: 'Stale update',
          },
          'staff-1',
          'W/"job-retention-stale"',
        ),
      ).toThrow(DomainException);
    });
  });

  describe('Manual Execution, Cancellation and Retries', () => {
    it('enqueues a manual job with immutable snapshot when overrideWindow is true', () => {
      const run = opsService.runManualJob(
        'cod_review',
        {
          reason: 'Ad-hoc settlement check after manual courier sync',
          overrideWindow: true,
        },
        '00000000-0000-0000-0000-000000000001',
      );

      expect(run.jobKey).toBe('cod_review');
      expect(run.status).toBe('queued');
      expect(run.triggerType).toBe('manual');
      expect(run.progress['step']).toBe('enqueued');
    });

    it('cancels an enqueued job run cooperatively', () => {
      const run = opsService.runManualJob(
        'daily_rollup',
        {
          reason: 'Trigger run to cancel',
          overrideWindow: true,
        },
        'staff-1',
      );

      const cancelled = opsService.cancelJobRun(
        run.id,
        'No longer needed, test completed',
        'staff-1',
      );

      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelRequestedAt).not.toBeNull();
    });

    it('retries a cancelled job run reusing frozen original snapshot without duplicating run id', () => {
      const run = opsService.runManualJob(
        'rankings',
        {
          reason: 'Run to cancel and retry',
          overrideWindow: true,
        },
        'staff-1',
      );

      const cancelled = opsService.cancelJobRun(
        run.id,
        'Cancelled for retry test',
        'staff-1',
      );
      expect(cancelled.status).toBe('cancelled');

      const retried = opsService.retryJobRun(
        run.id,
        'Retrying after system check',
        'staff-1',
      );
      expect(retried.id).toBe(run.id); // Same run identity!
      expect(retried.status).toBe('queued');
      expect(retried.progress['checkpoint']).toHaveProperty(
        'retryReason',
        'Retrying after system check',
      );
    });

    it('rejects retrying a queued or running job run', () => {
      const run = opsService.runManualJob(
        'backup',
        {
          reason: 'Test run',
          overrideWindow: true,
        },
        'staff-1',
      );

      expect(() =>
        opsService.retryJobRun(run.id, 'Illegal retry while queued', 'staff-1'),
      ).toThrow(DomainException);
    });
  });
});
