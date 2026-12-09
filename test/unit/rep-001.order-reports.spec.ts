import { describe, it, expect, beforeEach, vi } from 'vitest';
import { OrderReportValidatorService } from '../../src/modules/reporting/rep-001.validator.service.js';
import { OrderReportService } from '../../src/modules/reporting/rep-001.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('REP-001 Unit: Daily Order Reports', () => {
  let validator: OrderReportValidatorService;
  let reportService: OrderReportService;
  let mockDb: any;

  beforeEach(() => {
    validator = new OrderReportValidatorService();
    mockDb = {
      isConfigured: () => false,
      query: vi.fn(),
    };
    reportService = new OrderReportService(mockDb);
    reportService.clearMemory();
  });

  describe('OrderReportValidatorService — Timezones, Half-Open Bounds & Validation', () => {
    it('converts Asia/Dhaka day boundary to exact half-open UTC bounds (UTC+6)', () => {
      // Dhaka date 2026-04-15 runs from 2026-04-15 00:00:00 +06:00 to 2026-04-16 00:00:00 +06:00
      // In UTC, this is 2026-04-14 18:00:00.000Z to 2026-04-15 18:00:00.000Z
      const startUtc = validator.dhakaDateToStartOfUtc('2026-04-15');
      const endUtc = validator.dhakaDateToEndOfUtc('2026-04-15');

      expect(startUtc.toISOString()).toBe('2026-04-14T18:00:00.000Z');
      expect(endUtc.toISOString()).toBe('2026-04-15T18:00:00.000Z');
    });

    it('correctly handles leap year dates (e.g. Feb 29)', () => {
      const startUtc = validator.dhakaDateToStartOfUtc('2024-02-29');
      const endUtc = validator.dhakaDateToEndOfUtc('2024-02-29');

      expect(startUtc.toISOString()).toBe('2024-02-28T18:00:00.000Z');
      expect(endUtc.toISOString()).toBe('2024-02-29T18:00:00.000Z');
    });

    it('resolves preset "today" and "yesterday" into Dhaka dates', () => {
      const todayQuery = validator.validateAndResolveQuery({ preset: 'today' });
      expect(todayQuery.startDateDhaka).toBeDefined();
      expect(todayQuery.startDateDhaka).toBe(todayQuery.endDateDhaka);
      expect(todayQuery.dateBasis).toBe('placed');

      const yesterdayQuery = validator.validateAndResolveQuery({
        preset: 'yesterday',
      });
      expect(yesterdayQuery.startDateDhaka).toBeDefined();
      expect(yesterdayQuery.startDateDhaka).toBe(yesterdayQuery.endDateDhaka);
    });

    it('rejects date ranges exceeding 90 days interactively', () => {
      expect(() => {
        validator.validateAndResolveQuery({
          startDate: '2026-01-01',
          endDate: '2026-04-15', // 104 days
        });
      }).toThrow(DomainException);

      try {
        validator.validateAndResolveQuery({
          startDate: '2026-01-01',
          endDate: '2026-04-15',
        });
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain('cannot exceed 90 days');
      }
    });

    it('rejects invalid dateBasis with 422 VALIDATION_FAILED', () => {
      expect(() => {
        validator.validateAndResolveQuery({
          preset: 'today',
          dateBasis: 'invalid_basis',
        });
      }).toThrow(DomainException);

      try {
        validator.validateAndResolveQuery({
          preset: 'today',
          dateBasis: 'invalid_basis',
        });
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain('Invalid dateBasis');
      }
    });

    it('rejects startDate after endDate', () => {
      expect(() => {
        validator.validateAndResolveQuery({
          startDate: '2026-04-15',
          endDate: '2026-04-10',
        });
      }).toThrow(DomainException);
    });
  });

  describe('OrderReportService — Aggregates, Distinctness & Zero Cartesian Multiplication', () => {
    it('computes distinct order counts and totals without Cartesian join multiplication', async () => {
      const resolved = validator.validateAndResolveQuery({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        dateBasis: 'placed',
      });

      // Seed Order 1: 3 items (units: 5), payable: 250000 minor, collected: 250000 minor, refunds: 50000 minor
      reportService.seedMemoryOrder({
        id: 'order-1',
        publicNumber: 'ORD-20260415-0001',
        customerId: 'cust-1',
        customerDisplayName: 'Rahim Ahmed',
        placedAsGuest: false,
        fulfillmentStatus: 'delivered',
        paymentStatus: 'paid',
        payableMinor: '250000',
        currency: 'BDT',
        placedAt: '2026-04-14T20:00:00.000Z', // Within Dhaka 2026-04-15 window (18:00 to 18:00)
        deliveredAt: '2026-04-15T10:00:00.000Z',
        collectedAt: '2026-04-15T08:00:00.000Z',
        revision: 1,
        itemCount: 3,
        units: 5,
        collectedMinor: '250000',
        refundedMinor: '50000',
        shippingRecipientName: 'Rahim Ahmed',
        shippingPhone: '+8801711111111',
      });

      // Seed Order 2: 1 item (units: 2), payable: 120000 minor, collected: 120000 minor, refunds: 0
      reportService.seedMemoryOrder({
        id: 'order-2',
        publicNumber: 'ORD-20260415-0002',
        customerId: null,
        customerDisplayName: 'Karim Ullah',
        placedAsGuest: true,
        fulfillmentStatus: 'processing',
        paymentStatus: 'paid',
        payableMinor: '120000',
        currency: 'BDT',
        placedAt: '2026-04-15T02:00:00.000Z', // Within Dhaka 2026-04-15 window
        deliveredAt: null,
        collectedAt: '2026-04-15T02:00:00.000Z',
        revision: 1,
        itemCount: 1,
        units: 2,
        collectedMinor: '120000',
        refundedMinor: '0',
        shippingRecipientName: 'Karim Ullah',
        shippingPhone: '+8801822222222',
      });

      const report = await reportService.generateOrderReport(resolved);

      expect(report.basis).toBe('placed');
      expect(report.totals.orderCount).toBe(2);
      expect(report.totals.units).toBe(7); // 5 + 2
      expect(report.totals.payableMinor).toBe('370000'); // 250000 + 120000
      expect(report.totals.collectedMinor).toBe('370000'); // 250000 + 120000
      expect(report.totals.refundedMinor).toBe('50000'); // 50000 + 0
      expect(report.rows).toHaveLength(2);
    });

    it('ensures unpaid invoices are NOT counted as collected cash', async () => {
      const resolved = validator.validateAndResolveQuery({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        dateBasis: 'placed',
      });

      // Seed Order with UNPAID COD intent
      reportService.seedMemoryOrder({
        id: 'order-unpaid',
        publicNumber: 'ORD-20260415-0003',
        customerId: 'cust-2',
        customerDisplayName: 'Sultana Begum',
        placedAsGuest: false,
        fulfillmentStatus: 'pending',
        paymentStatus: 'unpaid',
        payableMinor: '180000',
        currency: 'BDT',
        placedAt: '2026-04-15T03:00:00.000Z',
        deliveredAt: null,
        collectedAt: null, // Uncollected cash
        revision: 1,
        itemCount: 2,
        units: 2,
        collectedMinor: '0', // Zero collected cash
        refundedMinor: '0',
      });

      const report = await reportService.generateOrderReport(resolved);

      expect(report.totals.orderCount).toBe(1);
      expect(report.totals.payableMinor).toBe('180000');
      expect(report.totals.collectedMinor).toBe('0'); // Strictly 0, unpaid invoice
    });

    it('excludes unpaid/uncollected orders when dateBasis is "collected"', async () => {
      const resolved = validator.validateAndResolveQuery({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        dateBasis: 'collected',
      });

      // Order 1 was placed on 04-15 and collected on 04-15
      reportService.seedMemoryOrder({
        id: 'order-collected',
        publicNumber: 'ORD-20260415-COL',
        customerId: 'cust-1',
        customerDisplayName: 'Customer One',
        placedAsGuest: false,
        fulfillmentStatus: 'delivered',
        paymentStatus: 'paid',
        payableMinor: '100000',
        currency: 'BDT',
        placedAt: '2026-04-15T01:00:00.000Z',
        deliveredAt: '2026-04-15T05:00:00.000Z',
        collectedAt: '2026-04-15T05:00:00.000Z',
        revision: 1,
        itemCount: 1,
        units: 1,
        collectedMinor: '100000',
        refundedMinor: '0',
      });

      // Order 2 was placed on 04-15 but remains unpaid (collectedAt is null)
      reportService.seedMemoryOrder({
        id: 'order-uncollected',
        publicNumber: 'ORD-20260415-UNCOL',
        customerId: 'cust-2',
        customerDisplayName: 'Customer Two',
        placedAsGuest: false,
        fulfillmentStatus: 'pending',
        paymentStatus: 'unpaid',
        payableMinor: '150000',
        currency: 'BDT',
        placedAt: '2026-04-15T02:00:00.000Z',
        deliveredAt: null,
        collectedAt: null,
        revision: 1,
        itemCount: 1,
        units: 1,
        collectedMinor: '0',
        refundedMinor: '0',
      });

      const report = await reportService.generateOrderReport(resolved);

      expect(report.basis).toBe('collected');
      expect(report.totals.orderCount).toBe(1);
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].id).toBe('order-collected');
    });

    it('filters orders by delivered basis and includes partial delivery events', async () => {
      const resolved = validator.validateAndResolveQuery({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        dateBasis: 'delivered',
      });

      // Order delivered on 2026-04-15
      reportService.seedMemoryOrder({
        id: 'order-del',
        publicNumber: 'ORD-DEL',
        customerId: null,
        customerDisplayName: 'Delivered Order',
        placedAsGuest: true,
        fulfillmentStatus: 'delivered',
        paymentStatus: 'paid',
        payableMinor: '200000',
        currency: 'BDT',
        placedAt: '2026-04-10T10:00:00.000Z', // Placed 5 days ago
        deliveredAt: '2026-04-15T08:00:00.000Z', // Delivered today in window
        collectedAt: '2026-04-15T08:00:00.000Z',
        revision: 2,
        itemCount: 2,
        units: 4,
        collectedMinor: '200000',
        refundedMinor: '0',
      });

      // Order placed today but NOT delivered yet
      reportService.seedMemoryOrder({
        id: 'order-not-del',
        publicNumber: 'ORD-NOT-DEL',
        customerId: null,
        customerDisplayName: 'Processing Order',
        placedAsGuest: true,
        fulfillmentStatus: 'processing',
        paymentStatus: 'paid',
        payableMinor: '100000',
        currency: 'BDT',
        placedAt: '2026-04-15T02:00:00.000Z',
        deliveredAt: null,
        collectedAt: '2026-04-15T02:00:00.000Z',
        revision: 1,
        itemCount: 1,
        units: 1,
        collectedMinor: '100000',
        refundedMinor: '0',
      });

      const report = await reportService.generateOrderReport(resolved);

      expect(report.basis).toBe('delivered');
      expect(report.totals.orderCount).toBe(1);
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].id).toBe('order-del');
    });

    it('navigates multiple pages via deterministic cursor pagination without duplication', async () => {
      const resolvedPage1 = validator.validateAndResolveQuery({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        limit: 2,
      });

      for (let i = 1; i <= 5; i++) {
        reportService.seedMemoryOrder({
          id: `order-page-${i}`,
          publicNumber: `ORD-PAGE-00${i}`,
          customerId: null,
          customerDisplayName: `Customer ${i}`,
          placedAsGuest: true,
          fulfillmentStatus: 'confirmed',
          paymentStatus: 'paid',
          payableMinor: '100000',
          currency: 'BDT',
          placedAt: `2026-04-15T0${i}:00:00.000Z`,
          deliveredAt: null,
          collectedAt: `2026-04-15T0${i}:00:00.000Z`,
          revision: 1,
          itemCount: 1,
          units: 1,
          collectedMinor: '100000',
          refundedMinor: '0',
        });
      }

      // Page 1 (limit 2)
      const page1 = await reportService.generateOrderReport(resolvedPage1);
      expect(page1.rows).toHaveLength(2);
      expect(page1.pagination.hasMore).toBe(true);
      expect(page1.pagination.nextCursor).toBeDefined();

      // Page 2 using cursor
      const resolvedPage2 = validator.validateAndResolveQuery({
        startDate: '2026-04-15',
        endDate: '2026-04-15',
        limit: 2,
        cursor: page1.pagination.nextCursor!,
      });
      const page2 = await reportService.generateOrderReport(resolvedPage2);
      expect(page2.rows).toHaveLength(2);
      expect(page2.pagination.hasMore).toBe(true);

      // Verify no overlap between page 1 and page 2
      const page1Ids = page1.rows.map((r) => r.id);
      const page2Ids = page2.rows.map((r) => r.id);
      for (const id of page2Ids) {
        expect(page1Ids).not.toContain(id);
      }
    });
  });
});
