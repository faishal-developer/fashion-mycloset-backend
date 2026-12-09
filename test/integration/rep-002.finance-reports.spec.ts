import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { FinanceReportService } from '../../src/modules/reporting/rep-002.finance.service.js';
import { JobHandlerRegistry } from '../../src/modules/operations/jobs/job-handler.registry.js';
import { COD_REVIEW_HANDLER_KEY } from '../../src/modules/reporting/rep-002.cod-review.job.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REP-002: Reconciled Profit & Loss, COD & Source-Date Finance Reports (Integration)', () => {
  let app: NestFastifyApplication;
  let financeService: FinanceReportService;
  let jobHandlerRegistry: JobHandlerRegistry;

  const origin = 'http://localhost:3000';

  const staffFinanceViewer: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'finance_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.view']),
    hasPermission: (code: string) => code === 'finance.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'finance.view'),
  };

  const staffUnprivileged: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'staff_general',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.view']), // Missing finance.view
    hasPermission: (code: string) => code === 'reports.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'reports.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFinanceViewer.staffId) return staffFinanceViewer;
      if (staffId === staffUnprivileged.staffId) return staffUnprivileged;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    await moduleRef.init();

    financeService = moduleRef.get(FinanceReportService);
    jobHandlerRegistry = moduleRef.get(JobHandlerRegistry);

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    financeService.clearMemory();
  });

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    return res.json().csrfToken;
  };

  describe('Profit & Loss Report (GET /admin/reports/profit-loss)', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/profit-loss?preset=today',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff lacking finance.view with 403 PERMISSION_DENIED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/profit-loss?preset=today',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffUnprivileged.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('returns 200 with ProfitLossReport breakdown for authorized staff', async () => {
      // Seed financial data
      financeService.seedFinancialFact({
        deliveredMerchandiseMinor: 500000n,
        creditedMerchandiseMinor: 50000n,
        deliveredDeliveryMinor: 60000n,
        creditedDeliveryMinor: 10000n,
        deliveredCogsMinor: 250000n,
        reversedCogsMinor: 25000n,
        damagedLossMinor: 10000n,
        deliveryCostsMinor: 40000n,
        packagingExpensesMinor: 5000n,
        settlementFeesMinor: 8000n,
        advertisingExpensesMinor: 30000n,
        operatingExpensesMinor: 75000n,
        unallocatedExpensesMinor: 2000n,
        occurredAt: '2026-04-15T06:00:00.000Z',
      });

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/profit-loss?startDate=2026-04-15&endDate=2026-04-15&basis=delivered',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffFinanceViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toBeDefined();
      expect(body.data.basis).toBe('delivered');
      expect(body.data.netSalesMinor).toBe('450000'); // 500k - 50k
      expect(body.data.cogsMinor).toBe('235000'); // 250k - 25k + 10k
      expect(body.data.grossProfitMinor).toBe('215000'); // 450k - 235k
      expect(body.data.deliveryRevenueMinor).toBe('50000'); // 60k - 10k
      expect(body.data.variableCostsMinor).toBe('53000'); // 40k + 5k + 8k
      expect(body.data.contributionProfitMinor).toBe('212000'); // 215k + 50k - 53k
      expect(body.data.advertisingMinor).toBe('30000');
      expect(body.data.operatingExpensesMinor).toBe('75000');
      expect(body.data.netProfitMinor).toBe('107000'); // 212k - 30k - 75k
    });

    it('rejects invalid basis with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/profit-loss?preset=today&basis=placed',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffFinanceViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('COD Reconciliation Report (GET /admin/reports/cod-reconciliation)', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/cod-reconciliation?preset=today',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff lacking finance.view with 403 PERMISSION_DENIED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/cod-reconciliation?preset=today',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffUnprivileged.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('returns 200 with COD collected, remitted, and unmatched details', async () => {
      financeService.seedCodFact({
        id: 'cod-fact-1',
        orderId: 'ord-fact-1',
        publicNumber: 'ORD-INT-COD1',
        collectedMinor: 300000n,
        refundedMinor: 0n,
        remittedMinor: 285000n,
        feesMinor: 15000n,
        adjustmentsMinor: 0n,
        status: 'matched',
        provider: 'SteadFast',
        externalReference: 'SF-INT-001',
        occurredAt: '2026-04-15T07:00:00.000Z',
        note: null,
      });

      financeService.seedCodFact({
        id: 'cod-fact-2',
        orderId: 'ord-fact-2',
        publicNumber: 'ORD-INT-COD2',
        collectedMinor: 200000n,
        refundedMinor: 0n,
        remittedMinor: 0n,
        feesMinor: 0n,
        adjustmentsMinor: 0n,
        status: 'unmatched',
        provider: 'Pathao',
        externalReference: 'PTH-INT-002',
        occurredAt: '2026-04-15T08:00:00.000Z',
        note: 'Courier cash remitted next cycle',
      });

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/cod-reconciliation?startDate=2026-04-15&endDate=2026-04-15',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffFinanceViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toBeDefined();
      expect(body.data.collectedMinor).toBe('500000'); // 300k + 200k
      expect(body.data.remittedMinor).toBe('285000');
      expect(body.data.feesMinor).toBe('15000');
      expect(body.data.outstandingMinor).toBe('200000'); // 500k - 285k - 0 + 15k - 30k = 200k
      expect(body.data.unmatchedRows).toHaveLength(1);
      expect(body.data.unmatchedRows[0].id).toBe('cod-fact-2');
      expect(body.data.unmatchedRows[0].status).toBe('unmatched');
    });
  });

  describe('Registered Background Job Handler: cod_review', () => {
    it('verifies cod_review handler is registered with JobHandlerRegistry', () => {
      expect(jobHandlerRegistry.isRegistered(COD_REVIEW_HANDLER_KEY)).toBe(
        true,
      );
    });
  });
});
