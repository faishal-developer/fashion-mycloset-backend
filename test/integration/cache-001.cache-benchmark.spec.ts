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
import { OpsCache001Service } from '../../src/modules/operations/cache-001.service.js';
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('CACHE-001: Cache Evaluation, Diagnostics & Benchmark (Integration)', () => {
  let app: NestFastifyApplication;
  let cacheService: OpsCache001Service;
  let ops008Service: Ops008Service;

  const origin = 'http://localhost:3000';

  const staffAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'owner',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set([
      'diagnostics.view',
      'diagnostics.manage',
      'settings.view',
      'settings.manage',
    ]),
    hasPermission: (code: string) => true,
    hasAllPermissions: (...codes: string[]) => true,
  };

  const staffViewerOnly: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['diagnostics.view']),
    hasPermission: (code: string) => ['diagnostics.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'diagnostics.view'),
  };

  const staffNoDiagnostics: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'support',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['customers.view']),
    hasPermission: (code: string) => ['customers.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'customers.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAdmin.staffId) return staffAdmin;
      if (staffId === staffViewerOnly.staffId) return staffViewerOnly;
      if (staffId === staffNoDiagnostics.staffId) return staffNoDiagnostics;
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

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    cacheService = app.get(OpsCache001Service);
    ops008Service = app.get(Ops008Service);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function getCsrfToken(staffId: string) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: {
        origin,
        'x-staff-id': staffId,
      },
    });
    const body = res.json();
    return { token: body.csrfToken, cookies: res.cookies };
  }

  describe('1. GET /api/v1/admin/cache (Diagnostics)', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 when staff lacks diagnostics.view permission', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache',
        headers: {
          origin,
          'x-staff-id': staffNoDiagnostics.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 200 with CacheDiagnostics envelope when authorized', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.driver).toBeDefined();
      expect(body.totalBytes).toBeDefined();
      expect(body.maxBytes).toBe(8 * 1024 * 1024);
      expect(body.entryCount).toBeDefined();
      expect(body.maxEntries).toBe(500);
      expect(body.namespaces).toBeDefined();
      expect(body.observedAt).toBeDefined();
    });
  });

  describe('2. GET /api/v1/admin/cache/benchmark (Evaluation Suite)', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache/benchmark',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 when staff lacks diagnostics.view permission', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache/benchmark',
        headers: {
          origin,
          'x-staff-id': staffNoDiagnostics.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 200 with complete BenchmarkSuiteReport and ADR-004 decision record', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache/benchmark?samples=5',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const report = res.json();

      expect(report.timestamp).toBeDefined();
      expect(report.workloadResults.length).toBeGreaterThan(0);
      expect(report.resourceSnapshots.uncached).toBeDefined();
      expect(report.resourceSnapshots.in_memory_8mib).toBeDefined();
      expect(report.resourceSnapshots.redis_32mib).toBeDefined();
      expect(report.degradationProbe.safeDegradationVerified).toBe(true);

      // Verify recommendation
      expect(report.selectedRecommendation.recommendedDriver).toBe(
        'in_memory_8mib',
      );
      expect(report.selectedRecommendation.governanceReference).toBe(
        'ADR-004 / GOV-002',
      );
      expect(report.selectedRecommendation.approvedExceptionRequired).toBe(
        true,
      );
      expect(
        report.selectedRecommendation.ceilingEnforcement.maxTotalBytes,
      ).toBe(8 * 1024 * 1024);
    });
  });

  describe('3. POST /api/v1/admin/cache/benchmark (Trigger Fresh Run)', () => {
    it('returns 403 when staff has view-only permission', async () => {
      const csrf = await getCsrfToken(staffViewerOnly.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/benchmark?samples=5',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
      });

      expect(res.statusCode).toBe(403);
    });

    it('returns 200 when staff has diagnostics.manage permission', async () => {
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/benchmark?samples=5',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
      });

      expect(res.statusCode).toBe(200);
      const report = res.json();
      expect(report.selectedRecommendation.recommendedDriver).toBe(
        'in_memory_8mib',
      );
    });
  });

  describe('4. Maintenance Gate & Cache Precedence', () => {
    it('maintenance gate strictly precedes cache hits, returning 503 MAINTENANCE_ACTIVE', async () => {
      // 1. Warm cache item
      await cacheService.getOrSet(
        'b2c:v1:bn:storefront:home:gen1',
        'C60',
        async () => ({
          hero: 'Warm cached banner',
        }),
      );

      // 2. Enable full maintenance mode via Ops008Service
      await ops008Service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          message: 'System upgrade in progress',
          reason: 'Testing maintenance gate ahead of cache',
          noticeKey: 'scheduled_maintenance',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );

      // 3. Request a public endpoint (which would otherwise hit or load cache)
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home',
        headers: { origin },
      });

      // Must be intercepted by maintenance gate before any cache return
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.headers['cache-control']).toBe(
        'private, no-store, no-cache, must-revalidate',
      );
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('MAINTENANCE_ACTIVE');

      // 4. Return to service
      await ops008Service.updateMaintenanceState(
        {
          enabled: false,
          scope: 'full',
          reason: 'Maintenance completed',
          noticeKey: 'scheduled_maintenance',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );
    });
  });
});
