import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { CheckoutModule } from '../checkout/checkout.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { CustomerOrderClaimController } from './customer-order-claim.controller.js';
import { AdminOrderClaimController } from './admin-order-claim.controller.js';
import { PublicOrderTrackingController } from './public-order-tracking.controller.js';
import { CustomerOrdersController } from './customer-orders.controller.js';
import { AdminOrdersController } from './admin-orders.controller.js';
import { OrderClaimService } from './order-claim.service.js';
import { OrderClaimValidatorService } from './order-claim-validator.service.js';
import { OrderProjectionService } from './order-projection.service.js';
import { OrderProjectionValidatorService } from './order-projection-validator.service.js';
import { OrderTransitionService } from './order-transition.service.js';
import { OrderTransitionValidatorService } from './order-transition-validator.service.js';

@Module({
  imports: [
    PlatformModule,
    IdentityModule,
    CheckoutModule,
    InventoryModule,
    PricingModule,
  ],
  controllers: [
    PublicOrderTrackingController,
    CustomerOrdersController,
    CustomerOrderClaimController,
    AdminOrderClaimController,
    AdminOrdersController,
  ],
  providers: [
    OrderClaimValidatorService,
    OrderClaimService,
    OrderProjectionValidatorService,
    OrderProjectionService,
    OrderTransitionValidatorService,
    OrderTransitionService,
  ],
  exports: [
    OrderClaimValidatorService,
    OrderClaimService,
    OrderProjectionValidatorService,
    OrderProjectionService,
    OrderTransitionValidatorService,
    OrderTransitionService,
  ],
})
export class OrdersModule {}
