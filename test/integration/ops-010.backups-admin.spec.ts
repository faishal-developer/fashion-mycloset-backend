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
import { Ops008Service } from '../../src/modules/operations/ops-008.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('OPS-010: Backups & Verification Admin API (Integration)', () => {
  let app: NestFastifyApplication;
  let ops010Service: Ops010Service;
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
    permissions: new Set(['backups.view']),
    hasPermission: (code: string) => ['backups.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'backups.view'),
  };

  const staffNoBackups: EffectiveStaffAuthority = {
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
      if (staffId === staffNoBackups.staffId) return staffNoBackups;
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
    ops008Service = app.get(Ops008Service);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('1. GET /api/v1/admin/backups (Metadata List)', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/backups',
        headers: { origin },
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 when staff lacks backups.view permission', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/backups',
        headers: {
          origin,
          'x-staff-id': staffNoBackups.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 200 with paginated BackupView list for authorized staff', async () => {
      // Seed a verified backup
      await ops010Service.createBackup(null, { autoVerify: true });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/backups?limit=10',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = res.json();
      expect(body.items).toBeDefined();
      expect(Array.isArray(body.items)).toBe(true);
      expect(body.items.length).toBeGreaterThan(0);

      const first = body.items[0];
      expect(first.id).toBeDefined();
      expect(first.backupKey).toBeDefined();
      expect(first.status).toBeDefined();
      expect(first.encrypted).toBe(true);
      expect(first.storageTarget).toBeDefined();
    });

    it('supports status query filter (status=verified)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/backups?status=verified',
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      for (const item of body.items) {
        expect(item.status).toBe('verified');
      }
    });
  });

  describe('2. GET /api/v1/admin/backups/:backupId (Detail View)', () => {
    it('returns 404 when backupId does not exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/backups/${randomUUID()}`,
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });
      expect(res.statusCode).toBe(404);
    });

    it('returns 200 with complete BackupView and integrity metadata', async () => {
      const backup = await ops010Service.createBackup(null, {
        autoVerify: true,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/backups/${backup.id}`,
        headers: {
          origin,
          'x-staff-id': staffViewerOnly.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const view = res.json();
      expect(view.id).toBe(backup.id);
      expect(view.backupKey).toBe(backup.backupKey);
      expect(view.status).toBe('verified');
      expect(view.checksum).toBe(backup.checksum);
      expect(view.byteSize).toBe(backup.byteSize);
      expect(view.encrypted).toBe(true);
      expect(view.mediaManifest.itemsCount).toBeGreaterThan(0);
      expect(view.sanitizedRestoreResult.verificationPassed).toBe(true);

      // Verify secret isolation
      const str = JSON.stringify(view);
      expect(str).not.toContain('secret');
      expect(str).not.toContain('password');
      expect(str).not.toContain('encryptionKey');
    });
  });

  describe('3. Maintenance Gate Precedence', () => {
    it('maintenance gate blocks public traffic while allowing staff backups admin reads', async () => {
      // 1. Enable maintenance
      await ops008Service.updateMaintenanceState(
        {
          enabled: true,
          scope: 'full',
          noticeKey: 'scheduled_maintenance',
          message: 'Maintenance in progress',
          reason: 'OPS-010 backup testing',
        },
        { staffId: staffAdmin.staffId, role: 'owner' },
      );

      // 2. Public request blocked
      const publicRes = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home',
        headers: { origin },
      });
      expect(publicRes.statusCode).toBe(503);

      // 3. Staff backup query allowed through exempt surface
      const staffRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/backups',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });
      expect(staffRes.statusCode).toBe(200);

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
