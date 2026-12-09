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
import { OrderReportService } from '../../src/modules/reporting/rep-001.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REP-001: Daily Order Reports, Selected Filters & Print-Ready Data (Integration)', () => {
  let app: NestFastifyApplication;
  let reportService: OrderReportService;

  const origin = 'http://localhost:3000';

  const staffAuthorized: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.view', 'orders.view']),
    hasPermission: (code: string) =>
      code === 'reports.view' || code === 'orders.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'reports.view' || c === 'orders.view'),
  };

  const staffOnlyReports: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'analyst',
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

  const staffOnlyOrders: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'order_manager',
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
      if (staffId === staffAuthorized.staffId) return staffAuthorized;
      if (staffId === staffOnlyReports.staffId) return staffOnlyReports;
      if (staffId === staffOnlyOrders.staffId) return staffOnlyOrders;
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

    reportService = moduleRef.get(OrderReportService);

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
    reportService.clearMemory();
  });

  const getCsrfToken = async (
    cookieHeader = '',
  ): Promise<{ token: string; cookie: string }> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: {
        origin,
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
    });

    const setCookies = res.headers['set-cookie'];
    const cookie = Array.isArray(setCookies)
      ? setCookies.join('; ')
      : (setCookies ?? '');
    const json = res.json();
    return { token: json.csrfToken, cookie };
  };

  it('rejects unauthenticated request with 401 AUTH_REQUIRED', async () => {
    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?preset=today',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
      },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_REQUIRED');
  });

  it('rejects staff missing orders.view permission with 403 PERMISSION_DENIED', async () => {
    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?preset=today',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOnlyReports.staffId,
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('PERMISSION_DENIED');
  });

  it('rejects staff missing reports.view permission with 403 PERMISSION_DENIED', async () => {
    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?preset=today',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffOnlyOrders.staffId,
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('PERMISSION_DENIED');
  });

  it('returns 200 with valid OrderReport structure for authorized staff (preset=today)', async () => {
    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?preset=today',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffAuthorized.staffId,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
    expect(body.data.basis).toBe('placed');
    expect(body.data.period).toBeDefined();
    expect(body.data.period.timezone).toBe('Asia/Dhaka');
    expect(body.data.totals).toEqual({
      orderCount: 0,
      units: 0,
      payableMinor: '0',
      collectedMinor: '0',
      refundedMinor: '0',
    });
    expect(body.data.rows).toEqual([]);
    expect(body.data.pagination).toEqual({
      nextCursor: null,
      hasMore: false,
    });
  });

  it('returns report with calculated totals and rows matching independent fixtures', async () => {
    // Seed order placed on 2026-04-15
    reportService.seedMemoryOrder({
      id: 'ord-int-1',
      publicNumber: 'ORD-20260415-INT1',
      customerId: 'cust-int',
      customerDisplayName: 'Siddique Rahman',
      placedAsGuest: false,
      fulfillmentStatus: 'delivered',
      paymentStatus: 'paid',
      payableMinor: '350000',
      currency: 'BDT',
      placedAt: '2026-04-15T04:00:00.000Z',
      deliveredAt: '2026-04-15T09:00:00.000Z',
      collectedAt: '2026-04-15T09:00:00.000Z',
      revision: 1,
      itemCount: 2,
      units: 4,
      collectedMinor: '350000',
      refundedMinor: '0',
    });

    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?startDate=2026-04-15&endDate=2026-04-15&dateBasis=placed',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffAuthorized.staffId,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.totals).toEqual({
      orderCount: 1,
      units: 4,
      payableMinor: '350000',
      collectedMinor: '350000',
      refundedMinor: '0',
    });
    expect(body.data.rows).toHaveLength(1);
    expect(body.data.rows[0].id).toBe('ord-int-1');
    expect(body.data.rows[0].customerDisplayName).toBe('Siddique Rahman');
  });

  it('rejects date range exceeding 90 days with 422 VALIDATION_FAILED', async () => {
    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?startDate=2026-01-01&endDate=2026-05-01',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffAuthorized.staffId,
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
    expect(res.json().error.message).toContain('cannot exceed 90 days');
  });

  it('rejects invalid dateBasis parameter with 422 VALIDATION_FAILED', async () => {
    const { token, cookie } = await getCsrfToken();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reports/orders?dateBasis=created',
      headers: {
        origin,
        cookie,
        'x-csrf-token': token,
        'x-staff-id': staffAuthorized.staffId,
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_FAILED');
  });
});
