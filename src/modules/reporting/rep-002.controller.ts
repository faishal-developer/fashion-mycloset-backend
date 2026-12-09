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
import { FinanceReportService } from './rep-002.finance.service.js';
import type {
  ProfitLossQuery,
  ProfitLossReport,
  CodReconciliationQuery,
  CodReconciliationReport,
} from './rep-002.types.js';

@Controller('admin/reports')
@UseGuards(StaffAuthGuard)
export class FinanceReportController {
  private readonly logger = new Logger(FinanceReportController.name);

  constructor(private readonly financeReportService: FinanceReportService) {}

  /**
   * GET /api/v1/admin/reports/profit-loss
   * Reconciled basic profit & loss report with basis=delivered.
   * Access: S:finance.view.
   * Conforms to API SPECIFICATION.md § 13.1 and BRD § 19.
   */
  @Get('profit-loss')
  @RequirePermissions('finance.view')
  @HttpCode(HttpStatus.OK)
  async getProfitLoss(
    @Query() query: ProfitLossQuery,
  ): Promise<{ data: ProfitLossReport }> {
    const report = await this.financeReportService.getProfitLossReport(query);
    return { data: report };
  }

  /**
   * GET /api/v1/admin/reports/cod-reconciliation
   * Reconciled COD collection, remittance and unmatched records report.
   * Access: S:finance.view.
   * Conforms to API SPECIFICATION.md § 13.1 and BRD § 19.
   */
  @Get('cod-reconciliation')
  @RequirePermissions('finance.view')
  @HttpCode(HttpStatus.OK)
  async getCodReconciliation(
    @Query() query: CodReconciliationQuery,
  ): Promise<{ data: CodReconciliationReport }> {
    const report =
      await this.financeReportService.getCodReconciliationReport(query);
    return { data: report };
  }
}
