import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Param,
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
import { UUID_REGEX } from './product.constants.js';
import type { AdminProduct } from './product.dto.js';
import { VariantService } from './variant.service.js';
import {
  validateProductOptionsInput,
  validateVariantInput,
  validateVariantPatchInput,
  type AdminVariant,
} from './variant.dto.js';

function assertValidUUID(id: string, fieldName: string): void {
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

@Controller('admin/products')
@UseGuards(StaffAuthGuard)
export class ProductVariantsAdminController {
  constructor(private readonly variantService: VariantService) {}

  /**
   * PUT /api/v1/admin/products/:productId/options
   * Defines or replaces product option dimensions and their discrete values.
   * Conforms to API SPECIFICATION.md § 8.1 line 591.
   */
  @Put(':productId/options')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async setProductOptions(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    assertValidUUID(productId, 'productId');
    const input = validateProductOptionsInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { product, etag } = await this.variantService.setProductOptions(
      productId,
      input,
      ifMatch,
      actor,
      req.staffAuthority,
    );

    res.header('ETag', etag);
    return product;
  }

  /**
   * POST /api/v1/admin/products/:productId/variants
   * Creates an additional product variant with parent ETag check.
   * Initializes zero initial inventory balance.
   * Conforms to API SPECIFICATION.md § 8.1 line 592.
   */
  @Post(':productId/variants')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.CREATED)
  async createVariant(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminVariant> {
    assertValidUUID(productId, 'productId');
    const input = validateVariantInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { variant, etag } = await this.variantService.createVariant(
      productId,
      input,
      ifMatch,
      actor,
    );

    res.header('Location', `/admin/variants/${variant.id}`);
    res.header('ETag', etag);
    return variant;
  }
}

@Controller('admin/variants')
@UseGuards(StaffAuthGuard)
export class VariantAdminController {
  constructor(private readonly variantService: VariantService) {}

  /**
   * GET /api/v1/admin/variants/:variantId
   * Retrieves single admin variant detail.
   */
  @Get(':variantId')
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getVariantById(
    @Param('variantId') variantId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminVariant> {
    assertValidUUID(variantId, 'variantId');

    const { variant, etag } =
      await this.variantService.getVariantById(variantId);

    res.header('ETag', etag);
    return variant;
  }

  /**
   * PATCH /api/v1/admin/variants/:variantId
   * Updates variant pricing, status, or option values.
   * Atomically increments both variant and parent publication revisions.
   * Conforms to API SPECIFICATION.md § 8.1 line 593.
   */
  @Patch(':variantId')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async updateVariant(
    @Param('variantId') variantId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminVariant> {
    assertValidUUID(variantId, 'variantId');
    const input = validateVariantPatchInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
      userId: req.user?.id,
    };

    const { variant, etag } = await this.variantService.updateVariant(
      variantId,
      input,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return variant;
  }
}
