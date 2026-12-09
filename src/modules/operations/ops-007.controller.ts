import {
  Controller,
  Get,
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
import { Ops007Service } from './ops-007.service.js';
import type {
  ErrorGroupPatch,
  ErrorGroupView,
  LoggingPolicy,
  LoggingPolicyInput,
  OperationalLimits,
  OperationalLimitsInput,
  OperationView,
  OperationsSummary,
  SanitizedLogEntry,
  AuditEventView,
} from './ops-007.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

// =========================================================================
// 1. OPERATIONS CONTROLLER (/admin/operations)
// =========================================================================

@Controller('admin/operations')
@UseGuards(StaffAuthGuard)
export class OperationsAdminController {
  constructor(private readonly opsService: Ops007Service) { }

  /**
   * GET /admin/operations/summary
   * Access: S:diagnostics.view
   * Note: Defined BEFORE :operationId literal route priority.
   */
  @Get('summary')
  @RequirePermissions('diagnostics.view')
  async getSummary(): Promise<OperationsSummary> {
    return this.opsService.getOperationsSummary();
  }

  /**
   * GET /admin/operations/:operationId
   * Access: Origin permission evaluated dynamically based on the operation aggregate type.
   */
  @Get(':operationId')
  async getOperationStatus(
    @Param('operationId') operationId: string,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<OperationView> {
    if (!req.staffAuthority) {
      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Staff authority required',
      });
    }

    return this.opsService.getOperationStatus(operationId, req.staffAuthority);
  }
}

// =========================================================================
// 2. SETTINGS CONTROLLER (/admin/settings)
// =========================================================================

@Controller('admin/settings')
@UseGuards(StaffAuthGuard)
export class SettingsAdminController {
  constructor(private readonly opsService: Ops007Service) { }

  /**
   * GET /admin/settings/operational-limits
   * Access: S:settings.view
   */
  @Get('operational-limits')
  @RequirePermissions('settings.view')
  getOperationalLimits(@Res({ passthrough: true }) res: FastifyReply): OperationalLimits {
    const limits = this.opsService.getOperationalLimits();
    res.header('ETag', `W/"operational-limits-rev-${limits.revision}"`);
    return limits;
  }

  /**
   * PUT /admin/settings/operational-limits
   * Access: S:settings.manage
   */
  @Put('operational-limits')
  @RequirePermissions('settings.manage')
  async updateOperationalLimits(
    @Body() body: OperationalLimitsInput,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<OperationalLimits> {
    const current = this.opsService.getOperationalLimits();

    if (ifMatch) {
      const cleanIfMatch = ifMatch.replace(/^W\//, '').replace(/"/g, '');
      const expected = `operational-limits-rev-${current.revision}`;
      if (cleanIfMatch !== expected && cleanIfMatch !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: 'If-Match header does not match current operational limits revision.',
        });
      }
    }

    const actorSnapshot = {
      staffId: req.staffId,
      role: req.staffAuthority?.roleCode,
      user: req.user,
    };

    const updated = await this.opsService.updateOperationalLimits(
      body,
      actorSnapshot,
      req.staffId,
    );

    res.header('ETag', `W/"operational-limits-rev-${updated.revision}"`);
    return updated;
  }

  /**
   * GET /admin/settings/logging
   * Access: S:diagnostics.view
   */
  @Get('logging')
  @RequirePermissions('diagnostics.view')
  getLoggingPolicy(@Res({ passthrough: true }) res: FastifyReply): LoggingPolicy {
    const policy = this.opsService.getLoggingPolicy();
    res.header('ETag', `W/"logging-policy-rev-${policy.revision}"`);
    return policy;
  }

  /**
   * PUT /admin/settings/logging
   * Access: S:diagnostics.manage
   */
  @Put('logging')
  @RequirePermissions('diagnostics.manage')
  async updateLoggingPolicy(
    @Body() body: LoggingPolicyInput,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<LoggingPolicy> {
    const current = this.opsService.getLoggingPolicy();

    if (ifMatch) {
      const cleanIfMatch = ifMatch.replace(/^W\//, '').replace(/"/g, '');
      const expected = `logging-policy-rev-${current.revision}`;
      if (cleanIfMatch !== expected && cleanIfMatch !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: 'If-Match header does not match current logging policy revision.',
        });
      }
    }

    const actorSnapshot = {
      staffId: req.staffId,
      role: req.staffAuthority?.roleCode,
      user: req.user,
    };

    const updated = await this.opsService.updateLoggingPolicy(
      body,
      actorSnapshot,
      req.staffId,
    );

    res.header('ETag', `W/"logging-policy-rev-${updated.revision}"`);
    return updated;
  }
}

// =========================================================================
// 3. ERRORS CONTROLLER (/admin/errors)
// =========================================================================

@Controller('admin/errors')
@UseGuards(StaffAuthGuard)
export class ErrorsAdminController {
  constructor(private readonly opsService: Ops007Service) { }

  /**
   * GET /admin/errors
   * Access: S:diagnostics.view
   */
  @Get()
  @RequirePermissions('diagnostics.view')
  async listErrors(
    @Query('cursor') cursor?: string,
    @Query('limit') limitStr?: string,
    @Query('status') status?: string,
    @Query('severity') severity?: string,
    @Query('module') module?: string,
    @Query('code') code?: string,
  ): Promise<{ data: ErrorGroupView[]; nextCursor: string | null }> {
    const limit = limitStr ? parseInt(limitStr, 10) : 20;
    const res = await this.opsService.listErrorGroups({
      cursor,
      limit,
      status,
      severity,
      module,
      code,
    });

    return {
      data: res.items,
      nextCursor: res.nextCursor,
    };
  }

  /**
   * GET /admin/errors/:errorId
   * Access: S:diagnostics.view
   */
  @Get(':errorId')
  @RequirePermissions('diagnostics.view')
  async getErrorDetail(
    @Param('errorId') errorId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<ErrorGroupView> {
    const item = await this.opsService.getErrorGroup(errorId);
    res.header(
      'ETag',
      `W/"error-group-${item.id}-${new Date(item.lastSeenAt).getTime()}"`,
    );
    return item;
  }

  /**
   * PATCH /admin/errors/:errorId
   * Access: S:diagnostics.manage
   */
  @Patch(':errorId')
  @RequirePermissions('diagnostics.manage')
  async patchErrorGroup(
    @Param('errorId') errorId: string,
    @Body() body: ErrorGroupPatch,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<ErrorGroupView> {
    const actorSnapshot = {
      staffId: req.staffId,
      role: req.staffAuthority?.roleCode,
      user: req.user,
    };

    const updated = await this.opsService.patchErrorGroup(
      errorId,
      body,
      actorSnapshot,
      req.staffId,
    );

    res.header(
      'ETag',
      `W/"error-group-${updated.id}-${new Date(updated.lastSeenAt).getTime()}"`,
    );
    return updated;
  }
}

// =========================================================================
// 4. DIAGNOSTICS CONTROLLER (/admin/diagnostics)
// =========================================================================

@Controller('admin/diagnostics')
@UseGuards(StaffAuthGuard)
export class DiagnosticsAdminController {
  constructor(private readonly opsService: Ops007Service) { }

  /**
   * GET /admin/diagnostics/logs
   * Access: S:diagnostics.manage
   */
  @Get('logs')
  @RequirePermissions('diagnostics.manage')
  getSanitizedLogs(
    @Query('source') source: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitStr?: string,
  ): { data: SanitizedLogEntry[]; nextCursor: string | null } {
    if (!source || !source.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'The query parameter "source" is required.',
      });
    }

    const limit = limitStr ? parseInt(limitStr, 10) : 50;
    const res = this.opsService.getSanitizedLogs({
      source,
      from,
      to,
      cursor,
      limit,
    });

    return {
      data: res.items,
      nextCursor: res.nextCursor,
    };
  }
}

// =========================================================================
// 5. AUDIT CONTROLLER (/admin/audit-events)
// =========================================================================

@Controller('admin/audit-events')
@UseGuards(StaffAuthGuard)
export class AuditAdminController {
  constructor(private readonly opsService: Ops007Service) { }

  /**
   * GET /admin/audit-events
   * Access: S:audit.view
   */
  @Get()
  @RequirePermissions('audit.view')
  async listAuditEvents(
    @Query('cursor') cursor?: string,
    @Query('limit') limitStr?: string,
    @Query('actorId') actorId?: string,
    @Query('action') action?: string,
    @Query('resourceType') resourceType?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<{ data: AuditEventView[]; nextCursor: string | null }> {
    const limit = limitStr ? parseInt(limitStr, 10) : 20;
    const res = await this.opsService.listAuditEvents({
      cursor,
      limit,
      actorId,
      action,
      resourceType,
      from,
      to,
    });

    return {
      data: res.items,
      nextCursor: res.nextCursor,
    };
  }
}

