import {
  Controller,
  Get,
  Post,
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
import { TagService } from './tag.service.js';
import {
  validateTagInput,
  validateTagPatchInput,
  validateAdminTagQuery,
  type Tag,
} from './tag.dto.js';
import { UUID_REGEX } from './brand.constants.js';

@Controller('admin/tags')
@UseGuards(StaffAuthGuard)
export class TagAdminController {
  constructor(private readonly tagService: TagService) {}

  /**
   * GET /api/v1/admin/tags
   * Admin listing of tags with search and pagination.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get()
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getTags(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<Tag>> {
    const query = validateAdminTagQuery(rawQuery);
    return await this.tagService.getAdminTags(query);
  }

  /**
   * POST /api/v1/admin/tags
   * Admin creation of a new tag with unique slug.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Post()
  @RequirePermissions('catalog.create')
  @HttpCode(HttpStatus.CREATED)
  async createTag(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Tag> {
    const input = validateTagInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { tag, etag } = await this.tagService.createTag(input, actor);
    res.header('ETag', etag);
    return tag;
  }

  /**
   * PATCH /api/v1/admin/tags/:tagId
   * Admin updating of tag slug or localized label.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Patch(':tagId')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async patchTag(
    @Param('tagId') tagId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Tag> {
    this.assertValidUUID(tagId, 'tagId');
    const input = validateTagPatchInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { tag, etag } = await this.tagService.updateTag(
      tagId,
      input,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return tag;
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

@Controller('catalog/tags')
export class TagPublicController {
  constructor(private readonly tagService: TagService) {}

  /**
   * GET /api/v1/catalog/tags
   * Public storefront listing of all active tags.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getTags(
    @Query('locale') rawLocale: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Array<{ id: string; slug: string; name: string }>> {
    const locale = typeof rawLocale === 'string' && rawLocale === 'bn' ? 'bn' : 'en';
    res.header('Cache-Control', 'public, max-age=300, s-maxage=300');
    return await this.tagService.getPublicTags(locale);
  }
}
