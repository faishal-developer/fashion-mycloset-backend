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
import { Ops005Service } from '../../src/modules/operations/ops-005.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-005: Retention Policies, Manifests and Coverage (Integration)', () => {
  let app: NestFastifyApplication;
  let retentionService: Ops005Service;

  const origin = 'http://localhost:3000';

  const staffAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'owner',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: false,
    permissions: new Set(['retention.view', 'retention.manage']),
    hasPermission: (code: string) =>
      ['retention.view', 'retention.manage'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['retention.view', 'retention.manage'].includes(c)),
  };

  const staffViewerOnly: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'auditor',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['retention.view']), // Missing retention.manage
    hasPermission: (code: string) => ['retention.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      ['retention.view'].includes(codes[0]),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAdmin.staffId) return staffAdmin;
      if (staffId === staffViewerOnly.staffId) return staffViewerOnly;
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

    retentionService = moduleRef.get(Ops005Service);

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

  describe('Authentication & Authorization', () => {
    it('returns 401 Unauthorized without staff authentication', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/retention/policies',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 Forbidden when viewer attempts to patch retention policy', async () => {
      const { token, cookies } = await getCsrfToken(staffViewerOnly.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const { items } = retentionService.listPolicies();
      const policyId = items[0].id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/retention/policies/${policyId}`,
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          retainDays: 20,
          reason: 'Unauthorized patch attempt',
        },
      });

      expect(res.statusCode).toBe(403);
    });
  });

  describe('Retention Policies API', () => {
    let testPolicyId: string;

    it('GET /admin/retention/policies returns allowlisted policies', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/retention/policies',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(13);
      expect(body.total).toBe(13);

      testPolicyId = body.data.find(
        (p: any) => p.dataClass === 'analytics.visitor_events',
      ).id;
    });

    it('GET /admin/retention/policies/:policyId retrieves policy with ETag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/retention/policies/${testPolicyId}`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.id).toBe(testPolicyId);
      expect(body.data.dataClass).toBe('analytics.visitor_events');
      expect(res.headers['etag']).toBe(`W/"ret-pol-${testPolicyId}-1"`);
    });

    it('POST /admin/retention/policies/:policyId/preview returns bounded calculation without persistence', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/retention/policies/${testPolicyId}/preview`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          retainDays: 14,
          reason: 'Preview 14-day retention for visitor events',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.approximate).toBe(true);
      expect(body.data.blockedReasons).toHaveLength(0);

      // Verify original policy was unchanged
      const verifyRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/retention/policies/${testPolicyId}`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });
      expect(verifyRes.json().data.retainDays).toBe(30);
    });

    it('PATCH /admin/retention/policies/:policyId updates retention and increments revision', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/retention/policies/${testPolicyId}`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
          'if-match': `W/"ret-pol-${testPolicyId}-1"`,
        },
        payload: {
          retainDays: 15,
          reason:
            'Shorten visitor retention to 15 days for storage optimization',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.retainDays).toBe(15);
      expect(body.data.policyRevision).toBe(2);
      expect(res.headers['etag']).toBe(`W/"ret-pol-${testPolicyId}-2"`);
    });
  });

  describe('Retention Coverage API', () => {
    it('GET /admin/retention/coverage returns raw date ranges and active holds', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/retention/coverage',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.intakeHorizonHours).toBe(72);
      expect(body.data.windows.length).toBeGreaterThan(0);
    });
  });

  describe('Retention Manifests API', () => {
    let manifestId: string;

    beforeAll(() => {
      const now = new Date();
      const manifest = retentionService.createManifest(
        'analytics.visitor_events',
        {
          windowStart: new Date(now.getTime() - 40 * 86400000),
          windowEnd: new Date(now.getTime() - 15 * 86400000),
        },
      );
      manifestId = manifest.id;
    });

    it('GET /admin/retention/manifests lists created manifests', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/retention/manifests',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.some((m: any) => m.id === manifestId)).toBe(true);
    });

    it('GET /admin/retention/manifests/:manifestId retrieves manifest with frozen snapshot and evidence', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/retention/manifests/${manifestId}`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.id).toBe(manifestId);
      expect(body.data.dataClass).toBe('analytics.visitor_events');
      expect(body.data.effectivePolicySnapshot).toBeDefined();
      expect(body.data.evidence).toHaveLength(1);
    });
  });
});
