import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { ExperienceModule } from '../experience/experience.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { EngagementController } from './engagement.controller.js';
import { EngagementAdminController } from './engagement-admin.controller.js';
import { ProductRequestsAdminController } from './product-requests-admin.controller.js';
import { ReviewsController } from './reviews.controller.js';
import { ReviewsAdminController } from './reviews-admin.controller.js';
import { RestockSubscriptionsController } from './restock-subscriptions.controller.js';
import { RestockSubscriptionsAdminController } from './restock-subscriptions-admin.controller.js';
import { NotificationsAdminController } from './notifications-admin.controller.js';
import { EngagementService } from './engagement.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import { EngagementCryptoService } from './engagement-crypto.service.js';
import { ReviewsService } from './reviews.service.js';
import { RestockSubscriptionsService } from './restock-subscriptions.service.js';
import { NotificationsService } from './notifications.service.js';

@Module({
  imports: [PlatformModule, ExperienceModule, IdentityModule, PrivacyModule],
  controllers: [
    EngagementController,
    EngagementAdminController,
    ProductRequestsAdminController,
    ReviewsController,
    ReviewsAdminController,
    RestockSubscriptionsController,
    RestockSubscriptionsAdminController,
    NotificationsAdminController,
  ],
  providers: [
    EngagementService,
    EngagementValidatorService,
    EngagementCryptoService,
    ReviewsService,
    RestockSubscriptionsService,
    NotificationsService,
  ],
  exports: [
    EngagementService,
    EngagementValidatorService,
    EngagementCryptoService,
    ReviewsService,
    RestockSubscriptionsService,
    NotificationsService,
  ],
})
export class EngagementModule {}
