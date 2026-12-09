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
import { ReviewsService } from './reviews.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import type {
  AdminReviewDetailView,
  AdminReviewSummaryView,
  ReviewView,
  StaffCallerEngagementContext,
} from './engagement.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller('admin/reviews')
@UseGuards(StaffAuthGuard)
export class ReviewsAdminController {
  constructor(
    private readonly reviewsService: ReviewsService,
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
   * GET /api/v1/admin/reviews
   * Access: S:engagement.view
   * Lists reviews for administrative triage with filters.
   * Private consent evidence is omitted from list summaries.
   */
  @Get()
  @RequirePermissions('engagement.view')
  async listReviews(
    @Query() rawQuery: unknown,
  ): Promise<Page<AdminReviewSummaryView>> {
    const validatedQuery = this.validator.validateReviewListQuery(rawQuery);
    return this.reviewsService.listAdminReviews(validatedQuery);
  }

  /**
   * POST /api/v1/admin/reviews
   * Access: S:engagement.create
   * Records phone review from customer call.
   * Requires truthful phone channel and mandatory staff collector ID.
   * Rechecks delivered order line before granting verifiedPurchase: true.
   */
  @Post()
  @RequirePermissions('engagement.create')
  @HttpCode(HttpStatus.CREATED)
  async createPhoneReview(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReviewView> {
    const validatedInput = this.validator.validatePhoneReviewInput(rawBody);
    const caller = this.extractStaffCaller(req);

    const review = await this.reviewsService.createPhoneReview(
      caller,
      validatedInput,
    );

    reply.header('Location', `/api/v1/admin/reviews/${review.id}`);
    return review;
  }

  /**
   * GET /api/v1/admin/reviews/:reviewId
   * Access: S:engagement.view
   * Returns full review detail with consent summary, complete revision history,
   * and strong ETag. Supports If-None-Match caching (304 Not Modified).
   */
  @Get(':reviewId')
  @RequirePermissions('engagement.view')
  async getReviewDetail(
    @Param('reviewId') rawId: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminReviewDetailView | void> {
    const reviewId = this.validator.validateReviewId(rawId);
    const result = await this.reviewsService.getAdminReviewDetail(reviewId);

    reply.header('ETag', result.etag);

    if (ifNoneMatch) {
      const cleanClientEtag = ifNoneMatch
        .trim()
        .replace(/^W\//, '')
        .replace(/^"|"$/g, '');
      const cleanServerEtag = result.etag
        .trim()
        .replace(/^W\//, '')
        .replace(/^"|"$/g, '');
      if (cleanClientEtag === cleanServerEtag) {
        reply.status(HttpStatus.NOT_MODIFIED);
        return;
      }
    }

    return result.review;
  }

  /**
   * PATCH /api/v1/admin/reviews/:reviewId
   * Access: S:engagement.edit
   * Updates rating or body with mandatory reason and concurrency check (If-Match).
   * Material edits on published reviews automatically reset status to 'pending'
   * (material changes require renewed approval).
   */
  @Patch(':reviewId')
  @RequirePermissions('engagement.edit')
  async editReview(
    @Param('reviewId') rawId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminReviewDetailView> {
    const reviewId = this.validator.validateReviewId(rawId);
    const validatedInput = this.validator.validateReviewEditInput(rawBody);
    const caller = this.extractStaffCaller(req);

    const result = await this.reviewsService.editAdminReview(
      caller,
      reviewId,
      validatedInput,
      ifMatch,
    );

    reply.header('ETag', result.etag);
    return result.review;
  }

  /**
   * POST /api/v1/admin/reviews/:reviewId/moderate
   * Access: S:engagement.publish
   * Transitions status to published, rejected, or withdrawn.
   * Requires If-Match concurrency header.
   * Rechecks active publication consent and purchase proof before publishing.
   * Emits review.moderated outbox event.
   */
  @Post(':reviewId/moderate')
  @RequirePermissions('engagement.publish')
  @HttpCode(HttpStatus.OK)
  async moderateReview(
    @Param('reviewId') rawId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminReviewDetailView> {
    const reviewId = this.validator.validateReviewId(rawId);
    const validatedInput = this.validator.validateReviewModerateInput(rawBody);
    const caller = this.extractStaffCaller(req);

    const result = await this.reviewsService.moderateReview(
      caller,
      reviewId,
      validatedInput,
      ifMatch,
    );

    reply.header('ETag', result.etag);
    return result.review;
  }
}
