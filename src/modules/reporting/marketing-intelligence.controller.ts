import {
  Controller,
  Get,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { MarketingIntelligenceService } from './marketing-intelligence.service.js';

@Controller('admin/intelligence')
@UseGuards(StaffAuthGuard)
export class MarketingIntelligenceController {
  constructor(private readonly intelService: MarketingIntelligenceService) {}

  /**
   * GET /api/v1/admin/intelligence/product-performance
   * Diagnostic analytics for product performance, view-to-cart ratio, and returns.
   */
  @Get('product-performance')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getProductPerformance(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    const data = await this.intelService.getProductPerformance({
      from,
      to,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
    return { data };
  }

  /**
   * GET /api/v1/admin/intelligence/coupons
   * Coupon conversion, redemption count, and discount efficacy.
   */
  @Get('coupons')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getCouponPerformance(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.intelService.getCouponPerformance({ from, to });
    return { data };
  }

  /**
   * GET /api/v1/admin/intelligence/funnel
   * Storewide customer journey and conversion funnel.
   */
  @Get('funnel')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getFunnelOverview() {
    const data = await this.intelService.getFunnelOverview();
    return { data };
  }
}
