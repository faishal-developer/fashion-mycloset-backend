import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Req,
  Res,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { Ops011Service } from './ops-011.service.js';
import { RunRestoreDrillDto } from './ops-011.dto.js';
import { RestoreDrillResult } from './ops-011.types.js';

@Controller('admin/backups')
@UseGuards(StaffAuthGuard)
export class BackupsRestoreAdminController {
  constructor(private readonly ops011Service: Ops011Service) { }

  /**
   * POST /admin/backups/:backupId/restore-drill
   * Access: S:backups.manage + S:jobs.execute
   * Runs an isolated restore rehearsal with side effect pausing & dedup proof.
   * Conforms to Technical Spec §17.3 & API Spec §14.3
   */
  @Post(':backupId/restore-drill')
  @HttpCode(200)
  @RequirePermissions('backups.manage', 'jobs.execute')
  async runRestoreDrill(
    @Param('backupId') backupId: string,
    @Body() body: RunRestoreDrillDto,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<RestoreDrillResult> {
    res.header('Cache-Control', 'private, no-store');
    const operatorId = req.staffId || 'operator-system';

    return await this.ops011Service.runRestoreDrill({
      backupId,
      targetDatabaseUri: body?.targetDatabaseUri,
      pausedSideEffects: body?.pausedSideEffects,
      operatorId,
      reason: body?.reason || 'Manual administrative restore drill execution',
    });
  }

  /**
   * GET /admin/backups/:backupId/restore-drill
   * Access: S:backups.view
   * Retrieves the latest restore drill outcome and integrity metadata for a backup.
   * Conforms to API Spec §14.3
   */
  @Get(':backupId/restore-drill')
  @RequirePermissions('backups.view')
  async getRestoreDrill(
    @Param('backupId') backupId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<RestoreDrillResult> {
    res.header('Cache-Control', 'private, no-store');
    return await this.ops011Service.getRestoreDrillResult(backupId);
  }
}

