import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { CustomerAuthGuard } from '../identity/guards/customer-auth.guard.js';
import type { AuthenticatedCustomerRequest } from '../identity/guards/customer-auth.guard.js';
import { ProductService } from './product.service.js';
import type { ProductCard } from './product.dto.js';
import {
  type RecommendationView,
  validateProductCardsInput,
  validateProductCardsQuery,
  validateRecommendationsQuery,
} from './product-cards.dto.js';

@Controller('catalog/product-cards')
export class ProductCardsPublicController {
  constructor(private readonly productService: ProductService) {}

  /**
   * Resolves up to 20 published product cards in requested order.
   * Silently omits draft, archived, or non-existent products.
   * Conforms to API SPECIFICATION § 4.1 line 309 & § 6 line 446.
   * Cache: private, no-store.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  async resolveCards(
    @Body() rawBody: unknown,
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<ProductCard[]> {
    const input = validateProductCardsInput(rawBody);
    const query = validateProductCardsQuery(rawQuery);

    res.header('Cache-Control', 'private, no-store');

    return await this.productService.resolveProductCards(
      input.ids,
      query.locale,
    );
  }
}

@Controller('me/recommendations')
@UseGuards(CustomerAuthGuard)
export class CustomerRecommendationsController {
  constructor(private readonly productService: ProductService) {}

  /**
   * Returns up to 8 member recommendations based on delivered purchase categories
   * with current analytics consent; deterministic bestseller fallback otherwise.
   * Conforms to API SPECIFICATION § 4.1 line 2646 & § 6 line 446.
   * Cache: private, no-store.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getRecommendations(
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedCustomerRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<RecommendationView> {
    const query = validateRecommendationsQuery(rawQuery);

    res.header('Cache-Control', 'private, no-store');

    return await this.productService.getCustomerRecommendations(
      req.user.id,
      query.limit,
      query.locale,
    );
  }
}
