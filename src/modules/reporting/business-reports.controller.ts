import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { BusinessReportsService } from './business-reports.service.js';

@Controller('admin/reports')
@UseGuards(StaffAuthGuard)
export class BusinessReportsController {
  constructor(private readonly reportsService: BusinessReportsService) {}

  /**
   * GET /api/v1/admin/reports/signups
   * Customer registration analytics & daily trend
   */
  @Get('signups')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getCustomerSignups(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.reportsService.getCustomerSignupsReport({ from, to });
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/visitors
   * Visitor analytics, sessions, daily trends, traffic sources & conversion funnel
   */
  @Get('visitors')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getVisitorAnalytics(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.reportsService.getVisitorAnalyticsReport({ from, to });
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/top-products
   * Top performing products with detailed size/color variant breakdowns
   */
  @Get('top-products')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getTopPerformingProducts(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sortBy') sortBy?: any,
    @Query('limit') limit?: string,
  ) {
    const data = await this.reportsService.getTopPerformingProducts({
      from,
      to,
      sortBy,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/low-performing-products
   * Actionable low-performing product diagnostics (high views/low sales, dead stock, etc.)
   */
  @Get('low-performing-products')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getLowPerformingProducts(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    const data = await this.reportsService.getLowPerformingProducts({
      from,
      to,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/campaign-orders
   * Campaign performance table attributing actual placed, confirmed, cancelled orders
   */
  @Get('campaign-orders')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getCampaignOrders(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.reportsService.getCampaignOrdersSummary({ from, to });
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/campaign-orders/:campaignId
   * Detailed drilldown of individual customer orders attributed to a marketing campaign
   */
  @Get('campaign-orders/:campaignId')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getCampaignAttributedOrders(
    @Param('campaignId') campaignId: string,
  ) {
    const data = await this.reportsService.getCampaignAttributedOrders(campaignId);
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/executive-overview
   * Production-grade Executive Dashboard Metrics with real PostgreSQL calculations
   */
  @Get('executive-overview')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getExecutiveOverview(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('preset') preset?: string,
  ) {
    const data = await this.reportsService.getExecutiveDashboardOverview({ from, to, preset });
    return { data };
  }

  /**
   * GET /api/v1/admin/reports/business-performance
   * Complete Sales & Business Performance Dashboard:
   * Status summary, Order trend, Visitor trend, Category hierarchy, Top products, District counts
   */
  @Get('business-performance')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getBusinessPerformance(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('preset') preset?: string,
  ) {
    const data = await this.reportsService.getBusinessPerformanceDashboard({ from, to, preset });
    return { data };
  }
}


