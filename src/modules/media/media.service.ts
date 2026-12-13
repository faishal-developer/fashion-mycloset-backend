import { Injectable, Logger, Inject } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { LocalStorageProvider } from '../platform/storage/local-storage.provider.js';
import {
  STORAGE_PROVIDER_TOKEN,
  type StorageProvider,
} from '../platform/storage/storage.types.js';
import type { QueryResultRow } from 'pg';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { MEDIA_CONSTANTS } from './media.constants.js';
import {
  type MediaAsset,
  type MediaLinkInput,
  type MediaPatchInput,
  type MediaAdminQuery,
} from './media.dto.js';
import {
  validateImageUrlFormat,
  inspectRemoteImage,
  inspectImageMagicAndDimensions,
} from './image-validator.util.js';

export interface ActorContext {
  userId?: string | null;
  staffId?: string | null;
  email?: string | null;
  role?: string | null;
  permissions?: ReadonlySet<string>;
}

export interface MediaAssetRow {
  id: string;
  uploaded_by_user_id: string | null;
  purpose: string;
  image_url: string;
  thumbnail_url: string | null;
  mime_type: string;
  byte_size: string | number;
  thumbnail_bytes: string | number | null;
  width: number;
  height: number;
  status: string;
  validated_at: Date | string;
  published_at: Date | string | null;
  updated_at: Date | string;
  created_at: Date | string;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    @Inject(STORAGE_PROVIDER_TOKEN)
    private readonly storageProvider: StorageProvider,
    private readonly localStorageProvider: LocalStorageProvider,
  ) {}

  /**
   * Helper to execute queries on a specific client (transaction) or fallback to pool.
   */
  private async queryHelper<T extends QueryResultRow = any>(
    client: any,
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: T[] }> {
    if (client && typeof client.query === 'function') {
      return client.query(sql, params);
    }
    return this.db.query<T>(sql, params);
  }

  /**
   * Computes a canonical ETag for a media asset based on its state and updated_at.
   */
  computeAssetETag(row: MediaAssetRow): string {
    const updatedAtIso =
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString();

    return this.etagService.computeStateETag('media', row.id, {
      id: row.id,
      status: row.status,
      updated_at: updatedAtIso,
    });
  }

  /**
   * Maps a raw database row to the public/admin MediaAsset representation.
   */
  mapToMediaAsset(row: MediaAssetRow): MediaAsset {
    return {
      id: row.id,
      uploadedByUserId: row.uploaded_by_user_id,
      purpose: row.purpose as any,
      imageUrl: row.image_url,
      thumbnailUrl: row.thumbnail_url,
      mimeType: row.mime_type as any,
      byteSize: Number(row.byte_size),
      thumbnailBytes:
        row.thumbnail_bytes !== null ? Number(row.thumbnail_bytes) : null,
      width: row.width,
      height: row.height,
      status: row.status as any,
      validatedAt:
        row.validated_at instanceof Date
          ? row.validated_at.toISOString()
          : new Date(row.validated_at).toISOString(),
      publishedAt: row.published_at
        ? row.published_at instanceof Date
          ? row.published_at.toISOString()
          : new Date(row.published_at).toISOString()
        : null,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(row.created_at).toISOString(),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(row.updated_at).toISOString(),
    };
  }

  /**
   * POST /admin/media
   * Validates external image (and optional thumbnail) with SSRF and bounded streaming checks,
   * then inserts into media_assets with status 'ready'.
   */
  async createMediaAsset(
    input: MediaLinkInput,
    actor: ActorContext,
  ): Promise<{ asset: MediaAsset; etag: string }> {
    // 1. Validate image URL format and protocol
    const parsedImageUrl = validateImageUrlFormat(input.imageUrl, 'imageUrl');

    // 2. Perform bounded remote verification of main image
    await inspectRemoteImage(
      parsedImageUrl,
      input.mimeType,
      input.byteSize,
      input.width,
      input.height,
      MEDIA_CONSTANTS.IMAGE_MAX_BYTES,
      'imageUrl',
    );

    // 3. Perform bounded remote verification of optional thumbnail
    if (input.thumbnailUrl && input.thumbnailBytes) {
      const parsedThumbUrl = validateImageUrlFormat(
        input.thumbnailUrl,
        'thumbnailUrl',
      );
      await inspectRemoteImage(
        parsedThumbUrl,
        input.mimeType,
        input.thumbnailBytes,
        0, // Thumbnail dimensions are not explicitly declared in MediaLinkInput
        0,
        MEDIA_CONSTANTS.THUMBNAIL_MAX_BYTES,
        'thumbnailUrl',
      );
    }

    // 4. Insert into database inside Unit of Work
    return await this.uow.execute(async (ctx) => {
      const insertSql = `
        INSERT INTO media_assets (
          uploaded_by_user_id,
          purpose,
          image_url,
          thumbnail_url,
          mime_type,
          byte_size,
          thumbnail_bytes,
          width,
          height,
          status,
          validated_at,
          published_at,
          updated_at,
          created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ready', NOW(), NULL, NOW(), NOW())
        RETURNING *;
      `;

      const insertRes = await this.queryHelper<MediaAssetRow>(
        ctx.client,
        insertSql,
        [
          actor.userId ?? null,
          input.purpose,
          input.imageUrl,
          input.thumbnailUrl ?? null,
          input.mimeType,
          input.byteSize,
          input.thumbnailBytes ?? null,
          input.width,
          input.height,
        ],
      );

      const row = insertRes.rows[0];

      // Record audit event
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.staffId, role: actor.role },
        action: 'media.asset_created',
        resourceType: 'media_asset',
        resourceIdentity: row.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          purpose: row.purpose,
          imageUrl: row.image_url,
          mimeType: row.mime_type,
          byteSize: row.byte_size,
        },
      });

      const asset = this.mapToMediaAsset(row);
      const etag = this.computeAssetETag(row);

      return { asset, etag };
    });
  }

  /**
   * GET /admin/media/{assetId}
   * Retrieves single media asset by ID with canonical ETag.
   */
  async getMediaAssetById(
    assetId: string,
  ): Promise<{ asset: MediaAsset; etag: string }> {
    const res = await this.db.query<MediaAssetRow>(
      `SELECT * FROM media_assets WHERE id = $1;`,
      [assetId],
    );

    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Media asset with ID "${assetId}" not found.`,
      });
    }

    const row = res.rows[0];
    const asset = this.mapToMediaAsset(row);
    const etag = this.computeAssetETag(row);

    return { asset, etag };
  }

  /**
   * GET /admin/media
   * Lists media assets with cursor pagination and optional filtering by purpose and status.
   */
  async listMediaAssets(query: MediaAdminQuery): Promise<Page<MediaAsset>> {
    const limit = query.limit ?? MEDIA_CONSTANTS.DEFAULT_LIMIT;
    const filters: Record<string, unknown> = {};
    const whereParts: string[] = ['1=1'];
    const params: unknown[] = [];

    if (query.purpose) {
      params.push(query.purpose);
      whereParts.push(`purpose = $${params.length}`);
      filters.purpose = query.purpose;
    }

    if (query.status) {
      params.push(query.status);
      whereParts.push(`status = $${params.length}`);
      filters.status = query.status;
    }

    let cursorCreatedAt: string | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters,
      });
      cursorCreatedAt = String(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    if (cursorCreatedAt !== null && cursorId !== null) {
      params.push(cursorCreatedAt, cursorId);
      whereParts.push(`
        (created_at < $${params.length - 1} OR (created_at = $${params.length - 1} AND id < $${params.length}))
      `);
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT *
      FROM media_assets
      WHERE ${whereParts.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<MediaAssetRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: MediaAsset[] = pageRows.map((r) => this.mapToMediaAsset(r));

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      const lastCreatedAtIso =
        last.created_at instanceof Date
          ? last.created_at.toISOString()
          : new Date(last.created_at).toISOString();

      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: lastCreatedAtIso,
        lastId: last.id,
        filters,
      });
    }

    return {
      data: items,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  /**
   * PATCH /admin/media/{assetId}
   * Updates media asset status ('ready' | 'published' | 'archived') with If-Match concurrency check.
   * Content and URLs are immutable and cannot be overwritten.
   */
  async patchMediaAsset(
    assetId: string,
    input: MediaPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ asset: MediaAsset; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with media asset ETag is required to update status.',
      });
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Fetch and lock media asset
      const fetchSql = `SELECT * FROM media_assets WHERE id = $1 FOR UPDATE;`;
      const fetchRes = await this.queryHelper<MediaAssetRow>(
        ctx.client,
        fetchSql,
        [assetId],
      );

      if (fetchRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Media asset with ID "${assetId}" not found.`,
        });
      }

      const row = fetchRes.rows[0];

      // 2. Concurrency check
      const currentETag = this.computeAssetETag(row);
      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Media asset has been modified by another transaction. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Update status and published_at if applicable
      const shouldSetPublishedAt =
        input.status === 'published' && row.published_at === null;

      const updateSql = `
        UPDATE media_assets
        SET
          status = $1,
          published_at = CASE WHEN $2 THEN NOW() ELSE published_at END,
          updated_at = NOW()
        WHERE id = $3
        RETURNING *;
      `;

      const updateRes = await this.queryHelper<MediaAssetRow>(
        ctx.client,
        updateSql,
        [input.status, shouldSetPublishedAt, assetId],
      );

      const updatedRow = updateRes.rows[0];

      // Record audit event
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.staffId, role: actor.role },
        action: 'media.asset_updated',
        resourceType: 'media_asset',
        resourceIdentity: updatedRow.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          oldStatus: row.status,
          newStatus: updatedRow.status,
        },
      });

      const updatedAsset = this.mapToMediaAsset(updatedRow);
      const newETag = this.computeAssetETag(updatedRow);

      return { asset: updatedAsset, etag: newETag };
    });
  }

  /**
   * Uploads raw binary image file via StorageProvider and creates a ready media_assets record.
   */
  async uploadMediaAsset(
    buffer: Buffer,
    filename: string,
    declaredMime: string,
    purpose: string,
    actor: ActorContext,
  ): Promise<{ asset: MediaAsset; etag: string }> {
    // 1. Validate magic bytes and dimensions using pure-JS inspector
    let magicResult: { detectedMime: any; width: number; height: number };
    try {
      magicResult = inspectImageMagicAndDimensions(buffer);
    } catch (err: any) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Image validation failed: ${err.message}`,
        details: [{ field: 'file', code: 'INVALID_IMAGE', message: err.message }],
      });
    }

    if (buffer.length > MEDIA_CONSTANTS.IMAGE_MAX_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Image exceeds max byte size of ${MEDIA_CONSTANTS.IMAGE_MAX_BYTES} bytes (actual: ${buffer.length} bytes).`,
        details: [
          {
            field: 'file',
            code: 'EXCEEDS_BYTE_LIMIT',
            message: `Max allowed is ${MEDIA_CONSTANTS.IMAGE_MAX_BYTES} bytes`,
          },
        ],
      });
    }

    // 2. Upload via StorageProvider
    const stored = await this.storageProvider.upload(
      buffer,
      filename,
      magicResult.detectedMime,
    );

    // 3. Insert into media_assets inside UOW (clean up file on DB failure)
    try {
      return await this.uow.execute(async (ctx) => {
      const insertSql = `
        INSERT INTO media_assets (
          uploaded_by_user_id,
          purpose,
          image_url,
          thumbnail_url,
          mime_type,
          byte_size,
          thumbnail_bytes,
          width,
          height,
          status,
          validated_at,
          published_at,
          updated_at,
          created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ready', NOW(), NULL, NOW(), NOW())
        RETURNING *;
      `;

      const insertRes = await this.queryHelper<MediaAssetRow>(
        ctx.client,
        insertSql,
        [
          actor.userId ?? null,
          purpose || 'product',
          stored.url,
          null,
          magicResult.detectedMime,
          stored.byteSize,
          null,
          magicResult.width || 800,
          magicResult.height || 800,
        ],
      );

      const row = insertRes.rows[0];

      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.staffId, role: actor.role },
        action: 'media.asset_uploaded',
        resourceType: 'media_asset',
        resourceIdentity: row.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          purpose: row.purpose,
          imageUrl: row.image_url,
          byteSize: row.byte_size,
        },
      });

      const asset = this.mapToMediaAsset(row);
      const etag = this.computeAssetETag(row);

      return { asset, etag };
      });
    } catch (err) {
      await this.storageProvider.delete(stored.key);
      throw err;
    }
  }

  /**
   * Retrieves physical path for stored file in local storage.
   */
  async getLocalFilePath(key: string): Promise<string | null> {
    return this.localStorageProvider.getFilePath(key);
  }
}
