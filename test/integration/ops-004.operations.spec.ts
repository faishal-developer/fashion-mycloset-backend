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
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-004: Owner Schedules, Maintenance Window and Runtime Controls (Integration)', () => {
  let app: NestFastifyApplication;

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
    permissions: new Set(['jobs.view', 'jobs.manage', 'jobs.execute']),
    hasPermission: (code: string) =>
      ['jobs.view', 'jobs.manage', 'jobs.execute'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['jobs.view', 'jobs.manage', 'jobs.execute'].includes(c),
      ),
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
    permissions: new Set(['jobs.view']), // Missing jobs.manage, jobs.execute
    hasPermission: (code: string) => ['jobs.view'].includes(code),
    hasAllPermissions: (...codes: string[]) => ['jobs.view'].includes(codes[0]),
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
    const token = body.csrfToken;
    const cookies = res.cookies;
    return { token, cookies };
  }

  describe('Authentication & Authorization', () => {
    it('returns 401 Unauthorized without staff identity', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 Forbidden when viewer tries to patch runtime controls', async () => {
      const { token, cookies } = await getCsrfToken(staffViewerOnly.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/jobs/runtime-controls',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          dispatcherIntervalSeconds: 30,
          reason: 'Attempt unauthorized patch',
        },
      });

      expect(res.statusCode).toBe(403);
    });
  });

  describe('Literal Routes Registered Before :jobKey', () => {
    it('GET /admin/jobs/window matches literal route and returns MaintenanceWindow', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs/window',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveProperty('startHour', 3);
      expect(body.data).toHaveProperty('endHour', 7);
      expect(body.data).toHaveProperty('timezone', 'Asia/Dhaka');
      expect(res.headers['etag']).toBe('W/"mw-1"');
    });

    it('GET /admin/jobs/runtime-controls matches literal route and returns RuntimeControls', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs/runtime-controls',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveProperty('dispatcherIntervalSeconds', 15);
      expect(body.data).toHaveProperty('watchdogIntervalSeconds', 60);
      expect(body.data).toHaveProperty('outboxRetryIntervalSeconds', 10);
      expect(body.data).toHaveProperty('heavyConcurrency', 1);
      expect(res.headers['etag']).toBe('W/"rc-1"');
    });
  });

  describe('Maintenance Window and Runtime Controls Modifications', () => {
    it('PUT /admin/jobs/window updates window settings', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/jobs/window',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          timezone: 'Asia/Dhaka',
          startHour: 2,
          endHour: 6,
          reason: 'Adjusting maintenance window for seasonal rollup',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.startHour).toBe(2);
      expect(body.data.endHour).toBe(6);
      expect(body.data.revision).toBe(2);
      expect(res.headers['etag']).toBe('W/"mw-2"');
    });

    it('PATCH /admin/jobs/runtime-controls updates safe intervals', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/jobs/runtime-controls',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          dispatcherIntervalSeconds: 25,
          watchdogIntervalSeconds: 90,
          outboxRetryIntervalSeconds: 15,
          reason: 'Optimizing background workers for daytime traffic',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.dispatcherIntervalSeconds).toBe(25);
      expect(body.data.watchdogIntervalSeconds).toBe(90);
      expect(body.data.outboxRetryIntervalSeconds).toBe(15);
      expect(body.data.heavyConcurrency).toBe(1);
      expect(res.headers['etag']).toBe('W/"rc-2"');
    });
  });

  describe('Job Catalog & Schedules', () => {
    it('GET /admin/jobs lists all 10 registered catalog jobs', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(10);
      expect(body.total).toBe(10);

      const keys = body.data.map((j: any) => j.jobKey);
      expect(keys).toContain('cod_review');
      expect(keys).toContain('daily_rollup');
      expect(keys).toContain('rankings');
      expect(keys).toContain('backup');
      expect(keys).toContain('backup_verify');
      expect(keys).toContain('retention');
      expect(keys).toContain('expired_artifacts');
      expect(keys).toContain('sitemap');
      expect(keys).toContain('log_storage_audit');
      expect(keys).toContain('restore_drill');
    });

    it('GET /admin/jobs/:jobKey retrieves job detail with next 5 occurrences and ETag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs/backup',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.jobKey).toBe('backup');
      expect(body.data.nextOccurrences).toHaveLength(5);
      expect(res.headers['etag']).toBe('W/"job-backup-1"');
    });

    it('POST /admin/jobs/:jobKey/schedule-preview generates preview without persisting changes', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/jobs/backup/schedule-preview',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          cronExpression: '15 4 * * *',
          timezone: 'Asia/Dhaka',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.valid).toBe(true);
      expect(body.data.nextOccurrences).toHaveLength(5);

      // Verify original definition in GET /admin/jobs/backup was NOT altered
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs/backup',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });
      expect(getRes.json().data.cronExpression).toBe('30 4 * * *');
    });

    it('PATCH /admin/jobs/:jobKey updates schedule and increments revision', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/jobs/backup',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
          'if-match': 'W/"job-backup-1"',
        },
        payload: {
          cronExpression: '40 4 * * *',
          batchSize: 180,
          reason: 'Adjusting backup time',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.cronExpression).toBe('40 4 * * *');
      expect(body.data.batchSize).toBe(180);
      expect(body.data.configRevision).toBe(2);
      expect(res.headers['etag']).toBe('W/"job-backup-2"');
    });
  });

  describe('Manual Job Run & Lifecycle', () => {
    let runId: string;

    it('POST /admin/jobs/:jobKey/run enqueues manual run with 202 Accepted', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/jobs/cod_review/run',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          overrideWindow: true,
          reason: 'Manual COD reconciliation audit run',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body.data.jobKey).toBe('cod_review');
      expect(body.data.status).toBe('queued');
      expect(body.data.triggerType).toBe('manual');
      runId = body.data.id;
    });

    it('GET /admin/job-runs lists runs', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/job-runs',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.some((r: any) => r.id === runId)).toBe(true);
    });

    it('GET /admin/job-runs/:runId retrieves single run detail', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/job-runs/${runId}`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.id).toBe(runId);
      expect(body.data.jobKey).toBe('cod_review');
    });

    it('POST /admin/job-runs/:runId/cancel cancels the run cooperatively', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/job-runs/${runId}/cancel`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Cancellation requested for maintenance verification',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body.data.status).toBe('cancelled');
      expect(body.data.cancelRequestedAt).not.toBeNull();
    });

    it('POST /admin/job-runs/:runId/retry re-enqueues run keeping frozen original snapshot', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/job-runs/${runId}/retry`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Retry run after resolving cancellation reason',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body.data.id).toBe(runId); // Reuses the same run ID!
      expect(body.data.status).toBe('queued');
    });
  });
});
