import {
  Controller,
  Get,
  Query,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { UrlRedirectService } from './url-redirect.service.js';
import type { PathResolution } from './url-redirect.dto.js';

@Controller('storefront')
export class StorefrontResolvePathController {
  constructor(private readonly redirectService: UrlRedirectService) {}

  /**
   * GET /api/v1/storefront/resolve-path
   * Public bounded destination resolution for Storefront SSR/Routing.
   * Conforms to API SPECIFICATION.md § 4.1 line 308 & § 4.2 line 444.
   */
  @Get('resolve-path')
  @HttpCode(HttpStatus.OK)
  async resolvePath(
    @Query('path') rawPath: unknown,
    @Query('locale') rawLocale: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<PathResolution> {
    if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Query parameter "path" is required and must be a non-empty string.',
        details: [
          {
            field: 'path',
            code: 'REQUIRED',
            message: 'Path parameter is required',
          },
        ],
      });
    }

    const locale =
      typeof rawLocale === 'string' && rawLocale.trim()
        ? rawLocale.trim()
        : 'en';

    const resolution = await this.redirectService.resolvePath(rawPath, locale);

    // Public cache control C300 (300 seconds = 5 minutes)
    res.header('Cache-Control', 'public, max-age=300, s-maxage=300');

    return resolution;
  }
}
