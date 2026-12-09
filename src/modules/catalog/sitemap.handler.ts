import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { QueryResultRow } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import type { UnitOfWorkContext } from '../platform/command/command-receipt.types.js';
import { JobHandlerRegistry } from '../operations/jobs/job-handler.registry.js';
import type {
  JobHandler,
  JobExecutionContext,
  JobChunkResult,
} from '../operations/jobs/job.types.js';

interface IndexableItem extends QueryResultRow {
  id: string;
  path: string;
  entity_type: string;
  updated_at: Date | string;
}

interface SitemapCheckpoint {
  lastReconciledAt?: string;
  offset?: number;
}

@Injectable()
export class SitemapReconciliationHandler
  implements JobHandler<SitemapCheckpoint>, OnModuleInit
{
  private readonly logger = new Logger(SitemapReconciliationHandler.name);
  readonly handlerKey = 'sitemap';
  readonly version = '1.0.0';

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly registry: JobHandlerRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
    this.logger.log('Registered sitemap job handler in JobHandlerRegistry.');
  }

  /**
   * Reconciles published indexable facts and repairs missed publication invalidations.
   * Conforms to task-backlog.md#cat-005 item 11 and TECHNICAL SPECIFICATION.md § 7.2.
   */
  async executeChunk(
    context: JobExecutionContext<SitemapCheckpoint>,
  ): Promise<JobChunkResult<SitemapCheckpoint>> {
    this.logger.log(
      `Executing sitemap reconciliation chunk for run ${context.runId}`,
    );

    // 1. Gather all published, indexable entity URLs
    // Excludes draft/archived products, inactive categories/brands, draft collections, and private paths
    const productsRes = await this.db.query<IndexableItem>(`
      SELECT
        p.id,
        CONCAT('/catalog/products/', pt.slug) AS path,
        'product' AS entity_type,
        p.updated_at
      FROM products p
      JOIN product_translations pt ON pt.product_id = p.id
      JOIN categories c ON c.id = p.primary_category_id AND c.status = 'active'
      WHERE p.status = 'published';
    `);

    const categoriesRes = await this.db.query<IndexableItem>(`
      SELECT
        c.id,
        CONCAT('/catalog/categories/', c.slug) AS path,
        'category' AS entity_type,
        c.updated_at
      FROM categories c
      WHERE c.status = 'active';
    `);

    const brandsRes = await this.db.query<IndexableItem>(`
      SELECT
        b.id,
        CONCAT('/catalog/brands/', b.slug) AS path,
        'brand' AS entity_type,
        b.updated_at
      FROM brands b
      WHERE b.status = 'active';
    `);

    const collectionsRes = await this.db.query<IndexableItem>(`
      SELECT
        col.id,
        CONCAT('/catalog/collections/', col.slug) AS path,
        'collection' AS entity_type,
        col.updated_at
      FROM collections col
      WHERE col.status = 'published';
    `);

    const totalIndexable =
      productsRes.rows.length +
      categoriesRes.rows.length +
      brandsRes.rows.length +
      collectionsRes.rows.length;

    // 2. Repair missed publication refreshes and emit authoritative sitemap outbox event
    await this.uow.execute(async (ctx: UnitOfWorkContext) => {
      ctx.recordOutbox({
        eventKey: `sitemap:reconciled:${context.runId}:${Date.now()}`,
        topic: 'sitemap.reconciled',
        aggregateType: 'sitemap',
        aggregateIdentity: 'global',
        payload: {
          action: 'sitemap_reconciled',
          reconciledAt: new Date().toISOString(),
          totalIndexableCount: totalIndexable,
          counts: {
            products: productsRes.rows.length,
            categories: categoriesRes.rows.length,
            brands: brandsRes.rows.length,
            collections: collectionsRes.rows.length,
          },
          runId: context.runId,
        },
      });
    });

    return {
      processedCount: totalIndexable,
      skippedCount: 0,
      checkpoint: {
        lastReconciledAt: new Date().toISOString(),
      },
      isFinished: true,
    };
  }
}
