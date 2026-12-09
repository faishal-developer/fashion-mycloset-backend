import {
  Controller,
  Get,
  Post,
  Param,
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
import { ReportExportService } from './rep-004.export.service.js';
import type { ExportInput, ExportView } from './rep-004.types.js';

@Controller('admin/report-exports')
@UseGuards(StaffAuthGuard)
export class ReportExportController {
  constructor(private readonly exportService: ReportExportService) {}

  /**
   * POST /api/v1/admin/report-exports
   * Creates a private durable export record with 24-hour expiry.
   * Access: S:reports.export + source permissions.
   * Status: 202 Accepted.
   */
  @Post()
  @RequirePermissions('reports.export')
  @HttpCode(HttpStatus.ACCEPTED)
  async createExport(
    @Body() input: ExportInput,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: ExportView }> {
    const view = await this.exportService.createExport(
      input,
      req.staffId!,
      req.staffAuthority!,
      idempotencyKey,
    );
    return { data: view };
  }

  /**
   * GET /api/v1/admin/report-exports
   * Lists export records requested by the authenticated staff member.
   * Access: S:reports.export.
   */
  @Get()
  @RequirePermissions('reports.export')
  @HttpCode(HttpStatus.OK)
  async getExports(
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: ExportView[] }> {
    const list = await this.exportService.getExports(req.staffId!);
    return { data: list };
  }

  /**
   * GET /api/v1/admin/report-exports/:exportId
   * Retrieves status and metadata for a specific export.
   * Access: S:reports.export + source permissions.
   */
  @Get(':exportId')
  @RequirePermissions('reports.export')
  @HttpCode(HttpStatus.OK)
  async getExport(
    @Param('exportId') exportId: string,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: ExportView }> {
    const view = await this.exportService.getExport(
      exportId,
      req.staffId!,
      req.staffAuthority!,
    );
    return { data: view };
  }

  /**
   * GET /api/v1/admin/report-exports/:exportId/download
   * Streams download of the private export artifact.
   * Enforces 24-hour expiry (410 GONE).
   * Access: S:reports.export + source permissions.
   */
  @Get(':exportId/download')
  @RequirePermissions('reports.export')
  async downloadExport(
    @Param('exportId') exportId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const { filename, mimeType, content } =
      await this.exportService.downloadExport(
        exportId,
        req.staffId!,
        req.staffAuthority!,
      );

    reply
      .header('Content-Type', mimeType)
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .send(content);
  }
}
