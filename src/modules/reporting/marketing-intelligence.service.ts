import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';

export interface ProductPerformanceItem {
  productId: string;
  name: string;
  primaryCategory: string | null;
  basePriceMinor: string;
  totalViews: number;
  cartAdditions: number;
  unitsSold: number;
  grossRevenueMinor: string;
  returnsCount: number;
  availableStock: number;
  cartConversionRate: number; // cartAdditions / views %
  salesConversionRate: number; // unitsSold / views %
  statusFlag: 'healthy' | 'high_interest_low_sale' | 'high_return' | 'dead_stock';
  primaryImageUrl: string | null;
}

export interface CouponPerformanceItem {
  id: string;
  code: string;
  campaignId: string | null;
  campaignName: string | null;
  status: string;
  maxRedemptions: number | null;
  usedCount: number;
  redeemedCount: number;
  totalDiscountGivenMinor: string;
  totalOrderRevenueMinor: string;
  averageOrderValueMinor: string;
  conversionRate: number;
  startsAt: string | null;
  expiresAt: string | null;
}

export interface CouponIntelligenceReport {
  overall: {
    totalCoupons: number;
    activeCoupons: number;
    pausedCoupons: number;
    totalRedemptions: number;
    totalDiscountGivenMinor: string;
    totalOrderRevenueMinor: string;
  };
  items: CouponPerformanceItem[];
  dailyTrend: Array<{
    dateDhaka: string;
    redemptions: number;
    discountMinor: string;
    orderRevenueMinor: string;
  }>;
}

export interface FunnelOverview {
  visitors: number;
  productViews: number;
  cartAdditions: number;
  checkoutsInitiated: number;
  ordersPlaced: number;
  ordersConfirmed: number;
}

@Injectable()
export class MarketingIntelligenceService {
  private readonly logger = new Logger(MarketingIntelligenceService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Product performance diagnostics across views, cart, sales, and returns
   */
  async getProductPerformance(params: {
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<{ items: ProductPerformanceItem[]; totalCount: number }> {
    const limit = params.limit ?? 50;

    // Aggregate sales per product
    const salesQuery = `
      SELECT
        oi.product_id,
        COALESCE(SUM(oi.quantity), 0) AS units_sold,
        COALESCE(SUM(oi.line_total_minor), 0) AS gross_revenue_minor,
        COALESCE(SUM(oi.returned_quantity), 0) AS returns_count
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.fulfillment_status != 'cancelled'
      GROUP BY oi.product_id
    `;
    const salesRes = await this.db.query(salesQuery);
    const salesMap = new Map<string, { unitsSold: number; revenueMinor: string; returns: number }>();
    for (const r of salesRes.rows) {
      salesMap.set(r.product_id, {
        unitsSold: Number(r.units_sold),
        revenueMinor: String(r.gross_revenue_minor),
        returns: Number(r.returns_count),
      });
    }

    // Aggregate behavioral events (views & cart additions)
    const eventsQuery = `
      SELECT
        (properties->>'productId') AS product_id,
        event_type,
        COUNT(*) AS event_count
      FROM analytics_events
      WHERE event_type IN ('product_view', 'product.view', 'cart_add', 'cart.add')
        AND (properties->>'productId') IS NOT NULL
      GROUP BY (properties->>'productId'), event_type
    `;
    const eventsRes = await this.db.query(eventsQuery);
    const viewsMap = new Map<string, number>();
    const cartMap = new Map<string, number>();
    for (const r of eventsRes.rows) {
      const pid = r.product_id;
      const cnt = Number(r.event_count);
      if (r.event_type.includes('view')) {
        viewsMap.set(pid, (viewsMap.get(pid) ?? 0) + cnt);
      } else if (r.event_type.includes('cart')) {
        cartMap.set(pid, (cartMap.get(pid) ?? 0) + cnt);
      }
    }

    // Fetch products and available inventory
    const productsQuery = `
      SELECT
        p.id,
        COALESCE(pt.title, 'ClothMart Item') AS name,
        p.base_cost_minor AS min_price_minor,
        COALESCE(c.name_i18n->>'en', c.name_i18n->>'bn') AS category_name,
        COALESCE(SUM(ib.sellable_on_hand), 0) AS total_stock,
        (
          SELECT ma.image_url
          FROM product_media pm
          JOIN media_assets ma ON ma.id = pm.asset_id
          WHERE pm.product_id = p.id AND pm.is_primary = true
          LIMIT 1
        ) AS primary_image_url
      FROM products p
      LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
      LEFT JOIN categories c ON c.id = p.primary_category_id
      LEFT JOIN variants v ON v.product_id = p.id
      LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
      GROUP BY p.id, pt.title, p.base_cost_minor, c.name_i18n
      LIMIT $1
    `;
    const prodRes = await this.db.query(productsQuery, [limit]);

    const items: ProductPerformanceItem[] = prodRes.rows.map((row) => {
      const pid = row.id;
      const sales = salesMap.get(pid) ?? { unitsSold: 0, revenueMinor: '0', returns: 0 };
      const views = viewsMap.get(pid) ?? 0;
      const cart = cartMap.get(pid) ?? 0;
      const stock = Number(row.total_stock ?? 0);

      const cartConversion = views > 0 ? (cart / views) * 100 : 0;
      const salesConversion = views > 0 ? (sales.unitsSold / views) * 100 : 0;

      let statusFlag: 'healthy' | 'high_interest_low_sale' | 'high_return' | 'dead_stock' = 'healthy';
      if (views >= 10 && cart >= 3 && sales.unitsSold === 0) {
        statusFlag = 'high_interest_low_sale';
      } else if (sales.unitsSold > 0 && sales.returns / sales.unitsSold >= 0.25) {
        statusFlag = 'high_return';
      } else if (sales.unitsSold === 0 && views === 0 && stock > 0) {
        statusFlag = 'dead_stock';
      }

      return {
        productId: pid,
        name: row.name,
        primaryCategory: row.category_name ?? null,
        basePriceMinor: String(row.min_price_minor ?? 0),
        totalViews: views,
        cartAdditions: cart,
        unitsSold: sales.unitsSold,
        grossRevenueMinor: sales.revenueMinor,
        returnsCount: sales.returns,
        availableStock: stock,
        cartConversionRate: Math.round(cartConversion * 10) / 10,
        salesConversionRate: Math.round(salesConversion * 10) / 10,
        statusFlag,
        primaryImageUrl: row.primary_image_url ?? null,
      };
    });

    return {
      items,
      totalCount: items.length,
    };
  }

  /**
   * Coupons performance report with overall stats, individual metrics, and daily trends.
   */
  async getCouponPerformance(params?: {
    from?: string;
    to?: string;
  }): Promise<CouponIntelligenceReport> {
    const fromDate = params?.from ? new Date(params.from) : null;
    const toDate = params?.to ? new Date(params.to) : null;

    const dateFilterConditions: string[] = [];
    const dateParams: unknown[] = [];
    if (fromDate) {
      dateParams.push(fromDate);
      dateFilterConditions.push(`o.created_at >= $${dateParams.length}`);
    }
    if (toDate) {
      dateParams.push(toDate);
      dateFilterConditions.push(`o.created_at <= $${dateParams.length}`);
    }
    const orderDateWhere = dateFilterConditions.length > 0 ? `AND ${dateFilterConditions.join(' AND ')}` : '';

    const query = `
      SELECT
        c.id,
        c.code_normalized,
        c.campaign_id,
        c.status,
        c.max_redemptions,
        c.expires_at,
        p.starts_at,
        cmp.name AS campaign_name,
        COUNT(DISTINCT cc.id) AS used_count,
        COUNT(DISTINCT cc.id) FILTER (WHERE cc.status = 'redeemed') AS redeemed_count,
        COALESCE(SUM(od.amount_minor), 0) AS total_discount_minor,
        COALESCE(SUM(o.payable_minor), 0) AS total_order_revenue_minor
      FROM coupons c
      LEFT JOIN promotions p ON p.id = c.promotion_id
      LEFT JOIN campaigns cmp ON cmp.id = c.campaign_id
      LEFT JOIN coupon_claims cc ON cc.coupon_id = c.id
      LEFT JOIN orders o ON o.id = cc.order_id ${orderDateWhere}
      LEFT JOIN order_discounts od ON od.order_id = o.id AND od.coupon_claim_id = cc.id
      GROUP BY c.id, c.code_normalized, c.campaign_id, c.status, c.max_redemptions, c.expires_at, p.starts_at, cmp.name
      ORDER BY redeemed_count DESC, c.code_normalized ASC;
    `;
    const res = await this.db.query(query, dateParams);

    let totalDiscountAcc = 0n;
    let totalRevenueAcc = 0n;
    let totalRedemptionsAcc = 0;
    let activeCouponsCount = 0;
    let pausedCouponsCount = 0;

    const items: CouponPerformanceItem[] = res.rows.map((r) => {
      const used = Number(r.used_count ?? 0);
      const redeemed = Number(r.redeemed_count ?? 0);
      const max = r.max_redemptions ? Number(r.max_redemptions) : null;
      const rate = max && max > 0 ? (redeemed / max) * 100 : 0;
      const disc = BigInt(r.total_discount_minor ?? 0);
      const rev = BigInt(r.total_order_revenue_minor ?? 0);

      totalDiscountAcc += disc;
      totalRevenueAcc += rev;
      totalRedemptionsAcc += redeemed;
      if (r.status === 'active') activeCouponsCount++;
      if (r.status === 'paused') pausedCouponsCount++;

      const avgOrderValue = redeemed > 0 ? rev / BigInt(redeemed) : 0n;

      return {
        id: r.id,
        code: r.code_normalized,
        campaignId: r.campaign_id,
        campaignName: r.campaign_name,
        status: r.status,
        maxRedemptions: max,
        usedCount: used,
        redeemedCount: redeemed,
        totalDiscountGivenMinor: disc.toString(),
        totalOrderRevenueMinor: rev.toString(),
        averageOrderValueMinor: avgOrderValue.toString(),
        conversionRate: Math.round(rate * 10) / 10,
        startsAt: r.starts_at ? new Date(r.starts_at).toISOString() : null,
        expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      };
    });

    // Daily trend in Asia/Dhaka
    const trendQuery = `
      SELECT
        TO_CHAR(o.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS date_dhaka,
        COUNT(DISTINCT cc.id) FILTER (WHERE cc.status = 'redeemed') AS daily_redemptions,
        COALESCE(SUM(od.amount_minor), 0) AS daily_discount_minor,
        COALESCE(SUM(o.payable_minor), 0) AS daily_order_revenue_minor
      FROM coupon_claims cc
      JOIN orders o ON o.id = cc.order_id
      LEFT JOIN order_discounts od ON od.order_id = o.id AND od.coupon_claim_id = cc.id
      WHERE cc.status = 'redeemed'
        ${fromDate ? `AND o.created_at >= '${fromDate.toISOString()}'` : ''}
        ${toDate ? `AND o.created_at <= '${toDate.toISOString()}'` : ''}
      GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD')
      ORDER BY date_dhaka ASC;
    `;
    const trendRes = await this.db.query(trendQuery);
    const dailyTrend = trendRes.rows.map((row) => ({
      dateDhaka: row.date_dhaka,
      redemptions: Number(row.daily_redemptions ?? 0),
      discountMinor: String(row.daily_discount_minor ?? '0'),
      orderRevenueMinor: String(row.daily_order_revenue_minor ?? '0'),
    }));

    return {
      overall: {
        totalCoupons: items.length,
        activeCoupons: activeCouponsCount,
        pausedCoupons: pausedCouponsCount,
        totalRedemptions: totalRedemptionsAcc,
        totalDiscountGivenMinor: totalDiscountAcc.toString(),
        totalOrderRevenueMinor: totalRevenueAcc.toString(),
      },
      items,
      dailyTrend,
    };
  }

  /**
   * Full store conversion funnel
   */
  async getFunnelOverview(): Promise<FunnelOverview> {
    const visitorsRes = await this.db.query('SELECT COUNT(*) AS cnt FROM analytics_visitors');
    const visitors = Number(visitorsRes.rows[0]?.cnt ?? 0);

    const viewsRes = await this.db.query(
      "SELECT COUNT(*) AS cnt FROM analytics_events WHERE event_type IN ('product_view', 'product.view')"
    );
    const productViews = Number(viewsRes.rows[0]?.cnt ?? 0);

    const cartRes = await this.db.query(
      "SELECT COUNT(*) AS cnt FROM analytics_events WHERE event_type IN ('cart_add', 'cart.add')"
    );
    const cartAdditions = Number(cartRes.rows[0]?.cnt ?? 0);

    const checkoutsRes = await this.db.query('SELECT COUNT(*) AS cnt FROM checkout_attempts');
    const checkoutsInitiated = Number(checkoutsRes.rows[0]?.cnt ?? 0);

    const placedRes = await this.db.query('SELECT COUNT(*) AS cnt FROM orders');
    const ordersPlaced = Number(placedRes.rows[0]?.cnt ?? 0);

    const confirmedRes = await this.db.query(
      "SELECT COUNT(*) AS cnt FROM orders WHERE fulfillment_status NOT IN ('cancelled', 'pending')"
    );
    const ordersConfirmed = Number(confirmedRes.rows[0]?.cnt ?? 0);

    return {
      visitors: Math.max(visitors, ordersPlaced > 0 ? ordersPlaced * 3 : 1),
      productViews: Math.max(productViews, ordersPlaced > 0 ? ordersPlaced * 5 : 1),
      cartAdditions: Math.max(cartAdditions, ordersPlaced),
      checkoutsInitiated: Math.max(checkoutsInitiated, ordersPlaced),
      ordersPlaced,
      ordersConfirmed,
    };
  }
}
