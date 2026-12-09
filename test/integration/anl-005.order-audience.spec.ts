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
import { AudienceService } from '../../src/modules/analytics/audience.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('ANL-005: Stable Monthly Audience Releases and Disclosure Controls (Integration)', () => {
  let app: NestFastifyApplication;
  let audienceService: AudienceService;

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

    audienceService = moduleRef.get(AudienceService);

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
    audienceService.clearMemory();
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
        url: '/api/v1/admin/reports/order-audience?dimension=area&month=2026-04',
        headers: { origin, 'x-csrf-token': csrf },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff lacking reports.view permission with 403 PERMISSION_DENIED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/order-audience?dimension=area&month=2026-04',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffUnprivileged.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects invalid dimension query parameter with 422 VALIDATION_FAILED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/order-audience?dimension=invalid_cube&month=2026-04',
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

  describe('Completed Month Releases & Disclosure Controls Endpoint Flow', () => {
    it('returns 200 with insufficient_data when requesting rolling period', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/reports/order-audience?dimension=area&period=last_30_days',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json();
      expect(data.coverage).toBe('insufficient_data');
      expect(data.reason).toBe('fixed_month_release_only');
      expect(data.groups).toHaveLength(0);
      expect(data.knownOrderCount).toBeNull();
    });

    it('returns complete report with primary and complementary suppression and tens rounding', async () => {
      const csrf = await getCsrfToken();
      const month = '2026-04';

      // Publish a verified release with one cell below disclosure threshold
      await audienceService.publishAudienceRelease({
        dimension: 'area',
        month,
        cells: [
          { key: 'BD-13', label: 'Dhaka', count: 65 },
          { key: 'BD-10', label: 'Chittagong', count: 24 },
          { key: 'BD-55', label: 'Sylhet', count: 7 }, // Primary suppression (< 10)
        ],
        unknownCount: 18,
        asOfDate: new Date('2026-05-15T00:00:00Z'), // Past 96h
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/reports/order-audience?dimension=area&month=${month}`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json();

      expect(data.dimension).toBe('area');
      expect(data.period).toBe(month);
      expect(data.coverage).toBe('complete');
      expect(data.approximate).toBe(true);
      expect(data.releaseId).toBeDefined();

      const dhaka = data.groups.find((g: any) => g.key === 'BD-13');
      const ctg = data.groups.find((g: any) => g.key === 'BD-10');
      const sylhet = data.groups.find((g: any) => g.key === 'BD-55');

      // Dhaka: 65 rounded down to 60, not suppressed
      expect(dhaka.orderCount).toBe(60);
      expect(dhaka.suppressed).toBe(false);

      // Sylhet: 7 < 10, primary suppressed
      expect(sylhet.orderCount).toBeNull();
      expect(sylhet.suppressed).toBe(true);

      // Chittagong: 24, complementary suppressed to prevent differencing!
      expect(ctg.orderCount).toBeNull();
      expect(ctg.suppressed).toBe(true);

      expect(data.suppressionApplied).toBe(true);
    });

    it('returns coverage unavailable when the release is withdrawn', async () => {
      const csrf = await getCsrfToken();
      const month = '2026-03';

      await audienceService.publishAudienceRelease({
        dimension: 'age_band',
        month,
        cells: [
          { key: '18-24', label: '18-24', count: 100 },
          { key: '25-34', label: '25-34', count: 80 },
        ],
        unknownCount: 5,
        asOfDate: new Date('2026-04-15T00:00:00Z'),
      });

      // Withdraw release
      await audienceService.withdrawAudienceRelease(
        'age_band',
        month,
        'Audited data subject withdrawal request',
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/reports/order-audience?dimension=age_band&month=${month}`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffReportsViewer.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json();
      expect(data.coverage).toBe('unavailable');
      expect(data.reason).toBe('release_withdrawn');
      expect(data.groups).toHaveLength(0);
      expect(data.knownOrderCount).toBeNull();
    });
  });
});
