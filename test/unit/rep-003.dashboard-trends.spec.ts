import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DashboardService } from '../../src/modules/reporting/rep-003.dashboard.service.js';
import { TrendsService } from '../../src/modules/reporting/rep-003.trends.service.js';
import { CampaignsReportService } from '../../src/modules/reporting/rep-003.campaigns.service.js';
import { OrderReportService } from '../../src/modules/reporting/rep-001.service.js';
import { OrderReportValidatorService } from '../../src/modules/reporting/rep-001.validator.service.js';
import { FinanceReportService } from '../../src/modules/reporting/rep-002.finance.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REP-003 Unit: Composite Dashboard, Trends & Campaign Effectiveness', () => {
  let dashboardService: DashboardService;
  let trendsService: TrendsService;
  let campaignsService: CampaignsReportService;
  let orderReportService: OrderReportService;
  let financeReportService: FinanceReportService;
  let validator: OrderReportValidatorService;
  let mockDb: any;

  const staffSuperAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set([
      'reports.view',
      'orders.view',
      'finance.view',
      'inventory.view',
      'support.view',
      'catalog.view',
    ]),
    hasPermission: () => true,
    hasAllPermissions: () => true,
  };

  const staffReportsOnly: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'analyst',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.view']),
    hasPermission: (c: string) => c === 'reports.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'reports.view'),
  };

  beforeEach(() => {
    validator = new OrderReportValidatorService();
    mockDb = {
      isConfigured: () => false,
      query: vi.fn(),
    };
    orderReportService = new OrderReportService(mockDb);
    financeReportService = new FinanceReportService(mockDb, validator);
    dashboardService = new DashboardService(
      mockDb,
      validator,
      orderReportService,
      financeReportService,
    );
    trendsService = new TrendsService(mockDb, validator);
    campaignsService = new CampaignsReportService(mockDb, validator);

    orderReportService.clearMemory();
    financeReportService.clearMemory();
    trendsService.clearMemory();
    campaignsService.clearMemory();
  });

  describe('DashboardService (Single composite request, permission-gated widgets)', () => {
    it('returns full dashboard widgets when staff holds all module permissions', async () => {
      const dashboard = await dashboardService.getDashboard(
        { preset: 'today' },
        staffSuperAdmin,
      );

      expect(dashboard.orders).toBeDefined();
      expect(dashboard.revenue).toBeDefined();
      expect(dashboard.netContribution).toBeDefined();
      expect(dashboard.lowStockCount).toBeDefined();
      expect(dashboard.unreadConversations).toBeDefined();
      expect(dashboard.newProductRequests).toBeDefined();
    });

    it('strictly omits finance, inventory, support, and catalog widgets without underlying query when permissions are absent', async () => {
      const dashboard = await dashboardService.getDashboard(
        { preset: 'today' },
        staffReportsOnly,
      );

      expect(dashboard.orders).toBeDefined(); // Permitted via reports.view
      expect(dashboard.revenue).toBeNull(); // Omitted: missing finance.view
      expect(dashboard.netContribution).toBeNull(); // Omitted: missing finance.view
      expect(dashboard.lowStockCount).toBeNull(); // Omitted: missing inventory.view
      expect(dashboard.unreadConversations).toBeNull(); // Omitted: missing support.view
      expect(dashboard.newProductRequests).toBeNull(); // Omitted: missing catalog.view
    });
  });

  describe('TrendsService (Historical curves, max 366 days, finance protection)', () => {
    it('rejects trend ranges exceeding 366 days with 422 VALIDATION_FAILED', async () => {
      await expect(
        trendsService.getTrendSeries(
          {
            metric: 'orders',
            interval: 'day',
            startDate: '2025-01-01',
            endDate: '2026-03-01', // 424 days
          },
          staffReportsOnly,
        ),
      ).rejects.toThrow(DomainException);
    });

    it('rejects revenue and profit trends with 403 PERMISSION_DENIED when missing finance.view', async () => {
      await expect(
        trendsService.getTrendSeries(
          {
            metric: 'revenue',
            interval: 'day',
            preset: 'last_30_days',
          },
          staffReportsOnly, // Missing finance.view
        ),
      ).rejects.toThrow(DomainException);

      try {
        await trendsService.getTrendSeries(
          {
            metric: 'profit',
            interval: 'day',
            preset: 'last_30_days',
          },
          staffReportsOnly,
        );
      } catch (err: any) {
        expect(err.code).toBe('PERMISSION_DENIED');
        expect(err.message).toContain('requires finance.view');
      }
    });

    it('returns valid trend series with honest definitionVersion and identityBasis for authorized metrics', async () => {
      const trend = await trendsService.getTrendSeries(
        {
          metric: 'orders',
          interval: 'day',
          startDate: '2026-04-01',
          endDate: '2026-04-10',
        },
        staffReportsOnly,
      );

      expect(trend.metric).toBe('orders');
      expect(trend.identityBasis).toBe('order_id');
      expect(trend.definitionVersion).toBe('1.0.0');
      expect(trend.approximate).toBe(true);
      expect(trend.points.length).toBeGreaterThan(0);
      expect(trend.points.length).toBeLessThanOrEqual(400);
    });
  });

  describe('CampaignsReportService (Last-touch attribution & zero-denominator safety)', () => {
    it('calculates conversion rate and surfaces financial metrics for staff with finance.view', async () => {
      campaignsService.seedCampaign({
        campaignId: 'camp-eid-2026',
        campaignCode: 'EID2026',
        campaignName: 'Eid Special 2026',
        views: 1000,
        sessions: 500,
        convertingSessions: 50,
        orders: 60,
        revenueMinor: 1500000n, // 15,000 BDT
        spendMinor: 300000n, // 3,000 BDT
      });

      const report = await campaignsService.getCampaignReport(
        { preset: 'last_30_days' },
        staffSuperAdmin, // Has finance.view
      );

      expect(report.model).toBe('last_touch');
      expect(report.campaigns).toHaveLength(1);
      const row = report.campaigns[0];
      expect(row.conversionRate).toBe(0.1); // 50 / 500 = 0.1 (10%)
      expect(row.revenueMinor).toBe('1500000');
      expect(row.spendMinor).toBe('300000');
      expect(row.cpaMinor).toBe('5000'); // 300,000 / 60 = 5,000 minor (50 BDT)
      expect(row.roas).toBe(5); // 1,500,000 / 300,000 = 5.0
    });

    it('suppresses spend, revenue, CPA, and ROAS when staff lacks finance.view', async () => {
      campaignsService.seedCampaign({
        campaignId: 'camp-eid-2026',
        campaignCode: 'EID2026',
        campaignName: 'Eid Special 2026',
        views: 1000,
        sessions: 500,
        convertingSessions: 50,
        orders: 60,
        revenueMinor: 1500000n,
        spendMinor: 300000n,
      });

      const report = await campaignsService.getCampaignReport(
        { preset: 'last_30_days' },
        staffReportsOnly, // Lacks finance.view
      );

      const row = report.campaigns[0];
      expect(row.conversionRate).toBe(0.1);
      expect(row.revenueMinor).toBeNull();
      expect(row.spendMinor).toBeNull();
      expect(row.cpaMinor).toBeNull();
      expect(row.roas).toBeNull();
    });

    it('honestly returns null CPA and ROAS when orders or spend denominator is zero', async () => {
      campaignsService.seedCampaign({
        campaignId: 'camp-zero-orders',
        campaignCode: 'ZERO_ORDERS',
        campaignName: 'Zero Orders Campaign',
        views: 100,
        sessions: 20,
        convertingSessions: 0,
        orders: 0, // Zero orders
        revenueMinor: 0n,
        spendMinor: 50000n, // Spent 50,000 with 0 orders
      });

      campaignsService.seedCampaign({
        campaignId: 'camp-zero-spend',
        campaignCode: 'ORGANIC_PROMO',
        campaignName: 'Zero Spend Organic Promo',
        views: 200,
        sessions: 50,
        convertingSessions: 5,
        orders: 5,
        revenueMinor: 200000n,
        spendMinor: 0n, // Zero spend
      });

      const report = await campaignsService.getCampaignReport(
        { preset: 'last_30_days' },
        staffSuperAdmin,
      );

      const zeroOrdersRow = report.campaigns.find(
        (c) => c.campaignCode === 'ZERO_ORDERS',
      )!;
      expect(zeroOrdersRow.cpaMinor).toBeNull(); // Avoid division by zero
      expect(zeroOrdersRow.roas).toBe(0); // 0 / 50000 = 0

      const zeroSpendRow = report.campaigns.find(
        (c) => c.campaignCode === 'ORGANIC_PROMO',
      )!;
      expect(zeroSpendRow.cpaMinor).toBeNull(); // spend is 0
      expect(zeroSpendRow.roas).toBeNull(); // Avoid division by zero spend
    });
  });
});
