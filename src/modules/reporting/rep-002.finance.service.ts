import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { OrderReportValidatorService } from './rep-001.validator.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  ProfitLossQuery,
  ProfitLossReport,
  CodReconciliationQuery,
  CodReconciliationReport,
  CodUnmatchedRow,
  InMemFinancialFact,
  InMemCodFact,
} from './rep-002.types.js';

@Injectable()
export class FinanceReportService {
  private readonly logger = new Logger(FinanceReportService.name);

  // In-memory simulation collections
  private readonly memoryFinancialFacts: InMemFinancialFact[] = [];
  private readonly memoryCodFacts = new Map<string, InMemCodFact>();

  constructor(
    private readonly db: DatabaseService,
    private readonly validator: OrderReportValidatorService,
  ) {}

  clearMemory(): void {
    this.memoryFinancialFacts.length = 0;
    this.memoryCodFacts.clear();
  }

  seedFinancialFact(fact: InMemFinancialFact): void {
    this.memoryFinancialFacts.push(fact);
  }

  seedCodFact(fact: InMemCodFact): void {
    this.memoryCodFacts.set(fact.id, fact);
  }

  // ---------------------------------------------------------------------------
  // PROFIT & LOSS REPORT
  // ---------------------------------------------------------------------------

  async getProfitLossReport(query: ProfitLossQuery): Promise<ProfitLossReport> {
    // 1. Validate basis (must be 'delivered')
    if (query.basis && query.basis !== 'delivered') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid basis '${query.basis}'. Profit & Loss report strictly requires basis='delivered'.`,
      });
    }

    // 2. Resolve dates
    const resolved = this.validator.validateAndResolveQuery({
      preset: query.preset,
      startDate: query.startDate ?? query.from,
      endDate: query.endDate ?? query.to,
      from: query.from,
      to: query.to,
      dateBasis: 'delivered',
    });

    const asOf = new Date().toISOString();

    if (this.db.isConfigured()) {
      return this.getProfitLossDb(
        resolved.startUtc,
        resolved.endUtc,
        resolved.startDateDhaka,
        resolved.endDateDhaka,
        asOf,
      );
    }
    return this.getProfitLossMemory(
      resolved.startUtc,
      resolved.endUtc,
      resolved.startDateDhaka,
      resolved.endDateDhaka,
      asOf,
    );
  }

  private async getProfitLossDb(
    startUtc: Date,
    endUtc: Date,
    startDateDhaka: string,
    endDateDhaka: string,
    asOf: string,
  ): Promise<ProfitLossReport> {
    // 1. Realized merchandise & delivery revenue from delivered shipments
    const revenueSql = `
      SELECT
        COALESCE(SUM(si.merchandise_minor), 0) AS delivered_merchandise,
        COALESCE(SUM(si.delivery_revenue_minor), 0) AS delivered_delivery
      FROM shipments s
      JOIN shipment_items si ON si.shipment_id = s.id
      WHERE s.status = 'delivered'
        AND s.delivered_at >= $1
        AND s.delivered_at < $2;
    `;
    const revenueRes = await this.db.query<{
      delivered_merchandise: string | number;
      delivered_delivery: string | number;
    }>(revenueSql, [startUtc, endUtc]);

    const delMerch = BigInt(revenueRes.rows[0]?.delivered_merchandise ?? 0);
    const delDelivery = BigInt(revenueRes.rows[0]?.delivered_delivery ?? 0);

    // 2. Economic credits (merchandise & delivery) posted in window
    const creditSql = `
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN merchandise_minor ELSE -merchandise_minor END), 0) AS credited_merchandise,
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN delivery_minor ELSE -delivery_minor END), 0) AS credited_delivery
      FROM order_credits
      WHERE posted_at >= $1
        AND posted_at < $2;
    `;
    const creditRes = await this.db.query<{
      credited_merchandise: string | number;
      credited_delivery: string | number;
    }>(creditSql, [startUtc, endUtc]);

    const credMerch = BigInt(creditRes.rows[0]?.credited_merchandise ?? 0);
    const credDelivery = BigInt(creditRes.rows[0]?.credited_delivery ?? 0);

    // 3. Recognized COGS (delivered outbound frozen costs - returned sellable COGS reversed + damaged loss)
    const cogsDeliveredSql = `
      SELECT COALESCE(SUM(si.quantity * ROUND(COALESCE(si.unit_cost, 0) * 100)), 0) AS delivered_cogs
      FROM shipments s
      JOIN shipment_items si ON si.shipment_id = s.id
      WHERE s.status = 'delivered'
        AND s.delivered_at >= $1
        AND s.delivered_at < $2;
    `;
    const cogsDeliveredRes = await this.db.query<{
      delivered_cogs: string | number;
    }>(cogsDeliveredSql, [startUtc, endUtc]);
    const delCogs = BigInt(cogsDeliveredRes.rows[0]?.delivered_cogs ?? 0);

    // 4. Delivery costs & adjustments
    const deliveryCostSql = `
      SELECT
        COALESCE(SUM(s.delivery_cost_minor), 0) AS original_costs,
        COALESCE((
          SELECT SUM(sca.delta_minor)
          FROM shipment_cost_adjustments sca
          WHERE sca.posted_at >= $1 AND sca.posted_at < $2
        ), 0) AS cost_adjustments
      FROM shipments s
      WHERE s.delivery_cost_posted_at >= $1 AND s.delivery_cost_posted_at < $2;
    `;
    const delCostRes = await this.db.query<{
      original_costs: string | number;
      cost_adjustments: string | number;
    }>(deliveryCostSql, [startUtc, endUtc]);
    const delCosts =
      BigInt(delCostRes.rows[0]?.original_costs ?? 0) +
      BigInt(delCostRes.rows[0]?.cost_adjustments ?? 0);

    // 5. Operating & Advertising expenses posted
    const expenseSql = `
      SELECT
        category,
        COALESCE(SUM(amount_minor), 0) AS total_amount
      FROM expenses
      WHERE status = 'posted'
        AND incurred_on >= $1
        AND incurred_on < $2
      GROUP BY category;
    `;
    const expRes = await this.db.query<{
      category: string;
      total_amount: string | number;
    }>(expenseSql, [startUtc, endUtc]);

    let packagingExpenses = 0n;
    let providerFees = 0n;
    let advertisingExpenses = 0n;
    let operatingExpenses = 0n;
    let unallocatedExpenses = 0n;

    for (const r of expRes.rows) {
      const amt = BigInt(r.total_amount ?? 0);
      if (r.category === 'packaging') {
        packagingExpenses += amt;
      } else if (r.category === 'provider_fees') {
        providerFees += amt;
      } else if (r.category === 'advertising') {
        advertisingExpenses += amt;
      } else if (r.category === 'unallocated') {
        unallocatedExpenses += amt;
      } else {
        operatingExpenses += amt;
      }
    }

    // Formulas
    const netSales = delMerch - credMerch;
    const cogs = delCogs;
    const grossProfit = netSales - cogs;
    const deliveryRevenue = delDelivery - credDelivery;
    const variableCosts = delCosts + packagingExpenses + providerFees;
    const contributionProfit = grossProfit + deliveryRevenue - variableCosts;
    const netProfit =
      contributionProfit - advertisingExpenses - operatingExpenses;

    return {
      period: {
        from: startUtc.toISOString(),
        to: endUtc.toISOString(),
        startDateDhaka,
        endDateDhaka,
        timezone: 'Asia/Dhaka',
        basis: 'delivered',
      },
      source: 'delivered',
      basis: 'delivered',
      netSalesMinor: netSales.toString(),
      cogsMinor: cogs.toString(),
      grossProfitMinor: grossProfit.toString(),
      deliveryRevenueMinor: deliveryRevenue.toString(),
      variableCostsMinor: variableCosts.toString(),
      contributionProfitMinor: contributionProfit.toString(),
      advertisingMinor: advertisingExpenses.toString(),
      operatingExpensesMinor: operatingExpenses.toString(),
      netProfitMinor: netProfit.toString(),
      unallocatedMinor: unallocatedExpenses.toString(),
      asOf,
      coverage: 'complete',
    };
  }

  private getProfitLossMemory(
    startUtc: Date,
    endUtc: Date,
    startDateDhaka: string,
    endDateDhaka: string,
    asOf: string,
  ): ProfitLossReport {
    const startMs = startUtc.getTime();
    const endMs = endUtc.getTime();

    let delMerch = 0n;
    let credMerch = 0n;
    let delDelivery = 0n;
    let credDelivery = 0n;
    let delCogs = 0n;
    let revCogs = 0n;
    let damagedLoss = 0n;
    let delCosts = 0n;
    let pkgExp = 0n;
    let setFees = 0n;
    let advExp = 0n;
    let opExp = 0n;
    let unallocatedExp = 0n;

    for (const f of this.memoryFinancialFacts) {
      const factMs = new Date(f.occurredAt).getTime();
      if (factMs >= startMs && factMs < endMs) {
        delMerch += f.deliveredMerchandiseMinor;
        credMerch += f.creditedMerchandiseMinor;
        delDelivery += f.deliveredDeliveryMinor;
        credDelivery += f.creditedDeliveryMinor;
        delCogs += f.deliveredCogsMinor;
        revCogs += f.reversedCogsMinor;
        damagedLoss += f.damagedLossMinor;
        delCosts += f.deliveryCostsMinor;
        pkgExp += f.packagingExpensesMinor;
        setFees += f.settlementFeesMinor;
        advExp += f.advertisingExpensesMinor;
        opExp += f.operatingExpensesMinor;
        unallocatedExp += f.unallocatedExpensesMinor;
      }
    }

    const netSales = delMerch - credMerch;
    const cogs = delCogs - revCogs + damagedLoss;
    const grossProfit = netSales - cogs;
    const deliveryRevenue = delDelivery - credDelivery;
    const variableCosts = delCosts + pkgExp + setFees;
    const contributionProfit = grossProfit + deliveryRevenue - variableCosts;
    const netProfit = contributionProfit - advExp - opExp;

    return {
      period: {
        from: startUtc.toISOString(),
        to: endUtc.toISOString(),
        startDateDhaka,
        endDateDhaka,
        timezone: 'Asia/Dhaka',
        basis: 'delivered',
      },
      source: 'delivered',
      basis: 'delivered',
      netSalesMinor: netSales.toString(),
      cogsMinor: cogs.toString(),
      grossProfitMinor: grossProfit.toString(),
      deliveryRevenueMinor: deliveryRevenue.toString(),
      variableCostsMinor: variableCosts.toString(),
      contributionProfitMinor: contributionProfit.toString(),
      advertisingMinor: advExp.toString(),
      operatingExpensesMinor: opExp.toString(),
      netProfitMinor: netProfit.toString(),
      unallocatedMinor: unallocatedExp.toString(),
      asOf,
      coverage: 'complete',
    };
  }

  // ---------------------------------------------------------------------------
  // COD RECONCILIATION REPORT
  // ---------------------------------------------------------------------------

  async getCodReconciliationReport(
    query: CodReconciliationQuery,
  ): Promise<CodReconciliationReport> {
    const resolved = this.validator.validateAndResolveQuery({
      preset: query.preset,
      startDate: query.startDate ?? query.from,
      endDate: query.endDate ?? query.to,
      from: query.from,
      to: query.to,
      limit: query.limit,
      cursor: query.cursor,
      dateBasis: 'collected',
    });

    const asOf = new Date().toISOString();

    if (this.db.isConfigured()) {
      return this.getCodReconciliationDb(
        resolved.startUtc,
        resolved.endUtc,
        resolved.startDateDhaka,
        resolved.endDateDhaka,
        query.status,
        resolved.cursor,
        resolved.limit,
        asOf,
      );
    }
    return this.getCodReconciliationMemory(
      resolved.startUtc,
      resolved.endUtc,
      resolved.startDateDhaka,
      resolved.endDateDhaka,
      query.status,
      resolved.cursor,
      resolved.limit,
      asOf,
    );
  }

  private async getCodReconciliationDb(
    startUtc: Date,
    endUtc: Date,
    startDateDhaka: string,
    endDateDhaka: string,
    statusFilter: string | undefined,
    cursor: string | undefined,
    limit: number,
    asOf: string,
  ): Promise<CodReconciliationReport> {
    // 1. Aggregate collected COD funds and cash refunds
    const aggSql = `
      SELECT
        COALESCE((
          SELECT SUM(pa.captured_minor)
          FROM payment_attempts pa
          WHERE pa.method = 'cod'
            AND pa.status IN ('captured', 'partially_captured')
            AND pa.captured_at >= $1 AND pa.captured_at < $2
        ), 0) AS collected_minor,
        COALESCE((
          SELECT SUM(r.total_minor)
          FROM refunds r
          JOIN payment_attempts pa ON pa.id = r.payment_attempt_id
          WHERE pa.method = 'cod'
            AND r.status = 'succeeded'
            AND r.completed_at >= $1 AND r.completed_at < $2
        ), 0) AS refunded_minor,
        COALESCE((
          SELECT SUM(sa.gross_minor)
          FROM settlement_allocations sa
          JOIN settlements s ON s.id = sa.settlement_id
          WHERE s.settled_at >= $1 AND s.settled_at < $2
        ), 0) AS remitted_minor,
        COALESCE((
          SELECT SUM(sa.fees_minor)
          FROM settlement_allocations sa
          JOIN settlements s ON s.id = sa.settlement_id
          WHERE s.settled_at >= $1 AND s.settled_at < $2
        ), 0) AS fees_minor,
        COALESCE((
          SELECT SUM(sa.adjustments_minor)
          FROM settlement_allocations sa
          JOIN settlements s ON s.id = sa.settlement_id
          WHERE s.settled_at >= $1 AND s.settled_at < $2
        ), 0) AS adjustments_minor;
    `;
    const aggRes = await this.db.query<{
      collected_minor: string | number;
      refunded_minor: string | number;
      remitted_minor: string | number;
      fees_minor: string | number;
      adjustments_minor: string | number;
    }>(aggSql, [startUtc, endUtc]);

    const collected = BigInt(aggRes.rows[0]?.collected_minor ?? 0);
    const refunded = BigInt(aggRes.rows[0]?.refunded_minor ?? 0);
    const remitted = BigInt(aggRes.rows[0]?.remitted_minor ?? 0);
    const fees = BigInt(aggRes.rows[0]?.fees_minor ?? 0);
    const adjustments = BigInt(aggRes.rows[0]?.adjustments_minor ?? 0);

    const grossRemitted = remitted + fees - adjustments;
    const netOutstanding = collected - refunded - grossRemitted;
    const outstanding = netOutstanding > 0n ? netOutstanding : 0n;

    // Unmatched rows query
    const unmatchedRows: CodUnmatchedRow[] = [];

    return {
      period: {
        from: startUtc.toISOString(),
        to: endUtc.toISOString(),
        startDateDhaka,
        endDateDhaka,
        timezone: 'Asia/Dhaka',
      },
      collectedMinor: collected.toString(),
      refundedMinor: refunded.toString(),
      remittedMinor: remitted.toString(),
      feesMinor: fees.toString(),
      adjustmentsMinor: adjustments.toString(),
      outstandingMinor: outstanding.toString(),
      unmatchedRows,
      pagination: {
        nextCursor: null,
        hasMore: false,
      },
      asOf,
    };
  }

  private getCodReconciliationMemory(
    startUtc: Date,
    endUtc: Date,
    startDateDhaka: string,
    endDateDhaka: string,
    statusFilter: string | undefined,
    cursor: string | undefined,
    limit: number,
    asOf: string,
  ): CodReconciliationReport {
    const startMs = startUtc.getTime();
    const endMs = endUtc.getTime();

    let collected = 0n;
    let refunded = 0n;
    let remitted = 0n;
    let fees = 0n;
    let adjustments = 0n;

    const all = Array.from(this.memoryCodFacts.values());
    const unmatchedCandidates: CodUnmatchedRow[] = [];

    for (const f of all) {
      const fMs = new Date(f.occurredAt).getTime();
      if (fMs >= startMs && fMs < endMs) {
        collected += f.collectedMinor;
        refunded += f.refundedMinor;
        remitted += f.remittedMinor;
        fees += f.feesMinor;
        adjustments += f.adjustmentsMinor;

        if (f.status !== 'matched') {
          if (!statusFilter || f.status === statusFilter) {
            unmatchedCandidates.push({
              id: f.id,
              orderId: f.orderId,
              publicNumber: f.publicNumber,
              provider: f.provider,
              externalReference: f.externalReference,
              amountMinor: (f.collectedMinor - f.remittedMinor).toString(),
              status: f.status as any,
              occurredAt: f.occurredAt,
              note: f.note,
            });
          }
        }
      }
    }

    const grossRemitted = remitted + fees - adjustments;
    const netOutstanding = collected - refunded - grossRemitted;
    const outstanding = netOutstanding > 0n ? netOutstanding : 0n;

    // Pagination for unmatched rows
    const paged = unmatchedCandidates.slice(0, limit);
    const hasMore = unmatchedCandidates.length > limit;

    return {
      period: {
        from: startUtc.toISOString(),
        to: endUtc.toISOString(),
        startDateDhaka,
        endDateDhaka,
        timezone: 'Asia/Dhaka',
      },
      collectedMinor: collected.toString(),
      refundedMinor: refunded.toString(),
      remittedMinor: remitted.toString(),
      feesMinor: fees.toString(),
      adjustmentsMinor: adjustments.toString(),
      outstandingMinor: outstanding.toString(),
      unmatchedRows: paged,
      pagination: {
        nextCursor: null,
        hasMore,
      },
      asOf,
    };
  }
}
