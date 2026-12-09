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
import { OperationsReportService } from './operations-report.service.js';

@Controller('admin/operations')
@UseGuards(StaffAuthGuard)
export class OperationsReportController {
  constructor(private readonly operationsReportService: OperationsReportService) {}

  /**
   * GET /api/v1/admin/operations/packaging-sheet
   * Detailed packaging slips for all pending/confirmed fulfillment orders.
   */
  @Get('packaging-sheet')
  @RequirePermissions('orders.view')
  @HttpCode(HttpStatus.OK)
  async getPackagingSheet(
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.operationsReportService.getPackagingSheet({ status, from, to });
    return { data };
  }

  /**
   * GET /api/v1/admin/operations/consolidated-packing
   * Pick list aggregated by product variant for warehouse dispatch.
   */
  @Get('consolidated-packing')
  @RequirePermissions('orders.view')
  @HttpCode(HttpStatus.OK)
  async getConsolidatedPacking(@Query('status') status?: string) {
    const data = await this.operationsReportService.getConsolidatedPackingList({ status });
    return { data };
  }

  /**
   * GET /api/v1/admin/operations/supplier-demand
   * Required supplier collection and replenishment sheet based on unfulfilled orders vs inventory.
   */
  @Get('supplier-demand')
  @RequirePermissions('inventory.view')
  @HttpCode(HttpStatus.OK)
  async getSupplierDemand() {
    const data = await this.operationsReportService.getSupplierPurchaseDemand();
    return { data };
  }
}

