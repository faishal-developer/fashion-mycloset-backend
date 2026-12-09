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
import { ReportExportService } from '../../src/modules/reporting/rep-004.export.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REP-004: Private Bounded CSV/XLSX Exports and Expiry (Integration)', () => {
  let app: NestFastifyApplication;
  let exportService: ReportExportService;

  const origin = 'http://localhost:3000';

  const staffAuthorizedExporter: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'operations_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'reports.export',
      'reports.view',
      'orders.view',
      'finance.view',
      'inventory.view',
    ]),
    hasPermission: (code: string) =>
      [
        'reports.export',
        'reports.view',
        'orders.view',
        'finance.view',
        'inventory.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'reports.export',
          'reports.view',
          'orders.view',
          'finance.view',
          'inventory.view',
        ].includes(c),
      ),
  };

  const staffViewerNoExport: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'support_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.view', 'orders.view']), // Missing reports.export
    hasPermission: (code: string) =>
      ['reports.view', 'orders.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['reports.view', 'orders.view'].includes(c)),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAuthorizedExporter.staffId)
        return staffAuthorizedExporter;
      if (staffId === staffViewerNoExport.staffId) return staffViewerNoExport;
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

    exportService = moduleRef.get(ReportExportService);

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
    exportService.clearMemory();
  });

  const getCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    return res.json().csrfToken;
  };

  describe('POST /admin/report-exports', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/report-exports',
        headers: { origin, 'x-csrf-token': csrf },
        payload: { reportType: 'orders', filters: {} },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff lacking reports.export permission with 403 PERMISSION_DENIED', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/report-exports',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffViewerNoExport.staffId,
        },
        payload: { reportType: 'orders', filters: {} },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('creates an export record returning 202 Accepted for authorized staff', async () => {
      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/report-exports',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffAuthorizedExporter.staffId,
        },
        payload: {
          reportType: 'orders',
          filters: { startDate: '2026-04-15' },
          format: 'csv',
        },
      });

      expect(res.statusCode).toBe(202);
      const data = res.json().data;
      expect(data.id).toBeDefined();
      expect(data.reportType).toBe('orders');
      expect(data.format).toBe('csv');
      expect(data.status).toBe('ready');
      expect(data.expiresAt).toBeDefined();
    });
  });

  describe('GET /admin/report-exports and GET /admin/report-exports/:exportId', () => {
    it('returns the list of exports requested by authenticated staff', async () => {
      const view = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffAuthorizedExporter.staffId,
        staffAuthorizedExporter,
      );

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/report-exports',
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffAuthorizedExporter.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const list = res.json().data;
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe(view.id);
    });

    it('returns export details for specific export ID', async () => {
      const view = await exportService.createExport(
        { reportType: 'inventory', filters: {} },
        staffAuthorizedExporter.staffId,
        staffAuthorizedExporter,
      );

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/report-exports/${view.id}`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffAuthorizedExporter.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.id).toBe(view.id);
      expect(data.reportType).toBe('inventory');
    });
  });

  describe('GET /admin/report-exports/:exportId/download', () => {
    it('downloads generated export file with attachment Content-Disposition and nosniff headers', async () => {
      const view = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffAuthorizedExporter.staffId,
        staffAuthorizedExporter,
      );

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/report-exports/${view.id}/download`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffAuthorizedExporter.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain(
        'attachment; filename=',
      );
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.body).toContain('Order Number');
    });

    it('returns 410 GONE when downloading an expired export file (> 24 hours)', async () => {
      const view = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffAuthorizedExporter.staffId,
        staffAuthorizedExporter,
      );

      // Artificially expire the record
      const rawExp = (exportService as any).memoryExports.get(view.id);
      rawExp.expires_at = new Date(Date.now() - 1000);

      const csrf = await getCsrfToken();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/report-exports/${view.id}/download`,
        headers: {
          origin,
          'x-csrf-token': csrf,
          'x-staff-id': staffAuthorizedExporter.staffId,
        },
      });

      expect(res.statusCode).toBe(410);
      expect(res.json().error.code).toBe('RESOURCE_EXPIRED');
    });
  });
});
