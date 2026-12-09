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
import { Ops010Service } from '../../src/modules/operations/ops-010.service.js';
import { Ops011Service } from '../../src/modules/operations/ops-011.service.js';
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-011: Isolated Restore Drill & Protected Recovery (Integration)', () => {
  let app: NestFastifyApplication;
  let ops010Service: Ops010Service;
  let ops011Service: Ops011Service;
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
      'backups.view',
      'backups.manage',
      'jobs.execute',
      'settings.view',
      'settings.manage',
    ]),
    hasPermission: (code: string) => true,
    hasAllPermissions: (...codes: string[]) => true,
  };

  const staffManageOnly: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'ops_lead',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['backups.view', 'backups.manage']),
    hasPermission: (code: string) =>
      ['backups.view', 'backups.manage'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['backups.view', 'backups.manage'].includes(c)),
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
    permissions: new Set(['backups.view']),
    hasPermission: (code: string) => ['backups.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'backups.view'),
  };

  const staffNoPermissions: EffectiveStaffAuthority = {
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
      if (staffId === staffManageOnly.staffId) return staffManageOnly;
      if (staffId === staffViewerOnly.staffId) return staffViewerOnly;
      if (staffId === staffNoPermissions.staffId) return staffNoPermissions;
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

    ops010Service = app.get(Ops010Service);
    ops011Service = app.get(Ops011Service);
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

  describe('1. POST /api/v1/admin/backups/:backupId/restore-drill', () => {
    it('returns 401 or 403 when unauthenticated or missing CSRF', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/backups/b-123/restore-drill',
        headers: { origin },
      });
      expect([401, 403]).toContain(res.statusCode);
    });

    it('returns 403 when staff lacks backups.manage or jobs.execute permission', async () => {
      const csrf = await getCsrfToken(staffManageOnly.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/backups/b-123/restore-drill',
        headers: {
          origin,
          'x-staff-id': staffManageOnly.staffId, // Has backups.manage but lacks jobs.execute
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 200 with RestoreDrillResult when executed by authorized staff on verified backup', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/backups/${backup.id}/restore-drill`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
        payload: {
          reason: 'Semi-annual disaster recovery rehearsal',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.drillId).toBeDefined();
      expect(body.backupId).toBe(backup.id);
      expect(body.status).toBe('succeeded');
      expect(body.readabilityStatus).toBe('healthy');
      expect(body.sideEffectReconciliation.pausedEffectsCount).toBe(4);
      expect(body.sideEffectReconciliation.dedupProofVerified).toBe(true);
      expect(body.controlTotals.checksumVerified).toBe(true);
    });

    it('returns 422 when attempting restore drill on unverified backup', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: false,
      });
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/backups/${backup.id}/restore-drill`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
      });

      expect(res.statusCode).toBe(422);
    });

    it('returns 403 when targetDatabaseUri specifies live production host', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      const csrf = await getCsrfToken(staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/backups/${backup.id}/restore-drill`,
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
        payload: {
          targetDatabaseUri:
            'postgres://operator:secret@live-primary-db:5432/clothmart_prod',
        },
      });

      expect(res.statusCode).toBe(403);
    });
  });

  describe('2. GET /api/v1/admin/backups/:backupId/restore-drill', () => {
    it('returns 403 when staff lacks backups.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/backups/b-123/restore-drill',
        headers: {
          origin,
          'x-staff-id': staffNoPermissions.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 200 with recorded drill result for viewer staff', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });
      await ops011Service.runRestoreDrill({
        backupId: backup.id,
        operatorId: staffAdmin.staffId,
        reason: 'Integration drill seed',
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/backups/${backup.id}/restore-drill`,
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.backupId).toBe(backup.id);
      expect(body.status).toBe('succeeded');
    });

    it('returns 404 when no drill has been performed for the backup', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/backups/${backup.id}/restore-drill`,
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(404);
    });
  });
});
