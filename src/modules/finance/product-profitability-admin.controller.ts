import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { ProductProfitabilityService } from './product-profitability.service.js';
import type {
  ProfitabilityFilterDto,
  RecordFailedDeliveryCourierCostDto,
} from './product-profitability.dto.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class ProductProfitabilityAdminController {
  constructor(private readonly profitabilityService: ProductProfitabilityService) {}

  @Get('products/:id/lifecycle')
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getProductLifecycle(@Param('id') id: string) {
    const data = await this.profitabilityService.getProductLifecycle(id);
    return { data };
  }

  @Get('orders/:id/financials')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getOrderFinancials(@Param('id') id: string) {
    const data = await this.profitabilityService.getOrderFinancials(id);
    return { data };
  }

  @Get('analytics/profitability')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getProfitabilityOverview(@Query() query: ProfitabilityFilterDto) {
    const data = await this.profitabilityService.getProfitabilityOverview(query);
    return { data };
  }

  @Post('orders/:id/failed-delivery-cost')
  @RequirePermissions('finance.edit')
  @HttpCode(HttpStatus.OK)
  async recordFailedDeliveryCost(
    @Param('id') id: string,
    @Body() dto: RecordFailedDeliveryCourierCostDto,
    @Req() req: FastifyRequest,
  ) {
    const staffId =
      (req as any).staffId ||
      (req as any).staffAuthority?.staffId ||
      (req as any).staff?.id ||
      (req as any).user?.id;
    const data = await this.profitabilityService.recordFailedDeliveryCost(id, dto, staffId);
    return { data };
  }
}

