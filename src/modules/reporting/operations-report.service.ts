import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';

export interface PackagingOrderItem {
  itemId: string;
  productId: string;
  variantId: string;
  productName: string;
  sku: string;
  options: Record<string, string>;
  quantity: number;
  unitPriceMinor: string;
  lineTotalMinor: string;
  primaryImageUrl: string | null;
}

export interface PackagingOrderCard {
  orderId: string;
  publicNumber: string;
  placedAt: string;
  fulfillmentStatus: string;
  paymentStatus: string;
  currency: string;
  payableMinor: string;
  deliveryMinor: string;
  recipientName: string;
  recipientPhone: string;
  shippingAddress: string;
  district: string;
  area: string;
  items: PackagingOrderItem[];
}

export interface ConsolidatedPackingItem {
  productId: string;
  variantId: string;
  productName: string;
  sku: string;
  options: Record<string, string>;
  primaryImageUrl: string | null;
  totalQuantity: number;
  orderCount: number;
}

export interface SupplierDemandItem {
  productId: string;
  variantId: string;
  productName: string;
  sku: string;
  options: Record<string, string>;
  categoryName: string | null;
  unfulfilledDemand: number;
  availableStock: number;
  reservedStock: number;
  additionalNeeded: number;
  weightedAverageCost: number;
  estimatedReorderCostMinor: string;
}

@Injectable()
export class OperationsReportService {
  private readonly logger = new Logger(OperationsReportService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Generates packaging sheet for orders in unfulfilled statuses ('confirmed', 'processing', etc.)
   */
  async getPackagingSheet(params: {
    status?: string;
    from?: string;
    to?: string;
  }): Promise<{ orders: PackagingOrderCard[]; totalOrders: number; totalItems: number }> {
    const statusFilter = params.status && params.status !== 'all' ? params.status : null;

    let query = `
      SELECT
        o.id AS order_id,
        o.public_number,
        o.placed_at,
        o.fulfillment_status,
        o.payment_status,
        o.currency,
        o.payable_minor,
        o.delivery_minor,
        oa.recipient_name,
        oa.phone_e164,
        oa.address_line,
        oa.district,
        oa.area,
        oi.id AS item_id,
        oi.product_id,
        oi.variant_id,
        oi.name_snapshot AS product_name,
        oi.sku_snapshot AS sku,
        oi.options_snapshot,
        oi.quantity,
        oi.unit_price_minor,
        oi.line_total_minor,
        (
          SELECT ma.image_url
          FROM product_media pm
          JOIN media_assets ma ON ma.id = pm.asset_id
          WHERE pm.product_id = oi.product_id AND pm.is_primary = true
          LIMIT 1
        ) AS primary_image_url
      FROM orders o
      LEFT JOIN order_addresses oa ON oa.order_id = o.id AND oa.kind = 'shipping'
      JOIN order_items oi ON oi.order_id = o.id
      WHERE o.fulfillment_status NOT IN ('cancelled', 'delivered')
    `;

    const args: any[] = [];
    if (statusFilter) {
      args.push(statusFilter);
      query += ` AND o.fulfillment_status = $${args.length}`;
    }
    if (params.from) {
      args.push(new Date(params.from));
      query += ` AND o.placed_at >= $${args.length}`;
    }
    if (params.to) {
      args.push(new Date(params.to));
      query += ` AND o.placed_at <= $${args.length}`;
    }

    query += ` ORDER BY o.placed_at ASC, oi.line_number ASC`;

    const result = await this.db.query(query, args);

    const ordersMap = new Map<string, PackagingOrderCard>();
    let totalItems = 0;

    for (const row of result.rows) {
      if (!ordersMap.has(row.order_id)) {
        ordersMap.set(row.order_id, {
          orderId: row.order_id,
          publicNumber: row.public_number,
          placedAt: row.placed_at ? new Date(row.placed_at).toISOString() : new Date().toISOString(),
          fulfillmentStatus: row.fulfillment_status,
          paymentStatus: row.payment_status,
          currency: row.currency,
          payableMinor: String(row.payable_minor ?? 0),
          deliveryMinor: String(row.delivery_minor ?? 0),
          recipientName: row.recipient_name ?? 'Customer',
          recipientPhone: row.phone_e164 ?? 'N/A',
          shippingAddress: row.address_line ?? '',
          district: row.district ?? '',
          area: row.area ?? '',
          items: [],
        });
      }

      const order = ordersMap.get(row.order_id)!;
      const qty = Number(row.quantity ?? 1);
      totalItems += qty;

      order.items.push({
        itemId: row.item_id,
        productId: row.product_id,
        variantId: row.variant_id,
        productName: row.product_name ?? 'Unknown Product',
        sku: row.sku ?? 'N/A',
        options: (row.options_snapshot && typeof row.options_snapshot === 'object') ? row.options_snapshot : {},
        quantity: qty,
        unitPriceMinor: String(row.unit_price_minor ?? 0),
        lineTotalMinor: String(row.line_total_minor ?? 0),
        primaryImageUrl: row.primary_image_url ?? null,
      });
    }

    const orders = Array.from(ordersMap.values());
    return {
      orders,
      totalOrders: orders.length,
      totalItems,
    };
  }

  /**
   * Consolidated packing list grouped by product variant
   */
  async getConsolidatedPackingList(params: {
    status?: string;
  }): Promise<{ items: ConsolidatedPackingItem[]; totalQuantity: number }> {
    const statusFilter = params.status && params.status !== 'all' ? params.status : null;

    let query = `
      SELECT
        oi.product_id,
        oi.variant_id,
        oi.name_snapshot AS product_name,
        oi.sku_snapshot AS sku,
        oi.options_snapshot,
        SUM(oi.quantity) AS total_quantity,
        COUNT(DISTINCT oi.order_id) AS order_count,
        (
          SELECT ma.image_url
          FROM product_media pm
          JOIN media_assets ma ON ma.id = pm.asset_id
          WHERE pm.product_id = oi.product_id AND pm.is_primary = true
          LIMIT 1
        ) AS primary_image_url
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      WHERE o.fulfillment_status NOT IN ('cancelled', 'delivered')
    `;

    const args: any[] = [];
    if (statusFilter) {
      args.push(statusFilter);
      query += ` AND o.fulfillment_status = $1`;
    }

    query += `
      GROUP BY oi.product_id, oi.variant_id, oi.name_snapshot, oi.sku_snapshot, oi.options_snapshot
      ORDER BY total_quantity DESC
    `;

    const result = await this.db.query(query, args);

    let totalQuantity = 0;
    const items: ConsolidatedPackingItem[] = result.rows.map((row) => {
      const qty = Number(row.total_quantity ?? 0);
      totalQuantity += qty;
      return {
        productId: row.product_id,
        variantId: row.variant_id,
        productName: row.product_name ?? 'Unknown Product',
        sku: row.sku ?? 'N/A',
        options: (row.options_snapshot && typeof row.options_snapshot === 'object') ? row.options_snapshot : {},
        primaryImageUrl: row.primary_image_url ?? null,
        totalQuantity: qty,
        orderCount: Number(row.order_count ?? 0),
      };
    });

    return {
      items,
      totalQuantity,
    };
  }

  /**
   * Supplier replenishment requirement calculation:
   * Additional Needed = MAX(0, Demand - Available Stock)
   */
  async getSupplierPurchaseDemand(): Promise<{
    items: SupplierDemandItem[];
    totalUnitsNeeded: number;
    totalEstimatedCostMinor: string;
  }> {
    const query = `
      WITH pending_demand AS (
        SELECT
          oi.variant_id,
          oi.product_id,
          oi.name_snapshot AS product_name,
          oi.sku_snapshot AS sku,
          oi.options_snapshot,
          SUM(oi.quantity) AS demand_quantity
        FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
        WHERE o.fulfillment_status IN ('confirmed', 'processing')
        GROUP BY oi.variant_id, oi.product_id, oi.name_snapshot, oi.sku_snapshot, oi.options_snapshot
      )
      SELECT
        pd.product_id,
        pd.variant_id,
        pd.product_name,
        pd.sku,
        pd.options_snapshot,
        COALESCE(c.name_i18n->>'en', c.name_i18n->>'bn') AS category_name,
        pd.demand_quantity,
        COALESCE(ib.sellable_on_hand, 0) AS sellable_on_hand,
        COALESCE(ib.reserved_quantity, 0) AS reserved_quantity,
        COALESCE(ib.weighted_average_cost, 0) AS weighted_average_cost
      FROM pending_demand pd
      LEFT JOIN inventory_balances ib ON ib.variant_id = pd.variant_id
      LEFT JOIN products p ON p.id = pd.product_id
      LEFT JOIN categories c ON c.id = p.primary_category_id
      ORDER BY pd.demand_quantity DESC
    `;

    const result = await this.db.query(query);

    let totalUnitsNeeded = 0;
    let totalEstimatedCostMinorBigInt = 0n;

    const items: SupplierDemandItem[] = result.rows.map((row) => {
      const demand = Number(row.demand_quantity ?? 0);
      const sellable = Number(row.sellable_on_hand ?? 0);
      const reserved = Number(row.reserved_quantity ?? 0);
      const needed = Math.max(0, demand - sellable);
      const avgCost = Number(row.weighted_average_cost ?? 0);
      const costMinor = BigInt(Math.round(needed * avgCost * 100));

      totalUnitsNeeded += needed;
      totalEstimatedCostMinorBigInt += costMinor;

      return {
        productId: row.product_id,
        variantId: row.variant_id,
        productName: row.product_name ?? 'Unknown Product',
        sku: row.sku ?? 'N/A',
        options: (row.options_snapshot && typeof row.options_snapshot === 'object') ? row.options_snapshot : {},
        categoryName: row.category_name ?? null,
        unfulfilledDemand: demand,
        availableStock: sellable,
        reservedStock: reserved,
        additionalNeeded: needed,
        weightedAverageCost: avgCost,
        estimatedReorderCostMinor: costMinor.toString(),
      };
    });

    return {
      items,
      totalUnitsNeeded,
      totalEstimatedCostMinor: totalEstimatedCostMinorBigInt.toString(),
    };
  }
}
