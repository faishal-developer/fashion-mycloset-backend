import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { OrderReportValidatorService } from './rep-001.validator.service.js';
import { OrderReportService } from './rep-001.service.js';
import { FinanceReportService } from './rep-002.finance.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  DashboardView,
  DashboardOrdersWidget,
  DashboardRevenueWidget,
} from './rep-003.types.js';

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  // In-memory test state
  private memoryLowStockCount = 3;
  private memoryUnreadConversations = 2;
  private memoryNewProductRequests = 1;

  constructor(
    private readonly db: DatabaseService,
    private readonly validator: OrderReportValidatorService,
    private readonly orderReportService: OrderReportService,
    private readonly financeReportService: FinanceReportService,
  ) {}

  setMemoryCounts(counts: {
    lowStock?: number;
    unreadConversations?: number;
    newProductRequests?: number;
  }): void {
    if (counts.lowStock !== undefined)
      this.memoryLowStockCount = counts.lowStock;
    if (counts.unreadConversations !== undefined)
      this.memoryUnreadConversations = counts.unreadConversations;
    if (counts.newProductRequests !== undefined)
      this.memoryNewProductRequests = counts.newProductRequests;
  }

  async getDashboard(
    rawQuery: Record<string, unknown>,
    authority: EffectiveStaffAuthority,
  ): Promise<DashboardView> {
    const resolved = this.validator.validateAndResolveQuery({
      preset: rawQuery.preset ?? 'today',
      startDate: rawQuery.startDate ?? rawQuery.from,
      endDate: rawQuery.endDate ?? rawQuery.to,
      from: rawQuery.from,
      to: rawQuery.to,
    });

    const now = new Date();
    const asOf = now.toISOString();

    const period = {
      from: resolved.startUtc.toISOString(),
      to: resolved.endUtc.toISOString(),
      timezone: 'Asia/Dhaka' as const,
    };

    // 1. Orders Widget (Requires reports.view or orders.view)
    let ordersWidget: DashboardOrdersWidget | null = null;
    if (
      authority.hasPermission('reports.view') ||
      authority.hasPermission('orders.view')
    ) {
      const orderReport =
        await this.orderReportService.generateOrderReport(resolved);
      ordersWidget = {
        orderCount: orderReport.totals.orderCount,
        units: orderReport.totals.units,
        payableMinor: orderReport.totals.payableMinor,
      };
    }

    // 2. Revenue & Contribution Widgets (Requires finance.view)
    let revenueWidget: DashboardRevenueWidget | null = null;
    let netContribution: string | null = null;
    if (authority.hasPermission('finance.view')) {
      const pnl = await this.financeReportService.getProfitLossReport({
        from: resolved.startUtc.toISOString(),
        to: resolved.endUtc.toISOString(),
        basis: 'delivered',
      });
      revenueWidget = {
        netSalesMinor: pnl.netSalesMinor,
        grossProfitMinor: pnl.grossProfitMinor,
      };
      netContribution = pnl.contributionProfitMinor;
    }

    // 3. Low Stock Count (Requires inventory.view)
    let lowStockCount: number | null = null;
    if (authority.hasPermission('inventory.view')) {
      if (this.db.isConfigured()) {
        const res = await this.db.query<{ count: string | number }>(
          `SELECT COUNT(*) AS count FROM inventory_balances WHERE sellable_on_hand <= 5;`,
        );
        lowStockCount = Number(res.rows[0]?.count ?? 0);
      } else {
        lowStockCount = this.memoryLowStockCount;
      }
    }

    // 4. Unread Conversations (Requires support.view or messages.view)
    let unreadConversations: number | null = null;
    if (
      authority.hasPermission('support.view') ||
      authority.hasPermission('messages.view')
    ) {
      if (this.db.isConfigured()) {
        const res = await this.db.query<{ count: string | number }>(
          `SELECT COUNT(*) AS count FROM messages WHERE read_at IS NULL AND sender_kind IN ('customer', 'guest');`,
        );
        unreadConversations = Number(res.rows[0]?.count ?? 0);
      } else {
        unreadConversations = this.memoryUnreadConversations;
      }
    }

    // 5. New Product Requests (Requires catalog.view)
    let newProductRequests: number | null = null;
    if (authority.hasPermission('catalog.view')) {
      if (this.db.isConfigured()) {
        const res = await this.db.query<{ count: string | number }>(
          `SELECT COUNT(*) AS count FROM product_requests WHERE status = 'pending';`,
        );
        newProductRequests = Number(res.rows[0]?.count ?? 0);
      } else {
        newProductRequests = this.memoryNewProductRequests;
      }
    }

    // 6. Warnings
    const warnings: string[] = [];
    if (lowStockCount !== null && lowStockCount > 0) {
      warnings.push(
        `${lowStockCount} items currently below safety stock threshold.`,
      );
    }

    return {
      period,
      transactionalAsOf: asOf,
      summaryAsOf: asOf,
      orders: ordersWidget,
      revenue: revenueWidget,
      netContribution,
      lowStockCount,
      unreadConversations,
      newProductRequests,
      warnings,
    };
  }
}
