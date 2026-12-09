import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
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
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { PricingService } from './pricing.service.js';
import { UUID_REGEX } from './pricing.constants.js';
import type { PricingPreview, PromotionView } from './pricing.types.js';

@Controller('admin/promotions')
@UseGuards(StaffAuthGuard)
export class PromotionAdminController {
  constructor(private readonly pricingService: PricingService) {}

  /**
   * GET /api/v1/admin/promotions
   * List promotions with cursor pagination and optional triggerType and status filters.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Get()
  @RequirePermissions('promotions.view')
  @HttpCode(HttpStatus.OK)
  async listPromotions(
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<PromotionView>> {
    res.header('Cache-Control', 'private, no-store');
    return await this.pricingService.listPromotions(
      rawQuery,
      req.staffAuthority!,
    );
  }

  /**
   * POST /api/v1/admin/promotions
   * Create a new promotion with draft status by default and coherent benefit rules.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Post()
  @RequirePermissions('promotions.create')
  @HttpCode(HttpStatus.CREATED)
  async createPromotion(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<PromotionView> {
    res.header('Cache-Control', 'private, no-store');
    const { promotion, etag } = await this.pricingService.createPromotion(
      rawBody,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return promotion;
  }

  /**
   * POST /api/v1/admin/promotions/preview
   * Calculates pricing preview for cart items with optional proposed promotion.
   * Conforms to API SPECIFICATION.md § 9.2.
   */
  @Post('preview')
  @RequirePermissions('promotions.view')
  @HttpCode(HttpStatus.OK)
  async previewPricing(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<PricingPreview> {
    res.header('Cache-Control', 'private, no-store');
    return await this.pricingService.previewPricing(
      rawBody,
      req.staffAuthority!,
    );
  }

  /**
   * GET /api/v1/admin/promotions/:promotionId
   * Retrieve promotion by ID with strong ETag and targets.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Get(':promotionId')
  @RequirePermissions('promotions.view')
  @HttpCode(HttpStatus.OK)
  async getPromotionById(
    @Param('promotionId') promotionId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<PromotionView> {
    this.assertValidUuid(promotionId, 'promotionId');
    res.header('Cache-Control', 'private, no-store');
    const { promotion, etag } = await this.pricingService.getPromotionById(
      promotionId,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return promotion;
  }

  /**
   * PATCH /api/v1/admin/promotions/:promotionId
   * Mutate promotion attributes with strong ETag validation.
   * Increments rule_version.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Patch(':promotionId')
  @RequirePermissions('promotions.edit')
  @HttpCode(HttpStatus.OK)
  async updatePromotion(
    @Param('promotionId') promotionId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<PromotionView> {
    this.assertValidUuid(promotionId, 'promotionId');
    res.header('Cache-Control', 'private, no-store');
    const { promotion, etag } = await this.pricingService.updatePromotion(
      promotionId,
      rawBody,
      ifMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return promotion;
  }

  private assertValidUuid(id: string, fieldName: string): void {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID.`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }
  }
}
