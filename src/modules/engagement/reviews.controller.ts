import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Req,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { ReviewsService } from './reviews.service.js';
import { EngagementService } from './engagement.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import { ENGAGEMENT_CONSTANTS } from './engagement.constants.js';
import type {
  CustomerCallerContext,
  PublicReviewPage,
  ReviewView,
} from './engagement.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller()
export class ReviewsController {
  constructor(
    private readonly reviewsService: ReviewsService,
    private readonly engagementService: EngagementService,
    private readonly validator: EngagementValidatorService,
  ) {}

  private requireCustomer(caller: unknown): CustomerCallerContext {
    const c = caller as CustomerCallerContext;
    if (!c || c.type !== 'customer' || !c.customerProfileId) {
      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Authentication required: customer access only',
      });
    }
    return c;
  }

  /**
   * GET /api/v1/catalog/products/:slug/reviews
   * Access: Public (P)
   * Cache: C60 (public, max-age=60, s-maxage=60)
   * Public storefront paginated published reviews with rating aggregates.
   * Strictly omits contact, order, customer, and staff identifiers.
   */
  @Get('catalog/products/:slug/reviews')
  @HttpCode(HttpStatus.OK)
  async getProductReviews(
    @Param('slug') slug: string,
    @Query() rawQuery: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PublicReviewPage> {
    if (!slug || typeof slug !== 'string' || slug.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Parameter slug is required and must be a non-empty string',
      });
    }

    const validatedQuery = this.validator.validatePublicReviewQuery(rawQuery);
    reply.header('Cache-Control', 'public, max-age=60, s-maxage=60');

    return this.reviewsService.listPublicReviews(slug.trim(), validatedQuery);
  }

  /**
   * POST /api/v1/reviews
   * Access: Customer (C)
   * Submits a customer review for a matching delivered order item.
   * Records publication consent in consent ledger (PRV-001).
   */
  @Post('reviews')
  @HttpCode(HttpStatus.CREATED)
  async submitWebsiteReview(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReviewView> {
    const validatedInput = this.validator.validateWebsiteReviewInput(rawBody);
    const caller = await this.engagementService.resolveCallerContext(req);
    const customerCaller = this.requireCustomer(caller);

    const review = await this.reviewsService.submitWebsiteReview(
      customerCaller,
      validatedInput,
    );

    reply.header('Location', `/api/v1/reviews/${review.id}`);
    return review;
  }

  /**
   * GET /api/v1/me/reviews
   * Access: Customer (C)
   * Lists customer's own reviews with keyset pagination.
   */
  @Get('me/reviews')
  @HttpCode(HttpStatus.OK)
  async listCustomerReviews(
    @Query() rawQuery: unknown,
    @Req() req: FastifyRequest,
  ): Promise<Page<ReviewView>> {
    const validatedQuery = this.validator.validateReviewListQuery(rawQuery);
    const caller = await this.engagementService.resolveCallerContext(req);
    const customerCaller = this.requireCustomer(caller);

    return this.reviewsService.listCustomerReviews(
      customerCaller,
      validatedQuery,
    );
  }

  /**
   * POST /api/v1/reviews/:reviewId/withdraw
   * Access: Customer (C) or Staff (M)
   * Customer withdraws publication consent. Atomically unpublishes review,
   * sets status to 'withdrawn', and appends audit revision.
   */
  @Post('reviews/:reviewId/withdraw')
  @HttpCode(HttpStatus.OK)
  async withdrawReview(
    @Param('reviewId') rawId: string,
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
  ): Promise<ReviewView> {
    const reviewId = this.validator.validateReviewId(rawId);
    let reason: string | undefined;

    if (rawBody && typeof rawBody === 'object') {
      const b = rawBody as Record<string, unknown>;
      if (b.reason !== undefined) {
        if (
          typeof b.reason !== 'string' ||
          b.reason.trim().length > ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Field reason must be a string up to ${ENGAGEMENT_CONSTANTS.LIMITS.MAX_REASON_LENGTH} characters`,
          });
        }
        reason = b.reason.trim();
      }
    }

    const caller = await this.engagementService.resolveCallerContext(req);
    return this.reviewsService.withdrawReview(caller, reviewId, reason);
  }
}
