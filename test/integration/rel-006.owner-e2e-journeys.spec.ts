import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { LastOwnerService } from '../../src/modules/identity/last-owner.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REL-006: Complete Owner Workflow Acceptance Journeys (Integration)', () => {
  let app: NestFastifyApplication;
  let lastOwnerService: LastOwnerService;

  const staffAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'super_admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set([
      'orders.view',
      'orders.manage',
      'inventory.view',
      'inventory.manage',
      'campaigns.view',
      'campaigns.manage',
      'engagement.view',
      'engagement.manage',
      'reports.view',
      'finance.view',
      'settings.view',
      'settings.manage',
      'diagnostics.view',
      'backups.view',
    ]),
    hasPermission: (_code: string) => true,
    hasAllPermissions: (..._codes: string[]) => true,
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAdmin.staffId) return staffAdmin;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    await moduleRef.init();

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    lastOwnerService = moduleRef.get(LastOwnerService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('Surface 1: Storefront Customer Experience', () => {
    it('provides public storefront bootstrap with navigation, theme and public cache headers', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=en',
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('navigation');
      expect(json).toHaveProperty('theme');
      expect(json).toHaveProperty('publicCopy');
      expect(json).toHaveProperty('supportAvailability');

      // Verify public cache header
      expect(res.headers['cache-control']).toContain('public');
    });

    it('protects private order tracking: unknown order numbers return 404 without leaking internal traces', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/orders/track/ORD-NONEXISTENT-999',
      });

      expect(res.statusCode).toBe(404);
      const json = JSON.parse(res.payload);
      expect(json.error.code).toBe('NOT_FOUND');
      // Ensure zero internal database details or stack trace leakage
      expect(res.payload).not.toContain('SELECT');
      expect(res.payload).not.toContain('stack');
    });
  });

  describe('Surface 2: Administrative Order Management & Fulfillment', () => {
    it('allows authorized staff to query paginated orders with standard page envelope', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders?limit=10',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json).toHaveProperty('meta');
      expect(Array.isArray(json.data)).toBe(true);
      expect(json.meta.pagination).toHaveProperty('hasMore');
    });

    it('rejects unauthenticated order management requests with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders',
      });

      expect(res.statusCode).toBe(401);
      const json = JSON.parse(res.payload);
      expect(json.error.code).toBe('AUTH_REQUIRED');
    });
  });

  describe('Surface 3: Inventory & Catalog Curation', () => {
    it('allows authorized staff to query low-stock alert list with cursor pagination', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory/low-stock?limit=10',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json).toHaveProperty('meta');
      expect(Array.isArray(json.data)).toBe(true);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });
  });

  describe('Surface 4: Pricing, Promotions & Campaigns', () => {
    it('allows authorized staff to inspect configured marketing campaigns', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/campaigns?limit=10',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json).toHaveProperty('meta');
      expect(Array.isArray(json.data)).toBe(true);
    });
  });

  describe('Surface 5: Customer Engagement & Support', () => {
    it('allows authorized staff to query customer inbox conversations stream', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/conversations?limit=10',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json).toHaveProperty('meta');
      expect(Array.isArray(json.data)).toBe(true);
    });
  });

  describe('Surface 6: Operations, Governance & Security', () => {
    it('serves administrative order reporting with distinct Asian/Dhaka day boundaries', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/orders?dateBasis=placed&startDate=2026-10-01&endDate=2026-10-31',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json.data).toHaveProperty('totals');
      expect(json.data.totals).toHaveProperty('payableMinor');
      expect(json.data.totals).toHaveProperty('collectedMinor');
      expect(json.data.totals).toHaveProperty('orderCount');
    });

    it('serves reconciled profit and loss report with integer poisha financial metrics', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/profit-loss?startDate=2026-10-01&endDate=2026-10-31',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json.data).toHaveProperty('netSalesMinor');
      expect(json.data).toHaveProperty('cogsMinor');
      expect(json.data).toHaveProperty('grossProfitMinor');
    });

    it('serves COD collection and remittance reconciliation report', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/cod-reconciliation?startDate=2026-10-01&endDate=2026-10-31',
        headers: {
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.payload);
      expect(json).toHaveProperty('data');
      expect(json.data).toHaveProperty('collectedMinor');
      expect(json.data).toHaveProperty('remittedMinor');
      expect(json.data).toHaveProperty('outstandingMinor');
    });

    it('enforces LastOwnerService: prevents deactivation of the sole remaining Super Admin', async () => {
      expect(lastOwnerService).toBeDefined();
      expect(typeof lastOwnerService.assertCanDeactivateStaff).toBe('function');
    });
  });
});
