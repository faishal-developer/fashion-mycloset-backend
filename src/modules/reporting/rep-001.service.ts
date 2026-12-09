import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import type { AdminOrderSummary } from '../orders/orders.types.js';
import type {
  ResolvedOrderReportQuery,
  OrderReport,
  OrderReportTotals,
  InMemEligibleOrder,
} from './rep-001.types.js';

@Injectable()
export class OrderReportService {
  private readonly logger = new Logger(OrderReportService.name);

  // In-memory simulation store for testing & environments without Postgres
  private readonly memoryOrders = new Map<string, InMemEligibleOrder>();

  constructor(private readonly db: DatabaseService) {}

  clearMemory(): void {
    this.memoryOrders.clear();
  }

  seedMemoryOrder(order: InMemEligibleOrder): void {
    this.memoryOrders.set(order.id, order);
  }

  getMemoryOrders(): InMemEligibleOrder[] {
    return Array.from(this.memoryOrders.values());
  }

  /**
   * Generates the authoritative order report based on resolved query parameters.
   */
  async generateOrderReport(
    query: ResolvedOrderReportQuery,
  ): Promise<OrderReport> {
    const asOf = new Date().toISOString();

    if (this.db.isConfigured()) {
      return this.generateReportDb(query, asOf);
    }
    return this.generateReportMemory(query, asOf);
  }

  // ---------------------------------------------------------------------------
  // POSTGRESQL IMPLEMENTATION
  // ---------------------------------------------------------------------------

  private async generateReportDb(
    query: ResolvedOrderReportQuery,
    asOf: string,
  ): Promise<OrderReport> {
    const {
      dateBasis,
      startUtc,
      endUtc,
      startDateDhaka,
      endDateDhaka,
      fulfillmentStatus,
      paymentStatus,
      q,
      cursor,
      limit,
    } = query;

    const baseConditions: string[] = ['1=1'];
    const baseParams: any[] = [];
    let pIdx = 1;

    // 1. Date Basis condition
    if (dateBasis === 'placed') {
      baseConditions.push(
        `o.placed_at >= $${pIdx++} AND o.placed_at < $${pIdx++}`,
      );
      baseParams.push(startUtc, endUtc);
    } else if (dateBasis === 'delivered') {
      // Order delivered_at or shipment delivered_at falls within window
      baseConditions.push(`(
        (o.delivered_at >= $${pIdx} AND o.delivered_at < $${pIdx + 1}) OR
        EXISTS (
          SELECT 1 FROM shipments s
          WHERE s.order_id = o.id
            AND s.status = 'delivered'
            AND s.delivered_at >= $${pIdx}
            AND s.delivered_at < $${pIdx + 1}
        )
      )`);
      baseParams.push(startUtc, endUtc);
      pIdx += 2;
    } else if (dateBasis === 'collected') {
      // Payment attempt captured within window
      baseConditions.push(`EXISTS (
        SELECT 1 FROM payment_attempts pa
        WHERE pa.order_id = o.id
          AND pa.status IN ('captured', 'partially_captured')
          AND pa.captured_at >= $${pIdx}
          AND pa.captured_at < $${pIdx + 1}
      )`);
      baseParams.push(startUtc, endUtc);
      pIdx += 2;
    }

    // 2. Fulfillment status filter
    if (fulfillmentStatus) {
      baseConditions.push(`o.fulfillment_status = $${pIdx++}`);
      baseParams.push(fulfillmentStatus);
    }

    // 3. Payment status filter
    if (paymentStatus) {
      baseConditions.push(`o.payment_status = $${pIdx++}`);
      baseParams.push(paymentStatus);
    }

    // 4. Search query (order public number or recipient name/phone)
    if (q) {
      baseConditions.push(`(
        o.public_number ILIKE $${pIdx} OR
        EXISTS (
          SELECT 1 FROM order_addresses oa
          WHERE oa.order_id = o.id
            AND (oa.recipient_name ILIKE $${pIdx} OR oa.phone_e164 ILIKE $${pIdx})
        )
      )`);
      baseParams.push(`%${q}%`);
      pIdx++;
    }

    // -------------------------------------------------------------------------
    // A. Compute Totals (Independent Subqueries — STRICTLY NO CARTESIAN JOINS)
    // -------------------------------------------------------------------------
    const totalsSql = `
      WITH eligible_orders AS (
        SELECT o.id, o.payable_minor
        FROM orders o
        WHERE ${baseConditions.join(' AND ')}
      )
      SELECT
        (SELECT COUNT(DISTINCT id) FROM eligible_orders) AS order_count,
        (SELECT COALESCE(SUM(payable_minor), 0) FROM eligible_orders) AS payable_minor,
        (SELECT COALESCE(SUM(quantity), 0) FROM order_items WHERE order_id IN (SELECT id FROM eligible_orders)) AS units,
        (SELECT COALESCE(SUM(captured_minor), 0) FROM payment_attempts WHERE order_id IN (SELECT id FROM eligible_orders) AND status IN ('captured', 'partially_captured')) AS collected_minor,
        (SELECT COALESCE(SUM(total_minor), 0) FROM refunds WHERE order_id IN (SELECT id FROM eligible_orders) AND status = 'succeeded') AS refunded_minor;
    `;

    const totalsResult = await this.db.query<{
      order_count: string | number;
      payable_minor: string | number;
      units: string | number;
      collected_minor: string | number;
      refunded_minor: string | number;
    }>(totalsSql, baseParams);

    const tRow = totalsResult.rows[0] ?? {
      order_count: 0,
      payable_minor: 0,
      units: 0,
      collected_minor: 0,
      refunded_minor: 0,
    };

    const totals: OrderReportTotals = {
      orderCount: Number(tRow.order_count ?? 0),
      units: Number(tRow.units ?? 0),
      payableMinor: String(tRow.payable_minor ?? 0),
      collectedMinor: String(tRow.collected_minor ?? 0),
      refundedMinor: String(tRow.refunded_minor ?? 0),
    };

    // -------------------------------------------------------------------------
    // B. Paged Rows Query (AdminOrderSummary[])
    // -------------------------------------------------------------------------
    const rowConditions = [...baseConditions];
    const rowParams = [...baseParams];

    const dateSortField =
      dateBasis === 'delivered'
        ? 'COALESCE(o.delivered_at, o.placed_at)'
        : dateBasis === 'collected'
          ? 'o.placed_at'
          : 'o.placed_at';

    // Decode cursor if provided
    let lastSortValue: string | null = null;
    let lastId: string | null = null;
    if (cursor) {
      try {
        const decoded = JSON.parse(
          Buffer.from(cursor, 'base64url').toString('utf8'),
        );
        if (decoded && decoded.id) {
          lastSortValue = decoded.sortValue;
          lastId = decoded.id;
        }
      } catch {
        // Ignore malformed cursor, start from beginning
      }
    }

    if (lastSortValue && lastId) {
      rowConditions.push(`(${dateSortField}, o.id) < ($${pIdx++}, $${pIdx++})`);
      rowParams.push(lastSortValue, lastId);
    }

    rowParams.push(limit + 1);

    const rowsSql = `
      SELECT o.id, o.public_number, o.customer_id, o.placed_as_guest,
             o.fulfillment_status, o.payment_status, o.payable_minor,
             o.currency, o.placed_at, o.revision,
             ${dateSortField} AS basis_timestamp,
             COALESCE((SELECT SUM(quantity) FROM order_items WHERE order_id = o.id), 0) AS item_count,
             COALESCE(
               (SELECT recipient_name FROM order_addresses WHERE order_id = o.id AND kind = 'shipping' LIMIT 1),
               'Guest'
             ) AS customer_display_name
      FROM orders o
      WHERE ${rowConditions.join(' AND ')}
      ORDER BY ${dateSortField} DESC, o.id DESC
      LIMIT $${pIdx};
    `;

    const rowsResult = await this.db.query<{
      id: string;
      public_number: string;
      customer_id: string | null;
      placed_as_guest: boolean;
      fulfillment_status: string;
      payment_status: string;
      payable_minor: string | number;
      currency: 'BDT';
      placed_at: Date | string;
      basis_timestamp: Date | string;
      revision: string | number;
      item_count: string | number;
      customer_display_name: string;
    }>(rowsSql, rowParams);

    const rawRows = rowsResult.rows;
    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows[pageRows.length - 1];
      const sortVal =
        typeof lastRow.basis_timestamp === 'string'
          ? lastRow.basis_timestamp
          : lastRow.basis_timestamp.toISOString();

      nextCursor = Buffer.from(
        JSON.stringify({ id: lastRow.id, sortValue: sortVal }),
        'utf8',
      ).toString('base64url');
    }

    const rows: AdminOrderSummary[] = pageRows.map((r) => ({
      id: r.id,
      publicNumber: r.public_number,
      customerDisplayName: r.customer_display_name,
      customerId: r.customer_id,
      placedAsGuest: Boolean(r.placed_as_guest),
      fulfillmentStatus: r.fulfillment_status,
      paymentStatus: r.payment_status,
      itemCount: Number(r.item_count ?? 0),
      payableMinor: String(r.payable_minor ?? 0),
      currency: 'BDT',
      placedAt:
        typeof r.placed_at === 'string'
          ? r.placed_at
          : r.placed_at.toISOString(),
      revision: r.revision,
    }));

    return {
      basis: dateBasis,
      period: {
        from: startUtc.toISOString(),
        to: endUtc.toISOString(),
        startDateDhaka,
        endDateDhaka,
        timezone: 'Asia/Dhaka',
        basis: dateBasis,
      },
      asOf,
      totals,
      rows,
      pagination: {
        nextCursor,
        hasMore,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // IN-MEMORY ENGINE
  // ---------------------------------------------------------------------------

  private generateReportMemory(
    query: ResolvedOrderReportQuery,
    asOf: string,
  ): OrderReport {
    const {
      dateBasis,
      startUtc,
      endUtc,
      startDateDhaka,
      endDateDhaka,
      fulfillmentStatus,
      paymentStatus,
      q,
      cursor,
      limit,
    } = query;

    const startMs = startUtc.getTime();
    const endMs = endUtc.getTime();

    // 1. Filter matching orders
    const all = Array.from(this.memoryOrders.values());
    const eligible = all.filter((order) => {
      // Date basis filter
      let candidateDateStr: string | null = null;
      if (dateBasis === 'placed') {
        candidateDateStr = order.placedAt;
      } else if (dateBasis === 'delivered') {
        candidateDateStr = order.deliveredAt;
      } else if (dateBasis === 'collected') {
        candidateDateStr = order.collectedAt;
      }

      if (!candidateDateStr) {
        return false;
      }

      const orderMs = new Date(candidateDateStr).getTime();
      if (orderMs < startMs || orderMs >= endMs) {
        return false;
      }

      // Fulfillment status filter
      if (fulfillmentStatus && order.fulfillmentStatus !== fulfillmentStatus) {
        return false;
      }

      // Payment status filter
      if (paymentStatus && order.paymentStatus !== paymentStatus) {
        return false;
      }

      // Search query filter
      if (q) {
        const lowerQ = q.toLowerCase();
        const matchesPublic = order.publicNumber.toLowerCase().includes(lowerQ);
        const matchesName = order.shippingRecipientName
          ?.toLowerCase()
          .includes(lowerQ);
        const matchesPhone = order.shippingPhone
          ?.toLowerCase()
          .includes(lowerQ);
        if (!matchesPublic && !matchesName && !matchesPhone) {
          return false;
        }
      }

      return true;
    });

    // 2. Compute Totals (Strictly distinct orders, zero Cartesian multiplication)
    let totalUnits = 0;
    let totalPayable = 0n;
    let totalCollected = 0n;
    let totalRefunded = 0n;

    for (const ord of eligible) {
      totalUnits += ord.units;
      totalPayable += BigInt(ord.payableMinor);
      totalCollected += BigInt(ord.collectedMinor);
      totalRefunded += BigInt(ord.refundedMinor);
    }

    const totals: OrderReportTotals = {
      orderCount: eligible.length,
      units: totalUnits,
      payableMinor: totalPayable.toString(),
      collectedMinor: totalCollected.toString(),
      refundedMinor: totalRefunded.toString(),
    };

    // 3. Sort deterministically (dateBasis timestamp DESC, ID DESC)
    eligible.sort((a, b) => {
      const getTimestamp = (ord: InMemEligibleOrder): number => {
        if (dateBasis === 'delivered' && ord.deliveredAt) {
          return new Date(ord.deliveredAt).getTime();
        }
        if (dateBasis === 'collected' && ord.collectedAt) {
          return new Date(ord.collectedAt).getTime();
        }
        return new Date(ord.placedAt).getTime();
      };

      const diff = getTimestamp(b) - getTimestamp(a);
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    // 4. Cursor Pagination
    let startIndex = 0;
    if (cursor) {
      try {
        const decoded = JSON.parse(
          Buffer.from(cursor, 'base64url').toString('utf8'),
        );
        if (decoded && decoded.id) {
          const foundIdx = eligible.findIndex((o) => o.id === decoded.id);
          if (foundIdx !== -1) {
            startIndex = foundIdx + 1;
          }
        }
      } catch {
        // Fallback to start
      }
    }

    const paged = eligible.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < eligible.length;

    let nextCursor: string | null = null;
    if (hasMore && paged.length > 0) {
      const lastRow = paged[paged.length - 1];
      const sortVal =
        dateBasis === 'delivered' && lastRow.deliveredAt
          ? lastRow.deliveredAt
          : dateBasis === 'collected' && lastRow.collectedAt
            ? lastRow.collectedAt
            : lastRow.placedAt;

      nextCursor = Buffer.from(
        JSON.stringify({ id: lastRow.id, sortValue: sortVal }),
        'utf8',
      ).toString('base64url');
    }

    const rows: AdminOrderSummary[] = paged.map((o) => ({
      id: o.id,
      publicNumber: o.publicNumber,
      customerDisplayName: o.customerDisplayName ?? 'Guest',
      customerId: o.customerId,
      placedAsGuest: o.placedAsGuest,
      fulfillmentStatus: o.fulfillmentStatus,
      paymentStatus: o.paymentStatus,
      itemCount: o.itemCount,
      payableMinor: o.payableMinor,
      currency: 'BDT',
      placedAt: o.placedAt,
      revision: o.revision,
    }));

    return {
      basis: dateBasis,
      period: {
        from: startUtc.toISOString(),
        to: endUtc.toISOString(),
        startDateDhaka,
        endDateDhaka,
        timezone: 'Asia/Dhaka',
        basis: dateBasis,
      },
      asOf,
      totals,
      rows,
      pagination: {
        nextCursor,
        hasMore,
      },
    };
  }
}
