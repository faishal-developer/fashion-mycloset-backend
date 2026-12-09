import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { EngagementService } from './engagement.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import type {
  AdminConversationView,
  CannedReplyView,
  MessagePage,
  MessageView,
  StaffCallerEngagementContext,
} from './engagement.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller('admin/conversations')
@UseGuards(StaffAuthGuard)
export class EngagementAdminController {
  constructor(
    private readonly engagementService: EngagementService,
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
   * GET /api/v1/admin/conversations
   * Access: S:engagement.view
   * Single shared owner inbox stream with unread counts and keyset cursor pagination.
   */
  @Get()
  @RequirePermissions('engagement.view')
  async listConversations(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<AdminConversationView>> {
    const validatedQuery =
      this.validator.validateAdminConversationListQuery(rawQuery);
    const caller = this.extractStaffCaller(req);

    return this.engagementService.listAdminConversations(
      validatedQuery,
      caller,
    );
  }

  /**
   * GET /api/v1/admin/conversations/canned-replies
   * Access: S:engagement.view
   * Published canned replies templates for staff drafting (never auto-sends messages).
   */
  @Get('canned-replies')
  @RequirePermissions('engagement.view')
  async getCannedReplies(): Promise<{ data: CannedReplyView[] }> {
    const data = await this.engagementService.getCannedReplies();
    return { data };
  }

  /**
   * GET /api/v1/admin/conversations/:conversationId
   * Access: S:engagement.view
   * Fetches single conversation detail with strong ETag concurrency protection.
   */
  @Get(':conversationId')
  @RequirePermissions('engagement.view')
  async getConversation(
    @Param('conversationId') rawId: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminConversationView | void> {
    const conversationId = this.validator.validateConversationId(rawId);
    const result =
      await this.engagementService.getAdminConversation(conversationId);

    if (ifNoneMatch) {
      const cleanIfNoneMatch = ifNoneMatch
        .trim()
        .replace(/^W\//i, '')
        .replace(/^"|"$/g, '');
      const cleanCurrent = result.etag
        .trim()
        .replace(/^W\//i, '')
        .replace(/^"|"$/g, '');
      if (cleanIfNoneMatch === cleanCurrent) {
        reply.status(HttpStatus.NOT_MODIFIED).send();
        return;
      }
    }

    reply.header('etag', result.etag);
    return result.conversation;
  }

  /**
   * PATCH /api/v1/admin/conversations/:conversationId
   * Access: S:engagement.edit
   * Updates conversation status or staff assignment under strict ETag concurrency check.
   */
  @Patch(':conversationId')
  @RequirePermissions('engagement.edit')
  async patchConversation(
    @Param('conversationId') rawId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminConversationView> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedInput =
      this.validator.validateConversationPatchInput(rawBody);
    const caller = this.extractStaffCaller(req);

    const result = await this.engagementService.patchConversation(
      conversationId,
      validatedInput,
      ifMatch,
      caller,
    );

    reply.header('etag', result.etag);
    return result.conversation;
  }

  /**
   * GET /api/v1/admin/conversations/:conversationId/messages
   * Access: S:engagement.view
   * Administrative message stream listing with keyset cursor polling.
   */
  @Get(':conversationId/messages')
  @RequirePermissions('engagement.view')
  async listMessages(
    @Param('conversationId') rawId: string,
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<MessagePage> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedQuery = this.validator.validateMessageQuery(rawQuery);
    const caller = this.extractStaffCaller(req);

    return this.engagementService.listMessages(
      conversationId,
      validatedQuery,
      caller,
    );
  }

  /**
   * POST /api/v1/admin/conversations/:conversationId/messages
   * Access: S:engagement.create
   * Administrative staff response to customer/guest conversation.
   */
  @Post(':conversationId/messages')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('engagement.create')
  async sendMessage(
    @Param('conversationId') rawId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<MessageView> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedInput = this.validator.validateMessageInput(rawBody);
    const caller = this.extractStaffCaller(req);

    const result = await this.engagementService.sendMessage(
      conversationId,
      validatedInput,
      caller,
    );

    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    return result.message;
  }

  /**
   * POST /api/v1/admin/conversations/:conversationId/read
   * Access: S:engagement.edit
   * Advances incoming read markers up to throughMessageId for customer/guest messages.
   */
  @Post(':conversationId/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('engagement.edit')
  async advanceReadMarker(
    @Param('conversationId') rawId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<void> {
    const conversationId = this.validator.validateConversationId(rawId);
    const validatedInput = this.validator.validateReadMarkerInput(rawBody);
    const caller = this.extractStaffCaller(req);

    await this.engagementService.advanceReadMarker(
      conversationId,
      validatedInput,
      caller,
    );
  }
}
