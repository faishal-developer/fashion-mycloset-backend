import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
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
import { CollectionService } from './collection.service.js';
import {
  validateCollectionInput,
  validateCollectionPatchInput,
  validateCollectionProductsInput,
  validatePublicCollectionQuery,
  validateAdminCollectionQuery,
  validateCollectionProductQuery,
  type CollectionView,
  type AdminCollection,
  type CollectionProductCard,
} from './collection.dto.js';
import { UUID_REGEX } from './brand.constants.js';

@Controller('catalog/collections')
export class CollectionPublicController {
  constructor(private readonly collectionService: CollectionService) {}

  /**
   * GET /api/v1/catalog/collections
   * Public retrieval of published collections.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getCollections(
    @Query() rawQuery: Record<string, unknown>,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<CollectionView>> {
    res.header('Cache-Control', 'public, max-age=300');
    const query = validatePublicCollectionQuery(rawQuery);
    return await this.collectionService.getPublicCollections(query);
  }

  /**
   * GET /api/v1/catalog/collections/:slug
   * Public retrieval of a single published collection by slug.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  @Get(':slug')
  @HttpCode(HttpStatus.OK)
  async getCollectionBySlug(
    @Param('slug') slug: string,
    @Query('locale') locale: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CollectionView> {
    res.header('Cache-Control', 'public, max-age=300');
    const selectedLocale = locale === 'bn' ? 'bn' : 'en';
    return await this.collectionService.getPublicCollectionBySlug(
      slug,
      selectedLocale,
    );
  }
}

@Controller('admin/collections')
@UseGuards(StaffAuthGuard)
export class CollectionAdminController {
  constructor(private readonly collectionService: CollectionService) {}

  /**
   * GET /api/v1/admin/collections
   * Admin listing of collections with search and status filters.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get()
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getCollections(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<AdminCollection>> {
    const query = validateAdminCollectionQuery(rawQuery);
    return await this.collectionService.getAdminCollections(query);
  }

  /**
   * POST /api/v1/admin/collections
   * Admin creation of a new collection.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Post()
  @RequirePermissions('catalog.create')
  @HttpCode(HttpStatus.CREATED)
  async createCollection(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCollection> {
    const input = validateCollectionInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { collection, etag } = await this.collectionService.createCollection(
      input,
      actor,
    );
    res.header('ETag', etag);
    return collection;
  }

  /**
   * GET /api/v1/admin/collections/:collectionId
   * Admin retrieval of single collection with ETag.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get(':collectionId')
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getCollectionById(
    @Param('collectionId') collectionId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCollection> {
    this.assertValidUUID(collectionId, 'collectionId');
    const { collection, etag } =
      await this.collectionService.getAdminCollectionById(collectionId);
    res.header('ETag', etag);
    return collection;
  }

  /**
   * PATCH /api/v1/admin/collections/:collectionId
   * Admin updating of collection fields, slug, or status.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Patch(':collectionId')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async patchCollection(
    @Param('collectionId') collectionId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCollection> {
    this.assertValidUUID(collectionId, 'collectionId');
    const input = validateCollectionPatchInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { collection, etag } = await this.collectionService.updateCollection(
      collectionId,
      input,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return collection;
  }

  /**
   * GET /api/v1/admin/collections/:collectionId/products
   * Admin retrieval of products belonging to a collection.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Get(':collectionId/products')
  @RequirePermissions('catalog.view')
  @HttpCode(HttpStatus.OK)
  async getCollectionProducts(
    @Param('collectionId') collectionId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<CollectionProductCard>> {
    this.assertValidUUID(collectionId, 'collectionId');
    const query = validateCollectionProductQuery(rawQuery);
    return await this.collectionService.getCollectionProducts(
      collectionId,
      query,
    );
  }

  /**
   * PUT /api/v1/admin/collections/:collectionId/products
   * Admin atomic replacement of collection products (max 500).
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  @Put(':collectionId/products')
  @RequirePermissions('catalog.edit')
  @HttpCode(HttpStatus.OK)
  async replaceCollectionProducts(
    @Param('collectionId') collectionId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<AdminCollection> {
    this.assertValidUUID(collectionId, 'collectionId');
    const input = validateCollectionProductsInput(rawBody);
    const actor = {
      id: req.staffId || 'system-staff',
      role: req.staffAuthority?.roleCode || 'admin',
    };

    const { collection, etag } =
      await this.collectionService.replaceCollectionProducts(
        collectionId,
        input,
        ifMatch,
        actor,
      );

    res.header('ETag', etag);
    return collection;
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
