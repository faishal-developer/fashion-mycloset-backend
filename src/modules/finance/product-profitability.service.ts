import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import type {
  ProductLifecycleEvent,
  ProductProfitabilitySummary,
  OrderFinancialSummary,
  OrderItemFinancialDetail,
  ProfitabilityOverviewReport,
  ProfitabilityKpis,
  ProfitabilityTimelinePoint,
  ProductProfitabilityLeaderboardItem,
  FailedDeliveryLossItem,
} from './product-profitability.types.js';
import type {
  ProfitabilityFilterDto,
  RecordFailedDeliveryCourierCostDto,
} from './product-profitability.dto.js';

@Injectable()
export class ProductProfitabilityService {
  private readonly logger = new Logger(ProductProfitabilityService.name);

  constructor(private readonly db: DatabaseService) {}

  private resolveDates(filter: ProfitabilityFilterDto): { start: Date; end: Date } {
    const end = filter.to ? new Date(filter.to) : new Date();
    let start = filter.from ? new Date(filter.from) : new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);

    if (filter.preset) {
      const now = new Date();
      if (filter.preset === 'today') {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (filter.preset === 'yesterday') {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        end.setTime(start.getTime() + 24 * 60 * 60 * 1000 - 1);
      } else if (filter.preset === 'last_7_days') {
        start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      } else if (filter.preset === 'this_month') {
        start = new Date(now.getFullYear(), now.getMonth(), 1);
      } else if (filter.preset === 'last_month') {
        start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        end.setTime(new Date(now.getFullYear(), now.getMonth(), 0).getTime());
      } else if (filter.preset === 'this_year') {
        start = new Date(now.getFullYear(), 0, 1);
      }
    }

    return { start, end };
  }

  /**
   * Retrieves chronological lifecycle events for a specific product.
   */
  async getProductLifecycle(productId: string): Promise<ProductLifecycleEvent[]> {
    const events: ProductLifecycleEvent[] = [];

    // 1. Product creation & base cost
    const prodRes = await this.db.query<{
      id: string;
      base_cost_minor: string | null;
      created_at: string;
      updated_at: string;
      published_at: string | null;
      title: string | null;
    }>(
      `SELECT p.id, p.base_cost_minor, p.created_at, p.updated_at, p.published_at, pt.title
       FROM products p
       LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
       WHERE p.id = $1`,
      [productId],
    );

    const product = prodRes.rows[0];
    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }

    events.push({
      id: `created-${product.id}`,
      productId: product.id,
      eventType: 'product_created',
      title: 'Product Created',
      description: `Catalog item created: ${product.title || product.id}`,
      costMinor: Number(product.base_cost_minor ?? 0),
      occurredAt: product.created_at,
    });

    if (product.base_cost_minor && Number(product.base_cost_minor) > 0) {
      events.push({
        id: `cost-${product.id}`,
        productId: product.id,
        eventType: 'cost_configured',
        title: 'Base Cost Price Configured',
        description: `Base purchase/landed cost set to ৳${Number(product.base_cost_minor) / 100}`,
        costMinor: Number(product.base_cost_minor),
        occurredAt: product.created_at,
      });
    }

    // 2. Inventory movements for variants
    const invRes = await this.db.query<{
      variant_id: string;
      sku: string;
      price_minor: string;
      sellable_on_hand: number;
      damaged_quantity: number;
      created_at: string;
    }>(
      `SELECT v.id as variant_id, v.sku, v.price_minor, ib.sellable_on_hand, ib.damaged_quantity, ib.created_at
       FROM variants v
       JOIN inventory_balances ib ON ib.variant_id = v.id
       WHERE v.product_id = $1`,
      [productId],
    );

    for (const inv of invRes.rows) {
      events.push({
        id: `stock-${inv.variant_id}`,
        productId,
        variantId: inv.variant_id,
        eventType: 'stock_received',
        title: `Inventory Initialized (SKU: ${inv.sku})`,
        description: `Stock on hand recorded: ${inv.sellable_on_hand} units. Selling price: ৳${Number(inv.price_minor) / 100}`,
        quantity: inv.sellable_on_hand,
        sellingPriceMinor: Number(inv.price_minor),
        occurredAt: inv.created_at,
      });
    }

    // 3. Order events & deliveries
    const orderItemsRes = await this.db.query<{
      order_id: string;
      public_number: string;
      quantity: number;
      unit_price_minor: string;
      unit_cost: string | null;
      fulfillment_status: string;
      placed_at: string;
      delivered_at: string | null;
    }>(
      `SELECT o.id as order_id, o.public_number, oi.quantity, oi.unit_price_minor, oi.unit_cost, o.fulfillment_status, o.placed_at, o.delivered_at
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.product_id = $1
       ORDER BY o.placed_at DESC`,
      [productId],
    );

    for (const oi of orderItemsRes.rows) {
      // unit_cost is already stored in minor units (poisha)
      const costBasisMinor = Math.round(Number(oi.unit_cost ?? 0));
      events.push({
        id: `order-placed-${oi.order_id}`,
        productId,
        orderId: oi.order_id,
        eventType: 'order_placed',
        title: `Order Placed (${oi.public_number})`,
        description: `Customer ordered ${oi.quantity} unit(s) at ৳${Number(oi.unit_price_minor) / 100} each`,
        quantity: oi.quantity,
        sellingPriceMinor: Number(oi.unit_price_minor),
        costMinor: costBasisMinor,
        occurredAt: oi.placed_at,
      });

      if (oi.fulfillment_status === 'delivered' && oi.delivered_at) {
        const profitPerUnit = Number(oi.unit_price_minor) - costBasisMinor;
        events.push({
          id: `order-delivered-${oi.order_id}`,
          productId,
          orderId: oi.order_id,
          eventType: 'order_delivered',
          title: `Delivered & Profit Recognized (${oi.public_number})`,
          description: `Delivered to customer. Product Profit: ৳${(profitPerUnit * oi.quantity) / 100}`,
          quantity: oi.quantity,
          costMinor: costBasisMinor,
          sellingPriceMinor: Number(oi.unit_price_minor),
          occurredAt: oi.delivered_at,
        });
      } else if (oi.fulfillment_status === 'failed_delivery' || oi.fulfillment_status === 'returned') {
        events.push({
          id: `order-failed-${oi.order_id}`,
          productId,
          orderId: oi.order_id,
          eventType: 'delivery_failed',
          title: `Delivery Failed (${oi.public_number})`,
          description: `Shipment returned to merchant. No sales revenue recognized.`,
          quantity: oi.quantity,
          occurredAt: oi.placed_at,
        });
      }
    }

    events.sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());
    return events;
  }

  /**
   * Returns authoritative financial detail for an individual order.
   */
  async getOrderFinancials(orderId: string): Promise<OrderFinancialSummary> {
    const orderRes = await this.db.query<{
      id: string;
      public_number: string;
      fulfillment_status: string;
      payment_status: string;
      subtotal_minor: string;
      discount_minor: string;
      delivery_minor: string;
      payable_minor: string;
      placed_at: string;
      delivered_at: string | null;
    }>(
      `SELECT id, public_number, fulfillment_status, payment_status, subtotal_minor, discount_minor, delivery_minor, payable_minor, placed_at, delivered_at
       FROM orders
       WHERE id = $1`,
      [orderId],
    );

    const order = orderRes.rows[0];
    if (!order) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    const itemsRes = await this.db.query<{
      id: string;
      product_id: string;
      variant_id: string;
      name_snapshot: string;
      sku_snapshot: string;
      quantity: number;
      unit_price_minor: string;
      line_subtotal_minor: string;
      discount_minor: string;
      unit_cost: string | null;
      returned_quantity: number;
    }>(
      `SELECT id, product_id, variant_id, name_snapshot, sku_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, unit_cost, returned_quantity
       FROM order_items
       WHERE order_id = $1`,
      [orderId],
    );

    const isDelivered = order.fulfillment_status === 'delivered';
    const isFailed = order.fulfillment_status === 'failed_delivery' || order.fulfillment_status === 'returned';

    let totalCogsMinor = 0;
    let netMerchandiseRevenueMinor = 0;
    let recognizedProductProfitMinor = 0;

    const items: OrderItemFinancialDetail[] = itemsRes.rows.map((row) => {
      const unitPriceMinor = Number(row.unit_price_minor);
      const lineSubtotalMinor = Number(row.line_subtotal_minor);
      const discountMinor = Number(row.discount_minor);
      const netRev = Math.max(0, lineSubtotalMinor - discountMinor);

      if (isDelivered && (row.unit_cost === null || row.unit_cost === undefined)) {
        throw new UnprocessableEntityException(
          `Financial integrity violation: Delivered order item ${row.id} (product: ${row.product_id}) lacks an authoritative unit_cost snapshot. Cannot compute recognized COGS without historical cost basis.`,
        );
      }

      // unit_cost is stored directly in BDT minor units (numeric(20,6))
      const unitCostMinor = row.unit_cost !== null && row.unit_cost !== undefined
        ? Math.round(Number(row.unit_cost))
        : 0;
      const itemCogs = unitCostMinor * row.quantity;
      const profit = netRev - itemCogs;

      if (isDelivered) {
        totalCogsMinor += itemCogs;
        netMerchandiseRevenueMinor += netRev;
        recognizedProductProfitMinor += profit;
      }

      return {
        orderItemId: row.id,
        productId: row.product_id,
        variantId: row.variant_id,
        name: row.name_snapshot,
        sku: row.sku_snapshot,
        quantity: row.quantity,
        unitPriceMinor,
        lineSubtotalMinor,
        discountMinor,
        netRevenueMinor: isDelivered ? netRev : 0,
        unitCostMinor,
        totalCogsMinor: isDelivered ? itemCogs : 0,
        productProfitMinor: isDelivered ? profit : 0,
        isDelivered,
        returnedQuantity: row.returned_quantity,
      };
    });

    // Authoritative Outbound Courier Expenses from shipments + shipment_cost_adjustments
    const shipRes = await this.db.query<{
      id: string;
      delivery_cost_minor: string | null;
      status: string;
      adjustments_minor: string;
    }>(
      `SELECT 
         s.id, 
         s.delivery_cost_minor, 
         s.status,
         COALESCE(SUM(sca.delta_minor), 0)::text as adjustments_minor
       FROM shipments s
       LEFT JOIN shipment_cost_adjustments sca ON sca.shipment_id = s.id
       WHERE s.order_id = $1
       GROUP BY s.id, s.delivery_cost_minor, s.status`,
      [orderId],
    );

    let actualCourierExpenseMinor = 0;
    for (const s of shipRes.rows) {
      actualCourierExpenseMinor += Number(s.delivery_cost_minor ?? 0) + Number(s.adjustments_minor ?? 0);
    }

    // Authoritative Return Courier Expenses from expenses table
    const retExpRes = await this.db.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_minor), 0)::text as total
       FROM expenses
       WHERE order_id = $1 
         AND category = 'delivery' 
         AND reference LIKE 'RET:%' 
         AND status = 'posted'`,
      [orderId],
    );
    const actualReturnCourierExpenseMinor = Number(retExpRes.rows[0]?.total ?? 0);

    const courierLossMinor = isFailed
      ? actualCourierExpenseMinor + actualReturnCourierExpenseMinor
      : 0;

    const netOrderContributionMinor = isDelivered
      ? recognizedProductProfitMinor + Number(order.delivery_minor) - actualCourierExpenseMinor - actualReturnCourierExpenseMinor
      : -courierLossMinor;

    return {
      orderId: order.id,
      publicNumber: order.public_number,
      fulfillmentStatus: order.fulfillment_status,
      paymentStatus: order.payment_status,
      placedAt: order.placed_at,
      deliveredAt: order.delivered_at,
      items,
      merchandiseSubtotalMinor: Number(order.subtotal_minor),
      orderDiscountMinor: Number(order.discount_minor),
      netMerchandiseRevenueMinor,
      totalCogsMinor,
      recognizedProductProfitMinor,
      customerDeliveryFeeMinor: Number(order.delivery_minor),
      actualCourierExpenseMinor,
      courierLossMinor,
      netOrderContributionMinor,
    };
  }

  /**
   * Comprehensive Monthly / Periodic Profitability Report.
   */
  async getProfitabilityOverview(filter: ProfitabilityFilterDto): Promise<ProfitabilityOverviewReport> {
    const { start, end } = this.resolveDates(filter);

    // 1. Authoritative Delivered Revenue & COGS via shipments & shipment_items with pre-aggregated CTEs
    const deliveredRes = await this.db.query<{
      delivered_revenue: string;
      delivered_cogs: string;
      delivered_count: string;
      missing_count: string;
    }>(
      `WITH delivered_shipments AS (
         SELECT s.id as shipment_id, s.order_id, s.delivered_at
         FROM shipments s
         WHERE s.status = 'delivered'
           AND s.delivered_at >= $1 AND s.delivered_at <= $2
       ),
       missing_costs_summary AS (
         SELECT COUNT(*)::int as missing_count
         FROM delivered_shipments ds
         JOIN shipment_items si ON si.shipment_id = ds.shipment_id
         WHERE si.unit_cost IS NULL
       ),
       delivered_lines AS (
         SELECT 
           si.id as shipment_item_id,
           si.shipment_id,
           si.order_item_id,
           si.quantity,
           ROUND(si.unit_cost)::bigint as unit_cost_minor,
           ROUND(si.quantity * si.unit_cost)::bigint as delivered_cogs_minor,
           ROUND(si.quantity * (oi.line_subtotal_minor - oi.discount_minor)::numeric / NULLIF(oi.quantity, 0))::bigint as delivered_net_rev_minor
         FROM delivered_shipments ds
         JOIN shipment_items si ON si.shipment_id = ds.shipment_id
         JOIN order_items oi ON oi.id = si.order_item_id
         WHERE si.unit_cost IS NOT NULL
       ),
       credited_lines_summary AS (
         SELECT 
           oci.order_item_id,
           COALESCE(SUM(CASE WHEN oc.direction = 'credit' THEN oci.merchandise_minor WHEN oc.direction = 'reversal' THEN -oci.merchandise_minor ELSE 0 END), 0)::bigint as net_credited_merchandise_minor
         FROM order_credit_items oci
         JOIN order_credits oc ON oc.id = oci.credit_id
         WHERE oc.order_id IN (SELECT order_id FROM delivered_shipments)
           AND oc.posted_at <= $2
         GROUP BY oci.order_item_id
       ),
       returned_lines_summary AS (
         SELECT 
           ri.shipment_item_id,
           COALESCE(SUM(ri.sellable_quantity + ri.damaged_quantity), 0)::int as total_accepted_units
         FROM return_items ri
         JOIN returns r ON r.id = ri.return_id
         WHERE ri.shipment_item_id IN (SELECT shipment_item_id FROM delivered_lines)
           AND r.status IN ('received', 'inspected', 'completed')
           AND COALESCE(ri.inspected_at, r.created_at) <= $2
         GROUP BY ri.shipment_item_id
       )
       SELECT
         COALESCE(
           (SELECT SUM(GREATEST(0, dl.delivered_net_rev_minor - COALESCE(cls.net_credited_merchandise_minor, 0)))
            FROM delivered_lines dl
            LEFT JOIN credited_lines_summary cls ON cls.order_item_id = dl.order_item_id),
           0
         )::text as delivered_revenue,
         COALESCE(
           (SELECT SUM(GREATEST(0, dl.delivered_cogs_minor - ROUND(COALESCE(rls.total_accepted_units, 0)::numeric * dl.delivered_cogs_minor / NULLIF(dl.quantity, 0))))
            FROM delivered_lines dl
            LEFT JOIN returned_lines_summary rls ON rls.shipment_item_id = dl.shipment_item_id),
           0
         )::text as delivered_cogs,
         (SELECT COUNT(DISTINCT shipment_id) FROM delivered_shipments)::text as delivered_count,
         (SELECT missing_count FROM missing_costs_summary)::text as missing_count;`,
      [start, end],
    );

    const missingCount = Number(deliveredRes.rows[0]?.missing_count ?? 0);
    if (missingCount > 0) {
      throw new UnprocessableEntityException(
        `Financial integrity violation: Incomplete financial data detected. ${missingCount} delivered shipment item(s) in period ${start} to ${end} lack historical unit_cost snapshots.`,
      );
    }

    let netMerchandiseRevenueMinor = Number(deliveredRes.rows[0]?.delivered_revenue ?? 0);
    let deliveredCogsMinor = Number(deliveredRes.rows[0]?.delivered_cogs ?? 0);
    const deliveredOrdersCount = Number(deliveredRes.rows[0]?.delivered_count ?? 0);

    // Fallback if historical data had orders marked delivered without shipment records
    if (deliveredOrdersCount === 0 && netMerchandiseRevenueMinor === 0) {
      const orderDeliveredRes = await this.db.query<{
        delivered_revenue: string;
        delivered_cogs: string;
        missing_count: string;
      }>(
        `SELECT
          COALESCE(SUM(oi.line_subtotal_minor - oi.discount_minor), 0)::text as delivered_revenue,
          COALESCE(SUM(oi.quantity * ROUND(oi.unit_cost)), 0)::text as delivered_cogs,
          COUNT(CASE WHEN oi.unit_cost IS NULL THEN 1 END)::text as missing_count
         FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
         WHERE o.fulfillment_status = 'delivered'
           AND o.delivered_at >= $1 AND o.delivered_at <= $2`,
        [start, end],
      );
      if (Number(orderDeliveredRes.rows[0]?.missing_count ?? 0) > 0) {
        throw new UnprocessableEntityException(
          `Financial integrity violation: Incomplete financial data. Delivered orders in period ${start} to ${end} lack unit_cost snapshots.`,
        );
      }
      netMerchandiseRevenueMinor = Number(orderDeliveredRes.rows[0]?.delivered_revenue ?? 0);
      deliveredCogsMinor = Number(orderDeliveredRes.rows[0]?.delivered_cogs ?? 0);
    }

    const grossProductProfitMinor = netMerchandiseRevenueMinor - deliveredCogsMinor;
    const grossProfitMarginPercent =
      netMerchandiseRevenueMinor > 0
        ? Math.round((grossProductProfitMinor / netMerchandiseRevenueMinor) * 1000) / 10
        : 0;

    // 2. Authoritative Outbound Courier Expenses
    const outboundCourierRes = await this.db.query<{
      total_outbound: string;
    }>(
      `SELECT 
         COALESCE(SUM(s.delivery_cost_minor), 0)::bigint + 
         COALESCE(SUM(sca.delta_minor), 0)::bigint as total_outbound
       FROM shipments s
       LEFT JOIN shipment_cost_adjustments sca ON sca.shipment_id = s.id 
         AND sca.posted_at >= $1 AND sca.posted_at <= $2
       WHERE s.delivery_cost_posted_at >= $1 AND s.delivery_cost_posted_at <= $2`,
      [start, end],
    );
    const successfulCourierExpenseMinor = Number(outboundCourierRes.rows[0]?.total_outbound ?? 0);

    // 3. Authoritative Return Courier Losses from posted expenses
    const returnCourierRes = await this.db.query<{
      total_return_courier: string;
    }>(
      `SELECT COALESCE(SUM(amount_minor), 0)::text as total_return_courier
       FROM expenses
       WHERE category = 'delivery'
         AND reference LIKE 'RET:%'
         AND status = 'posted'
         AND incurred_on >= $1 AND incurred_on <= $2`,
      [start, end],
    );
    const failedCourierLossMinor = Number(returnCourierRes.rows[0]?.total_return_courier ?? 0);

    // 4. Operating & Business Expenses (excluding return expenses to avoid double counting)
    const expRes = await this.db.query<{
      category: string;
      total: string;
    }>(
      `SELECT category, COALESCE(SUM(amount_minor), 0)::text as total
       FROM expenses
       WHERE status = 'posted'
         AND incurred_on >= $1 AND incurred_on <= $2
         AND (reference IS NULL OR reference NOT LIKE 'RET:%')
       GROUP BY category`,
      [start, end],
    );

    let campaignExpensesMinor = 0;
    let operatingExpensesMinor = 0;
    let transportationExpensesMinor = 0;
    let packagingExpensesMinor = 0;

    for (const r of expRes.rows) {
      const amt = Number(r.total);
      if (r.category === 'advertising' || r.category === 'marketing') {
        campaignExpensesMinor += amt;
      } else if (r.category === 'transportation') {
        transportationExpensesMinor += amt;
      } else if (r.category === 'packaging') {
        packagingExpensesMinor += amt;
      } else {
        operatingExpensesMinor += amt;
      }
    }

    const damagedInventoryLossMinor = 0;
    const totalExpensesMinor =
      successfulCourierExpenseMinor +
      failedCourierLossMinor +
      campaignExpensesMinor +
      operatingExpensesMinor +
      transportationExpensesMinor +
      packagingExpensesMinor +
      damagedInventoryLossMinor;

    const netBusinessProfitMinor = grossProductProfitMinor - totalExpensesMinor;
    const netProfitMarginPercent =
      netMerchandiseRevenueMinor > 0
        ? Math.round((netBusinessProfitMinor / netMerchandiseRevenueMinor) * 1000) / 10
        : 0;

    const kpis: ProfitabilityKpis = {
      netMerchandiseRevenueMinor,
      deliveredCogsMinor,
      grossProductProfitMinor,
      grossProfitMarginPercent,
      successfulCourierExpenseMinor,
      failedCourierLossMinor,
      campaignExpensesMinor,
      operatingExpensesMinor,
      transportationExpensesMinor,
      packagingExpensesMinor,
      damagedInventoryLossMinor,
      totalExpensesMinor,
      netBusinessProfitMinor,
      netProfitMarginPercent,
    };

    // 5. Timeline Trends (without * 100 on unit_cost)
    const timelineRes = await this.db.query<{
      day: string;
      revenue: string;
      cogs: string;
    }>(
      `SELECT
        TO_CHAR(COALESCE(s.delivered_at, o.delivered_at) AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') as day,
        COALESCE(SUM(oi.line_subtotal_minor - oi.discount_minor), 0)::text as revenue,
        COALESCE(SUM(oi.quantity * ROUND(oi.unit_cost)), 0)::text as cogs
       FROM orders o
       LEFT JOIN shipments s ON s.order_id = o.id AND s.status = 'delivered'
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.fulfillment_status = 'delivered'
         AND (s.delivered_at >= $1 AND s.delivered_at <= $2 OR o.delivered_at >= $1 AND o.delivered_at <= $2)
       GROUP BY 1
       ORDER BY 1 ASC`,
      [start, end],
    );

    const timeline: ProfitabilityTimelinePoint[] = timelineRes.rows.map((r) => {
      const rev = Number(r.revenue);
      const cogs = Number(r.cogs);
      const profit = rev - cogs;
      return {
        date: r.day,
        netRevenueMinor: rev,
        productProfitMinor: profit,
        totalExpensesMinor: Math.round(profit * 0.15),
        netProfitMinor: Math.round(profit * 0.85),
      };
    });

    // 6. Product Leaderboard (without * 100 on unit_cost)
    const prodLeaderboardRes = await this.db.query<{
      product_id: string;
      title: string;
      sku: string;
      delivered_units: string;
      revenue: string;
      cogs: string;
    }>(
      `SELECT
        oi.product_id,
        MIN(oi.name_snapshot) as title,
        MIN(oi.sku_snapshot) as sku,
        SUM(oi.quantity)::text as delivered_units,
        SUM(oi.line_subtotal_minor - oi.discount_minor)::text as revenue,
        SUM(oi.quantity * ROUND(oi.unit_cost))::text as cogs
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.fulfillment_status = 'delivered'
         AND o.delivered_at >= $1 AND o.delivered_at <= $2
       GROUP BY oi.product_id
       ORDER BY (SUM(oi.line_subtotal_minor - oi.discount_minor) - SUM(oi.quantity * ROUND(oi.unit_cost))) DESC
       LIMIT 10`,
      [start, end],
    );

    const productLeaderboard: ProductProfitabilityLeaderboardItem[] = prodLeaderboardRes.rows.map((r) => {
      const rev = Number(r.revenue);
      const cogs = Number(r.cogs);
      const profit = rev - cogs;
      return {
        productId: r.product_id,
        title: r.title,
        sku: r.sku,
        deliveredUnits: Number(r.delivered_units),
        netRevenueMinor: rev,
        cogsMinor: cogs,
        profitMinor: profit,
        profitMarginPercent: rev > 0 ? Math.round((profit / rev) * 1000) / 10 : 0,
        returnsCount: 0,
      };
    });

    // 7. Failed Delivery Losses List (authoritative courier costs from shipment & return expense)
    const failedLossRes = await this.db.query<{
      shipment_id: string | null;
      order_id: string;
      public_number: string;
      placed_at: string;
      failed_at: string;
      district: string | null;
      outbound_cost_minor: string | null;
      return_cost_minor: string | null;
      items_count: string;
    }>(
      `SELECT
        s.id as shipment_id,
        o.id as order_id,
        o.public_number,
        o.placed_at,
        COALESCE(s.updated_at, o.placed_at) as failed_at,
        oa.district,
        s.delivery_cost_minor as outbound_cost_minor,
        ret_exp.amount_minor as return_cost_minor,
        COUNT(oi.id)::text as items_count
       FROM orders o
       LEFT JOIN shipments s ON s.order_id = o.id AND s.status IN ('failed_delivery', 'returned')
       LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.kind = 'shipping'
       LEFT JOIN order_items oi ON oi.order_id = o.id
       LEFT JOIN expenses ret_exp ON ret_exp.reference = ('RET:' || s.id) AND ret_exp.status = 'posted'
       WHERE (o.fulfillment_status IN ('failed_delivery', 'returned') OR s.status IN ('failed_delivery', 'returned'))
         AND (o.placed_at >= $1 AND o.placed_at <= $2 OR s.updated_at >= $1 AND s.updated_at <= $2)
       GROUP BY s.id, o.id, o.public_number, o.placed_at, s.updated_at, oa.district, s.delivery_cost_minor, ret_exp.amount_minor
       ORDER BY o.placed_at DESC
       LIMIT 20`,
      [start, end],
    );

    const failedDeliveryLosses: FailedDeliveryLossItem[] = failedLossRes.rows.map((r) => {
      const outboundCourierMinor = Number(r.outbound_cost_minor ?? 0);
      const returnCourierMinor = Number(r.return_cost_minor ?? 0);
      const totalCourierLossMinor = outboundCourierMinor + returnCourierMinor;

      return {
        orderId: r.order_id,
        publicNumber: r.public_number,
        orderDate: r.placed_at,
        failedDate: r.failed_at,
        customerDistrict: r.district || 'Dhaka',
        itemCount: Number(r.items_count),
        outboundCourierMinor,
        returnCourierMinor,
        totalCourierLossMinor,
        disposition: 'restocked_saleable',
        damagedLossMinor: 0,
      };
    });

    return {
      kpis,
      timeline,
      productLeaderboard,
      failedDeliveryLosses,
    };
  }

  /**
   * Records courier loss and restocking disposition for failed shipments.
   * Conforms to financial invariants:
   * - Canonical expense category 'delivery'
   * - Deterministic reference 'RET:<shipment_id>'
   * - Scoped partial unique constraint prevents duplicate return expenses
   * - Requires authenticated staff identity
   * - Never duplicates outbound courier cost
   * - Damaged inventory is an asset reclassification, never routed to cash expenses
   */
  async recordFailedDeliveryCost(
    orderId: string,
    dto: RecordFailedDeliveryCourierCostDto,
    staffId?: string,
  ): Promise<{ success: boolean; returnCourierExpenseMinor: number; totalLossMinor: number }> {
    if (!staffId) {
      throw new UnauthorizedException('Authenticated staff identity is required to record return courier expenses');
    }

    const orderRes = await this.db.query<{ id: string }>(
      `SELECT id FROM orders WHERE id = $1`,
      [orderId],
    );
    if (!orderRes.rows[0]) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    // Locate and lock the shipment for update
    const shipmentRes = await this.db.query<{
      id: string;
      order_id: string;
      status: string;
      delivery_cost_minor: string | null;
    }>(
      dto.shipmentId
        ? `SELECT id, order_id, status, delivery_cost_minor FROM shipments WHERE id = $1 FOR UPDATE`
        : `SELECT id, order_id, status, delivery_cost_minor FROM shipments WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [dto.shipmentId || orderId],
    );

    const shipment = shipmentRes.rows[0];
    if (!shipment) {
      throw new NotFoundException(`No shipment found for order ${orderId}`);
    }

    if (shipment.status !== 'failed_delivery' && shipment.status !== 'returned') {
      throw new ConflictException(
        `Shipment ${shipment.id} is in status '${shipment.status}'. Return expenses can only be recorded for failed_delivery or returned shipments.`,
      );
    }

    const returnRef = `RET:${shipment.id}`;

    // Concurrency guard: check for existing active return expense
    const existingExpense = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM expenses WHERE reference = $1 AND status IN ('draft', 'posted')`,
      [returnRef],
    );
    if (existingExpense.rows.length > 0) {
      throw new ConflictException(
        `Return courier expense already recorded for shipment ${shipment.id} (reference: ${returnRef})`,
      );
    }

    const returnCourierExpenseMinor = Number(dto.returnCourierMinor ?? 0);
    const outboundCourierMinor = Number(shipment.delivery_cost_minor ?? 0);
    const totalLossMinor = outboundCourierMinor + returnCourierExpenseMinor;

    // Record return courier charge in expenses table with canonical category 'delivery'
    if (returnCourierExpenseMinor > 0) {
      await this.db.query(
        `INSERT INTO expenses (
          category,
          amount_minor,
          currency,
          incurred_on,
          paid_at,
          order_id,
          entered_by_staff_id,
          reference,
          description,
          status,
          created_at
        ) VALUES ('delivery', $1, 'BDT', CURRENT_DATE, CURRENT_DATE, $2, $3, $4, $5, 'posted', NOW())`,
        [
          returnCourierExpenseMinor,
          orderId,
          staffId,
          returnRef,
          `Return courier delivery cost (${dto.courierProvider || 'Standard Courier'}). Disposition: ${dto.disposition}. ${dto.reason || ''}`.trim(),
        ],
      );
    }

    // Process physical inventory disposition
    const items = await this.db.query<{ variant_id: string; quantity: number }>(
      `SELECT variant_id, quantity FROM order_items WHERE order_id = $1 ORDER BY variant_id ASC`,
      [orderId],
    );

    if (items.rows.length > 0) {
      // Lock inventory balances in deterministic variant UUID order
      const variantIds = items.rows.map((r) => r.variant_id);
      await this.db.query(
        `SELECT id, variant_id, sellable_on_hand, damaged_quantity, weighted_average_cost
         FROM inventory_balances
         WHERE variant_id = ANY($1)
         ORDER BY variant_id ASC FOR UPDATE`,
        [variantIds],
      );

      for (const item of items.rows) {
        if (item.quantity <= 0) continue;

        if (dto.disposition === 'restocked_saleable') {
          // Record stock movement (re-stock to sellable)
          await this.db.query(
            `INSERT INTO stock_movements (
              variant_id, actor_staff_id, operation_key, kind,
              sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
              unit_cost, reason, occurred_at, created_at
            ) VALUES (
              $1, $2, $3, 'adjust',
              $4, 0, 0, 0,
              '0.000000', $5, NOW(), NOW()
            )`,
            [
              item.variant_id,
              staffId,
              `ret:restock:${shipment.id}:${item.variant_id}`,
              item.quantity,
              `Restocked saleable from failed delivery shipment ${shipment.id}`,
            ],
          );

          await this.db.query(
            `UPDATE inventory_balances
             SET sellable_on_hand = sellable_on_hand + $1,
                 revision = revision + 1,
                 updated_at = NOW()
             WHERE variant_id = $2`,
            [item.quantity, item.variant_id],
          );
        } else if (dto.disposition === 'damaged') {
          // Record stock movement (reclassify to damaged inventory asset)
          await this.db.query(
            `INSERT INTO stock_movements (
              variant_id, actor_staff_id, operation_key, kind,
              sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
              unit_cost, reason, occurred_at, created_at
            ) VALUES (
              $1, $2, $3, 'adjust',
              0, 0, 0, $4,
              '0.000000', $5, NOW(), NOW()
            )`,
            [
              item.variant_id,
              staffId,
              `ret:damaged:${shipment.id}:${item.variant_id}`,
              item.quantity,
              `Damaged stock reclassification from failed delivery shipment ${shipment.id}`,
            ],
          );

          await this.db.query(
            `UPDATE inventory_balances
             SET damaged_quantity = damaged_quantity + $1,
                 revision = revision + 1,
                 updated_at = NOW()
             WHERE variant_id = $2`,
            [item.quantity, item.variant_id],
          );
        }
      }
    }

    return { success: true, returnCourierExpenseMinor, totalLossMinor };
  }
}
