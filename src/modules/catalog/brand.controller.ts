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
import { BrandService } from './brand.service.js';
import {
  validateBrandInput,
  validateBrandPatchInput,
  validatePublicBrandQuery,
  validateAdminBrandQuery,
  type BrandView,
  type AdminBrand,
} from './brand.dto.js';
import { UUID_REGEX } from './brand.constants.js';

@Controller('catalog/brands')
export class BrandPublicController {
  constructor(private readonly brandService: BrandService) {}

  /**
   * GET /api/v1/catalog/brands
   * Public retrieval of active brands.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getBrands(
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<BrandView>> {
    res.header('Cache-Control', 'public, max-age=300');
    const query = validatePublicBrandQuery(rawQuery);
    return await this.brandService.getPublicBrands(query);
  }

  /**
   * GET /api/v1/catalog/brands/:slug
   * Public retrieval of a single active brand by slug.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  @Get(':slug')
  @HttpCode(HttpStatus.OK)
  async getBrandBySlug(
    @Param('slug') slug: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<BrandView> {
    res.header('Cache-Control', 'public, max-age=300');
    return await this.brandService.getPublicBrandBySlug(slug);
  }
}

@Controller('admin/brands')
@UseGuards(StaffAuthGuard)
export class BrandAdminController {
  constructor(private readonly brandService: BrandService) {}

  /**
   * GET /api/v1/admin/brands
   * Admin listing of brands with search and status filters.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get()
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getBrands(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<AdminBrand>> {
    const query = validateAdminBrandQuery(rawQuery);
    return await this.brandService.getAdminBrands(query);
  }

  /**
   * POST /api/v1/admin/brands
   * Admin creation of a new brand.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Post()
  @RequirePermissions('catalog.create')
  @HttpCode(HttpStatus.CREATED)
  async createBrand(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminBrand> {
    const input = validateBrandInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { brand, etag } = await this.brandService.createBrand(input, actor);
    res.header('ETag', etag);
    return brand;
  }

  /**
   * GET /api/v1/admin/brands/:brandId
   * Admin retrieval of single brand with ETag.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get(':brandId')
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getBrandById(
    @Param('brandId') brandId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminBrand> {
    this.assertValidUUID(brandId, 'brandId');
    const { brand, etag } = await this.brandService.getAdminBrandById(brandId);
    res.header('ETag', etag);
    return brand;
  }

  /**
   * PATCH /api/v1/admin/brands/:brandId
   * Admin updating of brand fields, slug, or status.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Patch(':brandId')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async patchBrand(
    @Param('brandId') brandId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminBrand> {
    this.assertValidUUID(brandId, 'brandId');
    const input = validateBrandPatchInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { brand, etag } = await this.brandService.updateBrand(
      brandId,
      input,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return brand;
  }

  private assertValidUUID(id: string, fieldName: string): void {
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
