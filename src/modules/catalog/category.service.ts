import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { RedisService } from '../platform/redis/redis.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import {
  CANONICAL_ROOT_CATEGORIES,
  CATEGORY_TREE_ADVISORY_LOCK_KEY,
  MAX_CATEGORY_TREE_DEPTH,
  MAX_ADMIN_TREE_CAP,
  DEFAULT_PUBLIC_CHILDREN_LIMIT,
  DEFAULT_ADMIN_CATEGORY_LIMIT,
} from './category.constants.js';
import {
  type CategoryNode,
  type AdminCategory,
  type AdminCategoryNode,
  type CategoryAdminTree,
  type CategoryCreateInput,
  type CategoryPatchInput,
  type PublicChildrenQuery,
  type AdminCategoryQuery,
} from './category.dto.js';

import {
  MOCK_ROOT_CATEGORIES,
  MOCK_SUB_CATEGORIES,
} from './mock-catalog-data.js';

interface CategoryRow {
  id: string;
  parent_id: string | null;
  root_key: string | null;
  slug: string;
  name_i18n: { en?: string; bn?: string };
  description_i18n: { en?: string; bn?: string };
  seo_i18n: Record<string, unknown>;
  sort_order: number;
  status: 'active' | 'archived';
  revision: string | number;
  depth?: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MutationResult<T> {
  entity: T;
  etag: string;
}

export interface ActorContext {
  id: string;
  role: string;
  userId?: string;
}

@Injectable()
export class CategoryService implements OnModuleInit {
  private readonly logger = new Logger(CategoryService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.seedRootCategoriesIfMissing();
    } catch (err) {
      this.logger.error(
        `Failed to seed root categories during module init: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Idempotently seeds the 4 fixed root categories if they are not already present.
   */
  async seedRootCategoriesIfMissing(clientOrDb?: PoolClient): Promise<number> {
    const execute = async (client: PoolClient): Promise<number> => {
      let seeded = 0;
      for (const root of CANONICAL_ROOT_CATEGORIES) {
        const result = await client.query(
          `INSERT INTO categories (
            parent_id,
            root_key,
            slug,
            name_i18n,
            description_i18n,
            seo_i18n,
            sort_order,
            status,
            revision,
            updated_at
          ) VALUES (NULL, $1, $2, $3, $4, $5, $6, 'active', 1, NOW())
          ON CONFLICT (root_key) DO UPDATE
          SET slug = categories.slug -- preserve existing slug if edited by owner
          RETURNING id;`,
          [
            root.rootKey,
            root.slug,
            JSON.stringify(root.name),
            JSON.stringify(root.description),
            JSON.stringify(root.seo),
            root.sortOrder,
          ],
        );
        if (result.rowCount && result.rowCount > 0) {
          seeded += 1;
        }
      }
      return seeded;
    };

    if (clientOrDb) {
      return execute(clientOrDb);
    }

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');
      const count = await execute(client);
      await client.query('COMMIT;');
      return count;
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Public: Retrieves the 4 active root category summaries.
   */
  async getPublicRoots(
    locale = 'en',
    includeChildren = false,
  ): Promise<CategoryNode[]> {
    const cacheKey =
      process.env.NODE_ENV !== 'test' && this.redisService?.isReady()
        ? `catalog:categories:${locale}:${includeChildren ? 'tree' : 'roots'}`
        : null;

    if (cacheKey && this.redisService) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as CategoryNode[];
        } catch {
          // Ignore corrupted cache entry and recompute
        }
      }
    }
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const isBn = locale === 'bn';
      return MOCK_ROOT_CATEGORIES.map((root) => ({
        id: root.id,
        rootKey: root.rootKey,
        slug: root.slug,
        name: isBn ? root.nameBn : root.nameEn,
        sortOrder: root.sortOrder,
        depth: 1,
        hasChildren: true,
      }));
    }

    if (includeChildren) {
      const allActiveRes = await this.db.query<{
        id: string;
        parent_id: string | null;
        root_key: string | null;
        slug: string;
        name_i18n: { en?: string; bn?: string };
        sort_order: number;
      }>(
        `SELECT id, parent_id, root_key, slug, name_i18n, sort_order
         FROM categories
         WHERE status = 'active'
         ORDER BY sort_order ASC, slug ASC;`,
      );

      const roots: CategoryNode[] = [];
      const childrenMap = new Map<string, CategoryNode[]>();

      for (const row of allActiveRes.rows) {
        const node: CategoryNode = {
          id: row.id,
          rootKey: row.root_key,
          slug: row.slug,
          name:
            (locale === 'bn' ? row.name_i18n.bn : row.name_i18n.en) ||
            row.name_i18n.en ||
            '',
          sortOrder: row.sort_order,
          depth: row.parent_id === null ? 1 : 2,
          hasChildren: false,
          children: [],
        };

        if (row.parent_id === null) {
          roots.push(node);
        } else {
          if (!childrenMap.has(row.parent_id)) {
            childrenMap.set(row.parent_id, []);
          }
          childrenMap.get(row.parent_id)!.push(node);
        }
      }

      for (const root of roots) {
        const level2 = childrenMap.get(root.id) || [];
        root.hasChildren = level2.length > 0;
        root.children = level2;
        for (const l2 of level2) {
          l2.depth = 2;
          const level3 = childrenMap.get(l2.id) || [];
          l2.hasChildren = level3.length > 0;
          l2.children = level3;
          for (const l3 of level3) {
            l3.depth = 3;
            l3.hasChildren = false;
          }
        }
      }

      if (cacheKey && this.redisService) {
        void this.redisService.set(cacheKey, JSON.stringify(roots), 300);
      }

      return roots;
    }

    const sql = `
      SELECT 
        c.id,
        c.root_key,
        c.slug,
        c.name_i18n,
        c.sort_order,
        EXISTS (
          SELECT 1 FROM categories ch 
          WHERE ch.parent_id = c.id AND ch.status = 'active'
        ) AS has_children
      FROM categories c
      WHERE c.parent_id IS NULL AND c.status = 'active'
      ORDER BY c.sort_order ASC, c.id ASC;
    `;

    const res = await this.db.query<{
      id: string;
      root_key: string | null;
      slug: string;
      name_i18n: { en?: string; bn?: string };
      sort_order: number;
      has_children: boolean;
    }>(sql);

    const mapped = res.rows.map((row) => ({
      id: row.id,
      rootKey: row.root_key,
      slug: row.slug,
      name:
        (locale === 'bn' ? row.name_i18n.bn : row.name_i18n.en) ||
        row.name_i18n.en ||
        '',
      sortOrder: row.sort_order,
      depth: 1,
      hasChildren: Boolean(row.has_children),
    }));

    if (cacheKey && this.redisService) {
      void this.redisService.set(cacheKey, JSON.stringify(mapped), 300);
    }

    return mapped;
  }

  /**
   * Public: Retrieves shallow children for a category specified by slug.
   */
  async getPublicChildren(
    slug: string,
    query: PublicChildrenQuery,
  ): Promise<Page<CategoryNode>> {
    const locale = query.locale || 'en';
    const limit = query.limit || DEFAULT_PUBLIC_CHILDREN_LIMIT;

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      const isBn = locale === 'bn';
      const children = MOCK_SUB_CATEGORIES[slug] || [];
      return {
        data: children.map((c) => ({
          id: c.id,
          rootKey: c.rootKey,
          slug: c.slug,
          name: isBn ? c.nameBn : c.nameEn,
          sortOrder: c.sortOrder,
          depth: c.depth,
          hasChildren: c.hasChildren,
        })),
        meta: {
          pagination: {
            limit,
            hasMore: false,
            nextCursor: null,
          },
        },
      };
    }

    // 1. Resolve parent category
    const parentRes = await this.db.query<{
      id: string;
      parent_id: string | null;
      status: string;
    }>(
      `SELECT id, parent_id, status FROM categories WHERE slug = $1 LIMIT 1;`,
      [slug],
    );

    if (parentRes.rows.length === 0 || parentRes.rows[0].status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Category with slug "${slug}" not found or inactive.`,
      });
    }

    const parent = parentRes.rows[0];

    // Compute parent depth to determine children depth
    let parentDepth = 1;
    if (parent.parent_id) {
      const grandParentRes = await this.db.query<{ parent_id: string | null }>(
        `SELECT parent_id FROM categories WHERE id = $1;`,
        [parent.parent_id],
      );
      if (grandParentRes.rows.length > 0 && grandParentRes.rows[0].parent_id) {
        parentDepth = 3;
      } else {
        parentDepth = 2;
      }
    }

    const childDepth = parentDepth + 1;
    if (childDepth > MAX_CATEGORY_TREE_DEPTH) {
      // Sub-subcategories cannot have children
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

    // 2. Decode cursor if present
    let cursorSortOrder: number | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'sort_order:asc,id:asc',
        filters: { parentSlug: slug },
      });
      cursorSortOrder = Number(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    // 3. Query children
    const params: unknown[] = [parent.id];
    let cursorClause = '';

    if (cursorSortOrder !== null && cursorId !== null) {
      params.push(cursorSortOrder, cursorId);
      cursorClause = `
        AND (
          c.sort_order > $2 
          OR (c.sort_order = $2 AND c.id > $3)
        )
      `;
    }

    params.push(limit + 1);
    const limitParamIndex = params.length;

    const sql = `
      SELECT 
        c.id,
        c.root_key,
        c.slug,
        c.name_i18n,
        c.sort_order,
        EXISTS (
          SELECT 1 FROM categories ch 
          WHERE ch.parent_id = c.id AND ch.status = 'active'
        ) AS has_children
      FROM categories c
      WHERE c.parent_id = $1 AND c.status = 'active'
      ${cursorClause}
      ORDER BY c.sort_order ASC, c.id ASC
      LIMIT $${limitParamIndex};
    `;

    const result = await this.db.query<{
      id: string;
      root_key: string | null;
      slug: string;
      name_i18n: { en?: string; bn?: string };
      sort_order: number;
      has_children: boolean;
    }>(sql, params);

    const hasMore = result.rows.length > limit;
    const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;

    const items: CategoryNode[] = pageRows.map((row) => ({
      id: row.id,
      rootKey: row.root_key,
      slug: row.slug,
      name:
        (locale === 'bn' ? row.name_i18n.bn : row.name_i18n.en) ||
        row.name_i18n.en ||
        '',
      sortOrder: row.sort_order,
      depth: childDepth,
      hasChildren: Boolean(row.has_children),
    }));

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'sort_order:asc,id:asc',
        lastValue: last.sort_order,
        lastId: last.id,
        filters: { parentSlug: slug },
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
   * Admin: Retrieves the bounded category admin tree (or child page if parentId is supplied).
   */
  async getAdminTree(
    query: AdminCategoryQuery,
  ): Promise<CategoryAdminTree | Page<AdminCategory>> {
    const includeArchived = query.includeArchived === true;

    // If parentId is explicitly specified, return paginated flat child list
    if (query.parentId) {
      return this.getAdminChildrenPage(query.parentId, query);
    }

    // Otherwise, return full bounded tree
    const statusClause = includeArchived ? '' : "WHERE status = 'active'";
    const sql = `
      SELECT 
        id,
        parent_id,
        root_key,
        slug,
        name_i18n,
        description_i18n,
        seo_i18n,
        sort_order,
        status,
        revision,
        created_at,
        updated_at
      FROM categories
      ${statusClause}
      ORDER BY sort_order ASC, id ASC
      LIMIT ${MAX_ADMIN_TREE_CAP + 1};
    `;

    const res = await this.db.query<CategoryRow>(sql);
    const rows = res.rows;

    if (rows.length > MAX_ADMIN_TREE_CAP) {
      this.logger.warn(
        `Category tree exceeded ${MAX_ADMIN_TREE_CAP} nodes. Paginated child endpoints should be used.`,
      );
    }

    // Build hierarchical tree
    const nodeMap = new Map<string, AdminCategoryNode>();
    const roots: AdminCategoryNode[] = [];

    // First pass: build node objects
    for (const r of rows) {
      nodeMap.set(r.id, {
        id: r.id,
        parentId: r.parent_id,
        rootKey: r.root_key,
        slug: r.slug,
        name: r.name_i18n,
        description: r.description_i18n,
        seo: r.seo_i18n,
        sortOrder: r.sort_order,
        status: r.status,
        revision: Number(r.revision),
        depth: 1, // calculated in second pass
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        children: [],
      });
    }

    // Helper to calculate depth recursively
    const computeDepth = (id: string, visited = new Set<string>()): number => {
      if (visited.has(id)) return 1;
      visited.add(id);
      const node = nodeMap.get(id);
      if (!node || !node.parentId) return 1;
      return 1 + computeDepth(node.parentId, visited);
    };

    // Second pass: attach children to parents and calculate depth
    for (const node of nodeMap.values()) {
      node.depth = computeDepth(node.id);
      if (!node.parentId) {
        roots.push(node);
      } else {
        const parent = nodeMap.get(node.parentId);
        if (parent) {
          parent.children.push(node);
        } else {
          // Orphan if parent was filtered out (e.g. archived parent while child is active)
          roots.push(node);
        }
      }
    }

    return {
      roots,
      totalNodes: rows.length,
    };
  }

  /**
   * Helper: Paginated admin children lookup.
   */
  private async getAdminChildrenPage(
    parentId: string,
    query: AdminCategoryQuery,
  ): Promise<Page<AdminCategory>> {
    const includeArchived = query.includeArchived === true;
    const limit = query.limit || DEFAULT_ADMIN_CATEGORY_LIMIT;

    let cursorSortOrder: number | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'sort_order:asc,id:asc',
        filters: { parentId, includeArchived },
      });
      cursorSortOrder = Number(decoded.lastValue);
      cursorId = decoded.lastId;
    }

    const params: unknown[] = [parentId];
    let cursorClause = '';

    if (cursorSortOrder !== null && cursorId !== null) {
      params.push(cursorSortOrder, cursorId);
      cursorClause = `
        AND (
          c.sort_order > $2 
          OR (c.sort_order = $2 AND c.id > $3)
        )
      `;
    }

    const statusClause = includeArchived ? '' : "AND c.status = 'active'";
    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT 
        c.id,
        c.parent_id,
        c.root_key,
        c.slug,
        c.name_i18n,
        c.description_i18n,
        c.seo_i18n,
        c.sort_order,
        c.status,
        c.revision,
        c.created_at,
        c.updated_at
      FROM categories c
      WHERE c.parent_id = $1 ${statusClause}
      ${cursorClause}
      ORDER BY c.sort_order ASC, c.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<CategoryRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    // Calculate depth for items
    let parentDepth = 1;
    const parentRow = await this.db.query<{ parent_id: string | null }>(
      `SELECT parent_id FROM categories WHERE id = $1;`,
      [parentId],
    );
    if (parentRow.rows.length > 0 && parentRow.rows[0].parent_id) {
      parentDepth = 2;
    }

    const items: AdminCategory[] = pageRows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      rootKey: r.root_key,
      slug: r.slug,
      name: r.name_i18n,
      description: r.description_i18n,
      seo: r.seo_i18n,
      sortOrder: r.sort_order,
      status: r.status,
      revision: Number(r.revision),
      depth: parentDepth + 1,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'sort_order:asc,id:asc',
        lastValue: last.sort_order,
        lastId: last.id,
        filters: { parentId, includeArchived },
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
   * Admin: Creates a new subcategory under an existing parent.
   */
  async createCategory(
    input: CategoryCreateInput,
    actor: ActorContext,
  ): Promise<MutationResult<AdminCategory>> {
    return this.uow.execute(async (ctx) => {
      // 1. Transactional advisory lock to serialize tree mutations
      await ctx.client.query(
        `SELECT pg_advisory_xact_lock(${CATEGORY_TREE_ADVISORY_LOCK_KEY});`,
      );

      // 2. Validate parent category existence and status
      const parentRes = await ctx.client.query<{
        id: string;
        parent_id: string | null;
        root_key: string | null;
        status: string;
      }>(
        `SELECT id, parent_id, root_key, status FROM categories WHERE id = $1 FOR SHARE;`,
        [input.parentId],
      );

      if (parentRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Parent category with ID "${input.parentId}" does not exist.`,
          details: [
            {
              field: 'parentId',
              code: 'PARENT_NOT_FOUND',
              message: 'Category not found',
            },
          ],
        });
      }

      const parent = parentRes.rows[0];
      if (parent.status !== 'active') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Parent category "${input.parentId}" is archived. Cannot add subcategories to an archived parent.`,
          details: [
            {
              field: 'parentId',
              code: 'PARENT_ARCHIVED',
              message: 'Parent category is archived',
            },
          ],
        });
      }

      // 3. Compute parent depth and verify depth invariant
      let parentDepth = 1;
      if (parent.parent_id) {
        const grandParentRes = await ctx.client.query<{
          parent_id: string | null;
        }>(`SELECT parent_id FROM categories WHERE id = $1;`, [
          parent.parent_id,
        ]);
        if (
          grandParentRes.rows.length > 0 &&
          grandParentRes.rows[0].parent_id
        ) {
          parentDepth = 3;
        } else {
          parentDepth = 2;
        }
      }

      const newDepth = parentDepth + 1;
      if (newDepth > MAX_CATEGORY_TREE_DEPTH) {
        throw new DomainException(DOMAIN_ERROR_CODES.CATEGORY_DEPTH_EXCEEDED, {
          message: `Cannot create category: tree depth would exceed maximum allowed limit of ${MAX_CATEGORY_TREE_DEPTH} levels.`,
          details: [
            {
              field: 'parentId',
              code: 'DEPTH_LIMIT_EXCEEDED',
              message: 'Parent is already at max subcategory depth',
            },
          ],
        });
      }

      // 4. Verify slug uniqueness
      const slugRes = await ctx.client.query(
        `SELECT 1 FROM categories WHERE slug = $1;`,
        [input.slug],
      );
      if (slugRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Category slug "${input.slug}" is already in use.`,
          details: [
            {
              field: 'slug',
              code: 'DUPLICATE_SLUG',
              message: 'Duplicate category slug',
            },
          ],
        });
      }

      // 5. Insert new category
      const insertSql = `
        INSERT INTO categories (
          parent_id,
          root_key,
          slug,
          name_i18n,
          description_i18n,
          seo_i18n,
          sort_order,
          status,
          revision,
          updated_at
        ) VALUES ($1, NULL, $2, $3, $4, $5, $6, 'active', 1, NOW())
        RETURNING id, parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, created_at, updated_at;
      `;

      const insertRes = await ctx.client.query<CategoryRow>(insertSql, [
        input.parentId,
        input.slug,
        JSON.stringify(input.name),
        JSON.stringify(input.description || {}),
        JSON.stringify(input.seo || {}),
        input.sortOrder || 0,
      ]);

      const row = insertRes.rows[0];

      // 6. Record audit & outbox events
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.category_created',
        resourceType: 'category',
        resourceIdentity: row.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: row.slug,
          parentId: row.parent_id,
          depth: newDepth,
        },
      });

      ctx.recordOutbox({
        eventKey: `category:created:${row.id}`,
        topic: 'catalog.category_changed',
        aggregateType: 'category',
        aggregateIdentity: row.id,
        payload: {
          action: 'created',
          categoryId: row.id,
          slug: row.slug,
          parentId: row.parent_id,
        },
      });

      const entity: AdminCategory = {
        id: row.id,
        parentId: row.parent_id,
        rootKey: row.root_key,
        slug: row.slug,
        name: row.name_i18n,
        description: row.description_i18n,
        seo: row.seo_i18n,
        sortOrder: row.sort_order,
        status: row.status,
        revision: Number(row.revision),
        depth: newDepth,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      };

      const etag = this.etagService.computeRevisionETag(
        'category',
        entity.id,
        entity.revision,
      );

      return { entity, etag };
    });
  }

  /**
   * Admin: Updates an existing category (including root display/SEO/slug or subcategory reparenting).
   */
  async updateCategory(
    id: string,
    input: CategoryPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<MutationResult<AdminCategory>> {
    return this.uow.execute(async (ctx) => {
      // 1. Transactional advisory lock to serialize tree restructuring
      await ctx.client.query(
        `SELECT pg_advisory_xact_lock(${CATEGORY_TREE_ADVISORY_LOCK_KEY});`,
      );

      // 2. Fetch current category with pessimistic row lock
      const catRes = await ctx.client.query<CategoryRow>(
        `SELECT id, parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, created_at, updated_at
         FROM categories WHERE id = $1 FOR UPDATE;`,
        [id],
      );

      if (catRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Category with ID "${id}" does not exist.`,
        });
      }

      const current = catRes.rows[0];

      // 3. Concurrency check via If-Match header
      const currentETag = this.etagService.computeRevisionETag(
        'category',
        current.id,
        Number(current.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // 4. Validate root category protection
      const isRoot = current.root_key !== null;
      if (isRoot && input.parentId !== undefined) {
        throw new DomainException(DOMAIN_ERROR_CODES.ROOT_CATEGORY_PROTECTED, {
          message:
            'Root categories cannot be reparented or converted to subcategories.',
          details: [
            {
              field: 'parentId',
              code: 'ROOT_CATEGORY_PROTECTED',
              message: 'Root categories must have parentId null',
            },
          ],
        });
      }

      let newParentId = current.parent_id;

      // 5. If moving category (reparenting)
      if (
        input.parentId !== undefined &&
        input.parentId !== current.parent_id
      ) {
        if (input.parentId === current.id) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'A category cannot be its own parent.',
            details: [
              {
                field: 'parentId',
                code: 'SELF_PARENTING_PROHIBITED',
                message: 'Self-parenting is prohibited',
              },
            ],
          });
        }

        // Validate new parent exists and is active
        const newParentRes = await ctx.client.query<{
          id: string;
          parent_id: string | null;
          status: string;
        }>(
          `SELECT id, parent_id, status FROM categories WHERE id = $1 FOR SHARE;`,
          [input.parentId],
        );

        if (newParentRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Target parent category "${input.parentId}" does not exist.`,
            details: [
              {
                field: 'parentId',
                code: 'PARENT_NOT_FOUND',
                message: 'Parent category not found',
              },
            ],
          });
        }

        const newParent = newParentRes.rows[0];
        if (newParent.status !== 'active') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Target parent category "${input.parentId}" is archived.`,
            details: [
              {
                field: 'parentId',
                code: 'PARENT_ARCHIVED',
                message: 'Parent is archived',
              },
            ],
          });
        }

        // Cycle detection: walk up newParent ancestors to ensure current.id is not among them
        let checkId: string | null = newParent.id;
        while (checkId) {
          if (checkId === current.id) {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message:
                'Circular parent-child relationship detected: category cannot be moved under its own descendant.',
              details: [
                {
                  field: 'parentId',
                  code: 'CIRCULAR_REFERENCE',
                  message: 'Cannot move category beneath its own child',
                },
              ],
            });
          }
          const ancestorRes: { rows: Array<{ parent_id: string | null }> } =
            await ctx.client.query<{ parent_id: string | null }>(
              `SELECT parent_id FROM categories WHERE id = $1;`,
              [checkId],
            );
          checkId =
            ancestorRes.rows.length > 0 ? ancestorRes.rows[0].parent_id : null;
        }

        // Subtree height validation:
        // Compute new parent depth
        let newParentDepth = 1;
        if (newParent.parent_id) {
          const grandRes = await ctx.client.query<{ parent_id: string | null }>(
            `SELECT parent_id FROM categories WHERE id = $1;`,
            [newParent.parent_id],
          );
          newParentDepth =
            grandRes.rows.length > 0 && grandRes.rows[0].parent_id ? 3 : 2;
        }

        // Compute subtree depth below current node
        const childrenRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM categories WHERE parent_id = $1 AND status = 'active';`,
          [current.id],
        );

        let subtreeRelativeHeight = 1; // current node itself
        if (childrenRes.rows.length > 0) {
          subtreeRelativeHeight = 2;
          const childIds = childrenRes.rows.map((c) => c.id);
          const grandRes = await ctx.client.query(
            `SELECT 1 FROM categories WHERE parent_id = ANY($1::uuid[]) AND status = 'active' LIMIT 1;`,
            [childIds],
          );
          if (grandRes.rows.length > 0) {
            subtreeRelativeHeight = 3;
          }
        }

        if (
          newParentDepth + (subtreeRelativeHeight - 1) >
          MAX_CATEGORY_TREE_DEPTH
        ) {
          throw new DomainException(
            DOMAIN_ERROR_CODES.CATEGORY_DEPTH_EXCEEDED,
            {
              message: `Moving category would cause descendant depth to exceed maximum allowed limit of ${MAX_CATEGORY_TREE_DEPTH} levels.`,
              details: [
                {
                  field: 'parentId',
                  code: 'DEPTH_LIMIT_EXCEEDED',
                  message: 'Subtree depth limit exceeded',
                },
              ],
            },
          );
        }

        newParentId = newParent.id;
      }

      // 6. Handle slug updates and redirects
      let newSlug = current.slug;
      if (input.slug !== undefined && input.slug !== current.slug) {
        // Check uniqueness
        const slugRes = await ctx.client.query(
          `SELECT 1 FROM categories WHERE slug = $1 AND id <> $2;`,
          [input.slug, current.id],
        );
        if (slugRes.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Category slug "${input.slug}" is already in use.`,
            details: [
              {
                field: 'slug',
                code: 'DUPLICATE_SLUG',
                message: 'Duplicate category slug',
              },
            ],
          });
        }

        newSlug = input.slug;

        // Record permanent redirect in url_redirects
        const oldPath = `/catalog/categories/${current.slug}`;
        const newPath = `/catalog/categories/${newSlug}`;

        await ctx.client.query(
          `INSERT INTO url_redirects (locale, old_path, new_path, status_code)
           VALUES ('en', $1, $2, 301)
           ON CONFLICT (locale, old_path) DO UPDATE
           SET new_path = EXCLUDED.new_path, created_at = NOW();`,
          [oldPath, newPath],
        );

        ctx.recordOutbox({
          eventKey: `redirect:created:${current.id}:${Date.now()}`,
          topic: 'navigation.cache_invalidated',
          aggregateType: 'category',
          aggregateIdentity: current.id,
          payload: {
            reason: 'slug_change',
            oldPath,
            newPath,
          },
        });
      }

      // 7. Merge updated fields
      const updatedName = input.name
        ? { ...current.name_i18n, ...input.name }
        : current.name_i18n;
      const updatedDescription = input.description
        ? { ...current.description_i18n, ...input.description }
        : current.description_i18n;
      const updatedSeo = input.seo
        ? { ...current.seo_i18n, ...input.seo }
        : current.seo_i18n;
      const updatedSortOrder =
        input.sortOrder !== undefined ? input.sortOrder : current.sort_order;
      const newRevision = Number(current.revision) + 1;

      // 8. Execute update
      const updateSql = `
        UPDATE categories
        SET 
          parent_id = $1,
          slug = $2,
          name_i18n = $3,
          description_i18n = $4,
          seo_i18n = $5,
          sort_order = $6,
          revision = $7,
          updated_at = NOW()
        WHERE id = $8
        RETURNING id, parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, created_at, updated_at;
      `;

      const updateRes = await ctx.client.query<CategoryRow>(updateSql, [
        newParentId,
        newSlug,
        JSON.stringify(updatedName),
        JSON.stringify(updatedDescription),
        JSON.stringify(updatedSeo),
        updatedSortOrder,
        newRevision,
        current.id,
      ]);

      const row = updateRes.rows[0];

      // Compute updated depth
      let updatedDepth = 1;
      if (row.parent_id) {
        const pRes = await ctx.client.query<{ parent_id: string | null }>(
          `SELECT parent_id FROM categories WHERE id = $1;`,
          [row.parent_id],
        );
        updatedDepth = pRes.rows.length > 0 && pRes.rows[0].parent_id ? 3 : 2;
      }

      // 9. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.category_updated',
        resourceType: 'category',
        resourceIdentity: row.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: row.slug,
          previousSlug: current.slug,
          parentId: row.parent_id,
          previousParentId: current.parent_id,
          revision: newRevision,
        },
      });

      ctx.recordOutbox({
        eventKey: `category:updated:${row.id}:${newRevision}`,
        topic: 'catalog.category_changed',
        aggregateType: 'category',
        aggregateIdentity: row.id,
        payload: {
          action: 'updated',
          categoryId: row.id,
          slug: row.slug,
          revision: newRevision,
        },
      });

      const entity: AdminCategory = {
        id: row.id,
        parentId: row.parent_id,
        rootKey: row.root_key,
        slug: row.slug,
        name: row.name_i18n,
        description: row.description_i18n,
        seo: row.seo_i18n,
        sortOrder: row.sort_order,
        status: row.status,
        revision: Number(row.revision),
        depth: updatedDepth,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      };

      const etag = this.etagService.computeRevisionETag(
        'category',
        entity.id,
        entity.revision,
      );

      return { entity, etag };
    });
  }

  /**
   * Admin: Archives a category if it has no active child categories or linked products.
   */
  async archiveCategory(
    id: string,
    reason: string,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<MutationResult<AdminCategory>> {
    return this.uow.execute(async (ctx) => {
      // 1. Transactional advisory lock
      await ctx.client.query(
        `SELECT pg_advisory_xact_lock(${CATEGORY_TREE_ADVISORY_LOCK_KEY});`,
      );

      // 2. Fetch current category with row lock
      const catRes = await ctx.client.query<CategoryRow>(
        `SELECT id, parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, created_at, updated_at
         FROM categories WHERE id = $1 FOR UPDATE;`,
        [id],
      );

      if (catRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Category with ID "${id}" does not exist.`,
        });
      }

      const current = catRes.rows[0];

      // 3. Concurrency check via If-Match
      const currentETag = this.etagService.computeRevisionETag(
        'category',
        current.id,
        Number(current.revision),
      );
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // 4. Prohibit archiving root categories
      if (current.root_key !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.ROOT_CATEGORY_PROTECTED, {
          message: 'Root categories cannot be deleted or archived.',
          details: [
            {
              field: 'rootKey',
              code: 'ROOT_CATEGORY_PROTECTED',
              message: 'Root categories are permanent slots',
            },
          ],
        });
      }

      // 5. If already archived, return idempotently
      if (current.status === 'archived') {
        const entity: AdminCategory = {
          id: current.id,
          parentId: current.parent_id,
          rootKey: current.root_key,
          slug: current.slug,
          name: current.name_i18n,
          description: current.description_i18n,
          seo: current.seo_i18n,
          sortOrder: current.sort_order,
          status: current.status,
          revision: Number(current.revision),
          depth: current.parent_id ? 2 : 1,
          createdAt: new Date(current.created_at).toISOString(),
          updatedAt: new Date(current.updated_at).toISOString(),
        };
        return { entity, etag: currentETag };
      }

      // 6. Check for active child categories
      const childrenRes = await ctx.client.query<{ count: string }>(
        `SELECT COUNT(*)::int AS count FROM categories WHERE parent_id = $1 AND status = 'active';`,
        [current.id],
      );
      if (Number(childrenRes.rows[0].count) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message:
            'Cannot archive category with active subcategories. Archive or reparent child categories first.',
          details: [
            {
              field: 'id',
              code: 'HAS_ACTIVE_CHILDREN',
              message: 'Category has active subcategory dependencies',
            },
          ],
        });
      }

      // 7. Check for associated products in product_categories
      const productCatRes = await ctx.client.query<{ count: string }>(
        `SELECT COUNT(*)::int AS count FROM product_categories WHERE category_id = $1;`,
        [current.id],
      );
      if (Number(productCatRes.rows[0].count) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message:
            'Cannot archive category with associated products. Reassign or remove product category memberships first.',
          details: [
            {
              field: 'id',
              code: 'HAS_ASSOCIATED_PRODUCTS',
              message: 'Category has associated products',
            },
          ],
        });
      }

      // Check primary_category_id in products
      const primaryProductRes = await ctx.client.query<{ count: string }>(
        `SELECT COUNT(*)::int AS count FROM products WHERE primary_category_id = $1;`,
        [current.id],
      );
      if (Number(primaryProductRes.rows[0].count) > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message:
            'Cannot archive category assigned as primary category for products.',
          details: [
            {
              field: 'id',
              code: 'IS_PRIMARY_CATEGORY_FOR_PRODUCT',
              message: 'Category is assigned as primary category on products',
            },
          ],
        });
      }

      // 8. Execute archive
      const newRevision = Number(current.revision) + 1;
      const updateRes = await ctx.client.query<CategoryRow>(
        `UPDATE categories
         SET status = 'archived', revision = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING id, parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, created_at, updated_at;`,
        [newRevision, current.id],
      );

      const row = updateRes.rows[0];

      // 9. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.category_archived',
        resourceType: 'category',
        resourceIdentity: row.id,
        reason,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: row.slug,
          reason,
          revision: newRevision,
        },
      });

      ctx.recordOutbox({
        eventKey: `category:archived:${row.id}:${newRevision}`,
        topic: 'catalog.category_changed',
        aggregateType: 'category',
        aggregateIdentity: row.id,
        payload: {
          action: 'archived',
          categoryId: row.id,
          reason,
          revision: newRevision,
        },
      });

      const entity: AdminCategory = {
        id: row.id,
        parentId: row.parent_id,
        rootKey: row.root_key,
        slug: row.slug,
        name: row.name_i18n,
        description: row.description_i18n,
        seo: row.seo_i18n,
        sortOrder: row.sort_order,
        status: row.status,
        revision: Number(row.revision),
        depth: 2,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      };

      const etag = this.etagService.computeRevisionETag(
        'category',
        entity.id,
        entity.revision,
      );

      return { entity, etag };
    });
  }
}
