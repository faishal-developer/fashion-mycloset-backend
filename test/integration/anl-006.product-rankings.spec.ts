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
import { RankingsService } from '../../src/modules/analytics/rankings.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('ANL-006: Separate Attention and Bestseller Ranking Snapshots (Integration)', () => {
  let app: NestFastifyApplication;
  let rankingsService: RankingsService;

  const origin = 'http://localhost:3000';

  const staffReportsViewer: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.view']),
    hasPermission: (code: string) => code === 'reports.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'reports.view'),
  };

  const staffUnprivileged: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['orders.view']),
    hasPermission: (code: string) => code === 'orders.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'orders.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffReportsViewer.staffId) return staffReportsViewer;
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

    rankingsService = moduleRef.get(RankingsService);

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
    rankingsService.clearMemory();
  });

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    return res.json().csrfToken;
  };

  describe('Authentication and RBAC Guards', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/products?ranking=trending',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff lacking reports.view permission with 403 PERMISSION_DENIED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/products?ranking=trending',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffUnprivileged.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects invalid ranking parameter with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/products?ranking=most_viewed',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('Product Rankings Report (Trending vs Bestseller)', () => {
    it('serves trending rankings report with unique positions and ruleVersion 1', async () => {
      const csrf = await getCsrfToken();
      const asOf = new Date('2026-09-01T00:00:00Z');

      const prod1 = randomUUID();
      const prod2 = randomUUID();

      rankingsService.seedMemoryProduct({
        id: prod1,
        title: 'Premium Jamdani Saree',
      });
      rankingsService.seedMemoryProduct({
        id: prod2,
        title: 'Heritage Cotton Kurta',
      });

      // Prod 1 gets a checkout (weight 5) on Day 0
      rankingsService.seedMemoryTrendingEvent({
        productId: prod1,
        visitorHash: 'vis-1',
        actionType: 'checkout_start',
        occurredAt: new Date('2026-08-31T15:00:00Z'),
      });

      // Prod 2 gets a view (weight 1) on Day 0
      rankingsService.seedMemoryTrendingEvent({
        productId: prod2,
        visitorHash: 'vis-2',
        actionType: 'product_view',
        occurredAt: new Date('2026-08-31T16:00:00Z'),
      });

      // Compute trending snapshot
      await rankingsService.computeTrendingSnapshot(asOf);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/products?ranking=trending',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json();

      expect(data.ranking).toBe('trending');
      expect(data.ruleVersion).toBe(1);
      expect(data.coverage).toBe('complete');
      expect(data.rows).toHaveLength(2);

      expect(data.rows[0].productId).toBe(prod1);
      expect(data.rows[0].title).toBe('Premium Jamdani Saree');
      expect(data.rows[0].score).toBe(5);
      expect(data.rows[0].position).toBe(1);

      expect(data.rows[1].productId).toBe(prod2);
      expect(data.rows[1].title).toBe('Heritage Cotton Kurta');
      expect(data.rows[1].score).toBe(1);
      expect(data.rows[1].position).toBe(2);
    });

    it('serves bestseller rankings report separately from trending (not aliases)', async () => {
      const csrf = await getCsrfToken();
      const asOf = new Date('2026-09-01T00:00:00Z');

      const prod1 = randomUUID();
      const prod2 = randomUUID();

      rankingsService.seedMemoryProduct({ id: prod1, title: 'Product 1' });
      rankingsService.seedMemoryProduct({ id: prod2, title: 'Product 2' });

      // Product 2 had high attention (trending), but Product 1 had higher delivered sales (bestseller)
      rankingsService.seedMemoryBestsellerUnits({
        productId: prod1,
        deliveredUnits: 50,
        returnedUnits: 5, // net 45
      });
      rankingsService.seedMemoryBestsellerUnits({
        productId: prod2,
        deliveredUnits: 20,
        returnedUnits: 2, // net 18
      });

      await rankingsService.computeBestsellerSnapshot(asOf);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/products?ranking=bestseller',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json();

      expect(data.ranking).toBe('bestseller');
      expect(data.rows).toHaveLength(2);
      // In bestsellers, Product 1 is #1 and Product 2 is #2
      expect(data.rows[0].productId).toBe(prod1);
      expect(data.rows[0].score).toBe(45);
      expect(data.rows[0].position).toBe(1);

      expect(data.rows[1].productId).toBe(prod2);
      expect(data.rows[1].score).toBe(18);
      expect(data.rows[1].position).toBe(2);
    });

    it('atomically replaces scope snapshot upon recomputation without orphan rows', async () => {
      const csrf = await getCsrfToken();
      const asOf = new Date('2026-09-01T00:00:00Z');

      const prodInitial = randomUUID();
      rankingsService.seedMemoryProduct({
        id: prodInitial,
        title: 'Initial Leader',
      });
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodInitial,
        deliveredUnits: 10,
        returnedUnits: 0,
      });

      // Initial compute
      await rankingsService.computeBestsellerSnapshot(asOf);

      // Recomputation with new data
      const prodNewLeader = randomUUID();
      rankingsService.seedMemoryProduct({
        id: prodNewLeader,
        title: 'New Leader',
      });
      rankingsService.seedMemoryBestsellerUnits({
        productId: prodNewLeader,
        deliveredUnits: 100,
        returnedUnits: 0,
      });

      await rankingsService.computeBestsellerSnapshot(asOf);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/products?ranking=bestseller',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json();
      expect(data.rows[0].productId).toBe(prodNewLeader);
      expect(data.rows[0].position).toBe(1);
      expect(data.rows[1].productId).toBe(prodInitial);
      expect(data.rows[1].position).toBe(2);
    });
  });
});
