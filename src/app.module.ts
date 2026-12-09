import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { PlatformModule } from './modules/platform/platform.module.js';
import { StorageModule } from './modules/platform/storage/storage.module.js';
import { OperationsModule } from './modules/operations/operations.module.js';
import { IdentityModule } from './modules/identity/identity.module.js';
import { ExperienceModule } from './modules/experience/experience.module.js';
import { PrivacyModule } from './modules/privacy/privacy.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { MediaModule } from './modules/media/media.module.js';
import { MarketingModule } from './modules/marketing/marketing.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { FulfillmentModule } from './modules/fulfillment/fulfillment.module.js';
import { PricingModule } from './modules/pricing/pricing.module.js';
import { CheckoutModule } from './modules/checkout/checkout.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { ReturnsModule } from './modules/returns/returns.module.js';
import { FinanceModule } from './modules/finance/finance.module.js';
import { EngagementModule } from './modules/engagement/engagement.module.js';
import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { ReportingModule } from './modules/reporting/reporting.module.js';

@Module({
  imports: [
    PlatformModule,
    StorageModule,
    OperationsModule,
    IdentityModule,
    ExperienceModule,
    PrivacyModule,
    CatalogModule,
    MediaModule,
    MarketingModule,
    InventoryModule,
    FulfillmentModule,
    PricingModule,
    CheckoutModule,
    OrdersModule,
    ReturnsModule,
    FinanceModule,
    EngagementModule,
    AnalyticsModule,
    ReportingModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
