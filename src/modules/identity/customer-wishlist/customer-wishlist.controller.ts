import {
  Controller,
  Get,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  CustomerAuthGuard,
  type AuthenticatedCustomerRequest,
} from '../guards/customer-auth.guard.js';
import { CustomerWishlistService } from './customer-wishlist.service.js';
import {
  validateWishlistPutInput,
  validateWishlistQueryInput,
  type WishlistEntry,
} from './customer-wishlist.dto.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import type { Page } from '../../platform/pagination/cursor.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Controller('me/wishlist')
@UseGuards(CustomerAuthGuard)
export class CustomerWishlistController {
  constructor(private readonly wishlistService: CustomerWishlistService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async listWishlist(
    @Req() req: AuthenticatedCustomerRequest,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<WishlistEntry>> {
    const query = validateWishlistQueryInput(rawQuery);
    return this.wishlistService.listWishlist(req.user.id, query);
  }

  @Put(':productId')
  @HttpCode(HttpStatus.OK)
  async upsertWishlistItem(
    @Req() req: AuthenticatedCustomerRequest,
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
  ): Promise<WishlistEntry> {
    if (!UUID_REGEX.test(productId)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid productId format, must be UUID',
        details: [
          {
            field: 'productId',
            code: 'INVALID_FORMAT',
            message: 'Must be a valid UUID',
          },
        ],
      });
    }

    const input = validateWishlistPutInput(rawBody);
    return this.wishlistService.upsertWishlistItem(
      req.user.id,
      productId,
      input.variantId,
    );
  }

  @Delete(':productId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeWishlistItem(
    @Req() req: AuthenticatedCustomerRequest,
    @Param('productId') productId: string,
    @Query('variantId') rawVariantId?: string,
  ): Promise<void> {
    if (!UUID_REGEX.test(productId)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid productId format, must be UUID',
        details: [
          {
            field: 'productId',
            code: 'INVALID_FORMAT',
            message: 'Must be a valid UUID',
          },
        ],
      });
    }

    let variantId: string | undefined = undefined;
    if (rawVariantId !== undefined && rawVariantId !== '') {
      if (!UUID_REGEX.test(rawVariantId)) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Invalid variantId format in query, must be UUID',
          details: [
            {
              field: 'variantId',
              code: 'INVALID_FORMAT',
              message: 'Must be a valid UUID',
            },
          ],
        });
      }
      variantId = rawVariantId;
    }

    await this.wishlistService.removeWishlistItem(
      req.user.id,
      productId,
      variantId,
    );
  }
}
