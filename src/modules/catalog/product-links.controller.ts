import {
  Controller,
  Put,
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
import { ProductLinksService } from './product-links.service.js';
import {
  validateProductLinksInput,
  type AdminProduct,
} from './product-links.dto.js';
import { UUID_REGEX } from './brand.constants.js';

@Controller('admin/products')
@UseGuards(StaffAuthGuard)
export class ProductLinksAdminController {
  constructor(private readonly productLinksService: ProductLinksService) {}

  /**
   * PUT /api/v1/admin/products/:productId/links
   * Admin atomic replacement of product cross-links (max 16).
   * Conforms to API SPECIFICATION.md § 8.1 line 595.
   */
  @Put(':productId/links')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async replaceProductLinks(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminProduct> {
    this.assertValidUUID(productId, 'productId');
    const input = validateProductLinksInput(rawBody, productId);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { product, etag } =
      await this.productLinksService.replaceProductLinks(
        productId,
        input,
        ifMatch,
        actor,
      );

    res.header('ETag', etag);
    return product;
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
