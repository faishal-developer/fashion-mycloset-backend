import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { OperationsModule } from '../operations/operations.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { TrackingService } from './tracking.service.js';
import { EventIntakeService } from './event-intake.service.js';
import { AnalyticsValidatorService } from './analytics-validator.service.js';
import { AttributionService } from './attribution.service.js';
import { RollupService } from './rollup.service.js';
import { DailyRollupJobHandler } from './rollup.job-handler.js';
import { DistinctsService } from './distincts.service.js';
import { AudienceService } from './audience.service.js';
import { RankingsService } from './rankings.service.js';
import { TrackingController } from './tracking.controller.js';
import { DiagnosticsController } from './diagnostics.controller.js';
import { AudienceController } from './audience.controller.js';
import { RankingsController } from './rankings.controller.js';
import { AnalyticsAdminController } from './analytics-admin.controller.js';
import { SearchAnalyticsService } from './search-analytics.service.js';
import { SearchAnalyticsAdminController } from './search-analytics-admin.controller.js';
import { JobHandlerRegistry } from '../operations/jobs/job-handler.registry.js';

@Module({
  imports: [PlatformModule, PrivacyModule, OperationsModule, IdentityModule],
  controllers: [
    TrackingController,
    DiagnosticsController,
    AudienceController,
    RankingsController,
    AnalyticsAdminController,
    SearchAnalyticsAdminController,
  ],
  providers: [
    TrackingService,
    EventIntakeService,
    AnalyticsValidatorService,
    AttributionService,
    RollupService,
    DailyRollupJobHandler,
    DistinctsService,
    AudienceService,
    RankingsService,
    SearchAnalyticsService,
  ],
  exports: [
    TrackingService,
    EventIntakeService,
    AnalyticsValidatorService,
    AttributionService,
    RollupService,
    DailyRollupJobHandler,
    DistinctsService,
    AudienceService,
    RankingsService,
    SearchAnalyticsService,
  ],
})
export class AnalyticsModule implements OnModuleInit {
  constructor(
    private readonly rollupJobHandler: DailyRollupJobHandler,
    @Optional() private readonly jobHandlerRegistry?: JobHandlerRegistry,
  ) {}

  onModuleInit(): void {
    if (this.jobHandlerRegistry) {
      this.jobHandlerRegistry.register(this.rollupJobHandler);
    }
  }
}
