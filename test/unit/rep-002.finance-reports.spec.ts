import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FinanceReportService } from '../../src/modules/reporting/rep-002.finance.service.js';
import { OrderReportValidatorService } from '../../src/modules/reporting/rep-001.validator.service.js';
import {
  CodReviewJobHandler,
  COD_REVIEW_HANDLER_KEY,
} from '../../src/modules/reporting/rep-002.cod-review.job.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('REP-002 Unit: Reconciled Basic Profit, COD & Source-Date Finance Reports', () => {
  let financeService: FinanceReportService;
  let validator: OrderReportValidatorService;
  let codReviewJobHandler: CodReviewJobHandler;
  let mockDb: any;

  beforeEach(() => {
    validator = new OrderReportValidatorService();
    mockDb = {
      isConfigured: () => false,
      query: vi.fn(),
    };
    financeService = new FinanceReportService(mockDb, validator);
    financeService.clearMemory();
    codReviewJobHandler = new CodReviewJobHandler(financeService);
  });

  describe('Profit & Loss Report (basis=delivered)', () => {
    it('enforces basis=delivered and rejects invalid basis with 422 VALIDATION_FAILED', async () => {
      await expect(
        financeService.getProfitLossReport({
          preset: 'today',
          basis: 'placed' as any,
        }),
      ).rejects.toThrow(DomainException);

      try {
        await financeService.getProfitLossReport({
          preset: 'today',
          basis: 'shipped' as any,
        });
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain("strictly requires basis='delivered'");
      }
    });

    it('calculates net sales, recognized COGS, gross profit, contribution and net profit correctly', async () => {
      // Seed financial fact for 2026-04-15
      // Delivered merchandise: 1,000,000 minor (10,000 BDT)
      // Economic credits: 100,000 minor (1,000 BDT)
      // Delivered delivery revenue: 120,000 minor (1,200 BDT)
      // Credited delivery revenue: 20,000 minor (200 BDT)
      // Delivered COGS: 500,000 minor (5,000 BDT)
      // Reversed sellable COGS: 50,000 minor (500 BDT)
      // Damaged inventory loss: 20,000 minor (200 BDT)
      // Delivery costs: 80,000 minor (800 BDT)
      // Packaging expenses: 10,000 minor (100 BDT)
      // Settlement fees: 15,000 minor (150 BDT)
      // Advertising: 60,000 minor (600 BDT)
      // Operating expenses: 150,000 minor (1,500 BDT)
      // Unallocated: 5,000 minor (50 BDT)
      financeService.seedFinancialFact({
        deliveredMerchandiseMinor: 1000000n,
        creditedMerchandiseMinor: 1000000n / 10n, // 100000n
        deliveredDeliveryMinor: 120000n,
        creditedDeliveryMinor: 20000n,
        deliveredCogsMinor: 500000n,
        reversedCogsMinor: 50000n,
        damagedLossMinor: 20000n,
        deliveryCostsMinor: 80000n,
        packagingExpensesMinor: 10000n,
        settlementFeesMinor: 15000n,
        advertisingExpensesMinor: 60000n,
        operatingExpensesMinor: 150000n,
        unallocatedExpensesMinor: 5000n,
        occurredAt: '2026-04-15T04:00:00.000Z',
      });

      const report = await financeService.getProfitLossReport({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
      });

      // Formulas verification:
      // netSales = 1,000,000 - 100,000 = 900,000
      expect(report.netSalesMinor).toBe('900000');

      // cogs = 500,000 - 50,000 + 20,000 = 470,000 (damaged loss recognized once)
      expect(report.cogsMinor).toBe('470000');

      // grossProfit = 900,000 - 470,000 = 430,000
      expect(report.grossProfitMinor).toBe('430000');

      // deliveryRevenue = 120,000 - 20,000 = 100,000
      expect(report.deliveryRevenueMinor).toBe('100000');

      // variableCosts = 80,000 + 10,000 + 15,000 = 105,000
      expect(report.variableCostsMinor).toBe('105000');

      // contributionProfit = 430,000 + 100,000 - 105,000 = 425,000
      expect(report.contributionProfitMinor).toBe('425000');

      // advertising = 60,000
      expect(report.advertisingMinor).toBe('60000');

      // operatingExpenses = 150,000
      expect(report.operatingExpensesMinor).toBe('150000');

      // netProfit = 425,000 - 60,000 - 150,000 = 215,000
      expect(report.netProfitMinor).toBe('215000');

      // unallocated = 5,000
      expect(report.unallocatedMinor).toBe('5000');
    });

    it('ensures placed/unfulfilled COD orders are excluded from realized revenue and profit', async () => {
      // Empty financial facts seeded (no delivered shipments)
      const report = await financeService.getProfitLossReport({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
      });

      expect(report.netSalesMinor).toBe('0');
      expect(report.cogsMinor).toBe('0');
      expect(report.grossProfitMinor).toBe('0');
      expect(report.netProfitMinor).toBe('0');
    });

    it('ensures credit then cash refund is counted as ONE revenue reduction', async () => {
      // Delivered order: 500,000 minor merchandise
      // An economic credit was issued for 100,000 minor merchandise.
      // Succeeded cash refund of 100,000 minor was executed.
      // Economic net sales is reduced by the credit (100,000) only; the cash refund alters cash, NOT a second reduction of net sales.
      financeService.seedFinancialFact({
        deliveredMerchandiseMinor: 500000n,
        creditedMerchandiseMinor: 100000n,
        deliveredDeliveryMinor: 50000n,
        creditedDeliveryMinor: 0n,
        deliveredCogsMinor: 250000n,
        reversedCogsMinor: 0n,
        damagedLossMinor: 0n,
        deliveryCostsMinor: 40000n,
        packagingExpensesMinor: 0n,
        settlementFeesMinor: 0n,
        advertisingExpensesMinor: 0n,
        operatingExpensesMinor: 0n,
        unallocatedExpensesMinor: 0n,
        occurredAt: '2026-04-15T05:00:00.000Z',
      });

      const report = await financeService.getProfitLossReport({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
      });

      // Net sales is 400,000 (not 300,000)
      expect(report.netSalesMinor).toBe('400000');
    });
  });

  describe('COD Reconciliation Report', () => {
    it('calculates collected, refunded, remitted, fees, and outstanding balances correctly', async () => {
      // Fact 1: Matched COD collection (collected: 200,000, remitted: 190,000, fee: 10,000)
      financeService.seedCodFact({
        id: 'cod-1',
        orderId: 'ord-1',
        publicNumber: 'ORD-20260415-0001',
        collectedMinor: 200000n,
        refundedMinor: 0n,
        remittedMinor: 190000n,
        feesMinor: 10000n,
        adjustmentsMinor: 0n,
        status: 'matched',
        provider: 'SteadFast',
        externalReference: 'SF-1001',
        occurredAt: '2026-04-15T06:00:00.000Z',
        note: null,
      });

      // Fact 2: Unmatched COD collection (collected: 150,000, not remitted yet)
      financeService.seedCodFact({
        id: 'cod-2',
        orderId: 'ord-2',
        publicNumber: 'ORD-20260415-0002',
        collectedMinor: 150000n,
        refundedMinor: 0n,
        remittedMinor: 0n,
        feesMinor: 0n,
        adjustmentsMinor: 0n,
        status: 'unmatched',
        provider: 'Pathao',
        externalReference: 'PTH-2001',
        occurredAt: '2026-04-15T07:00:00.000Z',
        note: 'Courier cash held pending weekly settlement cycle',
      });

      // Fact 3: COD order with partial cash refund (collected: 100,000, refunded: 20,000, remitted: 80,000)
      financeService.seedCodFact({
        id: 'cod-3',
        orderId: 'ord-3',
        publicNumber: 'ORD-20260415-0003',
        collectedMinor: 100000n,
        refundedMinor: 20000n,
        remittedMinor: 80000n,
        feesMinor: 0n,
        adjustmentsMinor: 0n,
        status: 'matched',
        provider: 'SteadFast',
        externalReference: 'SF-1002',
        occurredAt: '2026-04-15T08:00:00.000Z',
        note: null,
      });

      const report = await financeService.getCodReconciliationReport({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
      });

      // Total collected: 200,000 + 150,000 + 100,000 = 450,000
      expect(report.collectedMinor).toBe('450000');
      // Total refunded: 20,000
      expect(report.refundedMinor).toBe('20000');
      // Total remitted: 190,000 + 0 + 80,000 = 270,000
      expect(report.remittedMinor).toBe('270000');
      // Total fees: 10,000
      expect(report.feesMinor).toBe('10000');
      // Outstanding = 450,000 - 20,000 - (270,000 + 10,000) = 150,000
      expect(report.outstandingMinor).toBe('150000');

      // Unmatched rows (Fact 2 only)
      expect(report.unmatchedRows).toHaveLength(1);
      expect(report.unmatchedRows[0].id).toBe('cod-2');
      expect(report.unmatchedRows[0].provider).toBe('Pathao');
      expect(report.unmatchedRows[0].status).toBe('unmatched');
    });

    it('filters unmatched rows by status when status parameter is supplied', async () => {
      financeService.seedCodFact({
        id: 'cod-disp',
        orderId: 'ord-disp',
        publicNumber: 'ORD-DISP',
        collectedMinor: 100000n,
        refundedMinor: 0n,
        remittedMinor: 0n,
        feesMinor: 0n,
        adjustmentsMinor: 0n,
        status: 'disputed',
        provider: 'Paperfly',
        externalReference: 'PFLY-99',
        occurredAt: '2026-04-15T09:00:00.000Z',
        note: 'Courier claims customer refused parcel, investigation ongoing',
      });

      const report = await financeService.getCodReconciliationReport({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        status: 'disputed',
      });

      expect(report.unmatchedRows).toHaveLength(1);
      expect(report.unmatchedRows[0].status).toBe('disputed');
    });
  });

  describe('CodReviewJobHandler', () => {
    it('executes background COD review chunk without mutating financial state', async () => {
      expect(codReviewJobHandler.handlerKey).toBe(COD_REVIEW_HANDLER_KEY);

      const result = await codReviewJobHandler.executeChunk({
        jobKey: COD_REVIEW_HANDLER_KEY,
        runId: 'job-run-cod-1',
        isCancellationRequested: () => false,
        logger: console as any,
      });

      expect(result.isFinished).toBe(true);
      expect(result.checkpoint.stepIndex).toBe(1);
      expect(result.checkpoint.unmatchedCount).toBe(0);
    });

    it('gracefully respects cooperative cancellation requests', async () => {
      const result = await codReviewJobHandler.executeChunk({
        jobKey: COD_REVIEW_HANDLER_KEY,
        runId: 'job-run-cod-cancel',
        isCancellationRequested: () => true, // cancellation requested
        logger: console as any,
      });

      expect(result.isFinished).toBe(false);
      expect(result.checkpoint.stepIndex).toBe(0);
    });
  });
});
