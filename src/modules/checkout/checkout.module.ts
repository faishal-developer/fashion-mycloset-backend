import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { FulfillmentModule } from '../fulfillment/fulfillment.module.js';
import { ReturnsModule } from '../returns/returns.module.js';
import { CartController } from './cart.controller.js';
import { CartService } from './cart.service.js';
import { CartValidatorService } from './cart-validator.service.js';
import { CheckoutQuoteController } from './checkout-quote.controller.js';
import { CheckoutQuoteService } from './checkout-quote.service.js';
import { CheckoutQuoteValidatorService } from './checkout-quote-validator.service.js';
import { CheckoutPlacementService } from './checkout-placement.service.js';
import { CheckoutPlacementValidatorService } from './checkout-placement-validator.service.js';
import { AdminOrderQuoteController } from './admin-order-quote.controller.js';
import { AdminOrderQuoteService } from './admin-order-quote.service.js';
import { AdminOrderQuoteValidatorService } from './admin-order-quote-validator.service.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';

@Module({
  imports: [
    PlatformModule,
    IdentityModule,
    PricingModule,
    FulfillmentModule,
    ReturnsModule,
    AnalyticsModule,
  ],
  controllers: [
    CartController,
    CheckoutQuoteController,
    AdminOrderQuoteController,
  ],
  providers: [
    CartValidatorService,
    CartService,
    CheckoutQuoteValidatorService,
    CheckoutQuoteService,
    CheckoutPlacementValidatorService,
    CheckoutPlacementService,
    AdminOrderQuoteValidatorService,
    AdminOrderQuoteService,
  ],
  exports: [
    CartValidatorService,
    CartService,
    CheckoutQuoteValidatorService,
    CheckoutQuoteService,
    CheckoutPlacementValidatorService,
    CheckoutPlacementService,
    AdminOrderQuoteValidatorService,
    AdminOrderQuoteService,
  ],
})
export class CheckoutModule {}
