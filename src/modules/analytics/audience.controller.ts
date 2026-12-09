import {
  Controller,
  Get,
  Query,
  Res,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { AudienceService } from './audience.service.js';
import type {
  AudienceDimension,
  AudienceReportQuery,
} from './audience.types.js';

@Controller('admin/reports/order-audience')
@UseGuards(StaffAuthGuard)
export class AudienceController {
  constructor(private readonly audienceService: AudienceService) {}

  /**
   * GET /api/v1/admin/reports/order-audience
   * Reads privacy-preserving monthly audience report with disclosure controls.
   * Access: S:reports.view
   * Conforms to API SPECIFICATION.md § 13.1 and Backend Decisions § 8.
   */
  @Get()
  @RequirePermissions('reports.view')
  async getOrderAudience(
    @Query() rawQuery: Record<string, string | undefined>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const dimension = (rawQuery.dimension ?? 'area') as AudienceDimension;

    // Validate dimension
    if (!['area', 'age_band', 'gender'].includes(dimension)) {
      reply.status(HttpStatus.UNPROCESSABLE_ENTITY).send({
        error: {
          code: 'VALIDATION_FAILED',
          message:
            'Invalid dimension. Permitted values: area, age_band, gender.',
        },
      });
      return;
    }

    const query: AudienceReportQuery = {
      dimension,
      month: rawQuery.month,
      period: rawQuery.period,
      campaignId: rawQuery.campaignId,
    };

    const report = await this.audienceService.getAudienceReport(query);
    reply.status(HttpStatus.OK).send(report);
  }
}
