import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { RestockSubscriptionsService } from './restock-subscriptions.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import type {
  AdminRestockSubscriptionPage,
  NotificationOperationView,
  StaffCallerEngagementContext,
} from './engagement.types.js';

@Controller('admin/restock-subscriptions')
@UseGuards(StaffAuthGuard)
export class RestockSubscriptionsAdminController {
  constructor(
    private readonly restockService: RestockSubscriptionsService,
    private readonly validator: EngagementValidatorService,
  ) {}

  private extractStaffCaller(
    req: AuthenticatedStaffRequest,
  ): StaffCallerEngagementContext {
    return {
      type: 'staff',
      staffId: req.staffAuthority?.staffId ?? req.staffId ?? '',
      userId: req.staffAuthority?.userId ?? req.user?.id ?? '',
      displayName: req.user?.displayName ?? undefined,
    };
  }

  /**
   * GET /api/v1/admin/restock-subscriptions
   * Access: Staff (S:engagement.view)
   * Lists restock subscriptions for administrative triage with filters.
   * Contact ciphertext and raw contact values are strictly omitted.
   */
  @Get()
  @RequirePermissions('engagement.view')
  @HttpCode(HttpStatus.OK)
  async listSubscriptions(
    @Query() rawQuery: unknown,
  ): Promise<AdminRestockSubscriptionPage> {
    const validatedQuery =
      this.validator.validateRestockSubscriptionListQuery(rawQuery);
    return this.restockService.listAdminSubscriptions(validatedQuery);
  }

  /**
   * POST /api/v1/admin/restock-subscriptions/:variantId/notify
   * Access: Staff (S:engagement.manage)
   * Triggers restock notifications with positive stock rechecks and cycle deduplication.
   */
  @Post(':variantId/notify')
  @RequirePermissions('engagement.manage')
  @HttpCode(HttpStatus.ACCEPTED)
  async notifySubscribers(
    @Param('variantId') rawVariantId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<NotificationOperationView> {
    const variantId = this.validator.validateVariantId(rawVariantId);
    const validatedInput = this.validator.validateRestockNotifyInput(rawBody);
    const caller = this.extractStaffCaller(req);

    return this.restockService.triggerRestockNotification(
      caller,
      variantId,
      validatedInput,
    );
  }
}
