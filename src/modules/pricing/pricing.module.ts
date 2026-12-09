import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { PricingValidatorService } from './pricing-validator.service.js';
import { PricingService } from './pricing.service.js';
import { PromotionAdminController } from './promotion-admin.controller.js';
import { CouponAdminController } from './coupon-admin.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule],
  controllers: [PromotionAdminController, CouponAdminController],
  providers: [PricingValidatorService, PricingService],
  exports: [PricingValidatorService, PricingService],
})
export class PricingModule {}
