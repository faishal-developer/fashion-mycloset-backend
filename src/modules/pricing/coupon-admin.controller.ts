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
import type { CouponView } from './pricing.types.js';

@Controller('admin/coupons')
@UseGuards(StaffAuthGuard)
export class CouponAdminController {
  constructor(private readonly pricingService: PricingService) {}

  /**
   * GET /api/v1/admin/coupons
   * List coupons with cursor pagination and optional status & code filters.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Get()
  @RequirePermissions('promotions.view')
  @HttpCode(HttpStatus.OK)
  async listCoupons(
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<CouponView>> {
    res.header('Cache-Control', 'private, no-store');
    return await this.pricingService.listCoupons(rawQuery, req.staffAuthority!);
  }

  /**
   * POST /api/v1/admin/coupons
   * Create a new coupon linked to a coupon promotion.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Post()
  @RequirePermissions('promotions.create')
  @HttpCode(HttpStatus.CREATED)
  async createCoupon(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CouponView> {
    res.header('Cache-Control', 'private, no-store');
    const { coupon, etag } = await this.pricingService.createCoupon(
      rawBody,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return coupon;
  }

  /**
   * GET /api/v1/admin/coupons/:couponId
   * Retrieve coupon by ID with strong ETag and usage counts.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Get(':couponId')
  @RequirePermissions('promotions.view')
  @HttpCode(HttpStatus.OK)
  async getCouponById(
    @Param('couponId') couponId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CouponView> {
    this.assertValidUuid(couponId, 'couponId');
    res.header('Cache-Control', 'private, no-store');
    const { coupon, etag } = await this.pricingService.getCouponById(
      couponId,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return coupon;
  }

  /**
   * PATCH /api/v1/admin/coupons/:couponId
   * Update coupon attributes under strong ETag validation.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Patch(':couponId')
  @RequirePermissions('promotions.edit')
  @HttpCode(HttpStatus.OK)
  async updateCoupon(
    @Param('couponId') couponId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CouponView> {
    this.assertValidUuid(couponId, 'couponId');
    res.header('Cache-Control', 'private, no-store');
    const { coupon, etag } = await this.pricingService.updateCoupon(
      couponId,
      rawBody,
      ifMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return coupon;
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
