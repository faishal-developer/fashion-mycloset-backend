import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { FulfillmentModule } from '../fulfillment/fulfillment.module.js';
import { ReturnsModule } from '../returns/returns.module.js';
import { FinanceService } from './finance.service.js';
import { FinanceValidatorService } from './finance-validator.service.js';
import { OrderCreditsAdminController } from './order-credits-admin.controller.js';
import { PaymentsService } from './payments.service.js';
import { PaymentsValidatorService } from './payments-validator.service.js';
import { PaymentsAdminController } from './payments-admin.controller.js';
import { RefundsService } from './refunds.service.js';
import { RefundsValidatorService } from './refunds-validator.service.js';
import { RefundsAdminController } from './refunds-admin.controller.js';
import { SettlementsService } from './settlements.service.js';
import { SettlementsValidatorService } from './settlements-validator.service.js';
import { SettlementsAdminController } from './settlements-admin.controller.js';
import { ExpensesService } from './expenses.service.js';
import { ExpensesValidatorService } from './expenses-validator.service.js';
import { ExpensesAdminController } from './expenses-admin.controller.js';
import { CampaignSpendAdminController } from './campaign-spend-admin.controller.js';
import { ProductProfitabilityService } from './product-profitability.service.js';
import { ProductProfitabilityAdminController } from './product-profitability-admin.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule, FulfillmentModule, ReturnsModule],
  controllers: [
    OrderCreditsAdminController,
    PaymentsAdminController,
    RefundsAdminController,
    SettlementsAdminController,
    ExpensesAdminController,
    CampaignSpendAdminController,
    ProductProfitabilityAdminController,
  ],
  providers: [
    FinanceService,
    FinanceValidatorService,
    PaymentsService,
    PaymentsValidatorService,
    RefundsService,
    RefundsValidatorService,
    SettlementsService,
    SettlementsValidatorService,
    ExpensesService,
    ExpensesValidatorService,
    ProductProfitabilityService,
  ],
  exports: [
    FinanceService,
    FinanceValidatorService,
    PaymentsService,
    PaymentsValidatorService,
    RefundsService,
    RefundsValidatorService,
    SettlementsService,
    SettlementsValidatorService,
    ExpensesService,
    ExpensesValidatorService,
    ProductProfitabilityService,
  ],
})
export class FinanceModule {}
