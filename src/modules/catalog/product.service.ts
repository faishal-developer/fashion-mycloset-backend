import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { RedisService } from '../platform/redis/redis.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { ActorContext } from './category.service.js';
import { PRODUCT_CONSTANTS } from './product.constants.js';
import type {
  ProductCreateInput,
  ProductPatchInput,
  AdminProductQuery,
  AdminProductSummary,
  AdminProduct,
  AdminProductVariant,
  AdminProductMediaItem,
  AdminProductLinkItem,
  ProductMediaInput,
  ProductPublishInput,
  ProductArchiveInput,
  ProductDetail,
  ProductCard,
  ImageView,
  VideoView,
  PublicVariant,
} from './product.dto.js';
import type { AdminProductOption } from './variant.dto.js';
import { buildCanonicalYouTubeUrl } from '../media/youtube.util.js';
import type {
  ProductListQuery,
  ProductFilters,
  ProductFiltersQuery,
} from './product-browse.dto.js';
import { scrubContactInfo } from './product-browse.dto.js';
import { PrivacyConsentService } from '../privacy/privacy-consent.service.js';
import type { RecommendationView } from './product-cards.dto.js';

import {
  getMockProductCards,
  getMockProductDetail,
} from './mock-catalog-data.js';

interface ProductRow {
  id: string;
  brand_id: string | null;
  primary_category_id: string;
  status: 'draft' | 'published' | 'archived';
  base_cost_minor: string | number;
  specifications: Record<string, string>;
  youtube_video_id: string | null;
  video_thumbnail_asset_id: string | null;
  revision: string | number;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProductTranslationRow {
  id: string;
  product_id: string;
  locale: string;
  title: string;
  slug: string;
  description: string;
  material: string | null;
  seo_title: string | null;
  meta_description: string | null;
  primary_keyword: string | null;
  secondary_keywords: string[];
  created_at: Date | string;
  updated_at: Date | string;
}

interface VariantRow {
  id: string;
  product_id: string;
  sku: string;
  option_signature: string;
  price_minor: string | number;
  compare_at_minor: string | number | null;
  weight_grams: number | null;
  low_stock_threshold: number;
  status: 'active' | 'archived';
  revision: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProductMediaRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  asset_id: string;
  alt_i18n: Record<string, string>;
  sort_order: number;
  is_primary: boolean;
  created_at: Date | string;
}

interface ProductLinkRow {
  id: string;
  product_id: string;
  related_product_id: string;
  kind: 'related' | 'complementary';
  sort_order: number;
  created_at: Date | string;
}

interface ProductListSummaryRow {
  id: string;
  title: string | null;
  sku_summary: string | null;
  status: 'draft' | 'published' | 'archived';
  primary_category_id: string;
  revision: string | number;
  updated_at: Date | string;
  created_at: Date | string;
  image_asset_id: string | null;
  image_url: string | null;
  image_thumbnail_url: string | null;
  image_alt: Record<string, string> | null;
}

@Injectable()
export class ProductService {
  private readonly logger = new Logger(ProductService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly privacyConsentService: PrivacyConsentService,
    @Optional() private readonly redisService?: RedisService,
  ) { }

  private async queryHelper<T = unknown>(
    executor: { query: Function },
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }> {
    return executor.query(sql, params);
  }

  /**
   * Admin: List products with cursor pagination, search and filtering.
   * "No full graph in list" - returns strictly projected AdminProductSummary.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async getAdminProducts(
    query: AdminProductQuery,
  ): Promise<Page<AdminProductSummary>> {
    const limit = query.limit;
    const filters: Record<string, unknown> = {};
    const whereParts: string[] = ['1=1'];
    const params: unknown[] = [];

    // Filter by status
    if (query.status) {
      params.push(query.status);
      whereParts.push(`p.status = $${params.length}`);
      filters.status = query.status;
    }

    // Filter by category (matches primary or secondary)
    if (query.categoryId) {
      params.push(query.categoryId);
      const catParamIndex = params.length;
      whereParts.push(`(
        p.primary_category_id = $${catParamIndex}
        OR EXISTS (
          SELECT 1 FROM product_categories pc
          WHERE pc.product_id = p.id AND pc.category_id = $${catParamIndex}
        )
      )`);
      filters.categoryId = query.categoryId;
    }

    // Filter by text search q (matches title, description, or SKU)
    if (query.q) {
      params.push(`%${query.q}%`);
      const qIndex = params.length;
      whereParts.push(`(
        pt.title ILIKE $${qIndex}
        OR pt.description ILIKE $${qIndex}
        OR v.sku ILIKE $${qIndex}
      )`);
      filters.q = query.q;
    }

    // Filter by slug (exact or prefix)
    if (query.slug) {
      params.push(`${query.slug}%`);
      whereParts.push(`pt.slug ILIKE $${params.length}`);
      filters.slug = query.slug;
    }

    // Filter by SKU
    if (query.sku) {
      params.push(`${query.sku}%`);
      whereParts.push(`v.sku ILIKE $${params.length}`);
      filters.sku = query.sku;
    }

    // Cursor pagination (ordered by p.created_at DESC, p.id DESC)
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
      whereParts.push(`(
        p.created_at < $${params.length - 1}
        OR (p.created_at = $${params.length - 1} AND p.id < $${params.length})
      )`);
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        p.id,
        COALESCE(pt.title, 'Untitled') AS title,
        COALESCE(v.sku, '') AS sku_summary,
        p.status,
        p.primary_category_id,
        p.revision,
        p.updated_at,
        p.created_at,
        pm.asset_id AS image_asset_id,
        ma.image_url,
        ma.thumbnail_url AS image_thumbnail_url,
        pm.alt_i18n AS image_alt
      FROM products p
      LEFT JOIN product_translations pt
        ON pt.product_id = p.id AND pt.locale = '${PRODUCT_CONSTANTS.LAUNCH_LOCALE}'
      LEFT JOIN variants v
        ON v.product_id = p.id AND v.option_signature = ''
      LEFT JOIN product_media pm
        ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
      LEFT JOIN media_assets ma
        ON ma.id = pm.asset_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<ProductListSummaryRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: AdminProductSummary[] = pageRows.map((r) => ({
      id: r.id,
      title: r.title || 'Untitled',
      skuSummary: r.sku_summary || '',
      status: r.status,
      primaryImage:
        r.image_asset_id && r.image_url
          ? {
            assetId: r.image_asset_id,
            imageUrl: r.image_url,
            thumbnailUrl: r.image_thumbnail_url,
            alt: r.image_alt ?? {},
          }
          : null,
      primaryCategoryId: r.primary_category_id,
      revision: Number(r.revision),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: new Date(last.created_at).toISOString(),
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
   * Admin: Retrieve single product detail with ETag and cost-filtered fields.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async getAdminProductById(
    productId: string,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ entity: AdminProduct; etag: string }> {
    const prodRes = await this.db.query<ProductRow>(
      `SELECT * FROM products WHERE id = $1;`,
      [productId],
    );

    if (prodRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Product with ID "${productId}" not found.`,
      });
    }

    const product = prodRes.rows[0];
    const entity = await this.assembleAdminProduct(product, staffAuthority);
    const etag = this.etagService.computeRevisionETag(
      'product',
      product.id,
      Number(product.revision),
    );

    return { entity, etag };
  }

  /**
   * Admin: Create product draft and default variant atomically.
   * Initializes zero-stock balance in inventory_balances.
   * Conforms to API SPECIFICATION.md § 8.1 and BACKEND-DECISIONS.md § 7.
   */
  async createProductDraft(
    input: ProductCreateInput,
    actor: ActorContext,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ entity: AdminProduct; etag: string }> {
    // 1. Permission check for baseCostMinor
    const baseCost =
      input.baseCostMinor ?? PRODUCT_CONSTANTS.DEFAULT_BASE_COST_MINOR;
    if (baseCost !== PRODUCT_CONSTANTS.DEFAULT_BASE_COST_MINOR) {
      const canManageFinance = staffAuthority?.hasPermission('finance.manage');
      if (!canManageFinance) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Specifying baseCostMinor requires "finance.manage" permission.',
          details: [
            {
              field: 'baseCostMinor',
              code: 'PERMISSION_REQUIRED',
              message: 'finance.manage required',
            },
          ],
        });
      }
    }

    // 2. Validate external relational references
    await this.validateProductRelations(
      input.primaryCategoryId,
      input.brandId,
      input.additionalCategoryIds,
      input.tagIds,
      input.videoThumbnailAssetId,
    );

    // 3. Check uniqueness of translation slugs
    for (const [locale, trans] of Object.entries(input.translations)) {
      if (trans) {
        const slugConflict = await this.db.query(
          `SELECT product_id FROM product_translations WHERE locale = $1 AND slug = $2;`,
          [locale, trans.slug],
        );
        if (slugConflict.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Translation slug "${trans.slug}" already exists for locale "${locale}".`,
            details: [
              {
                field: `translations.${locale}.slug`,
                code: 'SLUG_CONFLICT',
                message: 'Slug must be unique per locale',
              },
            ],
          });
        }
      }
    }

    // 4. Check uniqueness of default variant SKU
    const skuConflict = await this.db.query(
      `SELECT id FROM variants WHERE sku = $1;`,
      [input.defaultVariant.sku],
    );
    if (skuConflict.rows.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Variant SKU "${input.defaultVariant.sku}" already exists.`,
        details: [
          {
            field: 'defaultVariant.sku',
            code: 'SKU_CONFLICT',
            message: 'SKU must be globally unique',
          },
        ],
      });
    }

    // 5. Execute atomic transaction
    return await this.uow.execute(async (ctx) => {
      // 5a. Insert product draft
      const prodRes = await ctx.client.query<ProductRow>(
        `INSERT INTO products (
          brand_id,
          primary_category_id,
          status,
          base_cost_minor,
          specifications,
          youtube_video_id,
          video_thumbnail_asset_id,
          revision,
          published_at,
          created_at,
          updated_at
        ) VALUES ($1, $2, 'draft', $3, $4, $5, $6, 1, NULL, NOW(), NOW())
        RETURNING *;`,
        [
          input.brandId ?? null,
          input.primaryCategoryId,
          baseCost,
          JSON.stringify(input.specifications ?? {}),
          input.youtubeVideoId ?? null,
          input.videoThumbnailAssetId ?? null,
        ],
      );
      const product = prodRes.rows[0];

      // 5b. Insert translations (en is mandatory; bn is optional)
      for (const [locale, trans] of Object.entries(input.translations)) {
        if (trans) {
          await ctx.client.query(
            `INSERT INTO product_translations (
              product_id,
              locale,
              title,
              slug,
              description,
              material,
              seo_title,
              meta_description,
              primary_keyword,
              secondary_keywords,
              created_at,
              updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW());`,
            [
              product.id,
              locale,
              trans.title,
              trans.slug,
              trans.description,
              trans.material ?? null,
              trans.seoTitle ?? null,
              trans.metaDescription ?? null,
              trans.primaryKeyword ?? null,
              JSON.stringify(trans.secondaryKeywords ?? []),
            ],
          );
        }
      }

      // 5c. Insert additional categories
      if (
        input.additionalCategoryIds &&
        input.additionalCategoryIds.length > 0
      ) {
        for (const catId of input.additionalCategoryIds) {
          await ctx.client.query(
            `INSERT INTO product_categories (product_id, category_id, created_at)
             VALUES ($1, $2, NOW());`,
            [product.id, catId],
          );
        }
      }

      // 5d. Insert product tags
      if (input.tagIds && input.tagIds.length > 0) {
        for (const tagId of input.tagIds) {
          await ctx.client.query(
            `INSERT INTO product_tags (product_id, tag_id, created_at)
             VALUES ($1, $2, NOW());`,
            [product.id, tagId],
          );
        }
      }

      // 5e. Insert required default variant (empty option_signature for products without choices)
      const varRes = await ctx.client.query<VariantRow>(
        `INSERT INTO variants (
          product_id,
          sku,
          option_signature,
          price_minor,
          compare_at_minor,
          weight_grams,
          low_stock_threshold,
          status,
          revision,
          created_at,
          updated_at
        ) VALUES ($1, $2, '', $3, $4, $5, $6, 'active', 1, NOW(), NOW())
        RETURNING *;`,
        [
          product.id,
          input.defaultVariant.sku,
          input.defaultVariant.priceMinor,
          input.defaultVariant.compareAtMinor ?? null,
          input.defaultVariant.weightGrams ?? null,
          input.defaultVariant.lowStockThreshold ?? 0,
        ],
      );
      const variant = varRes.rows[0];

      // 5f. Initialize zero inventory balance
      await ctx.client.query(
        `INSERT INTO inventory_balances (
          variant_id,
          sellable_on_hand,
          reserved_quantity,
          quarantine_quantity,
          damaged_quantity,
          weighted_average_cost,
          revision,
          created_at,
          updated_at
        ) VALUES ($1, 0, 0, 0, 0, '0', 1, NOW(), NOW());`,
        [variant.id],
      );

      // 5g. Record audit and outbox events
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.product_created',
        resourceType: 'product',
        resourceIdentity: product.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          id: product.id,
          status: 'draft',
          sku: variant.sku,
          primaryCategoryId: product.primary_category_id,
        },
      });

      ctx.recordOutbox({
        eventKey: `product:created:${product.id}`,
        topic: 'catalog.product_changed',
        aggregateType: 'product',
        aggregateIdentity: product.id,
        payload: {
          action: 'created',
          productId: product.id,
          status: 'draft',
          revision: 1,
        },
      });

      const entity = await this.assembleAdminProduct(
        product,
        staffAuthority,
        ctx.client,
      );
      const etag = this.etagService.computeRevisionETag(
        'product',
        product.id,
        1,
      );

      return { entity, etag };
    });
  }

  /**
   * Admin: Patch product draft fields, translations, and taxonomies with ETag concurrency.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async updateProduct(
    productId: string,
    input: ProductPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ entity: AdminProduct; etag: string }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with product revision ETag is required for PATCH.',
      });
    }

    // Permission check for baseCostMinor
    if (input.baseCostMinor !== undefined) {
      const canManageFinance = staffAuthority?.hasPermission('finance.manage');
      if (!canManageFinance) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Modifying baseCostMinor requires "finance.manage" permission.',
          details: [
            {
              field: 'baseCostMinor',
              code: 'PERMISSION_REQUIRED',
              message: 'finance.manage required',
            },
          ],
        });
      }
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Lock and retrieve current product
      const currentRes = await ctx.client.query<ProductRow>(
        `SELECT * FROM products WHERE id = $1 FOR UPDATE;`,
        [productId],
      );

      if (currentRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Product with ID "${productId}" not found.`,
        });
      }

      const current = currentRes.rows[0];

      // 2. Optimistic concurrency check
      const currentETag = this.etagService.computeRevisionETag(
        'product',
        current.id,
        Number(current.revision),
      );
      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message: `Edit conflict: product revision has changed. Current ETag: ${currentETag}, provided: ${ifMatch}`,
          details: [
            {
              field: 'If-Match',
              code: 'STALE_ETAG',
              message: `Expected ${currentETag}`,
            },
          ],
        });
      }

      // 3. Validate updated relational references
      await this.validateProductRelations(
        input.primaryCategoryId ?? current.primary_category_id,
        input.brandId !== undefined ? input.brandId : current.brand_id,
        input.additionalCategoryIds,
        input.tagIds,
        input.videoThumbnailAssetId !== undefined
          ? input.videoThumbnailAssetId
          : current.video_thumbnail_asset_id,
        ctx.client,
      );

      // 4. Handle translations update
      if (input.translations) {
        for (const [locale, transPatch] of Object.entries(input.translations)) {
          if (!transPatch) continue;

          // Check if translation exists
          const existingTransRes =
            await ctx.client.query<ProductTranslationRow>(
              `SELECT * FROM product_translations WHERE product_id = $1 AND locale = $2;`,
              [productId, locale],
            );

          if (existingTransRes.rows.length > 0) {
            const existingTrans = existingTransRes.rows[0];

            // If slug changed, check uniqueness across products
            if (transPatch.slug && transPatch.slug !== existingTrans.slug) {
              const conflict = await ctx.client.query(
                `SELECT product_id FROM product_translations
                 WHERE locale = $1 AND slug = $2 AND product_id <> $3;`,
                [locale, transPatch.slug, productId],
              );
              if (conflict.rows.length > 0) {
                throw new DomainException(
                  DOMAIN_ERROR_CODES.VALIDATION_FAILED,
                  {
                    message: `Translation slug "${transPatch.slug}" already exists for locale "${locale}".`,
                    details: [
                      {
                        field: `translations.${locale}.slug`,
                        code: 'SLUG_CONFLICT',
                        message: 'Slug conflict',
                      },
                    ],
                  },
                );
              }

              // Published product slug change -> 301 URL redirect & cache invalidation
              if (current.status === 'published') {
                const oldPath = `/catalog/products/${existingTrans.slug}`;
                const newPath = `/catalog/products/${transPatch.slug}`;

                await ctx.client.query(
                  `INSERT INTO url_redirects (locale, old_path, new_path, status_code, created_at)
                   VALUES ($1, $2, $3, 301, NOW())
                   ON CONFLICT (locale, old_path)
                   DO UPDATE SET new_path = EXCLUDED.new_path, status_code = 301;`,
                  [locale, oldPath, newPath],
                );

                ctx.recordOutbox({
                  eventKey: `navigation:cache_invalidated:product:${productId}:${locale}`,
                  topic: 'navigation.cache_invalidated',
                  aggregateType: 'product',
                  aggregateIdentity: productId,
                  payload: {
                    action: 'product_slug_redirect_created',
                    locale,
                    oldPath,
                    newPath,
                  },
                });
              }
            }

            // Update existing translation
            await ctx.client.query(
              `UPDATE product_translations
               SET
                 title = COALESCE($1, title),
                 slug = COALESCE($2, slug),
                 description = COALESCE($3, description),
                 material = CASE WHEN $4::boolean THEN $5 ELSE material END,
                 seo_title = CASE WHEN $6::boolean THEN $7 ELSE seo_title END,
                 meta_description = CASE WHEN $8::boolean THEN $9 ELSE meta_description END,
                 primary_keyword = CASE WHEN $10::boolean THEN $11 ELSE primary_keyword END,
                 secondary_keywords = CASE WHEN $12::boolean THEN $13::jsonb ELSE secondary_keywords END,
                 updated_at = NOW()
               WHERE product_id = $14 AND locale = $15;`,
              [
                transPatch.title ?? null,
                transPatch.slug ?? null,
                transPatch.description ?? null,
                'material' in transPatch,
                transPatch.material ?? null,
                'seoTitle' in transPatch,
                transPatch.seoTitle ?? null,
                'metaDescription' in transPatch,
                transPatch.metaDescription ?? null,
                'primaryKeyword' in transPatch,
                transPatch.primaryKeyword ?? null,
                'secondaryKeywords' in transPatch,
                transPatch.secondaryKeywords
                  ? JSON.stringify(transPatch.secondaryKeywords)
                  : null,
                productId,
                locale,
              ],
            );
          } else {
            // New translation creation for this locale -> requires title, slug, description
            if (
              !transPatch.title ||
              !transPatch.slug ||
              !transPatch.description
            ) {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: `New translation for locale "${locale}" requires title, slug, and description.`,
                details: [
                  {
                    field: `translations.${locale}`,
                    code: 'INCOMPLETE_TRANSLATION',
                    message: 'Required fields missing',
                  },
                ],
              });
            }

            // Check slug uniqueness
            const conflict = await ctx.client.query(
              `SELECT product_id FROM product_translations WHERE locale = $1 AND slug = $2;`,
              [locale, transPatch.slug],
            );
            if (conflict.rows.length > 0) {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: `Translation slug "${transPatch.slug}" already exists for locale "${locale}".`,
                details: [
                  {
                    field: `translations.${locale}.slug`,
                    code: 'SLUG_CONFLICT',
                    message: 'Slug conflict',
                  },
                ],
              });
            }

            await ctx.client.query(
              `INSERT INTO product_translations (
                product_id,
                locale,
                title,
                slug,
                description,
                material,
                seo_title,
                meta_description,
                primary_keyword,
                secondary_keywords,
                created_at,
                updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW());`,
              [
                productId,
                locale,
                transPatch.title,
                transPatch.slug,
                transPatch.description,
                transPatch.material ?? null,
                transPatch.seoTitle ?? null,
                transPatch.metaDescription ?? null,
                transPatch.primaryKeyword ?? null,
                JSON.stringify(transPatch.secondaryKeywords ?? []),
              ],
            );
          }
        }
      }

      // 5. Replace secondary categories if supplied
      if (input.additionalCategoryIds !== undefined) {
        await ctx.client.query(
          `DELETE FROM product_categories WHERE product_id = $1;`,
          [productId],
        );
        for (const catId of input.additionalCategoryIds) {
          await ctx.client.query(
            `INSERT INTO product_categories (product_id, category_id, created_at)
             VALUES ($1, $2, NOW());`,
            [productId, catId],
          );
        }
      }

      // 6. Replace tags if supplied
      if (input.tagIds !== undefined) {
        await ctx.client.query(
          `DELETE FROM product_tags WHERE product_id = $1;`,
          [productId],
        );
        for (const tagId of input.tagIds) {
          await ctx.client.query(
            `INSERT INTO product_tags (product_id, tag_id, created_at)
             VALUES ($1, $2, NOW());`,
            [productId, tagId],
          );
        }
      }

      // 7. Update base product fields and increment revision
      const newRevision = Number(current.revision) + 1;
      const targetBrandId =
        input.brandId !== undefined ? input.brandId : current.brand_id;
      const targetPrimaryCategory =
        input.primaryCategoryId ?? current.primary_category_id;
      const targetBaseCost = input.baseCostMinor ?? current.base_cost_minor;
      const targetSpecs =
        input.specifications !== undefined
          ? JSON.stringify(input.specifications)
          : JSON.stringify(current.specifications ?? {});
      const targetYoutubeVideoId =
        input.youtubeVideoId !== undefined
          ? input.youtubeVideoId
          : current.youtube_video_id;
      const targetVideoThumb =
        input.videoThumbnailAssetId !== undefined
          ? input.videoThumbnailAssetId
          : current.video_thumbnail_asset_id;

      const updatedProdRes = await ctx.client.query<ProductRow>(
        `UPDATE products
         SET
           brand_id = $1,
           primary_category_id = $2,
           base_cost_minor = $3,
           specifications = $4::jsonb,
           youtube_video_id = $5,
           video_thumbnail_asset_id = $6,
           revision = $7,
           updated_at = NOW()
         WHERE id = $8
         RETURNING *;`,
        [
          targetBrandId,
          targetPrimaryCategory,
          targetBaseCost,
          targetSpecs,
          targetYoutubeVideoId,
          targetVideoThumb,
          newRevision,
          productId,
        ],
      );
      const updatedProduct = updatedProdRes.rows[0];

      // 8. Record audit and outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.product_updated',
        resourceType: 'product',
        resourceIdentity: productId,
        correlationId: ctx.correlationId,
        afterRedacted: {
          id: productId,
          revision: newRevision,
          primaryCategoryId: updatedProduct.primary_category_id,
        },
      });

      ctx.recordOutbox({
        eventKey: `product:updated:${productId}:${newRevision}`,
        topic: 'catalog.product_changed',
        aggregateType: 'product',
        aggregateIdentity: productId,
        payload: {
          action: 'updated',
          productId,
          revision: newRevision,
        },
      });

      const entity = await this.assembleAdminProduct(
        updatedProduct,
        staffAuthority,
        ctx.client,
      );
      const newETag = this.etagService.computeRevisionETag(
        'product',
        productId,
        newRevision,
      );

      return { entity, etag: newETag };
    });
  }

  /**
   * Helper: Assembles full AdminProduct representation with cost filtering.
   */
  private async assembleAdminProduct(
    product: ProductRow,
    staffAuthority?: EffectiveStaffAuthority,
    queryRunner?: { query: Function },
  ): Promise<AdminProduct> {
    const dbClient = queryRunner || this.db;

    // 1. Fetch translations
    const transRes = await this.queryHelper<ProductTranslationRow>(
      dbClient,
      `SELECT * FROM product_translations WHERE product_id = $1 ORDER BY locale ASC;`,
      [product.id],
    );
    const translations: AdminProduct['translations'] = {};
    for (const t of transRes.rows) {
      translations[t.locale] = {
        title: t.title,
        slug: t.slug,
        description: t.description,
        material: t.material,
        seoTitle: t.seo_title,
        metaDescription: t.meta_description,
        primaryKeyword: t.primary_keyword,
        secondaryKeywords: Array.isArray(t.secondary_keywords)
          ? t.secondary_keywords
          : [],
      };
    }

    // 2. Fetch all variants
    const varRes = await this.queryHelper<VariantRow>(
      dbClient,
      `SELECT * FROM variants WHERE product_id = $1 ORDER BY created_at ASC;`,
      [product.id],
    );
    const variants: AdminProductVariant[] = varRes.rows.map((v) => ({
      id: v.id,
      sku: v.sku,
      priceMinor: String(v.price_minor),
      compareAtMinor:
        v.compare_at_minor !== null ? String(v.compare_at_minor) : null,
      weightGrams: v.weight_grams,
      lowStockThreshold: v.low_stock_threshold,
      status: v.status,
      optionSignature: v.option_signature,
      revision: Number(v.revision),
    }));

    let defaultVariant: AdminProductVariant | null = null;
    const blankSigVariant = variants.find((v) => v.optionSignature === '');
    if (blankSigVariant) {
      defaultVariant = blankSigVariant;
    } else if (variants.length > 0) {
      defaultVariant = variants[0];
    }

    // 2b. Fetch options and option values
    const optRes = await this.queryHelper<{
      option_id: string;
      option_code: string;
      option_label: Record<string, string>;
      option_sort_order: number;
      value_id: string | null;
      value_code: string | null;
      value_label: Record<string, string> | null;
      value_sort_order: number | null;
    }>(
      dbClient,
      `SELECT
        po.id AS option_id,
        po.code AS option_code,
        po.label_i18n AS option_label,
        po.sort_order AS option_sort_order,
        ov.id AS value_id,
        ov.code AS value_code,
        ov.label_i18n AS value_label,
        ov.sort_order AS value_sort_order
      FROM product_options po
      LEFT JOIN option_values ov ON ov.option_id = po.id
      WHERE po.product_id = $1
      ORDER BY po.sort_order ASC, po.code ASC, ov.sort_order ASC, ov.code ASC;`,
      [product.id],
    );

    const optionsMap = new Map<string, AdminProductOption>();
    for (const r of optRes.rows) {
      if (!optionsMap.has(r.option_id)) {
        optionsMap.set(r.option_id, {
          id: r.option_id,
          code: r.option_code,
          label: r.option_label ?? {},
          sortOrder: r.option_sort_order,
          values: [],
        });
      }
      if (r.value_id && r.value_code) {
        optionsMap.get(r.option_id)!.values.push({
          id: r.value_id,
          code: r.value_code,
          label: r.value_label ?? {},
          sortOrder: r.value_sort_order ?? 0,
        });
      }
    }
    const options: AdminProductOption[] = Array.from(optionsMap.values());

    // 3. Fetch secondary categories
    const catRes = await this.queryHelper<{ category_id: string }>(
      dbClient,
      `SELECT category_id FROM product_categories WHERE product_id = $1 ORDER BY created_at ASC;`,
      [product.id],
    );
    const additionalCategoryIds = catRes.rows.map(
      (r: { category_id: string }) => r.category_id,
    );

    // 4. Fetch tags
    const tagRes = await this.queryHelper<{ tag_id: string }>(
      dbClient,
      `SELECT tag_id FROM product_tags WHERE product_id = $1 ORDER BY created_at ASC;`,
      [product.id],
    );
    const tagIds = tagRes.rows.map((r: { tag_id: string }) => r.tag_id);

    // 5. Fetch media items
    const mediaRes = await this.queryHelper<ProductMediaRow>(
      dbClient,
      `SELECT * FROM product_media WHERE product_id = $1 ORDER BY sort_order ASC;`,
      [product.id],
    );
    const media: AdminProductMediaItem[] = mediaRes.rows.map(
      (m: ProductMediaRow) => ({
        id: m.id,
        assetId: m.asset_id,
        variantId: m.variant_id,
        alt: m.alt_i18n ?? {},
        sortOrder: m.sort_order,
        isPrimary: m.is_primary,
      }),
    );

    // 6. Fetch links
    const linksRes = await this.queryHelper<ProductLinkRow>(
      dbClient,
      `SELECT * FROM product_links WHERE product_id = $1 ORDER BY sort_order ASC;`,
      [product.id],
    );
    const links: AdminProductLinkItem[] = linksRes.rows.map(
      (l: ProductLinkRow) => ({
        id: l.id,
        relatedProductId: l.related_product_id,
        kind: l.kind,
        sortOrder: l.sort_order,
      }),
    );

    // 7. Calculate completeness warnings
    const completenessWarnings: string[] = [];
    if (!translations['bn']) {
      completenessWarnings.push('MISSING_BN_TRANSLATION');
    }
    if (!media.some((m) => m.isPrimary)) {
      completenessWarnings.push('MISSING_PRIMARY_IMAGE');
    }
    const enTrans = translations[PRODUCT_CONSTANTS.LAUNCH_LOCALE];
    if (!enTrans?.seoTitle) {
      completenessWarnings.push('MISSING_SEO_TITLE');
    }
    if (!enTrans?.metaDescription) {
      completenessWarnings.push('MISSING_META_DESCRIPTION');
    }

    // 8. Cost safety: only include baseCostMinor if staff has finance.view
    const canViewFinance =
      staffAuthority?.hasPermission('finance.view') ?? false;

    const adminProduct: AdminProduct = {
      id: product.id,
      brandId: product.brand_id,
      primaryCategoryId: product.primary_category_id,
      additionalCategoryIds,
      tagIds,
      status: product.status,
      specifications: product.specifications ?? {},
      youtubeVideoId: product.youtube_video_id,
      videoThumbnailAssetId: product.video_thumbnail_asset_id,
      revision: Number(product.revision),
      publishedAt: product.published_at
        ? new Date(product.published_at).toISOString()
        : null,
      createdAt: new Date(product.created_at).toISOString(),
      updatedAt: new Date(product.updated_at).toISOString(),
      translations,
      defaultVariant,
      options,
      variants,
      media,
      links,
      completenessWarnings,
    };

    if (canViewFinance) {
      adminProduct.baseCostMinor = String(product.base_cost_minor);
    }

    return adminProduct;
  }

  /**
   * Helper: Validates that referenced categories, brand, tags, and media exist and are active.
   */
  private async validateProductRelations(
    primaryCategoryId: string,
    brandId?: string | null,
    additionalCategoryIds?: string[],
    tagIds?: string[],
    videoThumbnailAssetId?: string | null,
    queryRunner?: { query: Function },
  ): Promise<void> {
    const dbClient = queryRunner || this.db;

    // Validate primary category
    const catRes = await this.queryHelper<{ id: string; status: string }>(
      dbClient,
      `SELECT id, status FROM categories WHERE id = $1;`,
      [primaryCategoryId],
    );
    if (catRes.rows.length === 0 || catRes.rows[0].status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Primary category "${primaryCategoryId}" does not exist or is not active.`,
        details: [
          {
            field: 'primaryCategoryId',
            code: 'INVALID_CATEGORY',
            message: 'Category must exist and be active',
          },
        ],
      });
    }

    // Validate additional categories
    if (additionalCategoryIds && additionalCategoryIds.length > 0) {
      for (const cId of additionalCategoryIds) {
        const addCatRes = await this.queryHelper<{
          id: string;
          status: string;
        }>(dbClient, `SELECT id, status FROM categories WHERE id = $1;`, [cId]);
        if (
          addCatRes.rows.length === 0 ||
          addCatRes.rows[0].status !== 'active'
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Additional category "${cId}" does not exist or is not active.`,
            details: [
              {
                field: 'additionalCategoryIds',
                code: 'INVALID_CATEGORY',
                message: 'Category must exist and be active',
              },
            ],
          });
        }
      }
    }

    // Validate brand
    if (brandId) {
      const brandRes = await this.queryHelper<{ id: string; status: string }>(
        dbClient,
        `SELECT id, status FROM brands WHERE id = $1;`,
        [brandId],
      );
      if (brandRes.rows.length === 0 || brandRes.rows[0].status !== 'active') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Brand "${brandId}" does not exist or is not active.`,
          details: [
            {
              field: 'brandId',
              code: 'INVALID_BRAND',
              message: 'Brand must exist and be active',
            },
          ],
        });
      }
    }

    // Validate tags
    if (tagIds && tagIds.length > 0) {
      for (const tId of tagIds) {
        const tagRes = await this.queryHelper(
          dbClient,
          `SELECT id FROM tags WHERE id = $1;`,
          [tId],
        );
        if (tagRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Tag "${tId}" does not exist.`,
            details: [
              {
                field: 'tagIds',
                code: 'INVALID_TAG',
                message: 'Tag does not exist',
              },
            ],
          });
        }
      }
    }

    // Validate videoThumbnailAssetId
    if (videoThumbnailAssetId) {
      const assetRes = await this.queryHelper<{ id: string; purpose: string }>(
        dbClient,
        `SELECT id, purpose FROM media_assets WHERE id = $1;`,
        [videoThumbnailAssetId],
      );
      if (assetRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Video thumbnail asset "${videoThumbnailAssetId}" does not exist.`,
          details: [
            {
              field: 'videoThumbnailAssetId',
              code: 'ASSET_NOT_FOUND',
              message: 'Media asset not found',
            },
          ],
        });
      }
      const purpose = assetRes.rows[0].purpose;
      if (purpose !== 'video_thumbnail' && purpose !== 'product') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Media asset "${videoThumbnailAssetId}" cannot be used as a video thumbnail. Purpose must be "video_thumbnail" or "product".`,
          details: [
            {
              field: 'videoThumbnailAssetId',
              code: 'INVALID_PURPOSE',
              message: 'Invalid asset purpose',
            },
          ],
        });
      }
    }
  }

  // ==========================================================================
  // CAT-005: Media Binding, Publishing, Archiving, and Public Detail
  // ==========================================================================

  /**
   * PUT /admin/products/{productId}/media
   * Admin atomic replacement of product photo gallery (max 12).
   * Conforms to API SPECIFICATION § 8.1 line 594.
   */
  async replaceProductMedia(
    productId: string,
    input: ProductMediaInput,
    ifMatch: string | undefined,
    actor: ActorContext,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ entity: AdminProduct; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for updating product media.',
        details: [
          {
            field: 'if-match',
            code: 'IF_MATCH_REQUIRED',
            message: 'Missing If-Match header',
          },
        ],
      });
    }

    const prodRes = await this.db.query<ProductRow>(
      `SELECT * FROM products WHERE id = $1;`,
      [productId],
    );

    if (prodRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Product with ID "${productId}" not found.`,
      });
    }

    const current = prodRes.rows[0];
    const expectedETag = this.etagService.computeRevisionETag(
      'product',
      current.id,
      Number(current.revision),
    );

    this.etagService.validateIfMatch(ifMatch, expectedETag);

    // Verify all media assets exist and have ready or published status
    for (let i = 0; i < input.items.length; i++) {
      const item = input.items[i];
      const assetRes = await this.db.query<{ id: string; status: string }>(
        `SELECT id, status FROM media_assets WHERE id = $1;`,
        [item.assetId],
      );

      if (assetRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Media asset "${item.assetId}" at index ${i} does not exist.`,
          details: [
            {
              field: `items[${i}].assetId`,
              code: 'ASSET_NOT_FOUND',
              message: 'Asset not found',
            },
          ],
        });
      }

      const asset = assetRes.rows[0];
      if (asset.status !== 'ready' && asset.status !== 'published') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Media asset "${item.assetId}" is not ready (current status: "${asset.status}").`,
          details: [
            {
              field: `items[${i}].assetId`,
              code: 'MEDIA_ASSET_NOT_READY',
              message: 'Asset not ready',
            },
          ],
        });
      }

      // If variantId is supplied, verify it belongs to this product
      if (item.variantId) {
        const variantRes = await this.db.query(
          `SELECT id FROM variants WHERE id = $1 AND product_id = $2;`,
          [item.variantId, productId],
        );
        if (variantRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Variant "${item.variantId}" at index ${i} does not belong to product "${productId}".`,
            details: [
              {
                field: `items[${i}].variantId`,
                code: 'INVALID_VARIANT_BINDING',
                message: 'Variant mismatch',
              },
            ],
          });
        }
      }
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Delete existing product_media rows
      await ctx.client.query(
        `DELETE FROM product_media WHERE product_id = $1;`,
        [productId],
      );

      // 2. Insert new media rows
      for (const item of input.items) {
        await ctx.client.query(
          `INSERT INTO product_media (
            id, product_id, variant_id, asset_id, alt_i18n, sort_order, is_primary, created_at
          ) VALUES (
            gen_random_uuid(), $1, $2, $3, $4, $5, $6, NOW()
          );`,
          [
            productId,
            item.variantId ?? null,
            item.assetId,
            JSON.stringify(item.alt),
            item.sortOrder,
            item.isPrimary,
          ],
        );
      }

      // 3. Increment parent product revision
      const updatedProdRes = await ctx.client.query<ProductRow>(
        `UPDATE products
         SET revision = revision + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *;`,
        [productId],
      );

      const updatedProd = updatedProdRes.rows[0];

      // 4. Outbox event
      ctx.recordOutbox({
        eventKey: `catalog:product:media_updated:${productId}:${Date.now()}`,
        topic: 'catalog.product_changed',
        aggregateType: 'product',
        aggregateIdentity: productId,
        payload: {
          action: 'media_updated',
          productId,
          mediaCount: input.items.length,
        },
      });

      // 5. Audit log
      ctx.recordAudit({
        resourceType: 'product',
        resourceIdentity: productId,
        action: 'product_media_updated',
        correlationId: `media-update-${Date.now()}`,
        actorUserId: actor.userId ?? null,
        actorSnapshot: {
          actorId: actor.id,
          role: actor.role,
        },
        afterRedacted: {
          mediaCount: input.items.length,
          revision: Number(updatedProd.revision),
        },
      });

      const entity = await this.assembleAdminProduct(
        updatedProd,
        staffAuthority,
        ctx.client,
      );
      const etag = this.etagService.computeRevisionETag(
        'product',
        updatedProd.id,
        Number(updatedProd.revision),
      );

      return { entity, etag };
    });
  }

  /**
   * POST /admin/products/{productId}/publish
   * Publish product with full validation of required variant/translation/category/media/SEO.
   * Conforms to API SPECIFICATION § 8.1 line 596 and BRD § 2.
   */
  async publishProduct(
    productId: string,
    input: ProductPublishInput,
    ifMatch: string | undefined,
    actor: ActorContext,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ entity: AdminProduct; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for publishing a product.',
        details: [
          {
            field: 'if-match',
            code: 'IF_MATCH_REQUIRED',
            message: 'Missing If-Match header',
          },
        ],
      });
    }

    const prodRes = await this.db.query<ProductRow>(
      `SELECT * FROM products WHERE id = $1;`,
      [productId],
    );

    if (prodRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Product with ID "${productId}" not found.`,
      });
    }

    const current = prodRes.rows[0];
    const expectedETag = this.etagService.computeRevisionETag(
      'product',
      current.id,
      Number(current.revision),
    );

    this.etagService.validateIfMatch(ifMatch, expectedETag);

    // 1. Primary Category must exist and be active
    const catRes = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM categories WHERE id = $1;`,
      [current.primary_category_id],
    );
    if (catRes.rows.length === 0 || catRes.rows[0].status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Product primary category must be active to publish.',
        details: [
          {
            field: 'primaryCategoryId',
            code: 'INACTIVE_CATEGORY',
            message: 'Category not active',
          },
        ],
      });
    }

    // 2. Launch translation (en) must exist with title, slug, description
    const transRes = await this.db.query<ProductTranslationRow>(
      `SELECT * FROM product_translations WHERE product_id = $1 AND locale = $2;`,
      [productId, PRODUCT_CONSTANTS.LAUNCH_LOCALE],
    );
    if (transRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Product requires an English (${PRODUCT_CONSTANTS.LAUNCH_LOCALE}) translation to be published.`,
        details: [
          {
            field: 'translations.en',
            code: 'MISSING_REQUIRED_TRANSLATION',
            message: 'English translation missing',
          },
        ],
      });
    }
    const enTrans = transRes.rows[0];
    if (
      !enTrans.title?.trim() ||
      !enTrans.slug?.trim() ||
      !enTrans.description?.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'English translation must have title, slug, and description to be published.',
        details: [
          {
            field: 'translations.en',
            code: 'INCOMPLETE_TRANSLATION',
            message: 'Incomplete translation fields',
          },
        ],
      });
    }

    // 3. Must have at least one active variant
    const variantRes = await this.db.query<{ id: string }>(
      `SELECT id FROM variants WHERE product_id = $1 AND status = 'active';`,
      [productId],
    );
    if (variantRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Product must have at least one active variant to be published.',
        details: [
          {
            field: 'variants',
            code: 'MISSING_ACTIVE_VARIANT',
            message: 'No active variant',
          },
        ],
      });
    }

    // 4. Must have approved primary media asset
    const mediaRes = await this.db.query<{
      id: string;
      asset_id: string;
      asset_status: string;
    }>(
      `SELECT pm.id, pm.asset_id, ma.status AS asset_status
       FROM product_media pm
       JOIN media_assets ma ON ma.id = pm.asset_id
       WHERE pm.product_id = $1 AND pm.is_primary = TRUE AND pm.variant_id IS NULL;`,
      [productId],
    );
    if (mediaRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Product must have an approved primary image without variant binding to be published.',
        details: [
          {
            field: 'media',
            code: 'MISSING_PRIMARY_MEDIA',
            message: 'Primary media required',
          },
        ],
      });
    }
    const primaryMedia = mediaRes.rows[0];
    if (
      primaryMedia.asset_status !== 'ready' &&
      primaryMedia.asset_status !== 'published'
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Primary media asset is not ready (current status: "${primaryMedia.asset_status}").`,
        details: [
          {
            field: 'media',
            code: 'MEDIA_ASSET_NOT_READY',
            message: 'Media asset not ready',
          },
        ],
      });
    }

    // 5. Required SEO fields in launch locale
    if (!enTrans.seo_title || !enTrans.seo_title.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'English translation must have an SEO title (seoTitle) to be published.',
        details: [
          {
            field: 'translations.en.seoTitle',
            code: 'MISSING_REQUIRED_SEO',
            message: 'SEO title required',
          },
        ],
      });
    }
    if (!enTrans.meta_description || !enTrans.meta_description.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'English translation must have a meta description (metaDescription) to be published.',
        details: [
          {
            field: 'translations.en.metaDescription',
            code: 'MISSING_REQUIRED_SEO',
            message: 'Meta description required',
          },
        ],
      });
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Update product status to published
      const updatedRes = await ctx.client.query<ProductRow>(
        `UPDATE products
         SET status = 'published',
             published_at = COALESCE(published_at, NOW()),
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *;`,
        [productId],
      );

      const updatedProd = updatedRes.rows[0];

      // 2. Transition associated media assets from ready to published
      await ctx.client.query(
        `UPDATE media_assets
         SET status = 'published', updated_at = NOW()
         WHERE id IN (
           SELECT asset_id FROM product_media WHERE product_id = $1
         ) AND status = 'ready';`,
        [productId],
      );

      // 3. Query all translation slugs for sitemap & cache invalidation
      const allTransRes = await ctx.client.query<{
        locale: string;
        slug: string;
      }>(
        `SELECT locale, slug FROM product_translations WHERE product_id = $1;`,
        [productId],
      );
      const slugs: Record<string, string> = {};
      for (const t of allTransRes.rows) {
        slugs[t.locale] = t.slug;
      }

      // 4. Record outbox event for publication / sitemap reconciliation
      ctx.recordOutbox({
        eventKey: `catalog:product:published:${productId}:${Date.now()}`,
        topic: 'catalog.product_published',
        aggregateType: 'product',
        aggregateIdentity: productId,
        payload: {
          action: 'product_published',
          productId,
          slugs,
          reason: input.reason ?? null,
        },
      });

      // 5. Record audit log
      ctx.recordAudit({
        resourceType: 'product',
        resourceIdentity: productId,
        action: 'product_published',
        correlationId: `product-publish-${Date.now()}`,
        actorUserId: actor.userId ?? null,
        actorSnapshot: {
          actorId: actor.id,
          role: actor.role,
        },
        afterRedacted: {
          status: 'published',
          revision: Number(updatedProd.revision),
          reason: input.reason ?? null,
        },
      });

      const entity = await this.assembleAdminProduct(
        updatedProd,
        staffAuthority,
        ctx.client,
      );
      const etag = this.etagService.computeRevisionETag(
        'product',
        updatedProd.id,
        Number(updatedProd.revision),
      );

      return { entity, etag };
    });
  }

  /**
   * POST /admin/products/{productId}/archive
   * Archive a product, preserving historical variants, orders, and stock movements.
   * Conforms to API SPECIFICATION § 8.1 line 597.
   */
  async archiveProduct(
    productId: string,
    input: ProductArchiveInput,
    ifMatch: string | undefined,
    actor: ActorContext,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ entity: AdminProduct; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for archiving a product.',
        details: [
          {
            field: 'if-match',
            code: 'IF_MATCH_REQUIRED',
            message: 'Missing If-Match header',
          },
        ],
      });
    }

    const prodRes = await this.db.query<ProductRow>(
      `SELECT * FROM products WHERE id = $1;`,
      [productId],
    );

    if (prodRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Product with ID "${productId}" not found.`,
      });
    }

    const current = prodRes.rows[0];
    const expectedETag = this.etagService.computeRevisionETag(
      'product',
      current.id,
      Number(current.revision),
    );

    this.etagService.validateIfMatch(ifMatch, expectedETag);

    return await this.uow.execute(async (ctx) => {
      // 1. Update product status to archived
      const updatedRes = await ctx.client.query<ProductRow>(
        `UPDATE products
         SET status = 'archived',
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *;`,
        [productId],
      );

      const updatedProd = updatedRes.rows[0];

      // 2. Query slugs for sitemap & cache invalidation
      const allTransRes = await ctx.client.query<{
        locale: string;
        slug: string;
      }>(
        `SELECT locale, slug FROM product_translations WHERE product_id = $1;`,
        [productId],
      );
      const slugs: Record<string, string> = {};
      for (const t of allTransRes.rows) {
        slugs[t.locale] = t.slug;
      }

      // 3. Record outbox event for archive / cache invalidation
      ctx.recordOutbox({
        eventKey: `catalog:product:archived:${productId}:${Date.now()}`,
        topic: 'catalog.product_archived',
        aggregateType: 'product',
        aggregateIdentity: productId,
        payload: {
          action: 'product_archived',
          productId,
          slugs,
          reason: input.reason,
        },
      });

      // 4. Record audit log
      ctx.recordAudit({
        resourceType: 'product',
        resourceIdentity: productId,
        action: 'product_archived',
        correlationId: `product-archive-${Date.now()}`,
        actorUserId: actor.userId ?? null,
        actorSnapshot: {
          actorId: actor.id,
          role: actor.role,
        },
        afterRedacted: {
          status: 'archived',
          revision: Number(updatedProd.revision),
          reason: input.reason,
        },
      });

      const entity = await this.assembleAdminProduct(
        updatedProd,
        staffAuthority,
        ctx.client,
      );
      const etag = this.etagService.computeRevisionETag(
        'product',
        updatedProd.id,
        Number(updatedProd.revision),
      );

      return { entity, etag };
    });
  }

  /**
   * GET /catalog/products/{slug}
   * Public storefront product detail projection.
   * Conforms to API SPECIFICATION § 4.1 line 301 & § 4.2 line 327.
   */
  async getPublicProductDetailBySlug(
    slug: string,
    locale = 'en',
  ): Promise<{ detail: ProductDetail; etag: string }> {
    const cleanSlug = slug.trim().toLowerCase();
    const cleanLocale = locale.trim().toLowerCase();

    const cacheKey =
      process.env.NODE_ENV !== 'test' && this.redisService?.isReady()
        ? `catalog:product:${cleanSlug}:${cleanLocale}`
        : null;

    if (cacheKey && this.redisService) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as { detail: ProductDetail; etag: string };
        } catch {
          // Ignore corrupted cache entry and recompute
        }
      }
    }

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const detail = getMockProductDetail(cleanSlug, cleanLocale);
      if (!detail) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Product with slug "${slug}" not found.`,
        });
      }
      return {
        detail,
        etag: '"mock-detail-etag-1"',
      };
    }

    // 1. Fetch published product and matching translation
    const prodRes = await this.db.query<{
      product_id: string;
      product_status: string;
      primary_category_id: string;
      brand_id: string | null;
      specifications: Record<string, string> | null;
      youtube_video_id: string | null;
      video_thumbnail_asset_id: string | null;
      revision: string | number;
      title: string;
      trans_slug: string;
      description: string;
      material: string | null;
      seo_title: string | null;
      meta_description: string | null;
      primary_keyword: string | null;
      secondary_keywords: string[] | null;
    }>(
      `SELECT
        p.id AS product_id,
        p.status AS product_status,
        p.primary_category_id,
        p.brand_id,
        p.specifications,
        p.youtube_video_id,
        p.video_thumbnail_asset_id,
        p.revision,
        pt.title,
        pt.slug AS trans_slug,
        pt.description,
        pt.material,
        pt.seo_title,
        pt.meta_description,
        pt.primary_keyword,
        pt.secondary_keywords
      FROM product_translations pt
      JOIN products p ON p.id = pt.product_id
      WHERE (pt.slug = $1 OR p.id = (SELECT product_id FROM product_translations WHERE slug = $1 LIMIT 1))
        AND (pt.locale = $2 OR pt.locale = 'en')
        AND p.status = 'published'
      ORDER BY (CASE WHEN pt.locale = $2 THEN 0 ELSE 1 END) ASC
      LIMIT 1;`,
      [cleanSlug, cleanLocale],
    );

    if (
      prodRes.rows.length === 0 ||
      prodRes.rows[0].product_status !== 'published'
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Product "${cleanSlug}" was not found or is not published.`,
        details: [
          {
            field: 'slug',
            code: 'PRODUCT_NOT_FOUND',
            message: 'Product not found',
          },
        ],
      });
    }

    const row = prodRes.rows[0];

    // 2. Fetch primary category (must be active)
    const catRes = await this.db.query<{
      id: string;
      slug: string;
      name_i18n: Record<string, string>;
      status: string;
    }>(`SELECT id, slug, name_i18n, status FROM categories WHERE id = $1;`, [
      row.primary_category_id,
    ]);
    if (catRes.rows.length === 0 || catRes.rows[0].status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Primary category for product "${cleanSlug}" is inactive or missing.`,
      });
    }
    const cat = catRes.rows[0];
    const catName =
      cat.name_i18n[cleanLocale] || cat.name_i18n['en'] || cat.slug;

    // 3. Fetch Brand (if exists and active)
    let brand: { id: string; name: string; slug: string } | null = null;
    if (row.brand_id) {
      const brandRes = await this.db.query<{
        id: string;
        name: string;
        slug: string;
      }>(
        `SELECT id, name, slug FROM brands WHERE id = $1 AND status = 'active';`,
        [row.brand_id],
      );
      if (brandRes.rows.length > 0) {
        brand = brandRes.rows[0];
      }
    }

    // 4. Fetch Images (max 12 approved photos)
    const mediaRes = await this.db.query<{
      is_primary: boolean;
      variant_id: string | null;
      alt_i18n: Record<string, string>;
      image_url: string;
      thumbnail_url: string | null;
      width: number;
      height: number;
      byte_size: number;
    }>(
      `SELECT
        pm.is_primary,
        pm.variant_id,
        pm.alt_i18n,
        ma.image_url,
        ma.thumbnail_url,
        ma.width,
        ma.height,
        ma.byte_size
      FROM product_media pm
      JOIN media_assets ma ON ma.id = pm.asset_id
      WHERE pm.product_id = $1 AND ma.status = 'published'
      ORDER BY pm.sort_order ASC
      LIMIT 12;`,
      [row.product_id],
    );

    const images: ImageView[] = mediaRes.rows.map((m) => {
      const altText = m.alt_i18n[cleanLocale] || m.alt_i18n['en'] || row.title;
      return {
        url: m.image_url,
        thumbnailUrl: m.thumbnail_url,
        width: m.width,
        height: m.height,
        alt: altText,
        byteSize: m.byte_size,
      };
    });

    const primaryMediaRow = mediaRes.rows.find(
      (m) => m.is_primary && !m.variant_id,
    );
    const primaryImage: ImageView | null = primaryMediaRow
      ? {
        url: primaryMediaRow.image_url,
        thumbnailUrl: primaryMediaRow.thumbnail_url,
        width: primaryMediaRow.width,
        height: primaryMediaRow.height,
        alt:
          primaryMediaRow.alt_i18n[cleanLocale] ||
          primaryMediaRow.alt_i18n['en'] ||
          row.title,
        byteSize: primaryMediaRow.byte_size,
      }
      : images.length > 0
        ? images[0]
        : null;

    // 5. Fetch Options
    const optRes = await this.db.query<{
      option_id: string;
      option_code: string;
      option_label: Record<string, string>;
      value_id: string | null;
      value_code: string | null;
      value_label: Record<string, string> | null;
      value_sort_order: number | null;
    }>(
      `SELECT
        po.id AS option_id,
        po.code AS option_code,
        po.label_i18n AS option_label,
        ov.id AS value_id,
        ov.code AS value_code,
        ov.label_i18n AS value_label,
        ov.sort_order AS value_sort_order
      FROM product_options po
      LEFT JOIN option_values ov ON ov.option_id = po.id
      WHERE po.product_id = $1
      ORDER BY po.sort_order ASC, po.code ASC, ov.sort_order ASC, ov.code ASC;`,
      [row.product_id],
    );

    const optionsMap = new Map<
      string,
      {
        id: string;
        code: string;
        label: string;
        values: Array<{
          id: string;
          code: string;
          label: string;
          sortOrder: number;
        }>;
      }
    >();

    for (const r of optRes.rows) {
      if (!optionsMap.has(r.option_id)) {
        optionsMap.set(r.option_id, {
          id: r.option_id,
          code: r.option_code,
          label:
            r.option_label[cleanLocale] ||
            r.option_label['en'] ||
            r.option_code,
          values: [],
        });
      }
      if (r.value_id && r.value_code) {
        optionsMap.get(r.option_id)!.values.push({
          id: r.value_id,
          code: r.value_code,
          label:
            r.value_label?.[cleanLocale] ||
            r.value_label?.['en'] ||
            r.value_code,
          sortOrder: r.value_sort_order ?? 0,
        });
      }
    }
    const options = Array.from(optionsMap.values());

    // 6. Fetch Variants (active only, max 100, cost-free)
    const variantRes = await this.db.query<{
      id: string;
      sku: string;
      option_signature: string;
      price_minor: string | number;
      compare_at_minor: string | number | null;
      weight_grams: number | null;
      sellable_on_hand: string | number | null;
      reserved_quantity: string | number | null;
    }>(
      `SELECT
        v.id,
        v.sku,
        v.option_signature,
        v.price_minor,
        v.compare_at_minor,
        v.weight_grams,
        ib.sellable_on_hand,
        ib.reserved_quantity
      FROM variants v
      LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
      WHERE v.product_id = $1 AND v.status = 'active'
      ORDER BY v.created_at ASC
      LIMIT 100;`,
      [row.product_id],
    );

    // Map variant options from variant_option_values
    const vOptRes = await this.db.query<{
      variant_id: string;
      option_code: string;
      value_code: string;
      value_label: Record<string, string>;
    }>(
      `SELECT
        vov.variant_id,
        po.code AS option_code,
        ov.code AS value_code,
        ov.label_i18n AS value_label
      FROM variant_option_values vov
      JOIN product_options po ON po.id = vov.option_id
      JOIN option_values ov ON ov.id = vov.value_id
      WHERE po.product_id = $1;`,
      [row.product_id],
    );

    const variantOptionMap = new Map<
      string,
      Array<{ code: string; valueCode: string; label: string }>
    >();
    for (const vo of vOptRes.rows) {
      if (!variantOptionMap.has(vo.variant_id)) {
        variantOptionMap.set(vo.variant_id, []);
      }
      variantOptionMap.get(vo.variant_id)!.push({
        code: vo.option_code,
        valueCode: vo.value_code,
        label:
          vo.value_label[cleanLocale] || vo.value_label['en'] || vo.value_code,
      });
    }

    let minPrice = Infinity;
    let maxCompareAt: number | null = null;
    let anyInStock = false;

    const publicVariants: PublicVariant[] = variantRes.rows.map((v) => {
      const priceNum = Number(v.price_minor);
      if (priceNum < minPrice) minPrice = priceNum;

      if (v.compare_at_minor !== null && v.compare_at_minor !== undefined) {
        const compNum = Number(v.compare_at_minor);
        if (maxCompareAt === null || compNum > maxCompareAt) {
          maxCompareAt = compNum;
        }
      }

      const sellable = Number(v.sellable_on_hand ?? 0);
      const reserved = Number(v.reserved_quantity ?? 0);
      const available = sellable > reserved;
      if (available) anyInStock = true;

      return {
        id: v.id,
        sku: v.sku,
        options: variantOptionMap.get(v.id) ?? [],
        priceMinor: String(v.price_minor),
        compareAtMinor:
          v.compare_at_minor !== null ? String(v.compare_at_minor) : null,
        available,
        weightGrams: v.weight_grams,
      };
    });

    const priceFromMinor = minPrice === Infinity ? '0' : String(minPrice);
    const compareAtMinor = maxCompareAt !== null ? String(maxCompareAt) : null;

    // 7. Fetch Related Products (max 8 published cards)
    const relRes = await this.db.query<{
      id: string;
      slug: string;
      title: string;
      primary_category_id: string;
      cat_slug: string;
      cat_name: Record<string, string>;
      brand_id: string | null;
      brand_name: string | null;
      brand_slug: string | null;
      image_url: string | null;
      thumbnail_url: string | null;
      width: number | null;
      height: number | null;
      byte_size: number | null;
      alt_i18n: Record<string, string> | null;
      min_price: string | number | null;
      max_compare: string | number | null;
      in_stock: boolean;
      requires_size?: boolean;
    }>(
      `SELECT
        p.id,
        pt.slug,
        pt.title,
        p.primary_category_id,
        c.slug AS cat_slug,
        c.name_i18n AS cat_name,
        b.id AS brand_id,
        b.name AS brand_name,
        b.slug AS brand_slug,
        ma.image_url,
        ma.thumbnail_url,
        ma.width,
        ma.height,
        ma.byte_size,
        pm.alt_i18n,
        (SELECT MIN(price_minor) FROM variants WHERE product_id = p.id AND status = 'active') AS min_price,
        (SELECT MAX(compare_at_minor) FROM variants WHERE product_id = p.id AND status = 'active') AS max_compare,
        EXISTS (
          SELECT 1 FROM variants v
          JOIN inventory_balances ib ON ib.variant_id = v.id
          WHERE v.product_id = p.id AND v.status = 'active' AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
        ) AS in_stock,
        EXISTS (
          SELECT 1 FROM product_options po
          WHERE po.product_id = p.id AND LOWER(po.code) = 'size'
        ) AS requires_size
      FROM product_links pl
      JOIN products p ON p.id = pl.related_product_id
      JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = $2
      JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
      LEFT JOIN brands b ON b.id = p.brand_id AND b.status = 'active'
      LEFT JOIN product_media pm ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
      LEFT JOIN media_assets ma ON ma.id = pm.asset_id AND ma.status = 'published'
      WHERE pl.product_id = $1 AND pl.kind = 'related' AND p.status = 'published'
      ORDER BY pl.sort_order ASC
      LIMIT 8;`,
      [row.product_id, cleanLocale],
    );

    const relatedProducts: ProductCard[] = relRes.rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      title: r.title,
      brand: r.brand_id
        ? { id: r.brand_id, name: r.brand_name!, slug: r.brand_slug! }
        : null,
      primaryCategory: {
        id: r.primary_category_id,
        slug: r.cat_slug,
        name: r.cat_name[cleanLocale] || r.cat_name['en'] || r.cat_slug,
      },
      image: r.image_url
        ? {
          url: r.image_url,
          thumbnailUrl: r.thumbnail_url,
          width: r.width ?? 0,
          height: r.height ?? 0,
          alt: r.alt_i18n?.[cleanLocale] || r.alt_i18n?.['en'] || r.title,
          byteSize: r.byte_size ?? 0,
        }
        : null,
      priceFromMinor: r.min_price !== null ? String(r.min_price) : '0',
      compareAtMinor: r.max_compare !== null ? String(r.max_compare) : null,
      currency: 'BDT',
      inStock: Boolean(r.in_stock),
      requiresSize: Boolean(r.requires_size),
      ratingSummary: null,
    }));

    // 8. Video
    let video: VideoView | null = null;
    if (row.youtube_video_id) {
      let thumbnail: ImageView | null = null;
      if (row.video_thumbnail_asset_id) {
        const vAssetRes = await this.db.query<{
          image_url: string;
          thumbnail_url: string | null;
          width: number;
          height: number;
          byte_size: number;
        }>(
          `SELECT image_url, thumbnail_url, width, height, byte_size
           FROM media_assets
           WHERE id = $1 AND status = 'published';`,
          [row.video_thumbnail_asset_id],
        );
        if (vAssetRes.rows.length > 0) {
          const va = vAssetRes.rows[0];
          thumbnail = {
            url: va.image_url,
            thumbnailUrl: va.thumbnail_url,
            width: va.width,
            height: va.height,
            alt: `${row.title} video thumbnail`,
            byteSize: va.byte_size,
          };
        }
      }

      video = {
        youtubeId: row.youtube_video_id,
        youtubeUrl: buildCanonicalYouTubeUrl(row.youtube_video_id),
        thumbnail,
      };
    }

    const requiresSize = Boolean(
      options.some((o) => o.code.toLowerCase() === 'size') ||
      publicVariants.some((v) => v.options.some((o) => o.code.toLowerCase() === 'size')),
    );

    const detail: ProductDetail = {
      id: row.product_id,
      slug: row.trans_slug,
      title: row.title,
      description: row.description,
      material: row.material,
      specifications: row.specifications ?? {},
      brand,
      primaryCategory: {
        id: cat.id,
        slug: cat.slug,
        name: catName,
      },
      image: primaryImage,
      images,
      options,
      variants: publicVariants,
      priceFromMinor,
      compareAtMinor,
      currency: 'BDT',
      inStock: anyInStock,
      requiresSize,
      ratingSummary: null,
      relatedProducts,
      seo: {
        title: row.seo_title,
        description: row.meta_description,
        primaryKeyword: row.primary_keyword,
        secondaryKeywords: row.secondary_keywords ?? [],
      },
      video,
    };

    const etag = this.etagService.computeRevisionETag(
      'product-detail',
      row.product_id,
      Number(row.revision),
    );

    const result = { detail, etag };
    if (cacheKey && this.redisService) {
      void this.redisService.set(cacheKey, JSON.stringify(result), 60);
    }

    return result;
  }

  /**
   * Public: Browse, filter and search products with stable cursor pagination.
   * Conforms to API SPECIFICATION.md § 4.1 line 300, 317 & § 4.2 line 326.
   * Omission of cost fields and unpublished items.
   */
  async getPublicProducts(query: ProductListQuery): Promise<Page<ProductCard>> {
    const locale = query.locale ?? 'en';
    const limit = query.limit;

    const canUseRedisCache =
      process.env.NODE_ENV !== 'test' &&
      !query.q &&
      Boolean(this.redisService?.isReady());
    const cacheKey = canUseRedisCache
      ? `catalog:products:${createHash('sha256').update(JSON.stringify(query)).digest('hex').slice(0, 16)}`
      : null;

    if (cacheKey && this.redisService) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as Page<ProductCard>;
        } catch {
          // Ignore corrupted cache entry and recompute
        }
      }
    }

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const allCards = getMockProductCards(locale, query.categorySlug, query.q, {
        minPriceMinor: query.minPriceMinor,
        maxPriceMinor: query.maxPriceMinor,
        brandSlug: query.brandSlug,
        inStock: query.inStock,
        sort: query.sort,
      });
      const pageCards = allCards.slice(0, limit);
      return {
        data: pageCards,
        meta: {
          pagination: {
            limit,
            hasMore: allCards.length > limit,
            nextCursor: null,
          },
        },
      };
    }

    const filters: Record<string, unknown> = { locale };
    const whereParts: string[] = ["p.status = 'published'", 'pt.locale = $1'];
    const params: unknown[] = [locale];

    // 1. Search Query q (Bilingual: English & Bengali prefix / token matching)
    if (query.q) {
      filters.q = query.q;
      this.logger.log(
        `Public product search with query: "${scrubContactInfo(query.q)}"`,
      );
      params.push(`%${query.q.trim()}%`);
      const qIdx = params.length;
      whereParts.push(`(
        pt.title ILIKE $${qIdx}
        OR pt.description ILIKE $${qIdx}
        OR EXISTS (
          SELECT 1 FROM variants v
          WHERE v.product_id = p.id AND v.status = 'active' AND v.sku ILIKE $${qIdx}
        )
        OR (b.name IS NOT NULL AND b.name ILIKE $${qIdx})
        OR c.name_i18n->>'en' ILIKE $${qIdx}
        OR c.name_i18n->>'bn' ILIKE $${qIdx}
      )`);
    }

    // 2. Category Slug & 3-level descendant resolution
    if (query.categorySlug) {
      filters.categorySlug = query.categorySlug;
      const catRes = await this.db.query<{ id: string; status: string }>(
        `SELECT id, status FROM categories WHERE slug = $1 LIMIT 1;`,
        [query.categorySlug],
      );
      if (catRes.rows.length === 0 || catRes.rows[0].status !== 'active') {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Category "${query.categorySlug}" not found or inactive.`,
          details: [
            {
              field: 'categorySlug',
              code: 'CATEGORY_NOT_FOUND',
              message: 'Category not found',
            },
          ],
        });
      }
      const parentCatId = catRes.rows[0].id;
      const descRes = await this.db.query<{ id: string }>(
        `WITH RECURSIVE cat_tree AS (
          SELECT id, 1 AS depth FROM categories WHERE id = $1 AND status = 'active'
          UNION ALL
          SELECT c.id, ct.depth + 1 FROM categories c
          JOIN cat_tree ct ON c.parent_id = ct.id
          WHERE c.status = 'active' AND ct.depth < 3
        )
        SELECT id FROM cat_tree;`,
        [parentCatId],
      );
      const catIds = descRes.rows.map((r) => r.id);
      params.push(catIds);
      const catParamIdx = params.length;
      whereParts.push(`(
        p.primary_category_id = ANY($${catParamIdx}::uuid[])
        OR EXISTS (
          SELECT 1 FROM product_categories pc
          WHERE pc.product_id = p.id AND pc.category_id = ANY($${catParamIdx}::uuid[])
        )
      )`);
    }

    // 3. Collection Slug
    if (query.collectionSlug) {
      filters.collectionSlug = query.collectionSlug;
      const colRes = await this.db.query<{ id: string; status: string }>(
        `SELECT id, status FROM collections WHERE slug = $1 LIMIT 1;`,
        [query.collectionSlug],
      );
      if (colRes.rows.length === 0 || colRes.rows[0].status !== 'published') {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Collection "${query.collectionSlug}" not found or not published.`,
          details: [
            {
              field: 'collectionSlug',
              code: 'COLLECTION_NOT_FOUND',
              message: 'Collection not found',
            },
          ],
        });
      }
      params.push(colRes.rows[0].id);
      const colIdx = params.length;
      whereParts.push(`EXISTS (
        SELECT 1 FROM collection_products cp
        WHERE cp.collection_id = $${colIdx} AND cp.product_id = p.id
      )`);
    }

    // 4. Brand Slug
    if (query.brandSlug) {
      filters.brandSlug = query.brandSlug;
      const brandRes = await this.db.query<{ id: string; status: string }>(
        `SELECT id, status FROM brands WHERE slug = $1 LIMIT 1;`,
        [query.brandSlug],
      );
      if (brandRes.rows.length === 0 || brandRes.rows[0].status !== 'active') {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Brand "${query.brandSlug}" not found or inactive.`,
          details: [
            {
              field: 'brandSlug',
              code: 'BRAND_NOT_FOUND',
              message: 'Brand not found',
            },
          ],
        });
      }
      params.push(brandRes.rows[0].id);
      whereParts.push(`p.brand_id = $${params.length}`);
    }

    // 4b. Tag filter (Baby, Men, Girl, etc.)
    if (query.tagSlug) {
      filters.tagSlug = query.tagSlug;
      params.push(query.tagSlug.toLowerCase());
      const tagParamIdx = params.length;
      whereParts.push(`EXISTS (
        SELECT 1 FROM product_tags pt_tag
        JOIN tags t_tag ON t_tag.id = pt_tag.tag_id
        WHERE pt_tag.product_id = p.id
          AND (LOWER(t_tag.slug) = $${tagParamIdx} OR LOWER(t_tag.label_i18n->>'en') = $${tagParamIdx})
      )`);
    }

    // 5. Option filters (up to 5)
    if (query.options && Object.keys(query.options).length > 0) {
      for (const [optCode, valCode] of Object.entries(query.options)) {
        filters[`option.${optCode}`] = valCode;
        const optCheck = await this.db.query<{ opt_id: string }>(
          `SELECT po.id AS opt_id
           FROM product_options po
           JOIN option_values ov ON ov.option_id = po.id
           WHERE po.code = $1 AND ov.code = $2 LIMIT 1;`,
          [optCode, valCode],
        );
        if (optCheck.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown option filter "option.${optCode}=${valCode}". Unknown filters return 422.`,
            details: [
              {
                field: `option.${optCode}`,
                code: 'UNKNOWN_OPTION_FILTER',
                message: 'Filter value does not exist',
              },
            ],
          });
        }
        params.push(optCode, valCode);
        const optCodeIdx = params.length - 1;
        const valCodeIdx = params.length;
        whereParts.push(`EXISTS (
          SELECT 1 FROM variants v
          JOIN variant_option_values vov ON vov.variant_id = v.id
          JOIN product_options po ON po.id = vov.option_id
          JOIN option_values ov ON ov.id = vov.value_id
          WHERE v.product_id = p.id
            AND v.status = 'active'
            AND po.code = $${optCodeIdx}
            AND ov.code = $${valCodeIdx}
        )`);
      }
    }

    // 6. Price filters (minPriceMinor, maxPriceMinor)
    if (query.minPriceMinor !== undefined) {
      filters.minPriceMinor = query.minPriceMinor;
      params.push(query.minPriceMinor);
      const minPIdx = params.length;
      whereParts.push(`(
        SELECT MIN(v.price_minor) FROM variants v
        WHERE v.product_id = p.id AND v.status = 'active'
      ) >= $${minPIdx}`);
    }

    if (query.maxPriceMinor !== undefined) {
      filters.maxPriceMinor = query.maxPriceMinor;
      params.push(query.maxPriceMinor);
      const maxPIdx = params.length;
      whereParts.push(`(
        SELECT MIN(v.price_minor) FROM variants v
        WHERE v.product_id = p.id AND v.status = 'active'
      ) <= $${maxPIdx}`);
    }

    // 7. inStock filter
    if (query.inStock !== undefined) {
      filters.inStock = query.inStock;
      if (query.inStock) {
        whereParts.push(`EXISTS (
          SELECT 1 FROM variants v
          JOIN inventory_balances ib ON ib.variant_id = v.id
          WHERE v.product_id = p.id
            AND v.status = 'active'
            AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
        )`);
      } else {
        whereParts.push(`NOT EXISTS (
          SELECT 1 FROM variants v
          JOIN inventory_balances ib ON ib.variant_id = v.id
          WHERE v.product_id = p.id
            AND v.status = 'active'
            AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
        )`);
      }
    }

    // 8. Sorting & Cursor Resolution
    let orderBySql = 'p.created_at DESC, p.id DESC';
    let cursorSortSpec = 'created_at:desc,id:desc';
    const sort = query.sort ?? 'newest';
    filters.sort = sort;

    if (sort === 'price_asc') {
      orderBySql = 'min_price ASC, p.id ASC';
      cursorSortSpec = 'min_price:asc,id:asc';
    } else if (sort === 'price_desc') {
      orderBySql = 'min_price DESC, p.id DESC';
      cursorSortSpec = 'min_price:desc,id:desc';
    } else {
      orderBySql = 'p.created_at DESC, p.id DESC';
      cursorSortSpec = 'created_at:desc,id:desc';
    }

    const baseWhereParts = [...whereParts];
    const baseParams = [...params];

    // Decode cursor if provided
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: cursorSortSpec,
        filters,
        scope: 'public',
      });

      if (sort === 'price_asc') {
        params.push(decoded.lastValue, decoded.lastId);
        const valIdx = params.length - 1;
        const idIdx = params.length;
        whereParts.push(`(
          (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') > $${valIdx}
          OR (
            (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') = $${valIdx}
            AND p.id > $${idIdx}
          )
        )`);
      } else if (sort === 'price_desc') {
        params.push(decoded.lastValue, decoded.lastId);
        const valIdx = params.length - 1;
        const idIdx = params.length;
        whereParts.push(`(
          (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') < $${valIdx}
          OR (
            (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') = $${valIdx}
            AND p.id < $${idIdx}
          )
        )`);
      } else {
        params.push(decoded.lastValue, decoded.lastId);
        const valIdx = params.length - 1;
        const idIdx = params.length;
        whereParts.push(`(
          p.created_at < $${valIdx}
          OR (p.created_at = $${valIdx} AND p.id < $${idIdx})
        )`);
      }
    }

    // Limit + 1 for hasMore
    params.push(limit + 1);
    const limitIdx = params.length;

    const sql = `
      SELECT
        p.id,
        p.created_at,
        pt.slug,
        pt.title,
        p.primary_category_id,
        c.slug AS cat_slug,
        c.name_i18n AS cat_name,
        b.id AS brand_id,
        b.name AS brand_name,
        b.slug AS brand_slug,
        ma.image_url,
        ma.thumbnail_url,
        ma.width,
        ma.height,
        ma.byte_size,
        pm.alt_i18n,
        (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS min_price,
        (SELECT MAX(v.compare_at_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS max_compare,
        EXISTS (
          SELECT 1 FROM variants v
          JOIN inventory_balances ib ON ib.variant_id = v.id
          WHERE v.product_id = p.id AND v.status = 'active' AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
        ) AS in_stock,
        EXISTS (
          SELECT 1 FROM product_options po
          WHERE po.product_id = p.id AND LOWER(po.code) = 'size'
        ) AS requires_size
      FROM products p
      JOIN product_translations pt ON pt.product_id = p.id
      JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
      LEFT JOIN brands b ON b.id = p.brand_id AND b.status = 'active'
      LEFT JOIN product_media pm ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
      LEFT JOIN media_assets ma ON ma.id = pm.asset_id AND ma.status = 'published'
      WHERE ${whereParts.join(' AND ')}
      ORDER BY ${orderBySql}
      LIMIT $${limitIdx};
    `;

    const result = await this.db.query<{
      id: string;
      created_at: Date | string;
      slug: string;
      title: string;
      primary_category_id: string;
      cat_slug: string;
      cat_name: Record<string, string>;
      brand_id: string | null;
      brand_name: string | null;
      brand_slug: string | null;
      image_url: string | null;
      thumbnail_url: string | null;
      width: number | null;
      height: number | null;
      byte_size: number | null;
      alt_i18n: Record<string, string> | null;
      min_price: string | number | null;
      max_compare: string | number | null;
      in_stock: boolean;
      requires_size?: boolean;
    }>(sql, params);

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;

    let nextCursor: string | null = null;
    if (hasMore && rows.length > 0) {
      const lastRow = rows[rows.length - 1];
      let lastValue: string;
      if (sort === 'price_asc' || sort === 'price_desc') {
        lastValue = String(lastRow.min_price ?? '0');
      } else {
        lastValue = new Date(lastRow.created_at).toISOString();
      }

      nextCursor = this.cursorService.encodeCursor({
        sort: cursorSortSpec,
        lastValue,
        lastId: lastRow.id,
        filters,
        scope: 'public',
      });
    }

    const items: ProductCard[] = rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      title: r.title,
      brand: r.brand_id
        ? { id: r.brand_id, name: r.brand_name!, slug: r.brand_slug! }
        : null,
      primaryCategory: {
        id: r.primary_category_id,
        slug: r.cat_slug,
        name: r.cat_name[locale] || r.cat_name['en'] || r.cat_slug,
      },
      image: r.image_url
        ? {
          url: r.image_url,
          thumbnailUrl: r.thumbnail_url,
          width: r.width ?? 0,
          height: r.height ?? 0,
          alt: r.alt_i18n?.[locale] || r.alt_i18n?.['en'] || r.title,
          byteSize: r.byte_size ?? 0,
        }
        : null,
      priceFromMinor: r.min_price !== null ? String(r.min_price) : '0',
      compareAtMinor: r.max_compare !== null ? String(r.max_compare) : null,
      currency: 'BDT',
      inStock: Boolean(r.in_stock),
      requiresSize: Boolean(r.requires_size),
      ratingSummary: null,
    }));

    let totalCount = items.length;
    try {
      const countSql = `
        SELECT COUNT(DISTINCT p.id) AS total
        FROM products p
        JOIN product_translations pt ON pt.product_id = p.id
        JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
        LEFT JOIN brands b ON b.id = p.brand_id AND b.status = 'active'
        WHERE ${baseWhereParts.join(' AND ')};
      `;
      const countRes = await this.db.query<{ total: string | number }>(
        countSql,
        baseParams,
      );
      if (countRes.rows.length > 0) {
        totalCount = Number(countRes.rows[0].total ?? 0);
      }
    } catch {
      // Fallback gracefully
    }

    const pageResult: Page<ProductCard> = {
      data: items,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
          totalCount,
        },
      },
    };

    if (cacheKey && this.redisService) {
      void this.redisService.set(cacheKey, JSON.stringify(pageResult), 60);
    }

    return pageResult;
  }

  /**
   * Public: Bounded precomputed filter metadata for storefront.
   * Conforms to API SPECIFICATION.md § 4.1 line 299 & § 4.2 line 325 (Cache C300).
   */
  async getPublicProductFilters(
    query: ProductFiltersQuery,
  ): Promise<ProductFilters> {
    const locale = query.locale ?? 'en';

    // 1. Categories (active categories up to 3 levels)
    const catRes = await this.db.query<{
      id: string;
      slug: string;
      name_i18n: Record<string, string>;
      parent_id: string | null;
      sort_order: number;
    }>(
      `SELECT id, slug, name_i18n, parent_id, sort_order
       FROM categories
       WHERE status = 'active'
       ORDER BY sort_order ASC, slug ASC;`,
    );

    const parentMap = new Map<string, string | null>();
    const hasChildrenSet = new Set<string>();
    for (const c of catRes.rows) {
      parentMap.set(c.id, c.parent_id);
      if (c.parent_id) {
        hasChildrenSet.add(c.parent_id);
      }
    }

    const categories = catRes.rows.map((c) => {
      let depth = 1;
      if (c.parent_id) {
        const grandParent = parentMap.get(c.parent_id);
        depth = grandParent ? 3 : 2;
      }
      return {
        id: c.id,
        slug: c.slug,
        name: c.name_i18n[locale] || c.name_i18n['en'] || c.slug,
        depth,
        hasChildren: hasChildrenSet.has(c.id),
      };
    });

    // 2. Active Brands (up to 100 summaries)
    const brandRes = await this.db.query<{
      id: string;
      name: string;
      slug: string;
    }>(
      `SELECT id, name, slug
       FROM brands
       WHERE status = 'active'
       ORDER BY name ASC
       LIMIT 100;`,
    );
    const brands = brandRes.rows.map((b) => ({
      id: b.id,
      name: b.name,
      slug: b.slug,
    }));

    // 3. Price Range (from published products and active variants)
    const priceRes = await this.db.query<{
      min_p: string | number | null;
      max_p: string | number | null;
    }>(
      `SELECT
         COALESCE(MIN(v.price_minor), 0) AS min_p,
         COALESCE(MAX(v.price_minor), 0) AS max_p
       FROM variants v
       JOIN products p ON p.id = v.product_id
       WHERE p.status = 'published' AND v.status = 'active';`,
    );
    const minPriceMinor = String(priceRes.rows[0]?.min_p ?? 0);
    const maxPriceMinor = String(priceRes.rows[0]?.max_p ?? 0);

    // 4. Options (max 10 option codes, max 50 values each)
    const optRes = await this.db.query<{
      opt_code: string;
      opt_label: Record<string, string>;
      val_code: string;
      val_label: Record<string, string>;
      po_sort: number;
      ov_sort: number;
    }>(
      `SELECT
         po.code AS opt_code,
         po.label_i18n AS opt_label,
         ov.code AS val_code,
         ov.label_i18n AS val_label,
         po.sort_order AS po_sort,
         ov.sort_order AS ov_sort
       FROM product_options po
       JOIN option_values ov ON ov.option_id = po.id
       ORDER BY po.sort_order ASC, po.code ASC, ov.sort_order ASC, ov.code ASC
       LIMIT 500;`,
    );

    const optionsMap = new Map<
      string,
      {
        code: string;
        label: string;
        values: Array<{ code: string; label: string }>;
      }
    >();
    for (const r of optRes.rows) {
      if (!optionsMap.has(r.opt_code)) {
        if (optionsMap.size >= 10) continue;
        optionsMap.set(r.opt_code, {
          code: r.opt_code,
          label: r.opt_label[locale] || r.opt_label['en'] || r.opt_code,
          values: [],
        });
      }
      const opt = optionsMap.get(r.opt_code)!;
      if (opt.values.length < 50) {
        opt.values.push({
          code: r.val_code,
          label: r.val_label[locale] || r.val_label['en'] || r.val_code,
        });
      }
    }
    const options = Array.from(optionsMap.values());

    // 5. Sort Options
    const sortOptions = [
      {
        key: 'newest' as const,
        label: locale === 'bn' ? 'নতুন সংযোজিত' : 'Newest',
      },
      {
        key: 'price_asc' as const,
        label: locale === 'bn' ? 'মূল্য: কম থেকে বেশি' : 'Price: Low to High',
      },
      {
        key: 'price_desc' as const,
        label: locale === 'bn' ? 'মূল্য: বেশি থেকে কম' : 'Price: High to Low',
      },
      {
        key: 'bestselling' as const,
        label: locale === 'bn' ? 'সর্বাধিক বিক্রিত' : 'Bestselling',
      },
      {
        key: 'trending' as const,
        label: locale === 'bn' ? 'জনপ্রিয়' : 'Trending',
      },
    ];

    // 6. Active Tags
    const tagsRes = await this.db.query<{
      id: string;
      slug: string;
      label_i18n: Record<string, string>;
    }>(
      `SELECT id, slug, label_i18n
       FROM tags
       ORDER BY slug ASC;`,
    );
    const tags = tagsRes.rows.map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.label_i18n?.[locale] || t.label_i18n?.['en'] || t.slug,
    }));

    return {
      categories,
      brands,
      tags,
      priceRange: {
        minPriceMinor,
        maxPriceMinor,
        currency: 'BDT',
      },
      options,
      sortOptions,
    };
  }

  /**
   * Maps a database product card row to the canonical public ProductCard projection.
   * Strips all internal costs, demographic, or staff fields.
   */
  private mapRowToProductCard(
    r: {
      id: string;
      slug: string;
      title: string;
      primary_category_id: string;
      cat_slug: string;
      cat_name: Record<string, string>;
      brand_id: string | null;
      brand_name: string | null;
      brand_slug: string | null;
      image_url: string | null;
      thumbnail_url: string | null;
      width: number | null;
      height: number | null;
      byte_size: number | null;
      alt_i18n: Record<string, string> | null;
      min_price: string | number | null;
      max_compare: string | number | null;
      in_stock: boolean;
      requires_size?: boolean;
    },
    locale: 'en' | 'bn',
  ): ProductCard {
    return {
      id: r.id,
      slug: r.slug,
      title: r.title,
      brand: r.brand_id
        ? { id: r.brand_id, name: r.brand_name!, slug: r.brand_slug! }
        : null,
      primaryCategory: {
        id: r.primary_category_id,
        slug: r.cat_slug,
        name: r.cat_name[locale] || r.cat_name['en'] || r.cat_slug,
      },
      image: r.image_url
        ? {
          url: r.image_url,
          thumbnailUrl: r.thumbnail_url,
          width: r.width ?? 0,
          height: r.height ?? 0,
          alt: r.alt_i18n?.[locale] || r.alt_i18n?.['en'] || r.title,
          byteSize: r.byte_size ?? 0,
        }
        : null,
      priceFromMinor: r.min_price !== null ? String(r.min_price) : '0',
      compareAtMinor: r.max_compare !== null ? String(r.max_compare) : null,
      currency: 'BDT',
      inStock: Boolean(r.in_stock),
      requiresSize: Boolean(r.requires_size),
      ratingSummary: null,
    };
  }

  /**
   * Resolves up to 20 published product cards in the exact order requested.
   * Silently omits draft, archived, or non-existent product IDs.
   * Conforms to API SPECIFICATION § 4.1 line 309 & § 6 line 446 (CAT-007).
   */
  async resolveProductCards(
    ids: string[],
    locale: 'en' | 'bn' = 'en',
  ): Promise<ProductCard[]> {
    if (!ids || ids.length === 0) {
      return [];
    }

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const allCards = getMockProductCards(locale);
      return ids
        .map((id) => allCards.find((c) => c.id === id))
        .filter((c): c is ProductCard => Boolean(c));
    }

    const sql = `
      SELECT
        p.id,
        p.created_at,
        pt.slug,
        pt.title,
        p.primary_category_id,
        c.slug AS cat_slug,
        c.name_i18n AS cat_name,
        b.id AS brand_id,
        b.name AS brand_name,
        b.slug AS brand_slug,
        ma.image_url,
        ma.thumbnail_url,
        ma.width,
        ma.height,
        ma.byte_size,
        pm.alt_i18n,
        (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS min_price,
        (SELECT MAX(v.compare_at_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS max_compare,
        EXISTS (
          SELECT 1 FROM variants v
          JOIN inventory_balances ib ON ib.variant_id = v.id
          WHERE v.product_id = p.id AND v.status = 'active' AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
        ) AS in_stock,
        EXISTS (
          SELECT 1 FROM product_options po
          WHERE po.product_id = p.id AND LOWER(po.code) = 'size'
        ) AS requires_size
      FROM products p
      JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = $1
      JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
      LEFT JOIN brands b ON b.id = p.brand_id AND b.status = 'active'
      LEFT JOIN product_media pm ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
      LEFT JOIN media_assets ma ON ma.id = pm.asset_id AND ma.status = 'published'
      WHERE p.id = ANY($2::uuid[])
        AND p.status = 'published';
    `;

    const result = await this.db.query<{
      id: string;
      created_at: Date | string;
      slug: string;
      title: string;
      primary_category_id: string;
      cat_slug: string;
      cat_name: Record<string, string>;
      brand_id: string | null;
      brand_name: string | null;
      brand_slug: string | null;
      image_url: string | null;
      thumbnail_url: string | null;
      width: number | null;
      height: number | null;
      byte_size: number | null;
      alt_i18n: Record<string, string> | null;
      min_price: string | number | null;
      max_compare: string | number | null;
      in_stock: boolean;
      requires_size?: boolean;
    }>(sql, [locale, ids]);

    const cardMap = new Map<string, ProductCard>();
    for (const row of result.rows) {
      cardMap.set(row.id, this.mapRowToProductCard(row, locale));
    }

    const orderedCards: ProductCard[] = [];
    for (const id of ids) {
      const card = cardMap.get(id);
      if (card) {
        orderedCards.push(card);
      }
    }

    return orderedCards;
  }

  /**
   * Returns up to 8 member recommendations based on delivered purchase categories
   * with current analytics consent; deterministic bestseller fallback otherwise.
   * Conforms to API SPECIFICATION § 4.1 line 2646 & § 6 line 446 (CAT-007).
   */
  async getCustomerRecommendations(
    userId: string,
    limit = 8,
    locale: 'en' | 'bn' = 'en',
  ): Promise<RecommendationView> {
    const asOf = new Date().toISOString();

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const cards = getMockProductCards(locale).slice(0, limit);
      return {
        basis: 'bestseller_fallback',
        asOf,
        products: cards,
      };
    }

    // 1. Evaluate current customer analytics consent
    const consentState = await this.privacyConsentService.getConsentState({
      type: 'customer',
      userId,
    });

    const hasAnalyticsConsent = consentState.decisions.analytics === 'grant';

    if (hasAnalyticsConsent) {
      // 2. Query delivered order categories
      const catSql = `
        SELECT DISTINCT oi.category_id
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE o.customer_id = $1
          AND o.fulfillment_status = 'delivered';
      `;
      const catRes = await this.db.query<{ category_id: string }>(catSql, [
        userId,
      ]);
      const categoryIds = catRes.rows.map((r) => r.category_id);

      if (categoryIds.length > 0) {
        // Query published in-stock products in these purchase categories
        const recSql = `
          SELECT
            p.id,
            p.created_at,
            pt.slug,
            pt.title,
            p.primary_category_id,
            c.slug AS cat_slug,
            c.name_i18n AS cat_name,
            b.id AS brand_id,
            b.name AS brand_name,
            b.slug AS brand_slug,
            ma.image_url,
            ma.thumbnail_url,
            ma.width,
            ma.height,
            ma.byte_size,
            pm.alt_i18n,
            (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS min_price,
            (SELECT MAX(v.compare_at_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS max_compare,
            TRUE AS in_stock,
            EXISTS (
              SELECT 1 FROM product_options po
              WHERE po.product_id = p.id AND LOWER(po.code) = 'size'
            ) AS requires_size
          FROM products p
          JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = $1
          JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
          LEFT JOIN brands b ON b.id = p.brand_id AND b.status = 'active'
          LEFT JOIN product_media pm ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
          LEFT JOIN media_assets ma ON ma.id = pm.asset_id AND ma.status = 'published'
          LEFT JOIN (
            SELECT DISTINCT ON (product_id) product_id, position
            FROM product_rankings
            WHERE ranking_kind = 'bestseller'
            ORDER BY product_id, position ASC
          ) pr ON pr.product_id = p.id
          WHERE p.status = 'published'
            AND (
              p.primary_category_id = ANY($2::uuid[])
              OR EXISTS (
                SELECT 1 FROM product_categories pc
                WHERE pc.product_id = p.id AND pc.category_id = ANY($2::uuid[])
              )
            )
            AND EXISTS (
              SELECT 1 FROM variants v
              JOIN inventory_balances ib ON ib.variant_id = v.id
              WHERE v.product_id = p.id AND v.status = 'active' AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
            )
          ORDER BY COALESCE(pr.position, 999999) ASC, p.created_at DESC, p.id DESC
          LIMIT $3;
        `;

        const prodRes = await this.db.query<{
          id: string;
          created_at: Date | string;
          slug: string;
          title: string;
          primary_category_id: string;
          cat_slug: string;
          cat_name: Record<string, string>;
          brand_id: string | null;
          brand_name: string | null;
          brand_slug: string | null;
          image_url: string | null;
          thumbnail_url: string | null;
          width: number | null;
          height: number | null;
          byte_size: number | null;
          alt_i18n: Record<string, string> | null;
          min_price: string | number | null;
          max_compare: string | number | null;
          in_stock: boolean;
          requires_size?: boolean;
        }>(recSql, [locale, categoryIds, limit]);

        if (prodRes.rows.length > 0) {
          return {
            basis: 'purchase_category',
            asOf,
            products: prodRes.rows.map((r) =>
              this.mapRowToProductCard(r, locale),
            ),
          };
        }
      }
    }

    // 3. Deterministic public bestseller fallback
    const fallbackSql = `
      SELECT
        p.id,
        p.created_at,
        pt.slug,
        pt.title,
        p.primary_category_id,
        c.slug AS cat_slug,
        c.name_i18n AS cat_name,
        b.id AS brand_id,
        b.name AS brand_name,
        b.slug AS brand_slug,
        ma.image_url,
        ma.thumbnail_url,
        ma.width,
        ma.height,
        ma.byte_size,
        pm.alt_i18n,
        (SELECT MIN(v.price_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS min_price,
        (SELECT MAX(v.compare_at_minor) FROM variants v WHERE v.product_id = p.id AND v.status = 'active') AS max_compare,
        TRUE AS in_stock,
        EXISTS (
          SELECT 1 FROM product_options po
          WHERE po.product_id = p.id AND LOWER(po.code) = 'size'
        ) AS requires_size
      FROM products p
      JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = $1
      JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
      LEFT JOIN brands b ON b.id = p.brand_id AND b.status = 'active'
      LEFT JOIN product_media pm ON pm.product_id = p.id AND pm.is_primary = TRUE AND pm.variant_id IS NULL
      LEFT JOIN media_assets ma ON ma.id = pm.asset_id AND ma.status = 'published'
      LEFT JOIN (
        SELECT DISTINCT ON (product_id) product_id, position
        FROM product_rankings
        WHERE ranking_kind = 'bestseller'
        ORDER BY product_id, position ASC
      ) pr ON pr.product_id = p.id
      WHERE p.status = 'published'
        AND EXISTS (
          SELECT 1 FROM variants v
          JOIN inventory_balances ib ON ib.variant_id = v.id
          WHERE v.product_id = p.id AND v.status = 'active' AND (ib.sellable_on_hand - ib.reserved_quantity) > 0
        )
      ORDER BY COALESCE(pr.position, 999999) ASC, p.created_at DESC, p.id DESC
      LIMIT $2;
    `;

    const fbRes = await this.db.query<{
      id: string;
      created_at: Date | string;
      slug: string;
      title: string;
      primary_category_id: string;
      cat_slug: string;
      cat_name: Record<string, string>;
      brand_id: string | null;
      brand_name: string | null;
      brand_slug: string | null;
      image_url: string | null;
      thumbnail_url: string | null;
      width: number | null;
      height: number | null;
      byte_size: number | null;
      alt_i18n: Record<string, string> | null;
      min_price: string | number | null;
      max_compare: string | number | null;
      in_stock: boolean;
      requires_size?: boolean;
    }>(fallbackSql, [locale, limit]);

    return {
      basis: 'bestseller_fallback',
      asOf,
      products: fbRes.rows.map((r) => this.mapRowToProductCard(r, locale)),
    };
  }
}
