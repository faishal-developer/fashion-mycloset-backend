import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { MarketingModule } from '../marketing/marketing.module.js';
import { ConfigurationValidatorService } from './configuration/configuration-validator.service.js';
import { ConfigurationService } from './configuration/configuration.service.js';
import { HomepageGraphService } from './configuration/homepage-graph.service.js';
import { ConfigurationAdminController } from './configuration/configuration-admin.controller.js';
import { ContentPublicController } from './configuration/content-public.controller.js';
import { StorefrontService } from './storefront/storefront.service.js';
import { StorefrontValidatorService } from './storefront/storefront-validator.service.js';
import { StorefrontController } from './storefront/storefront.controller.js';
import { CampaignLandingController } from './storefront/campaign-landing.controller.js';
import { FaqManagementService } from './faq/faq-management.service.js';
import { FaqAdminController, FaqPublicController } from './faq/faq.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule, CatalogModule, MarketingModule],
  controllers: [
    ConfigurationAdminController,
    ContentPublicController,
    StorefrontController,
    CampaignLandingController,
    FaqAdminController,
    FaqPublicController,
  ],
  providers: [
    ConfigurationValidatorService,
    ConfigurationService,
    HomepageGraphService,
    StorefrontService,
    StorefrontValidatorService,
    FaqManagementService,
  ],
  exports: [
    ConfigurationValidatorService,
    ConfigurationService,
    HomepageGraphService,
    StorefrontService,
    StorefrontValidatorService,
    FaqManagementService,
  ],
})
export class ExperienceModule {}
