import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { ActorContext } from './category.service.js';
import { TAG_CONSTANTS } from './brand.constants.js';
import type {
  Tag,
  TagInput,
  TagPatchInput,
  AdminTagQuery,
  LocalizedText,
} from './tag.dto.js';

interface TagRow {
  id: string;
  slug: string;
  label_i18n: LocalizedText;
  created_at: Date | string;
}

@Injectable()
export class TagService {
  private readonly logger = new Logger(TagService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Public: List all active tags with localized label.
   */
  async getPublicTags(locale: string = 'en'): Promise<Array<{ id: string; slug: string; name: string }>> {
    const res = await this.db.query<TagRow>(
      `SELECT id, slug, label_i18n, created_at FROM tags ORDER BY slug ASC;`
    );
    return res.rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: (r.label_i18n as unknown as Record<string, string>)?.[locale] || r.label_i18n?.en || r.slug,
    }));
  }

  /**
   * Admin: List tags with search and cursor pagination.
   * Conforms to API SPECIFICATION.md § 8.1.
   */
  async getAdminTags(query: AdminTagQuery): Promise<Page<Tag>> {
    const limit = query.limit ?? TAG_CONSTANTS.DEFAULT_ADMIN_LIMIT;
    const filters: Record<string, unknown> = {};
    const whereParts: string[] = ['1=1'];
    const params: unknown[] = [];

    if (query.q) {
      params.push(`%${query.q}%`);
      whereParts.push(`(
        t.slug ILIKE $${params.length} 
        OR t.label_i18n->>'en' ILIKE $${params.length} 
        OR t.label_i18n->>'bn' ILIKE $${params.length}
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
        (t.slug > $${params.length - 1} OR (t.slug = $${params.length - 1} AND t.id > $${params.length}))
      `);
    }

    params.push(limit + 1);
    const limitIndex = params.length;

    const sql = `
      SELECT
        t.id,
        t.slug,
        t.label_i18n,
        t.created_at
      FROM tags t
      WHERE ${whereParts.join(' AND ')}
      ORDER BY t.slug ASC, t.id ASC
      LIMIT $${limitIndex};
    `;

    const res = await this.db.query<TagRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const items: Tag[] = pageRows.map((r) => this.mapToTag(r));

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
   * Admin: Get tag by ID with ETag.
   */
  async getTagById(id: string): Promise<{ tag: Tag; etag: string }> {
    const sql = `
      SELECT id, slug, label_i18n, created_at
      FROM tags
      WHERE id = $1;
    `;

    const res = await this.db.query<TagRow>(sql, [id]);
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Tag with ID "${id}" was not found.`,
        details: [
          { field: 'tagId', code: 'TAG_NOT_FOUND', message: 'Tag not found' },
        ],
      });
    }

    const row = res.rows[0];
    const tag = this.mapToTag(row);
    const etag = this.computeTagETag(row);

    return { tag, etag };
  }

  /**
   * Admin: Create tag with unique slug.
   */
  async createTag(
    input: TagInput,
    actor: ActorContext,
  ): Promise<{ tag: Tag; etag: string }> {
    return this.uow.execute(async (ctx) => {
      // 1. Slug collision check
      const slugRes = await ctx.client.query<{ id: string }>(
        `SELECT id FROM tags WHERE slug = $1;`,
        [input.slug],
      );
      if (slugRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Tag with slug "${input.slug}" already exists.`,
          details: [
            {
              field: 'slug',
              code: 'SLUG_NOT_UNIQUE',
              message: 'Slug already taken',
            },
          ],
        });
      }

      // 2. Insert tag
      const insertSql = `
        INSERT INTO tags (slug, label_i18n)
        VALUES ($1, $2)
        RETURNING id, slug, label_i18n, created_at;
      `;
      const insertRes = await ctx.client.query<TagRow>(insertSql, [
        input.slug,
        JSON.stringify(input.label),
      ]);
      const createdRow = insertRes.rows[0];

      const tag = this.mapToTag(createdRow);
      const etag = this.computeTagETag(createdRow);

      // 3. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.tag_created',
        resourceType: 'tag',
        resourceIdentity: tag.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: tag.slug,
        },
      });

      ctx.recordOutbox({
        eventKey: `tag:created:${tag.id}`,
        topic: 'catalog.tag_changed',
        aggregateType: 'tag',
        aggregateIdentity: tag.id,
        payload: {
          action: 'created',
          tagId: tag.id,
          slug: tag.slug,
        },
      });

      return { tag, etag };
    });
  }

  /**
   * Admin: Update tag with optimistic concurrency ETag.
   */
  async updateTag(
    id: string,
    input: TagPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ tag: Tag; etag: string }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header with tag ETag is required for PATCH.',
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
      // 1. Fetch tag FOR UPDATE
      const currentRes = await ctx.client.query<TagRow>(
        `SELECT id, slug, label_i18n, created_at FROM tags WHERE id = $1 FOR UPDATE;`,
        [id],
      );

      if (currentRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Tag with ID "${id}" was not found.`,
          details: [
            { field: 'tagId', code: 'TAG_NOT_FOUND', message: 'Tag not found' },
          ],
        });
      }

      const current = currentRes.rows[0];

      // 2. Concurrency ETag verification
      const currentETag = this.computeTagETag(current);
      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Tag has been modified by another request. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Slug collision check
      let newSlug = current.slug;
      if (input.slug && input.slug !== current.slug) {
        const slugRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM tags WHERE slug = $1 AND id <> $2;`,
          [input.slug, id],
        );
        if (slugRes.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Tag with slug "${input.slug}" already exists.`,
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
      }

      // 4. Merge label
      const newLabel = input.label
        ? { ...current.label_i18n, ...input.label }
        : current.label_i18n;

      // 5. Update tag
      const updateSql = `
        UPDATE tags
        SET slug = $1, label_i18n = $2
        WHERE id = $3
        RETURNING id, slug, label_i18n, created_at;
      `;
      const updateRes = await ctx.client.query<TagRow>(updateSql, [
        newSlug,
        JSON.stringify(newLabel),
        id,
      ]);
      const updatedRow = updateRes.rows[0];

      const tag = this.mapToTag(updatedRow);
      const etag = this.computeTagETag(updatedRow);

      // 6. Record audit & outbox
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.tag_updated',
        resourceType: 'tag',
        resourceIdentity: tag.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          slug: tag.slug,
          previousSlug: current.slug,
        },
      });

      ctx.recordOutbox({
        eventKey: `tag:updated:${tag.id}:${Date.now()}`,
        topic: 'catalog.tag_changed',
        aggregateType: 'tag',
        aggregateIdentity: tag.id,
        payload: {
          action: 'updated',
          tagId: tag.id,
          slug: tag.slug,
        },
      });

      return { tag, etag };
    });
  }

  private mapToTag(r: TagRow): Tag {
    return {
      id: r.id,
      slug: r.slug,
      label: r.label_i18n,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  private computeTagETag(r: TagRow): string {
    return this.etagService.computeStateETag('tag', r.id, {
      slug: r.slug,
      label: r.label_i18n,
      createdAt: new Date(r.created_at).toISOString(),
    });
  }
}
