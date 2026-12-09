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
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-008: Maintenance Gate & Central Controls (Integration)', () => {
  let app: NestFastifyApplication;
  let ops008Service: Ops008Service;

  const origin = 'http://localhost:3000';

  const staffSuperAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'owner',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set([
      'settings.view',
      'settings.manage',
      'diagnostics.view',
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
    permissions: new Set(['settings.view']),
    hasPermission: (code: string) => ['settings.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'settings.view'),
  };

  const staffAuditorOnly: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'auditor',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['audit.view']),
    hasPermission: (code: string) => ['audit.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'audit.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffSuperAdmin.staffId) return staffSuperAdmin;
      if (staffId === staffViewerOnly.staffId) return staffViewerOnly;
      if (staffId === staffAuditorOnly.staffId) return staffAuditorOnly;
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

  describe('1. Maintenance Settings API (/admin/settings/maintenance)', () => {
    it('GET returns 401 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/settings/maintenance',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('GET returns 403 when caller lacks settings.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffAuditorOnly.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('GET returns 200 with initial MaintenanceState and ETag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('W/"maintenance-rev-1"');
      const body = res.json();
      expect(body.enabled).toBe(false);
      expect(body.gateStatus).toBe('inactive');
      expect(body.noticeKey).toBe('scheduled_maintenance');
    });

    it('PUT returns 403 when caller lacks settings.manage', async () => {
      const { token, cookies } = await getCsrfToken(staffViewerOnly.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          enabled: true,
          scope: 'full',
          noticeKey: 'emergency_upgrade',
          reason: 'Unauthorized attempt',
        },
      });

      expect(res.statusCode).toBe(403);
    });

    it('PUT returns 409 Conflict when If-Match is mismatched', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          'if-match': 'W/"maintenance-rev-999"',
          cookie: cookieHeader,
        },
        payload: {
          enabled: true,
          scope: 'full',
          noticeKey: 'emergency_upgrade',
          reason: 'Concurrency check',
        },
      });

      expect(res.statusCode).toBe(409);
    });

    it('PUT returns 200 when enabling full maintenance with new ETag', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const reopeningTime = new Date(Date.now() + 3600 * 1000).toISOString();

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          'if-match': 'W/"maintenance-rev-1"',
          cookie: cookieHeader,
        },
        payload: {
          enabled: true,
          scope: 'full',
          noticeKey: 'system_upgrade',
          plannedReopeningAt: reopeningTime,
          reason: 'Scheduled database migration and infrastructure refresh',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('W/"maintenance-rev-2"');
      const body = res.json();
      expect(body.enabled).toBe(true);
      expect(body.scope).toBe('full');
      expect(body.gateStatus).toBe('active');
      expect(body.affectedSurfaces).toContain('storefront_catalog');
      expect(body.affectedSurfaces).toContain('cart_checkout');
      expect(body.plannedReopeningAt).toBe(reopeningTime);
    });
  });

  describe('2. Full Maintenance Gate Enforcement & Exemptions', () => {
    it('blocks ordinary visitor traffic with branded 503 and Retry-After', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: { origin },
      });

      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.headers['cache-control']).toContain('no-store');

      const body = res.json();
      expect(body.error?.code).toBe('MAINTENANCE_ACTIVE');
      expect(body.error?.noticeKey).toBe('system_upgrade');
      expect(body.error?.retryable).toBe(true);
    });

    it('rejects public query parameter bypass attempt (?bypass=secret)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile?bypass=secret_code_123',
        headers: { origin },
      });

      expect(res.statusCode).toBe(503);
      expect(res.json().error?.code).toBe('MAINTENANCE_ACTIVE');
    });

    it('allows exempt health and admin endpoints during full maintenance', async () => {
      // 1. Health live
      const healthRes = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
        headers: { origin },
      });
      expect(healthRes.statusCode).toBe(200);

      // 2. Staff CSRF
      const csrfRes = await app.inject({
        method: 'GET',
        url: '/api/v1/session/csrf?audience=staff',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });
      expect(csrfRes.statusCode).toBe(200);

      // 3. Admin settings maintenance
      const adminRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });
      expect(adminRes.statusCode).toBe(200);
    });

    it('allows authenticated staff to bypass maintenance', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/profile',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });

      // Bypasses 503 maintenance gate (returns 401/404 or actual profile since caller is staff)
      expect(res.statusCode).not.toBe(503);
    });
  });

  describe('3. Checkout-Only Maintenance Gate', () => {
    beforeAll(async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          enabled: true,
          scope: 'checkout_only',
          noticeKey: 'checkout_paused',
          reason: 'Switching to checkout-only scope for inventory count',
        },
      });
    });

    it('allows public catalog and read endpoints', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/health/ready',
        headers: { origin },
      });

      expect(res.statusCode).not.toBe(503);
    });

    it('blocks checkout and cart mutations with 503', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/place',
        headers: {
          origin,
          'content-type': 'application/json',
        },
        payload: {
          cartId: randomUUID(),
        },
      });

      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.headers['cache-control']).toContain('no-store');

      const body = res.json();
      expect(body.error?.code).toBe('MAINTENANCE_ACTIVE');
      expect(body.error?.noticeKey).toBe('checkout_paused');
    });
  });

  describe('4. Controlled Return to Service & Readiness', () => {
    it('refuses to deactivate maintenance when readiness check fails', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      // Simulate degraded dependency
      ops008Service.setMockReadinessFailure(
        'Database replica sync in progress',
      );

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          enabled: false,
          scope: 'checkout_only',
          noticeKey: 'reopening',
          reason: 'Attempted premature reopen',
        },
      });

      expect(res.statusCode).toBe(503);
      expect(ops008Service.getMaintenanceState().enabled).toBe(true);
    });

    it('deactivates maintenance mode and lowers gate when dependencies are ready', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      // Clear mock failure
      ops008Service.setMockReadinessFailure(null);

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/maintenance',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          enabled: false,
          scope: 'checkout_only',
          noticeKey: 'reopening',
          reason: 'Return to service completed successfully',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.enabled).toBe(false);
      expect(body.gateStatus).toBe('inactive');
      expect(body.affectedSurfaces).toEqual([]);

      // Verify checkout mutation is no longer blocked by maintenance gate
      const checkoutRes = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/place',
        headers: {
          origin,
          'content-type': 'application/json',
        },
        payload: { cartId: randomUUID() },
      });

      expect(checkoutRes.statusCode).not.toBe(503);
    });
  });
});
