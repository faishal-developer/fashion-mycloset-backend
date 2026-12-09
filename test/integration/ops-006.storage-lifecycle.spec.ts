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
import { JobHandlerRegistry } from '../../src/modules/operations/jobs/job-handler.registry.js';
import { Ops006Service } from '../../src/modules/operations/ops-006.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-006: Storage Capacity Lifecycle and Expired Artifacts (Integration)', () => {
  let app: NestFastifyApplication;
  let jobRegistry: JobHandlerRegistry;
  let ops006Service: Ops006Service;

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

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAdmin.staffId) return staffAdmin;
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

    jobRegistry = moduleRef.get(JobHandlerRegistry);
    ops006Service = moduleRef.get(Ops006Service);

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

  describe('Handler Registrations in Operations Container', () => {
    it('registers expired_artifacts and log_storage_audit handlers in JobHandlerRegistry', () => {
      expect(jobRegistry.isRegistered('expired_artifacts')).toBe(true);
      expect(jobRegistry.isRegistered('log_storage_audit')).toBe(true);
    });
  });

  describe('Manual Execution of Cleanup Jobs via Jobs API', () => {
    it('enqueues expired_artifacts manual run with 202 Accepted', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/jobs/expired_artifacts/run',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          overrideWindow: true,
          reason: 'Manual cleanup test of expired artifacts',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body.data.jobKey).toBe('expired_artifacts');
      expect(body.data.status).toBe('queued');
    });

    it('enqueues log_storage_audit manual run with 202 Accepted', async () => {
      const { token, cookies } = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/jobs/log_storage_audit/run',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': token,
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        payload: {
          overrideWindow: true,
          reason: 'Manual rotation test of log storage',
        },
      });

      expect(res.statusCode).toBe(202);
      const body = res.json();
      expect(body.data.jobKey).toBe('log_storage_audit');
      expect(body.data.status).toBe('queued');
    });
  });

  describe('Capacity Status and Quota Gating', () => {
    it('returns capacity status with degradation level and operational permissions', () => {
      const status = ops006Service.getCapacityStatus();
      expect(status).toHaveProperty('level');
      expect(status).toHaveProperty('percentage');
      expect(status).toHaveProperty('allowHeavyExports');
      expect(status).toHaveProperty('allowOptionalIntake');
      expect(status).toHaveProperty('allowOrders');
    });
  });
});
