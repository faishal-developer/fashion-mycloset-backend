import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { Ops010Service } from './ops-010.service.js';
import { BackupStatus, BackupView } from './ops-010.types.js';

@Controller('admin/backups')
@UseGuards(StaffAuthGuard)
export class BackupsAdminController {
  constructor(private readonly ops010Service: Ops010Service) {}

  /**
   * GET /admin/backups
   * Access: S:backups.view
   * Query: cursor?, limit?, status?
   * Conforms to API Specification §14.3
   */
  @Get()
  @RequirePermissions('backups.view')
  async listBackups(
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limitStr: string | undefined,
    @Query('status') status: BackupStatus | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{
    items: BackupView[];
    nextCursor: string | null;
    total: number;
  }> {
    res.header('Cache-Control', 'private, no-store');
    const limit = limitStr ? parseInt(limitStr, 10) : undefined;
    return await this.ops010Service.listBackups({ cursor, limit, status });
  }

  /**
   * GET /admin/backups/:backupId
   * Access: S:backups.view
   * Conforms to API Specification §14.3
   */
  @Get(':backupId')
  @RequirePermissions('backups.view')
  async getBackup(
    @Param('backupId') backupId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<BackupView> {
    res.header('Cache-Control', 'private, no-store');
    return await this.ops010Service.getBackupById(backupId);
  }
}
