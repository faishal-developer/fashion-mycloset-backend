import {
  Controller,
  Get,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { DashboardService } from './rep-003.dashboard.service.js';
import { TrendsService } from './rep-003.trends.service.js';
import { CampaignsReportService } from './rep-003.campaigns.service.js';
import type {
  DashboardView,
  TrendQuery,
  TrendSeries,
  CampaignReportQuery,
  CampaignReport,
} from './rep-003.types.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class DashboardReportsController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly trendsService: TrendsService,
    private readonly campaignsReportService: CampaignsReportService,
  ) {}

  /**
   * GET /api/v1/admin/dashboard
   * Single composite dashboard request. Restricted widgets omitted without underlying query.
   * Access: S:reports.view.
   */
  @Get('dashboard')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getDashboard(
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: DashboardView }> {
    const dashboard = await this.dashboardService.getDashboard(
      rawQuery,
      req.staffAuthority!,
    );
    return { data: dashboard };
  }

  /**
   * GET /api/v1/admin/reports/trends
   * Summary buckets; exact/estimated labels. Max 366 days, max 400 points.
   * Access: S:reports.view (revenue/profit additionally require finance.view).
   */
  @Get('reports/trends')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getTrends(
    @Query() query: TrendQuery,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: TrendSeries }> {
    const trend = await this.trendsService.getTrendSeries(
      query,
      req.staffAuthority!,
    );
    return { data: trend };
  }

  /**
   * GET /api/v1/admin/reports/campaigns
   * Last-touch campaign attribution report.
   * Access: S:reports.view (spend/money fields require finance.view).
   */
  @Get('reports/campaigns')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getCampaigns(
    @Query() query: CampaignReportQuery,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: CampaignReport }> {
    const report = await this.campaignsReportService.getCampaignReport(
      query,
      req.staffAuthority!,
    );
    return { data: report };
  }
}
