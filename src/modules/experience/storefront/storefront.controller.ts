import {
  Controller,
  Get,
  Query,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { StorefrontService } from './storefront.service.js';
import { StorefrontValidatorService } from './storefront-validator.service.js';
import type { HomeView, PublicBootstrap } from './storefront.types.js';

@Controller('storefront')
export class StorefrontController {
  constructor(
    private readonly storefrontService: StorefrontService,
    private readonly validator: StorefrontValidatorService,
  ) {}

  /**
   * GET /api/v1/storefront/bootstrap
   * Public storefront bootstrap projection (Cache C300, <= 64 KiB).
   * Conforms to API SPECIFICATION.md § 4.1 line 295 & § 4.2 line 323.
   */
  @Get('bootstrap')
  @HttpCode(HttpStatus.OK)
  async getBootstrap(
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<PublicBootstrap> {
    const query = this.validator.validateBootstrapQuery(rawQuery);

    // Cache-Control C300 (300 seconds public caching)
    res.header('Cache-Control', 'public, max-age=300, s-maxage=300');

    return await this.storefrontService.getBootstrap(query.locale);
  }

  /**
   * GET /api/v1/storefront/home
   * Public storefront home projection (Cache C60, <= 256 KiB).
   * Conforms to API SPECIFICATION.md § 4.1 line 296 & § 4.2 line 332.
   */
  @Get('home')
  @HttpCode(HttpStatus.OK)
  async getHome(
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<HomeView> {
    const query = this.validator.validateHomeQuery(rawQuery);

    // Cache-Control C60 (60 seconds public caching)
    res.header('Cache-Control', 'public, max-age=60, s-maxage=60');

    return await this.storefrontService.getHome(
      query.locale,
      query.campaignCode,
    );
  }
}
