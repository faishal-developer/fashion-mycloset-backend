import {
  Controller,
  Get,
  Put,
  Body,
  Headers,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { Ops008Service } from './ops-008.service.js';
import type { MaintenanceInput, MaintenanceState } from './ops-008.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

@Controller('admin/settings/maintenance')
@UseGuards(StaffAuthGuard)
export class MaintenanceAdminController {
  constructor(private readonly ops008Service: Ops008Service) { }

  /**
   * GET /admin/settings/maintenance
   * Access: S:settings.view
   */
  @Get()
  @RequirePermissions('settings.view')
  getMaintenanceState(@Res({ passthrough: true }) res: FastifyReply): MaintenanceState {
    const state = this.ops008Service.getMaintenanceState();
    res.header('ETag', `W/"maintenance-rev-${state.revision}"`);
    return state;
  }

  /**
   * PUT /admin/settings/maintenance
   * Access: S:settings.manage, M
   */
  @Put()
  @RequirePermissions('settings.manage')
  async updateMaintenanceState(
    @Body() body: MaintenanceInput,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<MaintenanceState> {
    const current = this.ops008Service.getMaintenanceState();

    if (ifMatch) {
      const cleanIfMatch = ifMatch.replace(/^W\//, '').replace(/"/g, '');
      const expected = `maintenance-rev-${current.revision}`;
      if (cleanIfMatch !== expected && cleanIfMatch !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: 'If-Match header does not match current maintenance state revision.',
        });
      }
    }

    const actorSnapshot = {
      staffId: req.staffId,
      role: req.staffAuthority?.roleCode,
      user: req.user,
    };

    const updated = await this.ops008Service.updateMaintenanceState(
      body,
      actorSnapshot,
      req.staffId,
    );

    res.header('ETag', `W/"maintenance-rev-${updated.revision}"`);
    return updated;
  }
}

