import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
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
import { UUID_REGEX } from './product.constants.js';
import { UrlRedirectService } from './url-redirect.service.js';
import {
  validateRedirectInput,
  validateRedirectListQuery,
  type RedirectView,
} from './url-redirect.dto.js';

@Controller('admin/url-redirects')
@UseGuards(StaffAuthGuard)
export class UrlRedirectAdminController {
  constructor(private readonly redirectService: UrlRedirectService) {}

  /**
   * GET /api/v1/admin/url-redirects
   * List URL redirects with cursor pagination and optional locale filter.
   * Conforms to API SPECIFICATION.md § 8.1 line 615.
   */
  @Get()
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getRedirects(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<RedirectView>> {
    const query = validateRedirectListQuery(rawQuery);
    return await this.redirectService.listRedirects(query);
  }

  /**
   * POST /api/v1/admin/url-redirects
   * Create or update URL redirect with loop detection and outbox invalidation.
   * Conforms to API SPECIFICATION.md § 8.1 line 616.
   */
  @Post()
  @RequirePermissions('catalog.manage')
  @HttpCode(HttpStatus.CREATED)
  async createRedirect(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<RedirectView> {
    const input = validateRedirectInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const entity = await this.redirectService.createRedirect(input, actor);
    res.header('Location', `/admin/url-redirects/${entity.id}`);
    return entity;
  }

  /**
   * DELETE /api/v1/admin/url-redirects/:redirectId
   * Remove a URL redirect and invalidate navigation cache.
   * Conforms to API SPECIFICATION.md § 8.1 line 617.
   */
  @Delete(':redirectId')
  @RequirePermissions('catalog.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteRedirect(
    @Param('redirectId') redirectId: string,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<void> {
    if (!redirectId || !UUID_REGEX.test(redirectId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'redirectId must be a valid UUID.',
        details: [
          {
            field: 'redirectId',
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }

    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    await this.redirectService.deleteRedirect(redirectId, actor);
  }
}
