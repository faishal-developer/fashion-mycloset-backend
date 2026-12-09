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
import { NotificationsService } from './notifications.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import type {
  NotificationPage,
  NotificationView,
  StaffCallerEngagementContext,
} from './engagement.types.js';

@Controller('admin/notifications')
@UseGuards(StaffAuthGuard)
export class NotificationsAdminController {
  constructor(
    private readonly notificationsService: NotificationsService,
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
   * GET /api/v1/admin/notifications
   * Access: Staff (S:engagement.view)
   * Streams/pages outbound notifications with cursor pagination and status/purpose/channel filters.
   * Emits masked destinations; strictly suppresses raw OTPs, credentials, and contact ciphertext.
   */
  @Get()
  @RequirePermissions('engagement.view')
  async listNotifications(
    @Req() req: AuthenticatedStaffRequest,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<NotificationPage> {
    const caller = this.extractStaffCaller(req);
    const query = this.validator.validateNotificationListQuery(rawQuery);
    return this.notificationsService.listNotifications(caller, query);
  }

  /**
   * POST /api/v1/admin/notifications/:notificationId/retry
   * Access: Staff (S:engagement.manage)
   * Manually retries a failed notification if and only if pre-flight validity and consent pass.
   * HTTP 202 Accepted.
   */
  @Post(':notificationId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions('engagement.manage')
  async retryNotification(
    @Req() req: AuthenticatedStaffRequest,
    @Param('notificationId') rawId: string,
    @Body() rawBody: unknown,
  ): Promise<NotificationView> {
    const caller = this.extractStaffCaller(req);
    const notificationId = this.validator.validateNotificationId(rawId);
    const input = this.validator.validateNotificationRetryInput(rawBody);
    return this.notificationsService.retryNotification(
      caller,
      notificationId,
      input,
    );
  }
}
