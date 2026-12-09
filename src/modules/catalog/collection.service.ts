import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { ActorContext } from './category.service.js';
import { COLLECTION_CONSTANTS } from './brand.constants.js';
import type {
  CollectionInput,
  CollectionPatchInput,
  CollectionView,
  AdminCollection,
  CollectionProductsInput,
  CollectionProductCard,
  PublicCollectionQuery,
  AdminCollectionQuery,
  CollectionProductQuery,
} from './collection.dto.js';
import type { LocalizedText } from './category.dto.js';

interface CollectionRow {
  id: string;
  slug: string;
  name_i18n: LocalizedText;
  description_i18n: LocalizedText;
  status: 'draft' | 'published' | 'archived';
  product_count?: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProductCardRow {
  id: string;
  brand_id: string | null;
  primary_category_id: string;
  status: string;
  brand_name: string | null;
  brand_slug: string | null;
  category_slug: string | null;
  category_name_i18n: LocalizedText | null;
  product_slug: string | null;
  product_title: string | null;
  image_url: string | null;
  thumbnail_url: string | null;
  width: number | null;
  height: number | null;
  byte_size: number | string | null;
  alt_i18n: LocalizedText | null;
  min_price_minor: string | number | null;
  min_compare_at_minor: string | number | null;
  sort_order: number;
}

@Injectable()
export class CollectionService {
  private readonly logger = new Logger(CollectionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Public: Paginated list of published collections.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  async getPublicCollections(
    query: PublicCollectionQuery,
  ): Promise<Page<CollectionView>> {
    const limit = query.limit ?? COLLECTION_CONSTANTS.DEFAULT_PUBLIC_LIMIT;
    const locale = query.locale ?? 'en';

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

    let cursorSlug: string | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'slug:asc,id:asc',
        filters: { public: true, locale },
      });
      cursorSlug = String(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    const params: unknown[] = [];
    let cursorClause = '';

    if (cursorSlug !== null && cursorId !== null) {
      params.push(cursorSlug, cursorId);
      cursorClause = `
        AND (
          c.slug > $1 
          OR (c.slug = $1 AND c.id > $2)
        )
      `;
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        c.id,
        c.slug,
        c.name_i18n,
        c.description_i18n,
        c.status,
        c.created_at,
        c.updated_at
      FROM collections c
      WHERE c.status = 'published'
      ${cursorClause}
      ORDER BY c.slug ASC, c.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<CollectionRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: CollectionView[] = pageRows.map((r) =>
      this.mapToCollectionView(r, locale),
    );

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'slug:asc,id:asc',
        lastValue: last.slug,
        lastId: last.id,
        filters: { public: true, locale },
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
   * Public: Single published collection by slug.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache C300).
   */
  async getPublicCollectionBySlug(
    slug: string,
    locale: 'en' | 'bn' = 'en',
  ): Promise<CollectionView> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Collection with slug "${slug}" not found.`,
      });
    }

    const sql = `
      SELECT
        c.id,
        c.slug,
        c.name_i18n,
        c.description_i18n,
        c.status,
        c.created_at,
        c.updated_at
      FROM collections c
      WHERE c.slug = $1 AND c.status = 'published';
    `;

    const res = await this.db.query<CollectionRow>(sql, [slug]);
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Collection with slug "${slug}" not found or is not published.`,
        details: [
          {
            field: 'slug',
            code: 'COLLECTION_NOT_FOUND',
            message: 'Collection not found',
          },
        ],
      });
    }

    return this.mapToCollectionView(res.rows[0], locale);
  }

  /**
   * Admin: List collections with search and status filtering.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async getAdminCollections(
    query: AdminCollectionQuery,
  ): Promise<Page<AdminCollection>> {
    const limit = query.limit ?? COLLECTION_CONSTANTS.DEFAULT_ADMIN_LIMIT;
    const filters: Record<string, unknown> = {};
    const whereParts: string[] = ['1=1'];
    const params: unknown[] = [];

    if (query.status) {
      params.push(query.status);
      whereParts.push(`c.status = $${params.length}`);
      filters.status = query.status;
    }

    if (query.q) {
      params.push(`%${query.q}%`);
      whereParts.push(`(
        c.slug ILIKE $${params.length} 
        OR c.name_i18n->>'en' ILIKE $${params.length} 
        OR c.name_i18n->>'bn' ILIKE $${params.length}
      )`);
      filters.q = query.q;
    }

    let cursorSort: string | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'slug:asc,id:asc',
        filters,
      });
      cursorSort = String(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    if (cursorSort !== null && cursorId !== null) {
      params.push(cursorSort, cursorId);
      whereParts.push(`
        (c.slug > $${params.length - 1} OR (c.slug = $${params.length - 1} AND c.id > $${params.length}))
      `);
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        c.id,
        c.slug,
        c.name_i18n,
        c.description_i18n,
        c.status,
        c.created_at,
        c.updated_at,
        COUNT(cp.product_id)::int AS product_count
      FROM collections c
      LEFT JOIN collection_products cp ON cp.collection_id = c.id
      WHERE ${whereParts.join(' AND ')}
      GROUP BY c.id, c.slug, c.name_i18n, c.description_i18n, c.status, c.created_at, c.updated_at
      ORDER BY c.slug ASC, c.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<CollectionRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: AdminCollection[] = pageRows.map((r) =>
      this.mapToAdminCollection(r),
    );

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'slug:asc,id:asc',
        lastValue: last.slug,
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
   * Admin: Get collection by ID with ETag.
   */
  async getAdminCollectionById(
    id: string,
  ): Promise<{ collection: AdminCollection; etag: string }> {
    const sql = `
      SELECT
        c.id,
        c.slug,
        c.name_i18n,
        c.description_i18n,
        c.status,
        c.created_at,
        c.updated_at,
        COUNT(cp.product_id)::int AS product_count
      FROM collections c
      LEFT JOIN collection_products cp ON cp.collection_id = c.id
      WHERE c.id = $1
      GROUP BY c.id, c.slug, c.name_i18n, c.description_i18n, c.status, c.created_at, c.updated_at;
    `;

    const res = await this.db.query<CollectionRow>(sql, [id]);
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Collection with ID "${id}" was not found.`,
        details: [
          {
            field: 'collectionId',
            code: 'COLLECTION_NOT_FOUND',
            message: 'Collection not found',
          },
        ],
      });
    }

    const row = res.rows[0];
    const collection = this.mapToAdminCollection(row);
    const etag = this.computeCollectionETag(row);

    return { collection, etag };
  }

  /**
   * Admin: Create collection.
   */
  async createCollection(
    input: CollectionInput,
    actor: ActorContext,
  ): Promise<{ collection: AdminCollection; etag: string }> {
    return this.uow.execute(async (ctx) => {
      // 1. Slug collision check
      const slugRes = await ctx.client.query<{ id: string }>(
        `SELECT id FROM collections WHERE slug = $1;`,
        [input.slug],
      );
      if (slugRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Collection with slug "${input.slug}" already exists.`,
          details: [
            {
              field: 'slug',
              code: 'SLUG_NOT_UNIQUE',
              message: 'Slug already taken',
            },
          ],
        });
      }

      // 2. Insert collection
      const status = input.status ?? COLLECTION_CONSTANTS.DEFAULT_STATUS;
      const insertSql = `
        INSERT INTO collections (slug, name_i18n, description_i18n, status, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        RETURNING id, slug, name_i18n, description_i18n, status, created_at, updated_at;
      `;
      const insertRes = await ctx.client.query<CollectionRow>(insertSql, [
        input.slug,
        JSON.stringify(input.name),
        JSON.stringify(input.description ?? {}),
        status,
      ]);
      const createdRow = insertRes.rows[0];
      createdRow.product_count = 0;

      const collection = this.mapToAdminCollection(createdRow);
      const etag = this.computeCollectionETag(createdRow);

      // 3. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.collection_created',
        resourceType: 'collection',
        resourceIdentity: collection.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: collection.slug,
          status: collection.status,
        },
      });

      ctx.recordOutbox({
        eventKey: `collection:created:${collection.id}`,
        topic: 'catalog.collection_changed',
        aggregateType: 'collection',
        aggregateIdentity: collection.id,
        payload: {
          action: 'created',
          collectionId: collection.id,
          slug: collection.slug,
          status: collection.status,
        },
      });

      return { collection, etag };
    });
  }

  /**
   * Admin: Update collection with optimistic concurrency and 301 URL redirects.
   */
  async updateCollection(
    id: string,
    input: CollectionPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ collection: AdminCollection; etag: string }> {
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
      const currentRes = await ctx.client.query<CollectionRow>(
        `SELECT id, slug, name_i18n, description_i18n, status, created_at, updated_at
         FROM collections WHERE id = $1 FOR UPDATE;`,
        [id],
      );

      if (currentRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Collection with ID "${id}" was not found.`,
          details: [
            {
              field: 'collectionId',
              code: 'COLLECTION_NOT_FOUND',
              message: 'Collection not found',
            },
          ],
        });
      }

      const current = currentRes.rows[0];

      // 2. Concurrency ETag verification
      const currentETag = this.computeCollectionETag(current);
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

      // 3. Slug collision and redirect
      let newSlug = current.slug;
      if (input.slug && input.slug !== current.slug) {
        const slugRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM collections WHERE slug = $1 AND id <> $2;`,
          [input.slug, id],
        );
        if (slugRes.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Collection with slug "${input.slug}" already exists.`,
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

        // If previously published, record 301 redirect and cache invalidation
        if (current.status === 'published') {
          const oldPath = `/catalog/collections/${current.slug}`;
          const newPath = `/catalog/collections/${newSlug}`;

          await ctx.client.query(
            `INSERT INTO url_redirects (locale, old_path, new_path, status_code)
             VALUES ('en', $1, $2, 301)
             ON CONFLICT (locale, old_path) DO UPDATE
             SET new_path = EXCLUDED.new_path, created_at = NOW();`,
            [oldPath, newPath],
          );

          ctx.recordOutbox({
            eventKey: `redirect:created:collection:${current.id}:${Date.now()}`,
            topic: 'navigation.cache_invalidated',
            aggregateType: 'collection',
            aggregateIdentity: current.id,
            payload: {
              reason: 'slug_change',
              oldPath,
              newPath,
            },
          });
        }
      }

      // 4. Merge fields
      const newName = input.name
        ? { ...current.name_i18n, ...input.name }
        : current.name_i18n;
      const newDescription = input.description
        ? { ...current.description_i18n, ...input.description }
        : current.description_i18n;
      const newStatus = input.status ?? current.status;

      // 5. Update row
      const updateSql = `
        UPDATE collections
        SET slug = $1, name_i18n = $2, description_i18n = $3, status = $4, updated_at = NOW()
        WHERE id = $5
        RETURNING id, slug, name_i18n, description_i18n, status, created_at, updated_at;
      `;
      const updateRes = await ctx.client.query<CollectionRow>(updateSql, [
        newSlug,
        JSON.stringify(newName),
        JSON.stringify(newDescription),
        newStatus,
        id,
      ]);
      const updatedRow = updateRes.rows[0];

      // Count products
      const countRes = await ctx.client.query<{ count: string | number }>(
        `SELECT COUNT(*)::int as count FROM collection_products WHERE collection_id = $1;`,
        [id],
      );
      updatedRow.product_count = Number(countRes.rows[0]?.count ?? 0);

      const collection = this.mapToAdminCollection(updatedRow);
      const etag = this.computeCollectionETag(updatedRow);

      // 6. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.collection_updated',
        resourceType: 'collection',
        resourceIdentity: collection.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: collection.slug,
          previousSlug: current.slug,
          status: collection.status,
          previousStatus: current.status,
        },
      });

      ctx.recordOutbox({
        eventKey: `collection:updated:${collection.id}:${Date.now()}`,
        topic: 'catalog.collection_changed',
        aggregateType: 'collection',
        aggregateIdentity: collection.id,
        payload: {
          action: 'updated',
          collectionId: collection.id,
          slug: collection.slug,
          status: collection.status,
        },
      });

      return { collection, etag };
    });
  }

  /**
   * Admin: Paginated products belonging to a collection.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async getCollectionProducts(
    collectionId: string,
    query: CollectionProductQuery,
  ): Promise<Page<CollectionProductCard>> {
    // 1. Verify collection exists
    const colRes = await this.db.query<{ id: string }>(
      `SELECT id FROM collections WHERE id = $1;`,
      [collectionId],
    );
    if (colRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Collection with ID "${collectionId}" was not found.`,
        details: [
          {
            field: 'collectionId',
            code: 'COLLECTION_NOT_FOUND',
            message: 'Collection not found',
          },
        ],
      });
    }

    const limit = query.limit ?? COLLECTION_CONSTANTS.DEFAULT_ADMIN_LIMIT;

    let cursorSortOrder: number | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'sort_order:asc,id:asc',
        filters: { collectionId },
      });
      cursorSortOrder = Number(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    const params: unknown[] = [collectionId];
    let cursorClause = '';

    if (cursorSortOrder !== null && cursorId !== null) {
      params.push(cursorSortOrder, cursorId);
      cursorClause = `
        AND (
          cp.sort_order > $2 
          OR (cp.sort_order = $2 AND p.id > $3)
        )
      `;
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        p.id,
        p.brand_id,
        p.primary_category_id,
        p.status,
        b.name AS brand_name,
        b.slug AS brand_slug,
        c.slug AS category_slug,
        c.name_i18n AS category_name_i18n,
        pt.slug AS product_slug,
        pt.title AS product_title,
        ma.image_url,
        ma.thumbnail_url,
        ma.width,
        ma.height,
        ma.byte_size,
        pm.alt_i18n,
        MIN(v.price_minor) AS min_price_minor,
        MIN(v.compare_at_minor) AS min_compare_at_minor,
        cp.sort_order
      FROM collection_products cp
      JOIN products p ON p.id = cp.product_id
      LEFT JOIN brands b ON b.id = p.brand_id
      LEFT JOIN categories c ON c.id = p.primary_category_id
      LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
      LEFT JOIN product_media pm ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
      LEFT JOIN media_assets ma ON ma.id = pm.asset_id
      LEFT JOIN variants v ON v.product_id = p.id AND v.status = 'active'
      WHERE cp.collection_id = $1
      ${cursorClause}
      GROUP BY
        p.id, p.brand_id, p.primary_category_id, p.status,
        b.name, b.slug, c.slug, c.name_i18n, pt.slug, pt.title,
        ma.image_url, ma.thumbnail_url, ma.width, ma.height, ma.byte_size,
        pm.alt_i18n, cp.sort_order
      ORDER BY cp.sort_order ASC, p.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<ProductCardRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: CollectionProductCard[] = pageRows.map((r) =>
      this.mapToProductCard(r),
    );

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'sort_order:asc,id:asc',
        lastValue: last.sort_order,
        lastId: last.id,
        filters: { collectionId },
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
   * Admin: Atomic replacement of collection product members (max 500).
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async replaceCollectionProducts(
    collectionId: string,
    input: CollectionProductsInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ collection: AdminCollection; etag: string }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header with collection ETag is required.',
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
      // 1. Fetch collection FOR UPDATE
      const currentRes = await ctx.client.query<CollectionRow>(
        `SELECT id, slug, name_i18n, description_i18n, status, created_at, updated_at
         FROM collections WHERE id = $1 FOR UPDATE;`,
        [collectionId],
      );

      if (currentRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Collection with ID "${collectionId}" was not found.`,
          details: [
            {
              field: 'collectionId',
              code: 'COLLECTION_NOT_FOUND',
              message: 'Collection not found',
            },
          ],
        });
      }

      const current = currentRes.rows[0];

      // 2. Concurrency ETag verification
      const currentETag = this.computeCollectionETag(current);
      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Collection has been modified by another request. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Validate that all product IDs exist in products table
      if (input.items.length > 0) {
        const productIds = input.items.map((i) => i.productId);
        const productsCheck = await ctx.client.query<{ id: string }>(
          `SELECT id FROM products WHERE id = ANY($1::uuid[]);`,
          [productIds],
        );

        if (productsCheck.rows.length !== productIds.length) {
          const foundIds = new Set(productsCheck.rows.map((r) => r.id));
          const missingIds = productIds.filter((pid) => !foundIds.has(pid));
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `One or more products do not exist: ${missingIds.join(', ')}`,
            details: missingIds.map((pid) => ({
              field: 'items.productId',
              code: 'PRODUCT_NOT_FOUND',
              message: `Product ${pid} not found`,
            })),
          });
        }
      }

      // 4. Delete existing collection products
      await ctx.client.query(
        `DELETE FROM collection_products WHERE collection_id = $1;`,
        [collectionId],
      );

      // 5. Insert new items in batch
      if (input.items.length > 0) {
        const valuesSql: string[] = [];
        const params: unknown[] = [collectionId];
        let pIndex = 2;

        for (const item of input.items) {
          valuesSql.push(`($1, $${pIndex}, $${pIndex + 1})`);
          params.push(item.productId, item.sortOrder);
          pIndex += 2;
        }

        await ctx.client.query(
          `INSERT INTO collection_products (collection_id, product_id, sort_order)
           VALUES ${valuesSql.join(', ')};`,
          params,
        );
      }

      // 6. Update collection updated_at
      const updateRes = await ctx.client.query<CollectionRow>(
        `UPDATE collections SET updated_at = NOW() WHERE id = $1
         RETURNING id, slug, name_i18n, description_i18n, status, created_at, updated_at;`,
        [collectionId],
      );
      const updatedRow = updateRes.rows[0];
      updatedRow.product_count = input.items.length;

      const collection = this.mapToAdminCollection(updatedRow);
      const etag = this.computeCollectionETag(updatedRow);

      // 7. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.collection_products_updated',
        resourceType: 'collection',
        resourceIdentity: collection.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          collectionId: collection.id,
          memberCount: input.items.length,
        },
      });

      ctx.recordOutbox({
        eventKey: `collection:products_updated:${collection.id}:${Date.now()}`,
        topic: 'catalog.collection_changed',
        aggregateType: 'collection',
        aggregateIdentity: collection.id,
        payload: {
          action: 'products_updated',
          collectionId: collection.id,
          memberCount: input.items.length,
        },
      });

      return { collection, etag };
    });
  }

  private mapToCollectionView(
    r: CollectionRow,
    locale: 'en' | 'bn',
  ): CollectionView {
    const name =
      (locale === 'bn' ? r.name_i18n?.bn : undefined) ?? r.name_i18n?.en ?? '';
    const description =
      (locale === 'bn' ? r.description_i18n?.bn : undefined) ??
      r.description_i18n?.en ??
      null;

    return {
      id: r.id,
      slug: r.slug,
      name,
      description,
    };
  }

  private mapToAdminCollection(r: CollectionRow): AdminCollection {
    return {
      id: r.id,
      slug: r.slug,
      name: r.name_i18n ?? { en: '' },
      description: r.description_i18n ?? {},
      status: r.status,
      productCount: Number(r.product_count ?? 0),
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  private mapToProductCard(r: ProductCardRow): CollectionProductCard {
    const brand =
      r.brand_id && r.brand_name && r.brand_slug
        ? { id: r.brand_id, name: r.brand_name, slug: r.brand_slug }
        : null;

    const primaryCategory = {
      id: r.primary_category_id,
      slug: r.category_slug ?? '',
      name: r.category_name_i18n?.en ?? '',
    };

    const image = r.image_url
      ? {
          url: r.image_url,
          thumbnailUrl: r.thumbnail_url ?? null,
          width: r.width ?? 0,
          height: r.height ?? 0,
          alt: r.alt_i18n?.en ?? r.product_title ?? '',
          byteSize: Number(r.byte_size ?? 0),
        }
      : null;

    return {
      id: r.id,
      slug: r.product_slug ?? '',
      title: r.product_title ?? '',
      brand,
      primaryCategory,
      image,
      priceFromMinor: r.min_price_minor ? String(r.min_price_minor) : '0',
      compareAtMinor: r.min_compare_at_minor
        ? String(r.min_compare_at_minor)
        : null,
      currency: 'BDT',
      inStock: r.status === 'published',
      ratingSummary: null,
      sortOrder: r.sort_order,
    };
  }

  private computeCollectionETag(r: CollectionRow): string {
    return this.etagService.computeStateETag('collection', r.id, {
      slug: r.slug,
      name: r.name_i18n,
      description: r.description_i18n,
      status: r.status,
      updatedAt: new Date(r.updated_at).toISOString(),
    });
  }
}
