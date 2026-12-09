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
import { CategoryService } from './category.service.js';
import {
  validateCategoryCreateInput,
  validateCategoryPatchInput,
  validateCategoryArchiveInput,
  validatePublicChildrenQuery,
  validateAdminCategoryQuery,
  type CategoryNode,
  type AdminCategory,
  type CategoryAdminTree,
} from './category.dto.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Controller('catalog/categories')
export class CategoryPublicController {
  constructor(private readonly categoryService: CategoryService) {}

  /**
   * GET /api/v1/catalog/categories
   * Public retrieval of 4 active root category summaries.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getRoots(
    @Query('locale') locale: string | undefined,
    @Query('includeChildren') includeChildren: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CategoryNode[]> {
    res.header('Cache-Control', 'public, max-age=300');
    const selectedLocale = locale === 'bn' ? 'bn' : 'en';
    const shouldIncludeChildren =
      includeChildren === 'true' || includeChildren === '1';
    return await this.categoryService.getPublicRoots(
      selectedLocale,
      shouldIncludeChildren,
    );
  }

  /**
   * GET /api/v1/catalog/categories/:slug/children
   * Public retrieval of shallow subcategories for a given parent slug.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300, max 48/page).
   */
  @Get(':slug/children')
  @HttpCode(HttpStatus.OK)
  async getChildren(
    @Param('slug') slug: string,
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<CategoryNode>> {
    res.header('Cache-Control', 'public, max-age=300');
    const query = validatePublicChildrenQuery(rawQuery);
    return await this.categoryService.getPublicChildren(slug, query);
  }
}

@Controller('admin/categories')
@UseGuards(StaffAuthGuard)
export class CategoryAdminController {
  constructor(private readonly categoryService: CategoryService) {}

  /**
   * GET /api/v1/admin/categories
   * Admin retrieval of the bounded category tree (or child page if parentId is supplied).
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get()
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getAdminTree(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<CategoryAdminTree | Page<AdminCategory>> {
    const query = validateAdminCategoryQuery(rawQuery);
    return await this.categoryService.getAdminTree(query);
  }

  /**
   * POST /api/v1/admin/categories
   * Admin creation of a new subcategory. Requires parentId (no fifth root).
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Post()
  @RequirePermissions('catalog.create')
  @HttpCode(HttpStatus.CREATED)
  async createCategory(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCategory> {
    const input = validateCategoryCreateInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { entity, etag } = await this.categoryService.createCategory(
      input,
      actor,
    );
    res.header('ETag', etag);
    return entity;
  }

  /**
   * PATCH /api/v1/admin/categories/:categoryId
   * Admin updates to category fields, display names, slugs, or parent (reparenting).
   * Requires If-Match header with strong ETag.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Patch(':categoryId')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async patchCategory(
    @Param('categoryId') categoryId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCategory> {
    this.assertValidCategoryId(categoryId);
    const input = validateCategoryPatchInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { entity, etag } = await this.categoryService.updateCategory(
      categoryId,
      input,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return entity;
  }

  /**
   * POST /api/v1/admin/categories/:categoryId/archive
   * Admin archiving of a category. Requires reason and If-Match ETag.
   * Prohibited for roots and categories with active children or linked products.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Post(':categoryId/archive')
  @RequirePermissions('catalog.delete')
  @HttpCode(HttpStatus.OK)
  async archiveCategory(
    @Param('categoryId') categoryId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCategory> {
    this.assertValidCategoryId(categoryId);
    const input = validateCategoryArchiveInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { entity, etag } = await this.categoryService.archiveCategory(
      categoryId,
      input.reason,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return entity;
  }

  private assertValidCategoryId(id: string): void {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'categoryId must be a valid UUID.',
        details: [
          {
            field: 'categoryId',
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }
  }
}
