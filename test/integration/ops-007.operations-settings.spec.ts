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
import { Ops007Service } from '../../src/modules/operations/ops-007.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-007: Operational Settings, Incidents, Audit & Operations Status (Integration)', () => {
  let app: NestFastifyApplication;
  let ops007Service: Ops007Service;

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
      'diagnostics.view',
      'diagnostics.manage',
      'settings.view',
      'settings.manage',
      'audit.view',
      'operations.view',
      'jobs.view',
      'reports.view',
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
    permissions: new Set([
      'diagnostics.view',
      'settings.view',
      'audit.view',
      'operations.view',
    ]),
    hasPermission: (code: string) =>
      [
        'diagnostics.view',
        'settings.view',
        'audit.view',
        'operations.view',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'diagnostics.view',
          'settings.view',
          'audit.view',
          'operations.view',
        ].includes(c),
      ),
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

    ops007Service = app.get(Ops007Service);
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

  describe('1. GET /admin/operations/summary', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/operations/summary',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 when caller lacks diagnostics.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/operations/summary',
        headers: {
          origin,
          'x-staff-id': staffAuditorOnly.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 200 with bounded OperationsSummary and zero secret leaks', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/operations/summary',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.observedAt).toBeDefined();
      expect(body.capacityState).toBeDefined();
      expect(body.memory.rssBytes).toBeGreaterThan(0);
      expect(body.storage.totalBytes).toBeGreaterThan(0);
      expect(body.databasePool.total).toBe(5);
      expect(body.cache.hitRatio).toBeGreaterThan(0);
      expect(Array.isArray(body.activeAlerts)).toBe(true);

      // Verify NO database URLs or env leaks
      const rawText = res.payload;
      expect(rawText).not.toContain('DATABASE_URL');
      expect(rawText).not.toContain('postgres://');
      expect(rawText).not.toContain('JWT_SECRET');
    });
  });

  describe('2. Operational Limits (/admin/settings/operational-limits)', () => {
    it('GET returns 200 with ETag and launch maxima', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/settings/operational-limits',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('W/"operational-limits-rev-1"');
      const body = res.json();
      expect(body.schemaVersion).toBe(1);
      expect(body.limits.registrationContactPer15Min).toBe(3);
      expect(body.deploymentOwned.maxDatabasePool).toBe(5);
    });

    it('PUT returns 403 when caller lacks settings.manage', async () => {
      const { token, cookies } = await getCsrfToken(staffViewerOnly.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/operational-limits',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          schemaVersion: 1,
          limits: { registrationContactPer15Min: 2 },
          reason: 'Attempted tighten without permission',
        },
      });

      expect(res.statusCode).toBe(403);
    });

    it('PUT returns 409 Conflict on mismatched If-Match', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/operational-limits',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          'if-match': 'W/"operational-limits-rev-999"', // Stale revision
          cookie: cookieHeader,
        },
        payload: {
          schemaVersion: 1,
          limits: { registrationContactPer15Min: 2 },
          reason: 'Concurrency test',
        },
      });

      expect(res.statusCode).toBe(409);
    });

    it('PUT returns 422 VALIDATION_FAILED when attempting to loosen limits beyond launch ceiling', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/operational-limits',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          schemaVersion: 1,
          limits: {
            registrationContactPer15Min: 10, // Ceiling is 3
          },
          reason: 'Unauthorized loosening',
        },
      });

      expect(res.statusCode).toBe(422);
      const code = res.json().error?.code || res.json().code;
      expect(code).toBe('VALIDATION_FAILED');
    });

    it('PUT returns 200 when tightening limits and emits audit event', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/operational-limits',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          'if-match': 'W/"operational-limits-rev-1"',
          cookie: cookieHeader,
        },
        payload: {
          schemaVersion: 1,
          limits: {
            registrationContactPer15Min: 2,
            loginIdentifierFailuresPer15Min: 4,
          },
          reason: 'Tightened limits due to brute force mitigation',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('W/"operational-limits-rev-2"');
      const body = res.json();
      expect(body.revision).toBe(2);
      expect(body.limits.registrationContactPer15Min).toBe(2);
      expect(body.limits.loginIdentifierFailuresPer15Min).toBe(4);
    });
  });

  describe('3. Logging Policy (/admin/settings/logging)', () => {
    it('GET returns 200 with LoggingPolicy and ETag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/settings/logging',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('W/"logging-policy-rev-1"');
      const body = res.json();
      expect(body.globalLevel).toBe('info');
      expect(body.quietHours.enabled).toBe(true);
    });

    it('PUT returns 422 when debug level exceeds 30 minutes', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const excessiveExpiry = new Date(
        Date.now() + 60 * 60 * 1000,
      ).toISOString(); // 1 hour

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/logging',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          globalLevel: 'info',
          moduleLevels: {
            orders: {
              level: 'debug',
              debugExpiresAt: excessiveExpiry,
            },
          },
          reason: 'Prolonged debug',
        },
      });

      expect(res.statusCode).toBe(422);
      const code = res.json().error?.code || res.json().code;
      expect(code).toBe('VALIDATION_FAILED');
    });

    it('PUT returns 200 when updating policy with valid debug <= 30 min', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const validExpiry = new Date(Date.now() + 20 * 60 * 1000).toISOString(); // 20 min

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/settings/logging',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          'if-match': 'W/"logging-policy-rev-1"',
          cookie: cookieHeader,
        },
        payload: {
          globalLevel: 'warn',
          moduleLevels: {
            orders: {
              level: 'debug',
              debugExpiresAt: validExpiry,
            },
          },
          reason: 'Temporary troubleshooting of order webhook',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('W/"logging-policy-rev-2"');
      const body = res.json();
      expect(body.revision).toBe(2);
      expect(body.globalLevel).toBe('warn');
      expect(body.moduleLevels.orders.level).toBe('debug');
    });
  });

  describe('4. Error Groups & Diagnostics Logs (/admin/errors & /admin/diagnostics/logs)', () => {
    let incidentId: string;

    beforeAll(async () => {
      const incident = await ops007Service.recordIncident({
        service: 'backend',
        module: 'orders',
        errorCode: 'PAYMENT_GATEWAY_TIMEOUT',
        severity: 'error',
        sample: { orderId: randomUUID(), retryCount: 2 },
      });
      incidentId = incident.id;
    });

    it('GET /admin/errors returns 200 with list of error groups', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/errors',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(0);
    });

    it('GET /admin/errors/:errorId returns 200 with ETag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/errors/${incidentId}`,
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBeDefined();
      const body = res.json();
      expect(body.id).toBe(incidentId);
      expect(body.errorCode).toBe('PAYMENT_GATEWAY_TIMEOUT');
    });

    it('PATCH /admin/errors/:errorId resolves incident and updates resolvedAt', async () => {
      const { token, cookies } = await getCsrfToken(staffSuperAdmin.staffId);
      const cookieHeader = cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/errors/${incidentId}`,
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
        },
        payload: {
          status: 'resolved',
          reason: 'Gateway restored and replayed transactions reconciled',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('resolved');
      expect(body.resolvedAt).toBeDefined();
    });

    it('GET /admin/diagnostics/logs returns 200 for approved source', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/diagnostics/logs?source=backend-app',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(0);
    });

    it('GET /admin/diagnostics/logs returns 422 for path traversal attempt', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/diagnostics/logs?source=../../etc/passwd',
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(422);
    });
  });

  describe('5. Audit Events (/admin/audit-events)', () => {
    it('returns 200 with recorded audit events from previous mutations', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/audit-events',
        headers: {
          origin,
          'x-staff-id': staffAuditorOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(0);

      const actions = body.data.map((e: any) => e.action);
      expect(actions).toContain('OPERATIONAL_LIMITS_UPDATE');
      expect(actions).toContain('LOGGING_POLICY_UPDATE');
    });

    it('returns 403 when caller lacks audit.view', async () => {
      // Create a staff without audit.view
      const staffNoAudit: EffectiveStaffAuthority = {
        staffId: randomUUID(),
        userId: randomUUID(),
        roleCode: 'clerk',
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

      (mockPermissionEvaluator as any).evaluateAuthority = async (
        id: string,
      ) => {
        if (id === staffNoAudit.staffId) return staffNoAudit;
        return staffSuperAdmin;
      };

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/audit-events',
        headers: {
          origin,
          'x-staff-id': staffNoAudit.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
    });
  });

  describe('6. Scoped Operation Status (/admin/operations/:operationId)', () => {
    it('returns 404 for nonexistent operationId', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/operations/${randomUUID()}`,
        headers: {
          origin,
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(404);
    });
  });
});
