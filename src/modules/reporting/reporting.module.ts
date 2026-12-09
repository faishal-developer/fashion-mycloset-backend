import { Module, type OnModuleInit } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { OperationsModule } from '../operations/operations.module.js';
import { JobHandlerRegistry } from '../operations/jobs/job-handler.registry.js';
import { OrderReportService } from './rep-001.service.js';
import { OrderReportValidatorService } from './rep-001.validator.service.js';
import { OrderReportController } from './rep-001.controller.js';
import { FinanceReportService } from './rep-002.finance.service.js';
import { FinanceReportController } from './rep-002.controller.js';
import {
  CodReviewJobHandler,
  COD_REVIEW_HANDLER_KEY,
} from './rep-002.cod-review.job.js';
import { DashboardService } from './rep-003.dashboard.service.js';
import { TrendsService } from './rep-003.trends.service.js';
import { CampaignsReportService } from './rep-003.campaigns.service.js';
import { DashboardReportsController } from './rep-003.controller.js';
import { ReportExportService } from './rep-004.export.service.js';
import { ReportExportController } from './rep-004.controller.js';
import { OperationsReportService } from './operations-report.service.js';
import { OperationsReportController } from './operations-report.controller.js';
import { MarketingIntelligenceService } from './marketing-intelligence.service.js';
import { MarketingIntelligenceController } from './marketing-intelligence.controller.js';
import { BusinessReportsService } from './business-reports.service.js';
import { BusinessReportsController } from './business-reports.controller.js';

@Module({
  imports: [IdentityModule, PlatformModule, OrdersModule, OperationsModule],
  controllers: [
    OrderReportController,
    FinanceReportController,
    DashboardReportsController,
    ReportExportController,
    OperationsReportController,
    MarketingIntelligenceController,
    BusinessReportsController,
  ],
  providers: [
    OrderReportService,
    OrderReportValidatorService,
    FinanceReportService,
    CodReviewJobHandler,
    DashboardService,
    TrendsService,
    CampaignsReportService,
    ReportExportService,
    OperationsReportService,
    MarketingIntelligenceService,
    BusinessReportsService,
  ],
  exports: [
    OrderReportService,
    OrderReportValidatorService,
    FinanceReportService,
    CodReviewJobHandler,
    DashboardService,
    TrendsService,
    CampaignsReportService,
    ReportExportService,
    OperationsReportService,
    MarketingIntelligenceService,
    BusinessReportsService,
  ],
})
export class ReportingModule implements OnModuleInit {
  constructor(
    private readonly jobHandlerRegistry: JobHandlerRegistry,
    private readonly codReviewJobHandler: CodReviewJobHandler,
  ) {}

  onModuleInit(): void {
    if (!this.jobHandlerRegistry.isRegistered(COD_REVIEW_HANDLER_KEY)) {
      this.jobHandlerRegistry.register(this.codReviewJobHandler);
    }
  }
}
