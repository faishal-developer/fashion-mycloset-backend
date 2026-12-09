import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Param,
  Query,
  Body,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { Ops004Service } from './ops-004.service.js';
import type {
  JobAttemptView,
  JobDefinition,
  JobRunStatus,
  JobRunView,
  JobScheduleInput,
  JobSchedulePatch,
  MaintenanceWindow,
  MaintenanceWindowInput,
  ManualJobInput,
  RuntimeControls,
  RuntimeControlsPatch,
  SchedulePreview,
} from './ops-004.types.js';

@Controller('admin/jobs')
@UseGuards(StaffAuthGuard)
export class JobsAdminController {
  constructor(private readonly opsService: Ops004Service) { }

  /**
   * GET /api/v1/admin/jobs
   * Lists registered job catalog entries with their current definitions.
   * Access: S:jobs.view
   */
  @Get()
  @RequirePermissions('jobs.view')
  listJobs(
    @Query('cursor') cursor?: string,
    @Query('enabled') enabledStr?: string,
  ): { data: JobDefinition[]; total: number; nextCursor: string | null } {
    const enabled =
      enabledStr !== undefined ? enabledStr === 'true' : undefined;
    const res = this.opsService.listJobs(cursor, enabled);
    return {
      data: res.items,
      total: res.total,
      nextCursor: res.nextCursor,
    };
  }

  // =========================================================================
  // LITERAL ROUTES: MUST BE DECLARED BEFORE ANY :jobKey PARAMETERIZED ROUTES
  // =========================================================================

  /**
   * GET /api/v1/admin/jobs/window
   * Retrieves current maintenance window configuration and ETag.
   * Access: S:jobs.view
   */
  @Get('window')
  @RequirePermissions('jobs.view')
  getMaintenanceWindow(
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: MaintenanceWindow } {
    const window = this.opsService.getMaintenanceWindow();
    reply.header('ETag', window.etag);
    return { data: window };
  }

  /**
   * PUT /api/v1/admin/jobs/window
   * Updates maintenance window configuration.
   * Access: S:jobs.manage
   */
  @Put('window')
  @RequirePermissions('jobs.manage')
  updateMaintenanceWindow(
    @Body() input: MaintenanceWindowInput,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: MaintenanceWindow } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const updated = this.opsService.updateMaintenanceWindow(input, staffId);
    reply.header('ETag', updated.etag);
    return { data: updated };
  }

  /**
   * GET /api/v1/admin/jobs/runtime-controls
   * Retrieves current lightweight runtime controls and fixed concurrency.
   * Access: S:jobs.view
   */
  @Get('runtime-controls')
  @RequirePermissions('jobs.view')
  getRuntimeControls(
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: RuntimeControls } {
    const controls = this.opsService.getRuntimeControls();
    reply.header('ETag', controls.etag);
    return { data: controls };
  }

  /**
   * PATCH /api/v1/admin/jobs/runtime-controls
   * Patches runtime dispatcher and watchdog intervals within safe bounds.
   * Access: S:jobs.manage
   */
  @Patch('runtime-controls')
  @RequirePermissions('jobs.manage')
  patchRuntimeControls(
    @Body() patch: RuntimeControlsPatch,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: RuntimeControls } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const updated = this.opsService.patchRuntimeControls(patch, staffId);
    reply.header('ETag', updated.etag);
    return { data: updated };
  }

  // =========================================================================
  // PARAMETERIZED ROUTES (:jobKey)
  // =========================================================================

  /**
   * GET /api/v1/admin/jobs/:jobKey
   * Retrieves detail of a registered job definition including next 5 occurrences.
   * Access: S:jobs.view
   */
  @Get(':jobKey')
  @RequirePermissions('jobs.view')
  getJobByKey(
    @Param('jobKey') jobKey: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: JobDefinition } {
    const { job, etag } = this.opsService.getJobByKey(jobKey);
    reply.header('ETag', etag);
    return { data: job };
  }

  /**
   * POST /api/v1/admin/jobs/:jobKey/schedule-preview
   * Generates a preview of future occurrences without persisting any changes.
   * Access: S:jobs.view
   */
  @Post(':jobKey/schedule-preview')
  @RequirePermissions('jobs.view')
  @HttpCode(HttpStatus.OK)
  previewSchedule(
    @Param('jobKey') jobKey: string,
    @Body() input: JobScheduleInput,
  ): { data: SchedulePreview } {
    const preview = this.opsService.previewSchedule(jobKey, input);
    return { data: preview };
  }

  /**
   * PATCH /api/v1/admin/jobs/:jobKey
   * Updates job schedule parameters, incrementing config revision for future enqueues.
   * Access: S:jobs.manage
   */
  @Patch(':jobKey')
  @RequirePermissions('jobs.manage')
  patchJobSchedule(
    @Param('jobKey') jobKey: string,
    @Body() patch: JobSchedulePatch,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: JobDefinition } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const { job, etag } = this.opsService.patchJobSchedule(
      jobKey,
      patch,
      staffId,
      ifMatch,
    );
    reply.header('ETag', etag);
    return { data: job };
  }

  /**
   * POST /api/v1/admin/jobs/:jobKey/run
   * Enqueues a manual job execution occurrence with immutable snapshot.
   * Access: S:jobs.execute
   * Status: 202 Accepted
   */
  @Post(':jobKey/run')
  @RequirePermissions('jobs.execute')
  @HttpCode(HttpStatus.ACCEPTED)
  runManualJob(
    @Param('jobKey') jobKey: string,
    @Body() input: ManualJobInput,
    @Req() req: AuthenticatedStaffRequest,
  ): { data: JobRunView } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const run = this.opsService.runManualJob(jobKey, input, staffId);
    return { data: run };
  }
}

@Controller('admin/job-runs')
@UseGuards(StaffAuthGuard)
export class JobRunsAdminController {
  constructor(private readonly opsService: Ops004Service) { }

  /**
   * GET /api/v1/admin/job-runs
   * Lists job execution runs with filtering options.
   * Access: S:jobs.view
   */
  @Get()
  @RequirePermissions('jobs.view')
  listJobRuns(
    @Query('cursor') cursor?: string,
    @Query('jobKey') jobKey?: string,
    @Query('status') status?: JobRunStatus,
    @Query('from') fromDate?: string,
    @Query('to') toDate?: string,
  ): { data: JobRunView[]; total: number; nextCursor: string | null } {
    const res = this.opsService.listJobRuns({
      cursor,
      jobKey,
      status,
      fromDate,
      toDate,
    });
    return {
      data: res.items,
      total: res.total,
      nextCursor: res.nextCursor,
    };
  }

  /**
   * GET /api/v1/admin/job-runs/:runId
   * Retrieves single job run detail with progress/checkpoint info.
   * Access: S:jobs.view
   */
  @Get(':runId')
  @RequirePermissions('jobs.view')
  getJobRun(@Param('runId') runId: string): { data: JobRunView } {
    const run = this.opsService.getJobRun(runId);
    return { data: run };
  }

  /**
   * GET /api/v1/admin/job-runs/:runId/attempts
   * Lists execution attempts for a job run.
   * Access: S:jobs.view
   */
  @Get(':runId/attempts')
  @RequirePermissions('jobs.view')
  getJobRunAttempts(
    @Param('runId') runId: string,
    @Query('cursor') cursor?: string,
  ): { data: JobAttemptView[]; total: number; nextCursor: string | null } {
    const res = this.opsService.getJobRunAttempts(runId, cursor);
    return {
      data: res.items,
      total: res.total,
      nextCursor: res.nextCursor,
    };
  }

  /**
   * POST /api/v1/admin/job-runs/:runId/cancel
   * Requests cooperative cancellation of an enqueued or running job.
   * Access: S:jobs.execute
   * Status: 202 Accepted
   */
  @Post(':runId/cancel')
  @RequirePermissions('jobs.execute')
  @HttpCode(HttpStatus.ACCEPTED)
  cancelJobRun(
    @Param('runId') runId: string,
    @Body('reason') reason: string,
    @Req() req: AuthenticatedStaffRequest,
  ): { data: JobRunView } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const run = this.opsService.cancelJobRun(runId, reason, staffId);
    return { data: run };
  }

  /**
   * POST /api/v1/admin/job-runs/:runId/retry
   * Re-enqueues a failed or cancelled job run using its original frozen snapshot.
   * Access: S:jobs.execute
   * Status: 202 Accepted
   */
  @Post(':runId/retry')
  @RequirePermissions('jobs.execute')
  @HttpCode(HttpStatus.ACCEPTED)
  retryJobRun(
    @Param('runId') runId: string,
    @Body('reason') reason: string,
    @Req() req: AuthenticatedStaffRequest,
  ): { data: JobRunView } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const run = this.opsService.retryJobRun(runId, reason, staffId);
    return { data: run };
  }
}
