import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { DeliveryDictionaryService } from './delivery-dictionary.service.js';
import { DeliveryValidatorService } from './delivery-validator.service.js';
import { DeliveryService } from './delivery.service.js';
import { DeliveryPublicController } from './delivery-public.controller.js';
import { DeliveryAdminController } from './delivery-admin.controller.js';
import {
  ShippingPolicyAdminController,
  ShippingPolicyPublicController,
} from './shipping-policy.controller.js';
import { ShippingPolicyService } from './shipping-policy.service.js';
import { ShipmentValidatorService } from './shipment-validator.service.js';
import { ShipmentBookingService } from './shipment-booking.service.js';
import { ShipmentAdminController } from './shipment-admin.controller.js';
import { ShipmentEventValidatorService } from './shipment-event-validator.service.js';
import { ShipmentEventService } from './shipment-event.service.js';
import { ShipmentEventAdminController } from './shipment-event-admin.controller.js';
import { ShipmentCostAdjustmentValidatorService } from './shipment-cost-adjustment-validator.service.js';
import { ShipmentCostAdjustmentService } from './shipment-cost-adjustment.service.js';
import { ShipmentCostAdjustmentAdminController } from './shipment-cost-adjustment-admin.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule],
  controllers: [
    DeliveryPublicController,
    DeliveryAdminController,
    ShippingPolicyAdminController,
    ShippingPolicyPublicController,
    ShipmentAdminController,
    ShipmentEventAdminController,
    ShipmentCostAdjustmentAdminController,
  ],
  providers: [
    DeliveryDictionaryService,
    DeliveryValidatorService,
    DeliveryService,
    ShippingPolicyService,
    ShipmentValidatorService,
    ShipmentBookingService,
    ShipmentEventValidatorService,
    ShipmentEventService,
    ShipmentCostAdjustmentValidatorService,
    ShipmentCostAdjustmentService,
  ],
  exports: [
    DeliveryDictionaryService,
    DeliveryValidatorService,
    DeliveryService,
    ShippingPolicyService,
    ShipmentValidatorService,
    ShipmentBookingService,
    ShipmentEventValidatorService,
    ShipmentEventService,
    ShipmentCostAdjustmentValidatorService,
    ShipmentCostAdjustmentService,
  ],
})
export class FulfillmentModule {}
