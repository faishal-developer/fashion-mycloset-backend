import {
  Controller,
  Get,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { OrderReportService } from './rep-001.service.js';
import { OrderReportValidatorService } from './rep-001.validator.service.js';
import type { OrderReport } from './rep-001.types.js';

@Controller('admin/reports')
@UseGuards(StaffAuthGuard)
export class OrderReportController {
  private readonly logger = new Logger(OrderReportController.name);

  constructor(
    private readonly reportService: OrderReportService,
    private readonly validatorService: OrderReportValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/reports/orders
   * Daily order reports, selected filters and print-ready data.
   * Access: S:reports.view + S:orders.view.
   * Conforms to API SPECIFICATION.md § 13.1 and TECHNICAL SPECIFICATION.md § 10.
   */
  @Get('orders')
  @RequirePermissions('reports.view', 'orders.view')
  @HttpCode(HttpStatus.OK)
  async getOrderReport(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<{ data: OrderReport }> {
    // 1. Validate and resolve query with Asia/Dhaka day boundaries
    const resolvedQuery =
      this.validatorService.validateAndResolveQuery(rawQuery);

    // 2. Audit-safe logging: log date basis & bounds, scrub any PII in search query q
    this.logger.log(
      `Generating order report basis [${resolvedQuery.dateBasis}] for Dhaka window [${resolvedQuery.startDateDhaka} -> ${resolvedQuery.endDateDhaka}]`,
    );

    // 3. Compute distinct aggregate totals and fetch cursor-paged rows
    const report = await this.reportService.generateOrderReport(resolvedQuery);

    return { data: report };
  }
}
