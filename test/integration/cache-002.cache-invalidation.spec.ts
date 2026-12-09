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
import { OpsCache002Service } from '../../src/modules/operations/cache-002.service.js';
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('CACHE-002: Approved Bounded Cache & Scoped Invalidation (Integration)', () => {
  let app: NestFastifyApplication;
  let cache001Service: OpsCache001Service;
  let cache002Service: OpsCache002Service;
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

    cache001Service = app.get(OpsCache001Service);
    cache002Service = app.get(OpsCache002Service);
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

  describe('1. GET /api/v1/admin/cache (Diagnostics & Filtering)', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 when staff lacks diagnostics.view', async () => {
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

    it('returns 200 with diagnostics and supports namespace filter', async () => {
      // Warm up an entry
      await cache001Service.getOrSet(
        'b2c:v1:bn:catalog:item1:gen1',
        'C60',
        async () => ({ id: 1 }),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/cache?namespace=catalog',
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
      expect(body.namespaces.catalog).toBeDefined();
    });
  });

  describe('2. POST /api/v1/admin/cache/invalidations (Scoped Invalidation)', () => {
    it('returns 401 or 403 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/invalidations',
        headers: { origin },
        payload: { scope: 'product', resourceId: 'p1', reason: 'Update' },
      });
      expect([401, 403]).toContain(res.statusCode);
    });

    it('returns 403 when staff lacks diagnostics.manage', async () => {
      const csrf = await getCsrfToken(staffViewerOnly.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/invalidations',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
          'idempotency-key': randomUUID(),
        },
        payload: { scope: 'product', resourceId: 'p1', reason: 'Update' },
      });

      expect(res.statusCode).toBe(403);
    });

    it('returns 422 when Idempotency-Key header is missing', async () => {
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/invalidations',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
        payload: { scope: 'product', resourceId: 'p1', reason: 'Update' },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('VALIDATION_FAILED');
    });

    it('returns 422 when entity scope is missing resourceId', async () => {
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/invalidations',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
          'idempotency-key': randomUUID(),
        },
        payload: { scope: 'product', reason: 'Missing resourceId' },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('VALIDATION_FAILED');
    });

    it('returns 202 Accepted with CacheOperation on valid request', async () => {
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
      const idemKey = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/invalidations',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
          'idempotency-key': idemKey,
        },
        payload: {
          scope: 'product',
          resourceId: 'prod_integration_1',
          reason: 'Catalog price adjustment',
        },
      });

      expect(res.statusCode).toBe(202);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const op = res.json();
      expect(op.operationId).toBeDefined();
      expect(op.status).toBe('completed');
      expect(op.scope).toBe('product');
      expect(op.resourceId).toBe('prod_integration_1');
      expect(op.statusUrl).toBe(`/api/v1/admin/operations/${op.operationId}`);
      expect(op.propagatedAt).toBeDefined();

      // Test Idempotent Replay: repeat exact same request
      const replayRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/cache/invalidations',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
          'idempotency-key': idemKey,
        },
        payload: {
          scope: 'product',
          resourceId: 'prod_integration_1',
          reason: 'Catalog price adjustment',
        },
      });

      expect(replayRes.statusCode).toBe(202);
      const replayOp = replayRes.json();
      expect(replayOp.operationId).toBe(op.operationId);
    });
  });

  describe('3. Operation View Status (GET /api/v1/admin/operations/:operationId)', () => {
    it('returns OperationView projection for completed invalidation operation', async () => {
      // Trigger invalidation directly via service
      const op = await cache002Service.invalidateScoped(
        { scope: 'content', reason: 'About Us update' },
        { staffId: staffAdmin.staffId, role: 'owner' },
        randomUUID(),
      );

      const opView = cache002Service.getOperation(op.operationId);
      expect(opView.id).toBe(op.operationId);
      expect(opView.kind).toBe('cache_invalidation');
      expect(opView.status).toBe('completed');
      expect(opView.progress).toBeDefined();
    });
  });

  describe('4. Maintenance Gate & Invalidation Precedence', () => {
    it('maintenance gate strictly precedes public cached responses', async () => {
      // 1. Warm cache item
      await cache001Service.getOrSet(
        'b2c:v1:bn:storefront:home:gen1',
        'C60',
        async () => ({
          hero: 'Warm cached banner',
        }),
      );

      // 2. Enable maintenance mode via Ops008Service
      await ops008Service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'scheduled_maintenance',
          message: 'Maintenance in progress',
          reason: 'CACHE-002 integration check',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );

      // 3. Public request must return 503 MAINTENANCE_ACTIVE
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home',
        headers: { origin },
      });

      expect(res.statusCode).toBe(503);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('MAINTENANCE_ACTIVE');

      // 4. Return to service
      await ops008Service.updateMaintenanceState(
        {
          enabled: false,
          scope: 'full',
          noticeKey: 'scheduled_maintenance',
          reason: 'Maintenance complete',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );
    });
  });
});
