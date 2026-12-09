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
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { MediaService, type ActorContext } from './media.service.js';
import {
  validateMediaLinkInput,
  validateMediaPatchInput,
  validateMediaAdminQuery,
  type MediaAsset,
} from './media.dto.js';
import { UUID_REGEX } from './media.constants.js';

@Controller('admin/media')
@UseGuards(StaffAuthGuard)
export class AdminMediaController {
  constructor(private readonly mediaService: MediaService) {}

  /**
   * GET /api/v1/admin/media
   * Lists media assets with cursor pagination and optional purpose/status filters.
   * Conforms to API SPECIFICATION.md § 8.3.
   */
  @Get()
  @RequirePermissions('media.view')
  @HttpCode(HttpStatus.OK)
  async listMedia(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<Page<MediaAsset>> {
    const query = validateMediaAdminQuery(rawQuery);
    return await this.mediaService.listMediaAssets(query);
  }

  /**
   * POST /api/v1/admin/media
   * Creates and verifies an external media link with bounded SSRF checks.
   * Conforms to API SPECIFICATION.md § 8.3.
   */
  @Post()
  @RequirePermissions('media.create')
  @HttpCode(HttpStatus.CREATED)
  async createMedia(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<MediaAsset> {
    const input = validateMediaLinkInput(rawBody);
    const actor: ActorContext = {
      userId: req.user?.id,
      staffId: req.staffId,
      email: req.user?.email,
      role: req.staffAuthority?.roleCode,
      permissions: req.staffAuthority?.permissions,
    };

    const { asset, etag } = await this.mediaService.createMediaAsset(
      input,
      actor,
    );

    res.header('Location', `/admin/media/${asset.id}`);
    res.header('ETag', etag);

    return asset;
  }

  /**
   * POST /api/v1/admin/media/upload
   * Accepts base64 encoded image upload payload, saves via StorageProvider, and creates MediaAsset.
   */
  @Post('upload')
  @RequirePermissions('media.create')
  @HttpCode(HttpStatus.CREATED)
  async uploadMedia(
    @Body() rawBody: any,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<MediaAsset> {
    if (!rawBody || typeof rawBody !== 'object') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be an object with base64 data.',
      });
    }

    const { base64, filename, mimeType, purpose } = rawBody;
    if (!base64 || typeof base64 !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field "base64" is required.',
      });
    }

    // Strip data URL prefix if present (e.g. data:image/png;base64,...)
    const cleanBase64 = base64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    const actor: ActorContext = {
      userId: req.user?.id,
      staffId: req.staffId,
      email: req.user?.email,
      role: req.staffAuthority?.roleCode,
      permissions: req.staffAuthority?.permissions,
    };

    const { asset, etag } = await this.mediaService.uploadMediaAsset(
      buffer,
      filename || 'upload.png',
      mimeType || 'image/png',
      purpose || 'product',
      actor,
    );

    res.header('Location', `/admin/media/${asset.id}`);
    res.header('ETag', etag);
    return asset;
  }

  /**
   * GET /api/v1/admin/media/:assetId
   * Retrieves single media asset by ID with canonical ETag.
   * Conforms to API SPECIFICATION.md § 8.3.
   */
  @Get(':assetId')
  @RequirePermissions('media.view')
  @HttpCode(HttpStatus.OK)
  async getMediaById(
    @Param('assetId') assetId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<MediaAsset> {
    this.assertValidUUID(assetId, 'assetId');
    const { asset, etag } = await this.mediaService.getMediaAssetById(assetId);

    res.header('ETag', etag);
    return asset;
  }

  /**
   * PATCH /api/v1/admin/media/:assetId
   * Updates media asset status ('ready' | 'published' | 'archived') with If-Match concurrency check.
   * Conforms to API SPECIFICATION.md § 8.3.
   */
  @Patch(':assetId')
  @RequirePermissions('media.edit')
  @HttpCode(HttpStatus.OK)
  async patchMedia(
    @Param('assetId') assetId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<MediaAsset> {
    this.assertValidUUID(assetId, 'assetId');
    const input = validateMediaPatchInput(rawBody);
    const actor: ActorContext = {
      userId: req.user?.id,
      staffId: req.staffId,
      email: req.user?.email,
      role: req.staffAuthority?.roleCode,
      permissions: req.staffAuthority?.permissions,
    };

    const { asset, etag } = await this.mediaService.patchMediaAsset(
      assetId,
      input,
      ifMatch,
      actor,
    );

    res.header('ETag', etag);
    return asset;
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

@Controller('media/files')
export class PublicMediaFilesController {
  constructor(private readonly mediaService: MediaService) {}

  /**
   * GET /api/v1/media/files/:filename
   * Serves files stored locally by the local storage provider.
   */
  @Get(':filename')
  async serveFile(
    @Param('filename') filename: string,
    @Res() res: FastifyReply,
  ): Promise<void> {
    const filePath = await this.mediaService.getLocalFilePath(filename);
    if (!filePath) {
      res.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `File "${filename}" not found in storage.`,
        },
      });
      return;
    }

    const ext = path.extname(filename).toLowerCase();
    let contentType = 'application/octet-stream';
    if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    else if (ext === '.png') contentType = 'image/png';
    else if (ext === '.webp') contentType = 'image/webp';
    else if (ext === '.avif') contentType = 'image/avif';

    res.header('Content-Type', contentType);
    res.header('Cache-Control', 'public, max-age=31536000, immutable');
    const stream = createReadStream(filePath);
    return res.send(stream);
  }
}
