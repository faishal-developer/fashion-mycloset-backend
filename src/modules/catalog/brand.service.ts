import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { ActorContext } from './category.service.js';
import { BRAND_CONSTANTS } from './brand.constants.js';
import type {
  BrandInput,
  BrandPatchInput,
  BrandView,
  AdminBrand,
  PublicBrandQuery,
  AdminBrandQuery,
  ImageView,
} from './brand.dto.js';

interface BrandRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  logo_asset_id: string | null;
  status: 'active' | 'archived';
  created_at: Date | string;
  updated_at: Date | string;
  product_count?: number | string | null;
  // joined media fields
  logo_url?: string | null;
  logo_thumbnail_url?: string | null;
  logo_width?: number | null;
  logo_height?: number | null;
  logo_byte_size?: number | string | null;
}

@Injectable()
export class BrandService {
  private readonly logger = new Logger(BrandService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Public: Paginated list of active brands.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  async getPublicBrands(query: PublicBrandQuery): Promise<Page<BrandView>> {
    const limit = query.limit ?? BRAND_CONSTANTS.DEFAULT_PUBLIC_LIMIT;

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      return {
        data: [],
        meta: {
          pagination: {
            limit,
            hasMore: false,
            nextCursor: null,
          },
        },
      };
    }

    let cursorName: string | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'name:asc,id:asc',
        filters: { public: true },
      });
      cursorName = String(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    const params: unknown[] = [];
    let cursorClause = '';

    if (cursorName !== null && cursorId !== null) {
      params.push(cursorName, cursorId);
      cursorClause = `
        AND (
          b.name > $1 
          OR (b.name = $1 AND b.id > $2)
        )
      `;
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        b.id,
        b.name,
        b.slug,
        b.description,
        b.logo_asset_id,
        b.status,
        b.created_at,
        b.updated_at,
        ma.image_url AS logo_url,
        ma.thumbnail_url AS logo_thumbnail_url,
        ma.width AS logo_width,
        ma.height AS logo_height,
        ma.byte_size AS logo_byte_size
      FROM brands b
      LEFT JOIN media_assets ma ON ma.id = b.logo_asset_id
      WHERE b.status = 'active'
      ${cursorClause}
      ORDER BY b.name ASC, b.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<BrandRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: BrandView[] = pageRows.map((r) => this.mapToBrandView(r));

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'name:asc,id:asc',
        lastValue: last.name,
        lastId: last.id,
        filters: { public: true },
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
   * Public: Single active brand by slug.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  async getPublicBrandBySlug(slug: string): Promise<BrandView> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Brand with slug "${slug}" not found.`,
      });
    }

    const sql = `
      SELECT
        b.id,
        b.name,
        b.slug,
        b.description,
        b.logo_asset_id,
        b.status,
        b.created_at,
        b.updated_at,
        ma.image_url AS logo_url,
        ma.thumbnail_url AS logo_thumbnail_url,
        ma.width AS logo_width,
        ma.height AS logo_height,
        ma.byte_size AS logo_byte_size
      FROM brands b
      LEFT JOIN media_assets ma ON ma.id = b.logo_asset_id
      WHERE b.slug = $1 AND b.status = 'active';
    `;

    const res = await this.db.query<BrandRow>(sql, [slug]);
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Brand with slug "${slug}" not found or is archived.`,
        details: [
          {
            field: 'slug',
            code: 'BRAND_NOT_FOUND',
            message: 'Brand not found',
          },
        ],
      });
    }

    return this.mapToBrandView(res.rows[0]);
  }

  /**
   * Admin: List brands with search and status filtering.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async getAdminBrands(query: AdminBrandQuery): Promise<Page<AdminBrand>> {
    const limit = query.limit ?? BRAND_CONSTANTS.DEFAULT_ADMIN_LIMIT;
    const filters: Record<string, unknown> = {};
    const whereParts: string[] = ['1=1'];
    const params: unknown[] = [];

    if (query.status) {
      params.push(query.status);
      whereParts.push(`b.status = $${params.length}`);
      filters.status = query.status;
    }

    if (query.q) {
      params.push(`%${query.q}%`);
      whereParts.push(
        `(b.name ILIKE $${params.length} OR b.slug ILIKE $${params.length})`,
      );
      filters.q = query.q;
    }

    let cursorSort: string | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'name:asc,id:asc',
        filters,
      });
      cursorSort = String(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    if (cursorSort !== null && cursorId !== null) {
      params.push(cursorSort, cursorId);
      whereParts.push(`
        (b.name > $${params.length - 1} OR (b.name = $${params.length - 1} AND b.id > $${params.length}))
      `);
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        b.id,
        b.name,
        b.slug,
        b.description,
        b.logo_asset_id,
        b.status,
        b.created_at,
        b.updated_at,
        (SELECT COUNT(*)::int FROM products p WHERE p.brand_id = b.id) AS product_count,
        ma.image_url AS logo_url,
        ma.thumbnail_url AS logo_thumbnail_url,
        ma.width AS logo_width,
        ma.height AS logo_height,
        ma.byte_size AS logo_byte_size
      FROM brands b
      LEFT JOIN media_assets ma ON ma.id = b.logo_asset_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY b.name ASC, b.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<BrandRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: AdminBrand[] = pageRows.map((r) => this.mapToAdminBrand(r));

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'name:asc,id:asc',
        lastValue: last.name,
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
   * Admin: Get brand by ID with ETag.
   */
  async getAdminBrandById(
    id: string,
  ): Promise<{ brand: AdminBrand; etag: string }> {
    const sql = `
      SELECT
        b.id,
        b.name,
        b.slug,
        b.description,
        b.logo_asset_id,
        b.status,
        b.created_at,
        b.updated_at,
        ma.image_url AS logo_url,
        ma.thumbnail_url AS logo_thumbnail_url,
        ma.width AS logo_width,
        ma.height AS logo_height,
        ma.byte_size AS logo_byte_size
      FROM brands b
      LEFT JOIN media_assets ma ON ma.id = b.logo_asset_id
      WHERE b.id = $1;
    `;

    const res = await this.db.query<BrandRow>(sql, [id]);
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Brand with ID "${id}" was not found.`,
        details: [
          {
            field: 'brandId',
            code: 'BRAND_NOT_FOUND',
            message: 'Brand not found',
          },
        ],
      });
    }

    const row = res.rows[0];
    const brand = this.mapToAdminBrand(row);
    const etag = this.computeBrandETag(row);

    return { brand, etag };
  }

  /**
   * Admin: Create brand.
   */
  async createBrand(
    input: BrandInput,
    actor: ActorContext,
  ): Promise<{ brand: AdminBrand; etag: string }> {
    return this.uow.execute(async (ctx) => {
      // 1. Slug collision check
      const slugRes = await ctx.client.query<{ id: string }>(
        `SELECT id FROM brands WHERE slug = $1;`,
        [input.slug],
      );
      if (slugRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Brand with slug "${input.slug}" already exists.`,
          details: [
            {
              field: 'slug',
              code: 'SLUG_NOT_UNIQUE',
              message: 'Slug already taken',
            },
          ],
        });
      }

      // 2. Validate logo asset if provided
      if (input.logoAssetId) {
        const assetRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM media_assets WHERE id = $1;`,
          [input.logoAssetId],
        );
        if (assetRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Media asset "${input.logoAssetId}" does not exist.`,
            details: [
              {
                field: 'logoAssetId',
                code: 'ASSET_NOT_FOUND',
                message: 'Media asset not found',
              },
            ],
          });
        }
      }

      // 3. Insert brand
      const status = input.status ?? BRAND_CONSTANTS.DEFAULT_STATUS;
      const insertSql = `
        INSERT INTO brands (name, slug, description, logo_asset_id, status, updated_at)
        VALUES ($1, $2, $3, $4, $5, NOW())
        RETURNING id, name, slug, description, logo_asset_id, status, created_at, updated_at;
      `;
      const insertRes = await ctx.client.query<BrandRow>(insertSql, [
        input.name,
        input.slug,
        input.description ?? null,
        input.logoAssetId ?? null,
        status,
      ]);
      const createdRow = insertRes.rows[0];

      // 4. Retrieve with media asset join if present
      let logoUrl: string | null = null;
      let logoThumbnailUrl: string | null = null;
      let logoWidth: number | null = null;
      let logoHeight: number | null = null;
      let logoByteSize: number | string | null = null;

      if (createdRow.logo_asset_id) {
        const maRes = await ctx.client.query<{
          image_url: string;
          thumbnail_url: string | null;
          width: number;
          height: number;
          byte_size: number | string;
        }>(
          `SELECT image_url, thumbnail_url, width, height, byte_size FROM media_assets WHERE id = $1;`,
          [createdRow.logo_asset_id],
        );
        if (maRes.rows.length > 0) {
          const ma = maRes.rows[0];
          logoUrl = ma.image_url;
          logoThumbnailUrl = ma.thumbnail_url;
          logoWidth = ma.width;
          logoHeight = ma.height;
          logoByteSize = ma.byte_size;
        }
      }

      const fullRow: BrandRow = {
        ...createdRow,
        logo_url: logoUrl,
        logo_thumbnail_url: logoThumbnailUrl,
        logo_width: logoWidth,
        logo_height: logoHeight,
        logo_byte_size: logoByteSize,
      };

      const brand = this.mapToAdminBrand(fullRow);
      const etag = this.computeBrandETag(createdRow);

      // 5. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.brand_created',
        resourceType: 'brand',
        resourceIdentity: brand.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          name: brand.name,
          slug: brand.slug,
          status: brand.status,
        },
      });

      ctx.recordOutbox({
        eventKey: `brand:created:${brand.id}`,
        topic: 'catalog.brand_changed',
        aggregateType: 'brand',
        aggregateIdentity: brand.id,
        payload: {
          action: 'created',
          brandId: brand.id,
          slug: brand.slug,
          status: brand.status,
        },
      });

      return { brand, etag };
    });
  }

  /**
   * Admin: Update brand with optimistic concurrency ETag and 301 URL redirects.
   */
  async updateBrand(
    id: string,
    input: BrandPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ brand: AdminBrand; etag: string }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with current resource ETag is required for PATCH.',
        details: [
          {
            field: 'headers.if-match',
            code: 'MISSING_ETAG',
            message: 'Header missing',
          },
        ],
      });
    }

    return this.uow.execute(async (ctx) => {
      // 1. Fetch current row FOR UPDATE
      const currentRes = await ctx.client.query<BrandRow>(
        `SELECT id, name, slug, description, logo_asset_id, status, created_at, updated_at
         FROM brands WHERE id = $1 FOR UPDATE;`,
        [id],
      );

      if (currentRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Brand with ID "${id}" was not found.`,
          details: [
            {
              field: 'brandId',
              code: 'BRAND_NOT_FOUND',
              message: 'Brand not found',
            },
          ],
        });
      }

      const current = currentRes.rows[0];

      // 2. Concurrency ETag verification
      const currentETag = this.computeBrandETag(current);
      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Resource has been modified by another request. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Logo asset verification
      let newLogoAssetId = current.logo_asset_id;
      if (input.logoAssetId !== undefined) {
        if (input.logoAssetId !== null) {
          const maRes = await ctx.client.query<{ id: string }>(
            `SELECT id FROM media_assets WHERE id = $1;`,
            [input.logoAssetId],
          );
          if (maRes.rows.length === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Media asset "${input.logoAssetId}" does not exist.`,
              details: [
                {
                  field: 'logoAssetId',
                  code: 'ASSET_NOT_FOUND',
                  message: 'Asset not found',
                },
              ],
            });
          }
          newLogoAssetId = input.logoAssetId;
        } else {
          newLogoAssetId = null;
        }
      }

      // 4. Slug collision and redirect
      let newSlug = current.slug;
      if (input.slug && input.slug !== current.slug) {
        const slugRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM brands WHERE slug = $1 AND id <> $2;`,
          [input.slug, id],
        );
        if (slugRes.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Brand with slug "${input.slug}" already exists.`,
            details: [
              {
                field: 'slug',
                code: 'SLUG_NOT_UNIQUE',
                message: 'Slug already taken',
              },
            ],
          });
        }
        newSlug = input.slug;

        // If previously active, record 301 redirect and cache invalidation
        if (current.status === 'active') {
          const oldPath = `/catalog/brands/${current.slug}`;
          const newPath = `/catalog/brands/${newSlug}`;

          await ctx.client.query(
            `INSERT INTO url_redirects (locale, old_path, new_path, status_code)
             VALUES ('en', $1, $2, 301)
             ON CONFLICT (locale, old_path) DO UPDATE
             SET new_path = EXCLUDED.new_path, created_at = NOW();`,
            [oldPath, newPath],
          );

          ctx.recordOutbox({
            eventKey: `redirect:created:brand:${current.id}:${Date.now()}`,
            topic: 'navigation.cache_invalidated',
            aggregateType: 'brand',
            aggregateIdentity: current.id,
            payload: {
              reason: 'slug_change',
              oldPath,
              newPath,
            },
          });
        }
      }

      // 5. Compute merged fields
      const newName = input.name ?? current.name;
      const newDescription =
        input.description !== undefined
          ? input.description
          : current.description;
      const newStatus = input.status ?? current.status;

      // 6. Update row
      const updateSql = `
        UPDATE brands
        SET name = $1, slug = $2, description = $3, logo_asset_id = $4, status = $5, updated_at = NOW()
        WHERE id = $6
        RETURNING id, name, slug, description, logo_asset_id, status, created_at, updated_at;
      `;
      const updateRes = await ctx.client.query<BrandRow>(updateSql, [
        newName,
        newSlug,
        newDescription,
        newLogoAssetId,
        newStatus,
        id,
      ]);
      const updatedRow = updateRes.rows[0];

      // 7. Retrieve logo media if needed
      let logoUrl: string | null = null;
      let logoThumbnailUrl: string | null = null;
      let logoWidth: number | null = null;
      let logoHeight: number | null = null;
      let logoByteSize: number | string | null = null;

      if (updatedRow.logo_asset_id) {
        const maRes = await ctx.client.query<{
          image_url: string;
          thumbnail_url: string | null;
          width: number;
          height: number;
          byte_size: number | string;
        }>(
          `SELECT image_url, thumbnail_url, width, height, byte_size FROM media_assets WHERE id = $1;`,
          [updatedRow.logo_asset_id],
        );
        if (maRes.rows.length > 0) {
          const ma = maRes.rows[0];
          logoUrl = ma.image_url;
          logoThumbnailUrl = ma.thumbnail_url;
          logoWidth = ma.width;
          logoHeight = ma.height;
          logoByteSize = ma.byte_size;
        }
      }

      const fullUpdatedRow: BrandRow = {
        ...updatedRow,
        logo_url: logoUrl,
        logo_thumbnail_url: logoThumbnailUrl,
        logo_width: logoWidth,
        logo_height: logoHeight,
        logo_byte_size: logoByteSize,
      };

      const brand = this.mapToAdminBrand(fullUpdatedRow);
      const etag = this.computeBrandETag(updatedRow);

      // 8. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.brand_updated',
        resourceType: 'brand',
        resourceIdentity: brand.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          name: brand.name,
          slug: brand.slug,
          previousSlug: current.slug,
          status: brand.status,
          previousStatus: current.status,
        },
      });

      ctx.recordOutbox({
        eventKey: `brand:updated:${brand.id}:${Date.now()}`,
        topic: 'catalog.brand_changed',
        aggregateType: 'brand',
        aggregateIdentity: brand.id,
        payload: {
          action: 'updated',
          brandId: brand.id,
          slug: brand.slug,
          status: brand.status,
        },
      });

      return { brand, etag };
    });
  }

  private mapToBrandView(r: BrandRow): BrandView {
    const logo: ImageView | null = r.logo_url
      ? {
          url: r.logo_url,
          thumbnailUrl: r.logo_thumbnail_url ?? null,
          width: r.logo_width ?? 0,
          height: r.logo_height ?? 0,
          alt: r.name,
          byteSize: Number(r.logo_byte_size ?? 0),
        }
      : null;

    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      logo,
      description: r.description,
    };
  }

  private mapToAdminBrand(r: BrandRow): AdminBrand {
    const logo: ImageView | null = r.logo_url
      ? {
          url: r.logo_url,
          thumbnailUrl: r.logo_thumbnail_url ?? null,
          width: r.logo_width ?? 0,
          height: r.logo_height ?? 0,
          alt: r.name,
          byteSize: Number(r.logo_byte_size ?? 0),
        }
      : null;

    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      description: r.description,
      logoAssetId: r.logo_asset_id,
      status: r.status,
      logo,
      productCount: r.product_count !== undefined && r.product_count !== null ? Number(r.product_count) : 0,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  private computeBrandETag(r: BrandRow): string {
    return this.etagService.computeStateETag('brand', r.id, {
      name: r.name,
      slug: r.slug,
      description: r.description,
      logoAssetId: r.logo_asset_id,
      status: r.status,
      updatedAt: new Date(r.updated_at).toISOString(),
    });
  }
}
