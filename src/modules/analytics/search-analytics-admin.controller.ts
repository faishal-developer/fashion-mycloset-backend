import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Header,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { SearchAnalyticsService } from './search-analytics.service.js';
import type {
  SearchAnalyticsFilterDto,
  CreateSearchOpportunityDto,
  UpdateSearchOpportunityStatusDto,
} from './search-analytics.dto.js';

@Controller('admin/analytics/search')
@UseGuards(StaffAuthGuard)
export class SearchAnalyticsAdminController {
  constructor(private readonly searchAnalyticsService: SearchAnalyticsService) { }

  @Get('overview')
  @RequirePermissions('reports.view')
  async getOverview(@Query() dto: SearchAnalyticsFilterDto) {
    return this.searchAnalyticsService.getOverview(dto);
  }

  @Get('keywords')
  @RequirePermissions('reports.view')
  async getKeywords(@Query() dto: SearchAnalyticsFilterDto) {
    return this.searchAnalyticsService.getKeywords(dto);
  }

  @Get('trending')
  @RequirePermissions('reports.view')
  async getTrending(@Query() dto: SearchAnalyticsFilterDto) {
    return this.searchAnalyticsService.getTrendingKeywords(dto);
  }

  @Get('zero-results')
  @RequirePermissions('reports.view')
  async getZeroResults(@Query() dto: SearchAnalyticsFilterDto) {
    return this.searchAnalyticsService.getZeroResultKeywords(dto);
  }

  @Get('category-demand')
  @RequirePermissions('reports.view')
  async getCategoryDemand(@Query() dto: SearchAnalyticsFilterDto) {
    return this.searchAnalyticsService.getCategoryDemand(dto);
  }

  @Get('opportunities')
  @RequirePermissions('reports.view')
  async getOpportunities() {
    return this.searchAnalyticsService.getOpportunities();
  }

  @Post('opportunities')
  @RequirePermissions('catalog.edit')
  async createOpportunity(@Body() dto: CreateSearchOpportunityDto) {
    return this.searchAnalyticsService.createOpportunity(dto);
  }

  @Patch('opportunities/:id/status')
  @RequirePermissions('catalog.edit')
  async updateOpportunityStatus(
    @Param('id') id: string,
    @Body() dto: UpdateSearchOpportunityStatusDto,
  ) {
    return this.searchAnalyticsService.updateOpportunityStatus(id, dto);
  }

  @Get('export')
  @RequirePermissions('reports.view')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename="search-keywords.csv"')
  async exportCsv(@Query() dto: SearchAnalyticsFilterDto, @Res() res: FastifyReply) {
    const csv = await this.searchAnalyticsService.exportKeywordsCsv(dto);
    res.send(csv);
  }
}
