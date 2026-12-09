import {
  Controller,
  Get,
  Post,
  Put,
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
import { ProductService } from './product.service.js';
import {
  validateProductCreateInput,
  validateProductPatchInput,
  validateAdminProductQuery,
  validateProductMediaInput,
  validateProductPublishInput,
  validateProductArchiveInput,
  type AdminProductSummary,
  type AdminProduct,
} from './product.dto.js';
import { UUID_REGEX } from './product.constants.js';

@Controller('admin/products')
@UseGuards(StaffAuthGuard)
export class ProductAdminController {
  constructor(private readonly productService: ProductService) {}

  /**
   * GET /api/v1/admin/products
   * Cost-safe admin product listing with cursor pagination and search filters.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get()
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getProducts(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<AdminProductSummary>> {
    const query = validateAdminProductQuery(rawQuery);
    return await this.productService.getAdminProducts(query);
  }

  /**
   * POST /api/v1/admin/products
   * Create a new product draft and default variant atomically.
   * Initializes zero inventory balance.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Post()
  @RequirePermissions('catalog.create')
  @HttpCode(HttpStatus.CREATED)
  async createProduct(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    const input = validateProductCreateInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { entity, etag } = await this.productService.createProductDraft(
      input,
      actor,
      req.staffAuthority,
    );

    res.header('Location', `/admin/products/${entity.id}`);
    res.header('ETag', etag);
    return entity;
  }

  /**
   * GET /api/v1/admin/products/:productId
   * Admin retrieval of a single product with ETag and cost-filtered fields.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get(':productId')
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getProductById(
    @Param('productId') productId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    this.assertValidProductId(productId);

    const { entity, etag } = await this.productService.getAdminProductById(
      productId,
      req.staffAuthority,
    );

    res.header('ETag', etag);
    return entity;
  }

  /**
   * PATCH /api/v1/admin/products/:productId
   * Update product draft fields, translations, and taxonomies with ETag concurrency.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Patch(':productId')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async patchProduct(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    this.assertValidProductId(productId);
    const input = validateProductPatchInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { entity, etag } = await this.productService.updateProduct(
      productId,
      input,
      ifMatch,
      actor,
      req.staffAuthority,
    );

    res.header('ETag', etag);
    return entity;
  }

  /**
   * PUT /api/v1/admin/products/:productId/media
   * Replace product photo gallery with max 12 approved photos and single primary image.
   * Conforms to API SPECIFICATION.md § 8.1 line 594.
   */
  @Put(':productId/media')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async replaceProductMedia(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    this.assertValidProductId(productId);
    const input = validateProductMediaInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { entity, etag } = await this.productService.replaceProductMedia(
      productId,
      input,
      ifMatch,
      actor,
      req.staffAuthority,
    );

    res.header('ETag', etag);
    return entity;
  }

  /**
   * POST /api/v1/admin/products/:productId/publish
   * Publish product with full validation of variant, translation, category, media, and SEO.
   * Conforms to API SPECIFICATION.md § 8.1 line 596.
   */
  @Post(':productId/publish')
  @RequirePermissions('catalog.publish')
  @HttpCode(HttpStatus.OK)
  async publishProduct(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    this.assertValidProductId(productId);
    const input = validateProductPublishInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { entity, etag } = await this.productService.publishProduct(
      productId,
      input,
      ifMatch,
      actor,
      req.staffAuthority,
    );

    res.header('ETag', etag);
    return entity;
  }

  /**
   * POST /api/v1/admin/products/:productId/archive
   * Archive a product while retaining variants, orders, and stock movements history.
   * Conforms to API SPECIFICATION.md § 8.1 line 597.
   */
  @Post(':productId/archive')
  @RequirePermissions('catalog.delete')
  @HttpCode(HttpStatus.OK)
  async archiveProduct(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    this.assertValidProductId(productId);
    const input = validateProductArchiveInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { entity, etag } = await this.productService.archiveProduct(
      productId,
      input,
      ifMatch,
      actor,
      req.staffAuthority,
    );

    res.header('ETag', etag);
    return entity;
  }

  private assertValidProductId(id: string): void {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'productId must be a valid UUID.',
        details: [
          {
            field: 'productId',
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }
  }
}
