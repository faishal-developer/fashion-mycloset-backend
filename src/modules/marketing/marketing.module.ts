import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { CampaignService } from './campaign.service.js';
import { CampaignValidatorService } from './campaign-validator.service.js';
import { CampaignAdminController } from './campaign-admin.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule],
  controllers: [CampaignAdminController],
  providers: [CampaignService, CampaignValidatorService],
  exports: [CampaignService, CampaignValidatorService],
})
export class MarketingModule {}
