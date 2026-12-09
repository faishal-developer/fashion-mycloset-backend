import {
  Controller,
  Get,
  Param,
  Query,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { ProductService } from './product.service.js';
import type { ProductDetail, ProductCard } from './product.dto.js';
import { SLUG_REGEX } from './product.constants.js';
import {
  validateProductListQuery,
  validateProductFiltersQuery,
  type ProductFilters,
} from './product-browse.dto.js';

@Controller('catalog/products')
export class ProductPublicController {
  constructor(private readonly productService: ProductService) {}

  /**
   * GET /api/v1/catalog/products
   * Public storefront paginated product browse and bounded bilingual search.
   * Conforms to API SPECIFICATION.md § 4.1 line 300, 317 & § 4.2 line 326.
   * Cache: C60 for normalized standard lists; search no-store.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getProducts(
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<ProductCard>> {
    const query = validateProductListQuery(rawQuery);

    if (query.q) {
      res.header('Cache-Control', 'private, no-store');
    } else {
      res.header('Cache-Control', 'public, max-age=60, s-maxage=60');
    }

    return await this.productService.getPublicProducts(query);
  }

  /**
   * GET /api/v1/catalog/products/:slug
   * Public storefront product detail projection.
   * Conforms to API SPECIFICATION.md § 4.1 line 301 & § 4.2 line 327.
   */
  @Get(':slug')
  @HttpCode(HttpStatus.OK)
  async getProductBySlug(
    @Param('slug') slug: string,
    @Query('locale') rawLocale: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<ProductDetail> {
    if (!slug || typeof slug !== 'string' || !SLUG_REGEX.test(slug)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'slug must be a valid lowercase URL slug (1..160 chars).',
        details: [
          {
            field: 'slug',
            code: 'INVALID_SLUG',
            message: 'Slug format invalid',
          },
        ],
      });
    }

    const locale =
      typeof rawLocale === 'string' && rawLocale.trim()
        ? rawLocale.trim()
        : 'en';

    const { detail, etag } =
      await this.productService.getPublicProductDetailBySlug(slug, locale);

    // Public cache control C60 (60 seconds)
    res.header('Cache-Control', 'public, max-age=60, s-maxage=60');
    res.header('ETag', etag);

    return detail;
  }
}

@Controller('catalog/product-filters')
export class ProductFiltersPublicController {
  constructor(private readonly productService: ProductService) {}

  /**
   * GET /api/v1/catalog/product-filters
   * Precomputed bounded filter metadata for storefront.
   * Conforms to API SPECIFICATION.md § 4.1 line 299 & § 4.2 line 325.
   * Cache: C300.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getProductFilters(
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<ProductFilters> {
    const query = validateProductFiltersQuery(rawQuery);

    res.header('Cache-Control', 'public, max-age=300');

    return await this.productService.getPublicProductFilters(query);
  }
}
