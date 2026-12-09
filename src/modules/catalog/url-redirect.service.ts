import { Injectable, Logger } from '@nestjs/common';
import type { QueryResultRow } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import type { UnitOfWorkContext } from '../platform/command/command-receipt.types.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  normalizePath,
  type RedirectInput,
  type RedirectView,
  type RedirectListQuery,
  type PathResolution,
} from './url-redirect.dto.js';

interface UrlRedirectRow extends QueryResultRow {
  id: string;
  locale: string;
  old_path: string;
  new_path: string;
  status_code: number;
  created_at: Date | string;
}

@Injectable()
export class UrlRedirectService {
  private readonly logger = new Logger(UrlRedirectService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Admin: List URL redirects with cursor pagination.
   */
  async listRedirects(query: RedirectListQuery): Promise<Page<RedirectView>> {
    const limit = query.limit;
    const whereParts: string[] = ['1=1'];
    const params: unknown[] = [];
    const filters: Record<string, unknown> = {};

    if (query.locale) {
      params.push(query.locale);
      whereParts.push(`locale = $${params.length}`);
      filters.locale = query.locale;
    }

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters,
      });
      params.push(String(decoded.lastValue));
      const valIdx = params.length;
      params.push(decoded.lastId);
      const idIdx = params.length;
      whereParts.push(
        `(created_at, id) < ($${valIdx}::timestamptz, $${idIdx})`,
      );
    }

    params.push(limit + 1);
    const limitIdx = params.length;

    const sql = `
      SELECT id, locale, old_path, new_path, status_code, created_at
      FROM url_redirects
      WHERE ${whereParts.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${limitIdx};
    `;

    const res = await this.db.query<UrlRedirectRow>(sql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const data: RedirectView[] = pageRows.map((r) => ({
      id: r.id,
      locale: r.locale,
      oldPath: r.old_path,
      newPath: r.new_path,
      statusCode: Number(r.status_code),
      createdAt: new Date(r.created_at).toISOString(),
    }));

    let nextCursor: string | null = null;
    if (hasMore && data.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: new Date(last.created_at).toISOString(),
        lastId: last.id,
        filters,
      });
    }

    return {
      data,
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
   * Admin: Create or update URL redirect with loop safety checks.
   */
  async createRedirect(
    input: RedirectInput,
    actor: { id: string; role: string },
  ): Promise<RedirectView> {
    // 1. Detect redirect loops (cycle check)
    await this.assertNoRedirectLoop(input.locale, input.oldPath, input.newPath);

    return await this.uow.execute(async (ctx: UnitOfWorkContext) => {
      const upsertSql = `
        INSERT INTO url_redirects (locale, old_path, new_path, status_code, created_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (locale, old_path)
        DO UPDATE SET
          new_path = EXCLUDED.new_path,
          status_code = EXCLUDED.status_code
        RETURNING id, locale, old_path, new_path, status_code, created_at;
      `;

      const res = await (ctx.client as any).query(upsertSql, [
        input.locale,
        input.oldPath,
        input.newPath,
        input.statusCode,
      ]);

      const row = res.rows[0] as UrlRedirectRow;

      // Record outbox event for storefront navigation cache invalidation
      ctx.recordOutbox({
        eventKey: `navigation:cache_invalidated:redirect:${row.id}:${Date.now()}`,
        topic: 'navigation.cache_invalidated',
        aggregateType: 'url_redirect',
        aggregateIdentity: row.id,
        payload: {
          action: 'redirect_created',
          locale: row.locale,
          oldPath: row.old_path,
          newPath: row.new_path,
          statusCode: row.status_code,
        },
      });

      // Record audit log
      ctx.recordAudit({
        resourceType: 'url_redirect',
        resourceIdentity: row.id,
        action: 'url_redirect_created',
        correlationId: `redirect-create-${Date.now()}`,
        actorSnapshot: {
          actorId: actor.id,
          role: actor.role,
        },
        afterRedacted: {
          locale: row.locale,
          oldPath: row.old_path,
          newPath: row.new_path,
          statusCode: row.status_code,
        },
      });

      return {
        id: row.id,
        locale: row.locale,
        oldPath: row.old_path,
        newPath: row.new_path,
        statusCode: Number(row.status_code),
        createdAt: new Date(row.created_at).toISOString(),
      };
    });
  }

  /**
   * Admin: Delete URL redirect by ID.
   */
  async deleteRedirect(
    redirectId: string,
    actor: { id: string; role: string },
  ): Promise<void> {
    return await this.uow.execute(async (ctx: UnitOfWorkContext) => {
      const existing = await (ctx.client as any).query(
        `SELECT * FROM url_redirects WHERE id = $1;`,
        [redirectId],
      );

      if (existing.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Redirect with ID "${redirectId}" not found.`,
        });
      }

      const row = existing.rows[0] as UrlRedirectRow;

      await (ctx.client as any).query(
        `DELETE FROM url_redirects WHERE id = $1;`,
        [redirectId],
      );

      ctx.recordOutbox({
        eventKey: `navigation:cache_invalidated:redirect_deleted:${redirectId}:${Date.now()}`,
        topic: 'navigation.cache_invalidated',
        aggregateType: 'url_redirect',
        aggregateIdentity: redirectId,
        payload: {
          action: 'redirect_deleted',
          locale: row.locale,
          oldPath: row.old_path,
        },
      });

      ctx.recordAudit({
        resourceType: 'url_redirect',
        resourceIdentity: redirectId,
        action: 'url_redirect_deleted',
        correlationId: `redirect-delete-${Date.now()}`,
        actorSnapshot: {
          actorId: actor.id,
          role: actor.role,
        },
        afterRedacted: {
          oldPath: row.old_path,
          newPath: row.new_path,
        },
      });
    });
  }

  /**
   * Public: Resolve public path for storefront SSR/routing.
   * Follows redirects with cycle detection and checks published entities.
   * Conforms to API SPECIFICATION § 4.1 line 308 & § 4.2 line 444.
   */
  async resolvePath(rawPath: string, locale = 'en'): Promise<PathResolution> {
    const normalizedLocale = locale.trim().toLowerCase();
    const cleanPath = normalizePath(rawPath);

    // Default content revision timestamp
    const contentRevision = Date.now().toString();

    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      return {
        kind: 'not_found',
        path: cleanPath,
        statusCode: 404,
        targetPath: null,
        contentRevision,
      };
    }

    // 1. Follow redirect chain (max 5 hops to guard against cycles)
    let currentPath = cleanPath;
    let finalStatusCode: 301 | 308 = 301;
    let redirected = false;
    const visited = new Set<string>([cleanPath]);

    for (let hop = 0; hop < 5; hop++) {
      const redirectRes = await this.db.query<UrlRedirectRow>(
        `SELECT new_path, status_code FROM url_redirects WHERE locale = $1 AND old_path = $2;`,
        [normalizedLocale, currentPath],
      );

      if (redirectRes.rows.length === 0) {
        break;
      }

      const row = redirectRes.rows[0];
      const nextPath = normalizePath(row.new_path);
      finalStatusCode = Number(row.status_code) as 301 | 308;
      redirected = true;

      if (visited.has(nextPath)) {
        this.logger.warn(
          `Redirect cycle detected starting from "${cleanPath}" at hop ${hop}`,
        );
        break;
      }

      visited.add(nextPath);
      currentPath = nextPath;
    }

    if (redirected) {
      return {
        kind: 'redirect',
        path: cleanPath,
        statusCode: finalStatusCode,
        targetPath: currentPath,
        contentRevision,
      };
    }

    // 2. If not redirected, check canonical published entities
    const isCanonical = await this.checkCanonicalEntityExists(
      cleanPath,
      normalizedLocale,
    );
    if (isCanonical) {
      return {
        kind: 'canonical',
        path: cleanPath,
        statusCode: 200,
        targetPath: cleanPath,
        contentRevision,
      };
    }

    // 3. Not found
    return {
      kind: 'not_found',
      path: cleanPath,
      statusCode: 404,
      targetPath: null,
      contentRevision,
    };
  }

  /**
   * Checks whether a path matches a published category, product, brand, or collection.
   */
  private async checkCanonicalEntityExists(
    path: string,
    locale: string,
  ): Promise<boolean> {
    // 1. /catalog/products/:slug
    const prodMatch = path.match(/^\/catalog\/products\/([^/]+)$/);
    if (prodMatch) {
      const slug = prodMatch[1];
      const res = await this.db.query(
        `SELECT p.id FROM products p
         JOIN product_translations pt ON pt.product_id = p.id
         WHERE pt.slug = $1 AND pt.locale = $2 AND p.status = 'published';`,
        [slug, locale],
      );
      if (res.rows.length > 0) return true;
    }

    // 2. /catalog/categories/:slug
    const catMatch = path.match(/^\/catalog\/categories\/([^/]+)$/);
    if (catMatch) {
      const slug = catMatch[1];
      const res = await this.db.query(
        `SELECT id FROM categories WHERE slug = $1 AND status = 'active';`,
        [slug],
      );
      if (res.rows.length > 0) return true;
    }

    // 3. /catalog/brands/:slug
    const brandMatch = path.match(/^\/catalog\/brands\/([^/]+)$/);
    if (brandMatch) {
      const slug = brandMatch[1];
      const res = await this.db.query(
        `SELECT id FROM brands WHERE slug = $1 AND status = 'active';`,
        [slug],
      );
      if (res.rows.length > 0) return true;
    }

    // 4. /catalog/collections/:slug
    const colMatch = path.match(/^\/catalog\/collections\/([^/]+)$/);
    if (colMatch) {
      const slug = colMatch[1];
      const res = await this.db.query(
        `SELECT id FROM collections WHERE slug = $1 AND status = 'published';`,
        [slug],
      );
      if (res.rows.length > 0) return true;
    }

    // Known static public paths
    if (
      path === '/' ||
      path === '/catalog' ||
      path === '/cart' ||
      path === '/checkout'
    ) {
      return true;
    }

    return false;
  }

  /**
   * Traverse from target `newPath` forward to ensure it doesn't lead back to `oldPath`.
   */
  private async assertNoRedirectLoop(
    locale: string,
    candidateOldPath: string,
    candidateNewPath: string,
  ): Promise<void> {
    let current = candidateNewPath;
    const visited = new Set<string>([candidateOldPath]);

    for (let hop = 0; hop < 10; hop++) {
      if (current === candidateOldPath) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Redirect loop detected: "${candidateOldPath}" -> "${candidateNewPath}" would form a cycle.`,
          details: [
            {
              field: 'newPath',
              code: 'REDIRECT_LOOP_DETECTED',
              message: 'Cycle detected in redirect chain',
            },
          ],
        });
      }

      const res = await this.db.query<UrlRedirectRow>(
        `SELECT new_path FROM url_redirects WHERE locale = $1 AND old_path = $2;`,
        [locale, current],
      );

      if (res.rows.length === 0) {
        break;
      }

      const next = normalizePath(res.rows[0].new_path);
      if (visited.has(next)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Redirect loop detected: "${current}" redirects to previously visited path "${next}".`,
          details: [
            {
              field: 'newPath',
              code: 'REDIRECT_LOOP_DETECTED',
              message: 'Cycle detected in redirect chain',
            },
          ],
        });
      }
      visited.add(next);
      current = next;
    }
  }
}
