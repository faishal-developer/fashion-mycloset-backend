import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  CatchupPolicy,
  JobAttemptView,
  JobDefinition,
  JobRunStatus,
  JobRunView,
  JobScheduleInput,
  JobSchedulePatch,
  MaintenanceWindow,
  MaintenanceWindowInput,
  ManualJobInput,
  REGISTERED_JOB_CATALOG,
  RegisteredJobCatalogEntry,
  RuntimeControls,
  RuntimeControlsPatch,
  SchedulePreview,
} from './ops-004.types.js';
import { Ops004CronService } from './ops-004.cron.service.js';
import {
  buildExecutionConfigSnapshot,
  validateExecutionConfigSnapshot,
} from './jobs/snapshot-builder.js';
import { ScheduledJobRecord } from './jobs/job.types.js';

interface InMemJobRun {
  id: string;
  scheduledJobId: string;
  jobKey: string;
  occurrenceKey: string;
  configRevision: number;
  executionConfigSnapshot: Record<string, unknown>;
  triggerType: 'schedule' | 'manual' | 'recovery';
  requestedByStaffId: string | null;
  scheduledFor: Date;
  status: JobRunStatus;
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  fencingToken: string;
  nextAttemptAt: Date | null;
  checkpoint: Record<string, unknown>;
  processedCount: number;
  skippedCount: number;
  correlationId: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelRequestedAt: Date | null;
  createdAt: Date;
}

interface InMemJobAttempt {
  id: string;
  runId: string;
  attemptNumber: number;
  fencingToken: string;
  workerIdentity: string;
  startedAt: Date;
  finishedAt: Date | null;
  outcome:
    | 'running'
    | 'succeeded'
    | 'retryable_failure'
    | 'permanent_failure'
    | 'cancelled'
    | 'lease_lost';
  errorCode: string | null;
  sanitizedError: string | null;
  createdAt: Date;
}

@Injectable()
export class Ops004Service {
  private readonly logger = new Logger(Ops004Service.name);

  // In-memory state for fast testing or when DB is unconfigured
  private maintenanceWindow: MaintenanceWindow = {
    timezone: 'Asia/Dhaka',
    startHour: 3,
    endHour: 7,
    revision: 1,
    effectiveAt: new Date().toISOString(),
    etag: 'W/"mw-1"',
  };

  private runtimeControls: RuntimeControls = {
    dispatcherIntervalSeconds: 15,
    watchdogIntervalSeconds: 60,
    outboxRetryIntervalSeconds: 10,
    heavyConcurrency: 1,
    effectiveAt: new Date().toISOString(),
    etag: 'W/"rc-1"',
    revision: 1,
  };

  private inMemJobs = new Map<string, ScheduledJobRecord>();
  private inMemRuns = new Map<string, InMemJobRun>();
  private inMemAttempts = new Map<string, InMemJobAttempt[]>();

  constructor(
    private readonly db: DatabaseService,
    private readonly cronService: Ops004CronService,
  ) {
    this.seedDefaultJobs();
  }

  private seedDefaultJobs(): void {
    for (const cat of REGISTERED_JOB_CATALOG) {
      if (!this.inMemJobs.has(cat.jobKey)) {
        const now = new Date();
        const next = this.cronService.getNextOccurrences(
          cat.cronExpression,
          cat.timezone,
          1,
          now,
        );
        const job: ScheduledJobRecord = {
          id: randomUUID(),
          jobKey: cat.jobKey,
          handlerKey: cat.handlerKey,
          cronExpression: cat.cronExpression,
          timezone: cat.timezone,
          enabled: true,
          configRevision: '1',
          nextRunAt: next.utcInstants[0] ? new Date(next.utcInstants[0]) : null,
          priority: cat.priority,
          concurrencyGroup: cat.concurrencyGroup,
          timeoutSeconds: cat.timeoutSeconds,
          maxAttempts: cat.maxAttempts,
          batchSize: cat.batchSize,
          catchupPolicy: cat.catchupPolicy,
          parameters: { ...cat.parameters },
          updatedByStaffId: '00000000-0000-0000-0000-000000000001',
          updatedAt: now,
          createdAt: now,
        };
        this.inMemJobs.set(cat.jobKey, job);
      }
    }
  }

  // ==========================================
  // Maintenance Window Operations
  // ==========================================

  getMaintenanceWindow(): MaintenanceWindow {
    return { ...this.maintenanceWindow };
  }

  updateMaintenanceWindow(
    input: MaintenanceWindowInput,
    staffId: string,
  ): MaintenanceWindow {
    if (!input.reason || !input.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for updating maintenance window.',
      });
    }

    if (!this.cronService.isValidTimezone(input.timezone)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid IANA timezone: "${input.timezone}".`,
      });
    }

    if (
      !Number.isInteger(input.startHour) ||
      input.startHour < 0 ||
      input.startHour > 23
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'startHour must be an integer between 0 and 23.',
      });
    }

    if (
      !Number.isInteger(input.endHour) ||
      input.endHour < 1 ||
      input.endHour > 24
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'endHour must be an integer between 1 and 24.',
      });
    }

    if (input.startHour >= input.endHour) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'startHour must be strictly less than endHour.',
      });
    }

    const duration = input.endHour - input.startHour;
    if (duration < 1 || duration > 8) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Maintenance window duration must be between 1 and 8 hours (got ${duration} hours).`,
      });
    }

    const newRevision = this.maintenanceWindow.revision + 1;
    this.maintenanceWindow = {
      timezone: input.timezone,
      startHour: input.startHour,
      endHour: input.endHour,
      revision: newRevision,
      effectiveAt: new Date().toISOString(),
      etag: `W/"mw-${newRevision}"`,
    };

    this.logger.log(
      `Maintenance window updated to ${input.startHour}:00-${input.endHour}:00 ${input.timezone} by staff ${staffId}. Reason: ${input.reason}`,
    );

    return { ...this.maintenanceWindow };
  }

  // ==========================================
  // Runtime Controls Operations
  // ==========================================

  getRuntimeControls(): RuntimeControls {
    return { ...this.runtimeControls };
  }

  patchRuntimeControls(
    patch: RuntimeControlsPatch,
    staffId: string,
  ): RuntimeControls {
    if (!patch.reason || !patch.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for patching runtime controls.',
      });
    }

    let dispatcher = this.runtimeControls.dispatcherIntervalSeconds;
    let watchdog = this.runtimeControls.watchdogIntervalSeconds;
    let outbox = this.runtimeControls.outboxRetryIntervalSeconds;

    if (patch.dispatcherIntervalSeconds !== undefined) {
      if (
        !Number.isInteger(patch.dispatcherIntervalSeconds) ||
        patch.dispatcherIntervalSeconds < 5 ||
        patch.dispatcherIntervalSeconds > 60
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'dispatcherIntervalSeconds must be an integer between 5 and 60.',
        });
      }
      dispatcher = patch.dispatcherIntervalSeconds;
    }

    if (patch.watchdogIntervalSeconds !== undefined) {
      if (
        !Number.isInteger(patch.watchdogIntervalSeconds) ||
        patch.watchdogIntervalSeconds < 30 ||
        patch.watchdogIntervalSeconds > 300
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'watchdogIntervalSeconds must be an integer between 30 and 300.',
        });
      }
      watchdog = patch.watchdogIntervalSeconds;
    }

    if (patch.outboxRetryIntervalSeconds !== undefined) {
      if (
        !Number.isInteger(patch.outboxRetryIntervalSeconds) ||
        patch.outboxRetryIntervalSeconds < 10 ||
        patch.outboxRetryIntervalSeconds > 60
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'outboxRetryIntervalSeconds must be an integer between 10 and 60.',
        });
      }
      outbox = patch.outboxRetryIntervalSeconds;
    }

    const newRevision = this.runtimeControls.revision + 1;
    this.runtimeControls = {
      dispatcherIntervalSeconds: dispatcher,
      watchdogIntervalSeconds: watchdog,
      outboxRetryIntervalSeconds: outbox,
      heavyConcurrency: 1,
      effectiveAt: new Date().toISOString(),
      etag: `W/"rc-${newRevision}"`,
      revision: newRevision,
    };

    this.logger.log(
      `Runtime controls patched: dispatcher=${dispatcher}s, watchdog=${watchdog}s, outbox=${outbox}s by staff ${staffId}. Reason: ${patch.reason}`,
    );

    return { ...this.runtimeControls };
  }

  // ==========================================
  // Scheduled Jobs Operations
  // ==========================================

  listJobs(
    cursor?: string,
    enabled?: boolean,
  ): {
    items: JobDefinition[];
    total: number;
    nextCursor: string | null;
  } {
    const list: JobDefinition[] = [];
    const window = this.getMaintenanceWindow();

    for (const job of this.inMemJobs.values()) {
      if (enabled !== undefined && job.enabled !== enabled) {
        continue;
      }
      list.push(this.formatJobDefinition(job, window));
    }

    // Sort by priority desc, jobKey asc
    list.sort(
      (a, b) => b.priority - a.priority || a.jobKey.localeCompare(b.jobKey),
    );

    return {
      items: list,
      total: list.length,
      nextCursor: null,
    };
  }

  getJobByKey(jobKey: string): { job: JobDefinition; etag: string } {
    const job = this.inMemJobs.get(jobKey);
    if (!job) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job '${jobKey}' is not registered in the catalog.`,
      });
    }
    const window = this.getMaintenanceWindow();
    const formatted = this.formatJobDefinition(job, window);
    return {
      job: formatted,
      etag: `W/"job-${job.jobKey}-${job.configRevision}"`,
    };
  }

  previewSchedule(jobKey: string, input: JobScheduleInput): SchedulePreview {
    if (!this.inMemJobs.has(jobKey)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job '${jobKey}' is not registered in the catalog.`,
      });
    }

    const window = this.getMaintenanceWindow();
    return this.cronService.generatePreview(
      input.cronExpression,
      input.timezone,
      {
        startHour: window.startHour,
        endHour: window.endHour,
        timezone: window.timezone,
      },
    );
  }

  patchJobSchedule(
    jobKey: string,
    patch: JobSchedulePatch,
    staffId: string,
    ifMatch?: string,
  ): { job: JobDefinition; etag: string } {
    const job = this.inMemJobs.get(jobKey);
    if (!job) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job '${jobKey}' is not registered in the catalog.`,
      });
    }

    if (!patch.reason || !patch.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for patching job schedule.',
      });
    }

    // Concurrency / ETag check if provided
    const currentEtag = `W/"job-${job.jobKey}-${job.configRevision}"`;
    if (ifMatch && ifMatch !== currentEtag) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message:
          'ETag mismatch. Job configuration has been modified concurrently.',
      });
    }

    // Validate fields
    if (patch.cronExpression !== undefined) {
      if (!this.cronService.isValidCronExpression(patch.cronExpression)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid five-field minute cron expression: "${patch.cronExpression}".`,
        });
      }
      job.cronExpression = patch.cronExpression;
    }

    if (patch.timezone !== undefined) {
      if (!this.cronService.isValidTimezone(patch.timezone)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Invalid IANA timezone: "${patch.timezone}".`,
        });
      }
      job.timezone = patch.timezone;
    }

    if (patch.enabled !== undefined) {
      job.enabled = Boolean(patch.enabled);
    }

    if (patch.priority !== undefined) {
      if (
        !Number.isInteger(patch.priority) ||
        patch.priority < 0 ||
        patch.priority > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'priority must be an integer between 0 and 100.',
        });
      }
      job.priority = patch.priority;
    }

    if (patch.timeoutSeconds !== undefined) {
      if (
        !Number.isInteger(patch.timeoutSeconds) ||
        patch.timeoutSeconds < 30 ||
        patch.timeoutSeconds > 900
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'timeoutSeconds must be an integer between 30 and 900.',
        });
      }
      job.timeoutSeconds = patch.timeoutSeconds;
    }

    if (patch.maxAttempts !== undefined) {
      if (
        !Number.isInteger(patch.maxAttempts) ||
        patch.maxAttempts < 1 ||
        patch.maxAttempts > 5
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'maxAttempts must be an integer between 1 and 5.',
        });
      }
      job.maxAttempts = patch.maxAttempts;
    }

    if (patch.batchSize !== undefined) {
      if (
        !Number.isInteger(patch.batchSize) ||
        patch.batchSize < 1 ||
        patch.batchSize > 200
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'batchSize must be an integer between 1 and 200.',
        });
      }
      job.batchSize = patch.batchSize;
    }

    if (patch.catchupPolicy !== undefined) {
      if (!['skip', 'latest', 'bounded_replay'].includes(patch.catchupPolicy)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'catchupPolicy must be one of: skip, latest, bounded_replay.',
        });
      }
      job.catchupPolicy = patch.catchupPolicy;
    }

    if (patch.parameters !== undefined) {
      const bytes = Buffer.byteLength(JSON.stringify(patch.parameters), 'utf8');
      if (bytes > 2048) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Parameters payload exceeds 2048 bytes (actual: ${bytes} bytes).`,
        });
      }
      job.parameters = { ...patch.parameters };
    }

    // Increment config revision
    const nextRev = Number(job.configRevision) + 1;
    job.configRevision = String(nextRev);
    job.updatedByStaffId = staffId;
    job.updatedAt = new Date();

    // Recalculate next run
    const nextOccurrences = this.cronService.getNextOccurrences(
      job.cronExpression,
      job.timezone,
      1,
      job.updatedAt,
    );
    job.nextRunAt = nextOccurrences.utcInstants[0]
      ? new Date(nextOccurrences.utcInstants[0])
      : null;

    this.logger.log(
      `Job '${jobKey}' updated to revision ${job.configRevision} by staff ${staffId}. Reason: ${patch.reason}`,
    );

    const window = this.getMaintenanceWindow();
    const formatted = this.formatJobDefinition(job, window);
    return {
      job: formatted,
      etag: `W/"job-${job.jobKey}-${job.configRevision}"`,
    };
  }

  // ==========================================
  // Manual Job Execution & Runs
  // ==========================================

  runManualJob(
    jobKey: string,
    input: ManualJobInput,
    staffId: string,
  ): JobRunView {
    const job = this.inMemJobs.get(jobKey);
    if (!job) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job '${jobKey}' is not registered in the catalog.`,
      });
    }

    if (!input.reason || !input.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for manual job execution.',
      });
    }

    const window = this.getMaintenanceWindow();
    const now = new Date();

    // Check if current time falls within window unless override is explicitly granted
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: window.timezone,
      hour: 'numeric',
      hour12: false,
    });
    const currentHourStr = dtf.format(now);
    let currentHour = parseInt(currentHourStr, 10);
    if (currentHour === 24) currentHour = 0;

    const insideWindow =
      currentHour >= window.startHour && currentHour < window.endHour;

    if (!insideWindow && !input.overrideWindow) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Current local time ${currentHour}:00 is outside maintenance window ${window.startHour}:00-${window.endHour}:00 ${window.timezone}. Set overrideWindow=true to run now.`,
      });
    }

    // Build immutable execution configuration snapshot (15 keys, <= 4096 bytes)
    const { snapshot } = buildExecutionConfigSnapshot(job, {
      parameters: input.parameters,
    });

    const runId = randomUUID();
    const correlationId = randomUUID();

    const runRecord: InMemJobRun = {
      id: runId,
      scheduledJobId: job.id,
      jobKey: job.jobKey,
      occurrenceKey: `manual_${Date.now()}_${randomUUID().slice(0, 8)}`,
      configRevision: Number(job.configRevision),
      executionConfigSnapshot: snapshot as unknown as Record<string, unknown>,
      triggerType: 'manual',
      requestedByStaffId: staffId,
      scheduledFor: now,
      status: 'queued',
      attemptCount: 0,
      leaseOwner: null,
      leaseUntil: null,
      fencingToken: '0',
      nextAttemptAt: now,
      checkpoint: {
        step: 'enqueued',
        overrideWindow: Boolean(input.overrideWindow),
        reason: input.reason,
      },
      processedCount: 0,
      skippedCount: 0,
      correlationId,
      startedAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      createdAt: now,
    };

    this.inMemRuns.set(runId, runRecord);
    this.inMemAttempts.set(runId, []);

    this.logger.log(
      `Job '${jobKey}' manually enqueued as run ${runId} by staff ${staffId}. OverrideWindow: ${Boolean(
        input.overrideWindow,
      )}. Reason: ${input.reason}`,
    );

    return this.formatJobRunView(runRecord);
  }

  listJobRuns(options: {
    cursor?: string;
    jobKey?: string;
    status?: JobRunStatus;
    fromDate?: string;
    toDate?: string;
  }): { items: JobRunView[]; total: number; nextCursor: string | null } {
    let runs = Array.from(this.inMemRuns.values());

    if (options.jobKey) {
      runs = runs.filter((r) => r.jobKey === options.jobKey);
    }
    if (options.status) {
      runs = runs.filter((r) => r.status === options.status);
    }
    if (options.fromDate) {
      const from = new Date(options.fromDate).getTime();
      runs = runs.filter((r) => r.createdAt.getTime() >= from);
    }
    if (options.toDate) {
      const to = new Date(options.toDate).getTime();
      runs = runs.filter((r) => r.createdAt.getTime() <= to);
    }

    runs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      items: runs.map((r) => this.formatJobRunView(r)),
      total: runs.length,
      nextCursor: null,
    };
  }

  getJobRun(runId: string): JobRunView {
    const run = this.inMemRuns.get(runId);
    if (!run) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job run '${runId}' not found.`,
      });
    }
    return this.formatJobRunView(run, true);
  }

  getJobRunAttempts(
    runId: string,
    cursor?: string,
  ): { items: JobAttemptView[]; total: number; nextCursor: string | null } {
    if (!this.inMemRuns.has(runId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job run '${runId}' not found.`,
      });
    }

    const attempts = this.inMemAttempts.get(runId) ?? [];
    return {
      items: attempts.map((a) => ({
        id: a.id,
        attemptNumber: a.attemptNumber,
        startedAt: a.startedAt.toISOString(),
        finishedAt: a.finishedAt ? a.finishedAt.toISOString() : null,
        outcome: a.outcome,
        errorCode: a.errorCode,
        sanitizedError: a.sanitizedError,
      })),
      total: attempts.length,
      nextCursor: null,
    };
  }

  cancelJobRun(runId: string, reason: string, staffId: string): JobRunView {
    const run = this.inMemRuns.get(runId);
    if (!run) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job run '${runId}' not found.`,
      });
    }

    if (!reason || !reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for cancelling a job run.',
      });
    }

    if (run.status === 'succeeded' || run.status === 'failed') {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Cannot cancel job run in terminal state: '${run.status}'.`,
      });
    }

    run.cancelRequestedAt = new Date();
    // If queued, transition immediately to cancelled
    if (run.status === 'queued' || run.status === 'retry_wait') {
      run.status = 'cancelled';
      run.finishedAt = new Date();
    }
    run.checkpoint = {
      ...run.checkpoint,
      cancelReason: reason,
      cancelledByStaffId: staffId,
    };

    this.logger.log(
      `Job run ${runId} cancellation requested by staff ${staffId}. Reason: ${reason}`,
    );

    return this.formatJobRunView(run, true);
  }

  retryJobRun(runId: string, reason: string, staffId: string): JobRunView {
    const run = this.inMemRuns.get(runId);
    if (!run) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Job run '${runId}' not found.`,
      });
    }

    if (!reason || !reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for retrying a job run.',
      });
    }

    if (run.status !== 'failed' && run.status !== 'cancelled') {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Only failed or cancelled job runs can be retried (current status: '${run.status}').`,
      });
    }

    // Retrying uses the FROZEN original snapshot without creating a duplicate run identity
    validateExecutionConfigSnapshot(run.executionConfigSnapshot);

    run.status = 'queued';
    run.finishedAt = null;
    run.nextAttemptAt = new Date();
    run.cancelRequestedAt = null;
    run.checkpoint = {
      ...run.checkpoint,
      retriedAt: new Date().toISOString(),
      retryReason: reason,
      retriedByStaffId: staffId,
    };

    this.logger.log(
      `Job run ${runId} re-enqueued for retry by staff ${staffId}. Reason: ${reason}`,
    );

    return this.formatJobRunView(run, true);
  }

  // ==========================================
  // Private Formatters
  // ==========================================

  private formatJobDefinition(
    job: ScheduledJobRecord,
    window: MaintenanceWindow,
  ): JobDefinition {
    const next = this.cronService.getNextOccurrences(
      job.cronExpression,
      job.timezone,
      5,
    );

    return {
      id: job.id,
      jobKey: job.jobKey,
      handlerKey: job.handlerKey,
      cronExpression: job.cronExpression,
      timezone: job.timezone,
      enabled: job.enabled,
      configRevision: Number(job.configRevision),
      nextRunAt: job.nextRunAt ? job.nextRunAt.toISOString() : null,
      priority: job.priority,
      concurrencyGroup: job.concurrencyGroup,
      timeoutSeconds: job.timeoutSeconds,
      maxAttempts: job.maxAttempts,
      batchSize: job.batchSize,
      catchupPolicy: job.catchupPolicy,
      parameters: { ...job.parameters },
      effectiveWindow: {
        timezone: window.timezone,
        startHour: window.startHour,
        endHour: window.endHour,
      },
      nextOccurrences: next.utcInstants,
    };
  }

  private formatJobRunView(
    run: InMemJobRun,
    includeDetail: boolean = false,
  ): JobRunView {
    const progress: Record<string, unknown> = {
      step: run.checkpoint['step'] ?? 'unknown',
    };

    if (includeDetail) {
      progress['checkpoint'] = run.checkpoint;
      progress['snapshotRevision'] = run.configRevision;
      progress['handlerKey'] =
        run.executionConfigSnapshot['handler_key'] ?? run.jobKey;
    }

    return {
      id: run.id,
      jobKey: run.jobKey,
      status: run.status,
      triggerType: run.triggerType,
      scheduledFor: run.scheduledFor.toISOString(),
      attemptCount: run.attemptCount,
      processedCount: run.processedCount,
      skippedCount: run.skippedCount,
      startedAt: run.startedAt ? run.startedAt.toISOString() : null,
      finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
      nextAttemptAt: run.nextAttemptAt ? run.nextAttemptAt.toISOString() : null,
      cancelRequestedAt: run.cancelRequestedAt
        ? run.cancelRequestedAt.toISOString()
        : null,
      correlationId: run.correlationId,
      configRevision: run.configRevision,
      progress,
    };
  }
}
