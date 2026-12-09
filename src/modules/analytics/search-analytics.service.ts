import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import {
  SearchAnalyticsOverview,
  SearchKeywordSummary,
  TrendingSearchKeyword,
  ZeroResultSearchKeyword,
  CategorySearchDemand,
  SearchOpportunityItem,
} from './search-analytics.types.js';
import {
  SearchAnalyticsFilterDto,
  CreateSearchOpportunityDto,
  UpdateSearchOpportunityStatusDto,
} from './search-analytics.dto.js';

@Injectable()
export class SearchAnalyticsService {
  private readonly logger = new Logger(SearchAnalyticsService.name);

  constructor(private readonly db: DatabaseService) {}

  private parseDateRange(from?: string, to?: string): { start: Date; end: Date } {
    const end = to ? new Date(to) : new Date();
    const start = from ? new Date(from) : new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    return { start, end };
  }

  async getOverview(dto: SearchAnalyticsFilterDto): Promise<SearchAnalyticsOverview> {
    const { start, end } = this.parseDateRange(dto.from, dto.to);

    // 1. Overall Search Stats
    const statsResult = await this.db.query<{
      total_searches: string;
      unique_queries: string;
      searching_visitors: string;
      zero_results: string;
      avg_results: string;
    }>(
      `SELECT
        COUNT(*)::text as total_searches,
        COUNT(DISTINCT LOWER(TRIM(properties->>'query')))::text as unique_queries,
        COUNT(DISTINCT COALESCE(properties->>'visitor_id', session_id::text))::text as searching_visitors,
        COUNT(CASE WHEN (properties->>'resultCount')::numeric = 0 OR properties->>'hasResults' = 'false' THEN 1 END)::text as zero_results,
        COALESCE(AVG(NULLIF((properties->>'resultCount')::numeric, 0)), 0)::text as avg_results
       FROM analytics_events
       WHERE event_type = 'search'
         AND occurred_at >= $1 AND occurred_at <= $2`,
      [start, end],
    );

    const row = statsResult.rows[0];
    const totalSearches = Number(row?.total_searches ?? 0);
    const uniqueSearches = Number(row?.unique_queries ?? 0);
    const searchingVisitors = Number(row?.searching_visitors ?? 0);
    const zeroResults = Number(row?.zero_results ?? 0);
    const avgResultsCount = Math.round(Number(row?.avg_results ?? 0) * 10) / 10;
    const zeroResultRate = totalSearches > 0 ? Math.round((zeroResults / totalSearches) * 1000) / 10 : 0;

    // 2. Timeline Aggregation (Daily in Asia/Dhaka)
    const timelineResult = await this.db.query<{
      day: string;
      total: string;
      zero: string;
      clicks: string;
    }>(
      `SELECT
        TO_CHAR(occurred_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') as day,
        COUNT(*)::text as total,
        COUNT(CASE WHEN (properties->>'resultCount')::numeric = 0 OR properties->>'hasResults' = 'false' THEN 1 END)::text as zero,
        COUNT(CASE WHEN properties->>'clickedItem' IS NOT NULL OR properties->>'hasClicked' = 'true' THEN 1 END)::text as clicks
       FROM analytics_events
       WHERE event_type = 'search'
         AND occurred_at >= $1 AND occurred_at <= $2
       GROUP BY 1
       ORDER BY 1 ASC`,
      [start, end],
    );

    const timeline = timelineResult.rows.map((r) => ({
      date: r.day,
      totalSearches: Number(r.total),
      zeroResults: Number(r.zero),
      clicks: Number(r.clicks),
    }));

    // 3. Top Keyword
    const topKeywordResult = await this.db.query<{ query: string }>(
      `SELECT LOWER(TRIM(properties->>'query')) as query
       FROM analytics_events
       WHERE event_type = 'search'
         AND occurred_at >= $1 AND occurred_at <= $2
         AND properties->>'query' IS NOT NULL
         AND TRIM(properties->>'query') != ''
       GROUP BY 1
       ORDER BY COUNT(*) DESC
       LIMIT 1`,
      [start, end],
    );
    const topKeyword = topKeywordResult.rows[0]?.query || null;

    // 4. Searches with clicks and purchases
    const clicksResult = await this.db.query<{ clicks: string }>(
      `SELECT COUNT(*)::text as clicks
       FROM analytics_events
       WHERE event_type = 'search'
         AND occurred_at >= $1 AND occurred_at <= $2
         AND (properties->>'clickedItem' IS NOT NULL OR properties->>'hasClicked' = 'true')`,
      [start, end],
    );
    const searchesWithClicks = Number(clicksResult.rows[0]?.clicks ?? 0);
    const ctr = totalSearches > 0 ? Math.round((searchesWithClicks / totalSearches) * 1000) / 10 : 0;

    // Estimate conversions from search sessions leading to orders
    const purchaseResult = await this.db.query<{ purchases: string }>(
      `SELECT COUNT(DISTINCT o.id)::text as purchases
       FROM orders o
       JOIN analytics_events e ON (
         e.properties->>'customer_id' IS NOT NULL
         AND e.properties->>'customer_id' = o.customer_id::text
       )
       WHERE e.event_type = 'search'
         AND e.occurred_at >= $1 AND e.occurred_at <= $2
         AND o.placed_at >= e.occurred_at
         AND o.placed_at <= e.occurred_at + INTERVAL '24 hours'`,
      [start, end],
    );
    const searchesWithPurchases = Number(purchaseResult.rows[0]?.purchases ?? 0);
    const conversionRate = totalSearches > 0 ? Math.round((searchesWithPurchases / totalSearches) * 1000) / 10 : 0;

    return {
      totalSearches,
      uniqueSearches,
      searchingVisitors,
      zeroResultSearches: zeroResults,
      zeroResultRate,
      searchesWithClicks,
      ctr,
      searchesWithPurchases,
      conversionRate,
      topKeyword,
      avgResultsCount,
      timeline,
    };
  }

  async getKeywords(dto: SearchAnalyticsFilterDto): Promise<SearchKeywordSummary[]> {
    const { start, end } = this.parseDateRange(dto.from, dto.to);
    const limit = dto.limit ?? 50;
    const offset = dto.offset ?? 0;

    const queryParams: any[] = [start, end];
    let queryFilter = '';
    if (dto.query) {
      queryParams.push(`%${dto.query.toLowerCase().trim()}%`);
      queryFilter = `AND LOWER(TRIM(properties->>'query')) LIKE $${queryParams.length}`;
    }

    queryParams.push(limit);
    queryParams.push(offset);

    const result = await this.db.query<{
      raw_query: string;
      norm_query: string;
      search_count: string;
      unique_users: string;
      avg_results: string;
      clicks: string;
      carts: string;
      last_searched: string;
    }>(
      `SELECT
        MIN(properties->>'query') as raw_query,
        LOWER(TRIM(properties->>'query')) as norm_query,
        COUNT(*)::text as search_count,
        COUNT(DISTINCT COALESCE(properties->>'visitor_id', session_id::text))::text as unique_users,
        COALESCE(AVG((properties->>'resultCount')::numeric), 0)::text as avg_results,
        COUNT(CASE WHEN properties->>'clickedItem' IS NOT NULL OR properties->>'hasClicked' = 'true' THEN 1 END)::text as clicks,
        COUNT(CASE WHEN properties->>'addedToCart' = 'true' THEN 1 END)::text as carts,
        MAX(occurred_at)::text as last_searched
       FROM analytics_events
       WHERE event_type = 'search'
         AND occurred_at >= $1 AND occurred_at <= $2
         AND properties->>'query' IS NOT NULL
         AND TRIM(properties->>'query') != ''
         ${queryFilter}
       GROUP BY LOWER(TRIM(properties->>'query'))
       ORDER BY COUNT(*) DESC
       LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
      queryParams,
    );

    return result.rows.map((r) => {
      const searchCount = Number(r.search_count);
      const clicks = Number(r.clicks);
      const carts = Number(r.carts);
      const ctr = searchCount > 0 ? Math.round((clicks / searchCount) * 1000) / 10 : 0;
      const conversionRate = searchCount > 0 ? Math.round((carts / searchCount) * 1000) / 10 : 0;

      return {
        keyword: r.raw_query || r.norm_query,
        normalizedKeyword: r.norm_query,
        searchCount,
        uniqueUsers: Number(r.unique_users),
        resultsFoundAvg: Math.round(Number(r.avg_results) * 10) / 10,
        clicksCount: clicks,
        cartCount: carts,
        purchaseCount: 0,
        ctr,
        conversionRate,
        lastSearchedAt: r.last_searched,
      };
    });
  }

  async getTrendingKeywords(dto: SearchAnalyticsFilterDto): Promise<TrendingSearchKeyword[]> {
    const { start, end } = this.parseDateRange(dto.from, dto.to);
    const durationMs = end.getTime() - start.getTime();
    const prevStart = new Date(start.getTime() - durationMs);
    const prevEnd = start;

    const result = await this.db.query<{
      query: string;
      current_count: string;
      prev_count: string;
    }>(
      `WITH current_period AS (
        SELECT
          LOWER(TRIM(properties->>'query')) as query,
          COUNT(*) as cnt
        FROM analytics_events
        WHERE event_type = 'search'
          AND occurred_at >= $1 AND occurred_at <= $2
          AND properties->>'query' IS NOT NULL
          AND TRIM(properties->>'query') != ''
        GROUP BY 1
      ),
      prev_period AS (
        SELECT
          LOWER(TRIM(properties->>'query')) as query,
          COUNT(*) as cnt
        FROM analytics_events
        WHERE event_type = 'search'
          AND occurred_at >= $3 AND occurred_at <= $4
          AND properties->>'query' IS NOT NULL
          AND TRIM(properties->>'query') != ''
        GROUP BY 1
      )
      SELECT
        COALESCE(c.query, p.query) as query,
        COALESCE(c.cnt, 0)::text as current_count,
        COALESCE(p.cnt, 0)::text as prev_count
      FROM current_period c
      FULL OUTER JOIN prev_period p ON c.query = p.query
      WHERE COALESCE(c.cnt, 0) >= 3 OR COALESCE(p.cnt, 0) >= 3
      ORDER BY (COALESCE(c.cnt, 0) - COALESCE(p.cnt, 0)) DESC
      LIMIT $5`,
      [start, end, prevStart, prevEnd, dto.limit ?? 20],
    );

    return result.rows.map((r) => {
      const cur = Number(r.current_count);
      const prev = Number(r.prev_count);
      let pctChange = 0;
      let direction: 'up' | 'down' | 'new' = 'up';

      if (prev === 0) {
        pctChange = 100;
        direction = 'new';
      } else {
        pctChange = Math.round(((cur - prev) / prev) * 100);
        direction = cur >= prev ? 'up' : 'down';
      }

      return {
        keyword: r.query,
        currentPeriodCount: cur,
        previousPeriodCount: prev,
        percentageChange: pctChange,
        direction,
      };
    });
  }

  async getZeroResultKeywords(dto: SearchAnalyticsFilterDto): Promise<ZeroResultSearchKeyword[]> {
    const { start, end } = this.parseDateRange(dto.from, dto.to);
    const limit = dto.limit ?? 50;
    const offset = dto.offset ?? 0;

    const result = await this.db.query<{
      raw_query: string;
      norm_query: string;
      search_count: string;
      unique_users: string;
      last_searched: string;
      request_id: string | null;
    }>(
      `SELECT
        MIN(e.properties->>'query') as raw_query,
        LOWER(TRIM(e.properties->>'query')) as norm_query,
        COUNT(*)::text as search_count,
        COUNT(DISTINCT COALESCE(e.properties->>'visitor_id', e.session_id::text))::text as unique_users,
        MAX(e.occurred_at)::text as last_searched,
        MAX(pr.id::text) as request_id
       FROM analytics_events e
       LEFT JOIN product_requests pr ON LOWER(TRIM(pr.desired_name)) = LOWER(TRIM(e.properties->>'query'))
       WHERE e.event_type = 'search'
         AND e.occurred_at >= $1 AND e.occurred_at <= $2
         AND (
           (e.properties->>'resultCount')::numeric = 0 
           OR e.properties->>'hasResults' = 'false'
         )
         AND e.properties->>'query' IS NOT NULL
         AND TRIM(e.properties->>'query') != ''
       GROUP BY LOWER(TRIM(e.properties->>'query'))
       ORDER BY COUNT(*) DESC
       LIMIT $3 OFFSET $4`,
      [start, end, limit, offset],
    );

    return result.rows.map((r) => ({
      keyword: r.raw_query || r.norm_query,
      normalizedKeyword: r.norm_query,
      searchCount: Number(r.search_count),
      uniqueUsers: Number(r.unique_users),
      lastSearchedAt: r.last_searched,
      convertedToRequest: !!r.request_id,
      productRequestId: r.request_id ?? undefined,
    }));
  }

  async getCategoryDemand(dto: SearchAnalyticsFilterDto): Promise<CategorySearchDemand[]> {
    const { start, end } = this.parseDateRange(dto.from, dto.to);

    const result = await this.db.query<{
      cat_id: string | null;
      cat_name: string | null;
      cat_slug: string | null;
      search_count: string;
      clicks: string;
    }>(
      `SELECT
        c.id::text as cat_id,
        c.name as cat_name,
        c.slug as cat_slug,
        COUNT(e.id)::text as search_count,
        COUNT(CASE WHEN e.properties->>'clickedItem' IS NOT NULL THEN 1 END)::text as clicks
       FROM analytics_events e
       LEFT JOIN categories c ON c.id::text = (e.properties->>'selectedCategory')
       WHERE e.event_type = 'search'
         AND e.occurred_at >= $1 AND e.occurred_at <= $2
         AND e.properties->>'selectedCategory' IS NOT NULL
       GROUP BY c.id, c.name, c.slug
       ORDER BY COUNT(e.id) DESC
       LIMIT $3`,
      [start, end, dto.limit ?? 20],
    );

    const totalCategorySearches = result.rows.reduce((acc, r) => acc + Number(r.search_count), 0);

    return result.rows.map((r) => {
      const count = Number(r.search_count);
      return {
        categoryId: r.cat_id ?? undefined,
        categoryName: r.cat_name || 'Uncategorized / General',
        categorySlug: r.cat_slug ?? undefined,
        searchCount: count,
        percentageOfTotal: totalCategorySearches > 0 ? Math.round((count / totalCategorySearches) * 1000) / 10 : 0,
        clicksCount: Number(r.clicks),
      };
    });
  }

  async getOpportunities(): Promise<SearchOpportunityItem[]> {
    const result = await this.db.query<{
      id: string;
      desired_name: string;
      category_id: string | null;
      category_name: string | null;
      min_price_minor: number | null;
      max_price_minor: number | null;
      status: string;
      created_at: string;
    }>(
      `SELECT
        pr.id::text,
        pr.desired_name,
        pr.category_id::text,
        c.name as category_name,
        pr.min_price_minor,
        pr.max_price_minor,
        pr.status,
        pr.created_at::text
       FROM product_requests pr
       LEFT JOIN categories c ON c.id = pr.category_id
       ORDER BY pr.created_at DESC
       LIMIT 100`,
    );

    return result.rows.map((r) => ({
      id: r.id,
      keyword: r.desired_name,
      desiredName: r.desired_name,
      searchCount: 0,
      uniqueUsers: 0,
      categoryId: r.category_id ?? undefined,
      categoryName: r.category_name ?? undefined,
      minPriceMinor: r.min_price_minor ?? undefined,
      maxPriceMinor: r.max_price_minor ?? undefined,
      status: r.status as any,
      createdAt: r.created_at,
    }));
  }

  async createOpportunity(dto: CreateSearchOpportunityDto): Promise<SearchOpportunityItem> {
    const result = await this.db.query<{
      id: string;
      desired_name: string;
      category_id: string | null;
      min_price_minor: number | null;
      max_price_minor: number | null;
      status: string;
      created_at: string;
    }>(
      `INSERT INTO product_requests (
        desired_name,
        category_id,
        min_price_minor,
        max_price_minor,
        preferred_variation,
        status,
        created_at,
        updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'new', NOW(), NOW())
       RETURNING id::text, desired_name, category_id::text, min_price_minor, max_price_minor, status, created_at::text`,
      [
        dto.desiredName || dto.keyword,
        dto.categoryId ?? null,
        dto.minPriceMinor ?? null,
        dto.maxPriceMinor ?? null,
        dto.preferredVariation ?? null,
      ],
    );

    const r = result.rows[0];
    return {
      id: r.id,
      keyword: dto.keyword,
      desiredName: r.desired_name,
      searchCount: 1,
      uniqueUsers: 1,
      categoryId: r.category_id ?? undefined,
      minPriceMinor: r.min_price_minor ?? undefined,
      maxPriceMinor: r.max_price_minor ?? undefined,
      status: r.status as any,
      createdAt: r.created_at,
      notes: dto.notes,
    };
  }

  async updateOpportunityStatus(
    id: string,
    dto: UpdateSearchOpportunityStatusDto,
  ): Promise<SearchOpportunityItem> {
    const check = await this.db.query<{ id: string }>(
      `SELECT id FROM product_requests WHERE id = $1`,
      [id],
    );
    if (!check.rows[0]) {
      throw new NotFoundException(`Opportunity with id ${id} not found`);
    }

    const updated = await this.db.query<{
      id: string;
      desired_name: string;
      category_id: string | null;
      min_price_minor: number | null;
      max_price_minor: number | null;
      status: string;
      created_at: string;
    }>(
      `UPDATE product_requests
       SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id::text, desired_name, category_id::text, min_price_minor, max_price_minor, status, created_at::text`,
      [dto.status, id],
    );

    const r = updated.rows[0];
    return {
      id: r.id,
      keyword: r.desired_name,
      desiredName: r.desired_name,
      searchCount: 0,
      uniqueUsers: 0,
      categoryId: r.category_id ?? undefined,
      minPriceMinor: r.min_price_minor ?? undefined,
      maxPriceMinor: r.max_price_minor ?? undefined,
      status: r.status as any,
      createdAt: r.created_at,
      notes: dto.notes,
    };
  }

  async exportKeywordsCsv(dto: SearchAnalyticsFilterDto): Promise<string> {
    const keywords = await this.getKeywords({ ...dto, limit: 1000, offset: 0 });
    const header = ['Keyword', 'Searches', 'Unique Users', 'Avg Results', 'Clicks', 'Cart Adds', 'CTR %', 'Conversion Rate %', 'Last Searched'];
    const rows = keywords.map((k) => [
      `"${k.keyword.replace(/"/g, '""')}"`,
      k.searchCount,
      k.uniqueUsers,
      k.resultsFoundAvg,
      k.clicksCount,
      k.cartCount,
      `${k.ctr}%`,
      `${k.conversionRate}%`,
      k.lastSearchedAt,
    ]);

    return [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
  }
}

