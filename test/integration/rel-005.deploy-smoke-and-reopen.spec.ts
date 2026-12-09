import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('REL-005: Deploy, Maintenance Gate, Smoke and Controlled Reopen (Integration)', () => {
  let app: NestFastifyApplication;
  let ops008Service: Ops008Service;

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
      'settings.view',
      'settings.manage',
      'diagnostics.view',
    ]),
    hasPermission: (_code: string) => true,
    hasAllPermissions: (..._codes: string[]) => true,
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

    ops008Service = moduleRef.get(Ops008Service);
  });

  afterAll(async () => {
    if (ops008Service) {
      // Ensure maintenance mode is reset
      try {
        await ops008Service.updateMaintenanceState(
          {
            enabled: false,
            scope: 'full',
            noticeKey: 'operational',
            reason: 'Test cleanup',
          },
          { staffId: staffAdmin.staffId, role: 'owner' },
        );
      } catch {
        // ignore
      }
    }
    if (app) {
      await app.close();
    }
  });

  describe('1. Pre-Deployment Operational Baseline', () => {
    it('serves public traffic normally when maintenance mode is inactive', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
      });
      expect(res.statusCode).toBe(200);

      const bootstrapRes = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=en',
      });
      expect(bootstrapRes.statusCode).toBe(200);
    });
  });

  describe('2. Engaging Maintenance Window (OPS-008)', () => {
    it('activates maintenance gate and blocks public traffic with 503 SERVICE_UNAVAILABLE', async () => {
      // Engage maintenance mode
      const updatedState = await ops008Service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'scheduled_deployment',
          reason: 'Deploying release v2.4.0 with database migrations',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );

      expect(updatedState.enabled).toBe(true);
      expect(updatedState.gateStatus).toBe('active');

      // Public request is intercepted by maintenance gate
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=en',
      });

      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('300');
      const body = res.json();
      expect(body.error.code).toBe('MAINTENANCE_ACTIVE');
    });

    it('keeps liveness probes available so host container supervisor does not kill the process', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
      });

      // Liveness must remain 200 OK during maintenance
      expect(res.statusCode).toBe(200);
    });

    it('allows administrative requests to pass through maintenance gate', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/session/csrf?audience=staff',
        headers: {
          origin: 'http://localhost:3000',
          'x-staff-id': staffAdmin.staffId,
        },
      });

      // Staff requests pass through
      expect(res.statusCode).toBe(200);
    });
  });

  describe('3. Readiness Verification & Failure Prevention', () => {
    it('prevents deactivating maintenance mode if critical dependency readiness check fails', async () => {
      // Simulate database failure during deployment
      ops008Service.setMockReadinessFailure(
        'Database connection timeout during post-migration verification',
      );

      await expect(
        ops008Service.updateMaintenanceState(
          {
            enabled: false,
            scope: 'full',
            noticeKey: 'operational',
            reason: 'Attempting to reopen traffic prematurely',
          },
          { staffId: staffAdmin.staffId, role: 'owner' },
        ),
      ).rejects.toThrow(DomainException);

      // Verify gate is still active
      const state = ops008Service.getMaintenanceState();
      expect(state.enabled).toBe(true);
    });
  });

  describe('4. Controlled Reopen & Smoke Suite', () => {
    it('deactivates maintenance mode and fully restores public service after successful verification', async () => {
      // Clear mock readiness failure
      ops008Service.setMockReadinessFailure(null);

      // Successfully deactivate maintenance mode
      const reopenedState = await ops008Service.updateMaintenanceState(
        {
          enabled: false,
          scope: 'full',
          noticeKey: 'operational',
          reason: 'Release verification and smoke suite passed successfully',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );

      expect(reopenedState.enabled).toBe(false);
      expect(reopenedState.gateStatus).toBe('inactive');

      // Public traffic is immediately restored
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=en',
      });

      expect(res.statusCode).toBe(200);
    });
  });
});
