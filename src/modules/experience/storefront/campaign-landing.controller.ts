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
import { StorefrontService } from './storefront.service.js';
import { StorefrontValidatorService } from './storefront-validator.service.js';
import type { CampaignLanding } from './storefront.types.js';

@Controller('content/campaigns')
export class CampaignLandingController {
  constructor(
    private readonly storefrontService: StorefrontService,
    private readonly validator: StorefrontValidatorService,
  ) {}

  /**
   * GET /api/v1/content/campaigns/:code
   * Public campaign landing projection (Cache C60, 404 on absent/expired code).
   * Conforms to API SPECIFICATION.md § 4.1 line 313 & § 4.2 line 338.
   */
  @Get(':code')
  @HttpCode(HttpStatus.OK)
  async getCampaignLanding(
    @Param('code') rawCode: string,
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CampaignLanding> {
    const code = this.validator.validateCampaignCodeParam(rawCode);
    const query = this.validator.validateCampaignLandingQuery(rawQuery);

    // Cache-Control C60 (60 seconds public caching)
    res.header('Cache-Control', 'public, max-age=60, s-maxage=60');

    return await this.storefrontService.getCampaignLanding(code, query.locale);
  }
}
