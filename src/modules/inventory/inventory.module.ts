import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { OperationsModule } from '../operations/operations.module.js';
import { InventoryService } from './inventory.service.js';
import { InventoryValidatorService } from './inventory-validator.service.js';
import { ReservationService } from './reservation.service.js';
import { InventoryAdminController } from './inventory-admin.controller.js';
import { StockMovementAdminController } from './stock-movement-admin.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule, OperationsModule],
  controllers: [InventoryAdminController, StockMovementAdminController],
  providers: [InventoryService, InventoryValidatorService, ReservationService],
  exports: [InventoryService, ReservationService],
})
export class InventoryModule {}
