import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { FulfillmentModule } from '../fulfillment/fulfillment.module.js';
import { ReturnsValidatorService } from './returns-validator.service.js';
import { ReturnsService } from './returns.service.js';
import { ReturnsAdminController } from './returns-admin.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule, FulfillmentModule],
  controllers: [ReturnsAdminController],
  providers: [ReturnsValidatorService, ReturnsService],
  exports: [ReturnsValidatorService, ReturnsService],
})
export class ReturnsModule {}
