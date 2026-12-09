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
import { DashboardService } from '../../src/modules/reporting/rep-003.dashboard.service.js';
import { TrendsService } from '../../src/modules/reporting/rep-003.trends.service.js';
import { CampaignsReportService } from '../../src/modules/reporting/rep-003.campaigns.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REP-003: Composite Dashboard, Trends & Campaigns (Integration)', () => {
  let app: NestFastifyApplication;
  let dashboardService: DashboardService;
  let trendsService: TrendsService;
  let campaignsService: CampaignsReportService;

  const origin = 'http://localhost:3000';

  const staffFullAnalytics: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'director',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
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

  const staffGeneralViewer: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'analyst',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.view', 'orders.view']),
    hasPermission: (c: string) => c === 'reports.view' || c === 'orders.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'reports.view' || c === 'orders.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullAnalytics.staffId) return staffFullAnalytics;
      if (staffId === staffGeneralViewer.staffId) return staffGeneralViewer;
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

    dashboardService = moduleRef.get(DashboardService);
    trendsService = moduleRef.get(TrendsService);
    campaignsService = moduleRef.get(CampaignsReportService);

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
    trendsService.clearMemory();
    campaignsService.clearMemory();
  });

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    return res.json().csrfToken;
  };

  describe('Composite Dashboard (GET /admin/dashboard)', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/dashboard',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('returns dashboard with revenue omitted when staff lacks finance.view', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/dashboard?preset=today',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffGeneralViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data).toBeDefined();
      expect(data.orders).toBeDefined();
      expect(data.revenue).toBeNull(); // Strictly omitted
      expect(data.netContribution).toBeNull();
    });

    it('returns dashboard with revenue included when staff has finance.view', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/dashboard?preset=today',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffFullAnalytics.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.orders).toBeDefined();
      expect(data.revenue).toBeDefined();
      expect(data.netContribution).toBeDefined();
    });
  });

  describe('Historical Trends (GET /admin/reports/trends)', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/trends?metric=orders&interval=day',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects revenue metric with 403 PERMISSION_DENIED when missing finance.view', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/trends?metric=revenue&interval=day',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffGeneralViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('returns 200 with TrendSeries for allowed metrics', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/trends?metric=orders&interval=day&startDate=2026-04-01&endDate=2026-04-07',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffGeneralViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json().data;
      expect(body.metric).toBe('orders');
      expect(body.points.length).toBeGreaterThan(0);
      expect(body.points.length).toBeLessThanOrEqual(400);
    });
  });

  describe('Campaign Effectiveness (GET /admin/reports/campaigns)', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/campaigns',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('returns campaigns report with money fields populated when holding finance.view', async () => {
      campaignsService.seedCampaign({
        campaignId: 'camp-eid',
        campaignCode: 'EID_INT',
        campaignName: 'Eid Campaign',
        views: 500,
        sessions: 250,
        convertingSessions: 25,
        orders: 30,
        revenueMinor: 600000n,
        spendMinor: 100000n,
      });

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/campaigns?preset=last_30_days',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffFullAnalytics.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json().data;
      expect(body.model).toBe('last_touch');
      expect(body.campaigns).toHaveLength(1);
      expect(body.campaigns[0].revenueMinor).toBe('600000');
      expect(body.campaigns[0].spendMinor).toBe('100000');
      expect(body.campaigns[0].roas).toBe(6);
    });
  });
});
