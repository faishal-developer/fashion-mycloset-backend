import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { ActorContext } from './category.service.js';
import { PRODUCT_LINKS_CONSTANTS } from './brand.constants.js';
import type {
  ProductLinksInput,
  AdminProduct,
  ProductLinkItem,
} from './product-links.dto.js';

interface ProductRow {
  id: string;
  brand_id: string | null;
  primary_category_id: string;
  status: 'draft' | 'published' | 'archived';
  base_cost_minor: string | number;
  specifications: Record<string, unknown>;
  youtube_video_id: string | null;
  video_thumbnail_asset_id: string | null;
  revision: string | number;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProductLinkRow {
  id: string;
  product_id: string;
  related_product_id: string;
  kind: 'related' | 'complementary';
  sort_order: number;
  created_at: Date | string;
}

@Injectable()
export class ProductLinksService {
  private readonly logger = new Logger(ProductLinksService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
  ) {}

  /**
   * Retrieves links for a given product.
   */
  async getProductLinks(productId: string): Promise<ProductLinkItem[]> {
    const sql = `
      SELECT id, product_id, related_product_id, kind, sort_order, created_at
      FROM product_links
      WHERE product_id = $1
      ORDER BY sort_order ASC, related_product_id ASC;
    `;

    const res = await this.db.query<ProductLinkRow>(sql, [productId]);
    return res.rows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      relatedProductId: r.related_product_id,
      kind: r.kind,
      sortOrder: r.sort_order,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  /**
   * Admin: Atomic replacement of product cross-links (max 16).
   * Conforms to API SPECIFICATION.md § 8.1 line 595.
   */
  async replaceProductLinks(
    productId: string,
    input: ProductLinksInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ product: AdminProduct; etag: string }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header with product revision ETag is required.',
        details: [
          {
            field: 'headers.if-match',
            code: 'MISSING_ETAG',
            message: 'Header missing',
          },
        ],
      });
    }

    if (input.items.length > PRODUCT_LINKS_CONSTANTS.MAX_LINKS) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Product links cannot exceed ${PRODUCT_LINKS_CONSTANTS.MAX_LINKS} items.`,
        details: [
          {
            field: 'items',
            code: 'LIMIT_EXCEEDED',
            message: `Max ${PRODUCT_LINKS_CONSTANTS.MAX_LINKS} links`,
          },
        ],
      });
    }

    return this.uow.execute(async (ctx) => {
      // 1. Fetch current product FOR UPDATE
      const prodRes = await ctx.client.query<ProductRow>(
        `SELECT id, brand_id, primary_category_id, status, base_cost_minor,
                specifications, youtube_video_id, video_thumbnail_asset_id,
                revision, published_at, created_at, updated_at
         FROM products WHERE id = $1 FOR UPDATE;`,
        [productId],
      );

      if (prodRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Product with ID "${productId}" was not found.`,
          details: [
            {
              field: 'productId',
              code: 'PRODUCT_NOT_FOUND',
              message: 'Product not found',
            },
          ],
        });
      }

      const product = prodRes.rows[0];

      // 2. Concurrency ETag verification using product revision
      const currentETag = this.etagService.computeRevisionETag(
        'product',
        product.id,
        Number(product.revision),
      );

      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Product has been modified by another request. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Validate no self links
      for (let i = 0; i < input.items.length; i++) {
        if (input.items[i].relatedProductId === productId) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Product cannot link to itself at index ${i}.`,
            details: [
              {
                field: `items[${i}].relatedProductId`,
                code: 'SELF_LINK_PROHIBITED',
                message: 'Self-linking is not allowed',
              },
            ],
          });
        }
      }

      // 4. Validate that all target related products exist in products table
      if (input.items.length > 0) {
        const targetIds = Array.from(
          new Set(input.items.map((i) => i.relatedProductId)),
        );
        const checkRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM products WHERE id = ANY($1::uuid[]);`,
          [targetIds],
        );

        if (checkRes.rows.length !== targetIds.length) {
          const foundIds = new Set(checkRes.rows.map((r) => r.id));
          const missingIds = targetIds.filter((id) => !foundIds.has(id));
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `One or more related products do not exist: ${missingIds.join(', ')}`,
            details: missingIds.map((id) => ({
              field: 'items.relatedProductId',
              code: 'PRODUCT_NOT_FOUND',
              message: `Related product ${id} does not exist`,
            })),
          });
        }
      }

      // 5. Delete existing links
      await ctx.client.query(
        `DELETE FROM product_links WHERE product_id = $1;`,
        [productId],
      );

      // 6. Insert new links in batch
      const insertedLinks: ProductLinkItem[] = [];
      if (input.items.length > 0) {
        const valuesSql: string[] = [];
        const params: unknown[] = [productId];
        let pIndex = 2;

        for (const item of input.items) {
          valuesSql.push(`($1, $${pIndex}, $${pIndex + 1}, $${pIndex + 2})`);
          params.push(item.relatedProductId, item.kind, item.sortOrder);
          pIndex += 3;
        }

        const insertRes = await ctx.client.query<ProductLinkRow>(
          `INSERT INTO product_links (product_id, related_product_id, kind, sort_order)
           VALUES ${valuesSql.join(', ')}
           RETURNING id, product_id, related_product_id, kind, sort_order, created_at;`,
          params,
        );

        for (const r of insertRes.rows) {
          insertedLinks.push({
            id: r.id,
            productId: r.product_id,
            relatedProductId: r.related_product_id,
            kind: r.kind,
            sortOrder: r.sort_order,
            createdAt: new Date(r.created_at).toISOString(),
          });
        }
      }

      // 7. Increment product revision and update updated_at
      const newRevision = Number(product.revision) + 1;
      const updateProdRes = await ctx.client.query<ProductRow>(
        `UPDATE products
         SET revision = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING id, brand_id, primary_category_id, status, base_cost_minor,
                   specifications, youtube_video_id, video_thumbnail_asset_id,
                   revision, published_at, created_at, updated_at;`,
        [newRevision, productId],
      );
      const updatedProduct = updateProdRes.rows[0];

      const newETag = this.etagService.computeRevisionETag(
        'product',
        updatedProduct.id,
        newRevision,
      );

      // 8. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.product_links_updated',
        resourceType: 'product',
        resourceIdentity: productId,
        correlationId: ctx.correlationId,
        afterRedacted: {
          productId,
          revision: newRevision,
          linkCount: input.items.length,
        },
      });

      ctx.recordOutbox({
        eventKey: `product:links_updated:${productId}:${newRevision}`,
        topic: 'catalog.product_changed',
        aggregateType: 'product',
        aggregateIdentity: productId,
        payload: {
          action: 'links_updated',
          productId,
          revision: newRevision,
          linkCount: input.items.length,
        },
      });

      const adminProduct: AdminProduct = {
        id: updatedProduct.id,
        brandId: updatedProduct.brand_id,
        primaryCategoryId: updatedProduct.primary_category_id,
        status: updatedProduct.status,
        baseCostMinor: String(updatedProduct.base_cost_minor),
        specifications: updatedProduct.specifications ?? {},
        youtubeVideoId: updatedProduct.youtube_video_id,
        videoThumbnailAssetId: updatedProduct.video_thumbnail_asset_id,
        revision: Number(updatedProduct.revision),
        publishedAt: updatedProduct.published_at
          ? new Date(updatedProduct.published_at).toISOString()
          : null,
        createdAt: new Date(updatedProduct.created_at).toISOString(),
        updatedAt: new Date(updatedProduct.updated_at).toISOString(),
        links: insertedLinks,
      };

      return { product: adminProduct, etag: newETag };
    });
  }
}
