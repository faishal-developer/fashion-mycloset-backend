import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ReportExportService } from '../../src/modules/reporting/rep-004.export.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REP-004 Unit: Private Bounded CSV/XLSX Exports and Expiry', () => {
  let exportService: ReportExportService;
  let mockDb: any;

  const staffSuperAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set([
      'reports.export',
      'reports.view',
      'orders.view',
      'finance.view',
      'inventory.view',
      'catalog.view',
    ]),
    hasPermission: () => true,
    hasAllPermissions: () => true,
  };

  const staffExporterNoFinance: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'order_operator',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['reports.export', 'reports.view', 'orders.view']),
    hasPermission: (c: string) =>
      ['reports.export', 'reports.view', 'orders.view'].includes(c),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['reports.export', 'reports.view', 'orders.view'].includes(c),
      ),
  };

  beforeEach(() => {
    mockDb = {
      isConfigured: () => false,
      query: vi.fn(),
    };
    exportService = new ReportExportService(mockDb);
    exportService.clearMemory();
  });

  describe('CSV Formula Injection Defense (escapeCsvCell)', () => {
    it('sanitizes formula-triggering characters (=, +, -, @, \\t, \\r)', () => {
      expect(exportService.escapeCsvCell('=1+1')).toBe("'=1+1");
      expect(exportService.escapeCsvCell('+8801700000000')).toBe(
        "'+8801700000000",
      );
      expect(exportService.escapeCsvCell('-500')).toBe("'-500");
      expect(exportService.escapeCsvCell('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)");
      expect(exportService.escapeCsvCell('Normal text')).toBe('Normal text');
      expect(exportService.escapeCsvCell('12345')).toBe('12345');
    });

    it('escapes cells containing commas and quotes according to RFC 4180', () => {
      expect(exportService.escapeCsvCell('Banani, Dhaka')).toBe(
        '"Banani, Dhaka"',
      );
      expect(exportService.escapeCsvCell('He said "Hello"')).toBe(
        '"He said ""Hello"""',
      );
    });
  });

  describe('createExport — Permissions, Validation & Idempotency', () => {
    it('strictly forbids raw demographic exports with 422 VALIDATION_FAILED', async () => {
      await expect(
        exportService.createExport(
          { reportType: 'demographics' as any, filters: {} },
          staffSuperAdmin.staffId,
          staffSuperAdmin,
        ),
      ).rejects.toThrow(DomainException);

      try {
        await exportService.createExport(
          { reportType: 'order_audience' as any, filters: {} },
          staffSuperAdmin.staffId,
          staffSuperAdmin,
        );
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain('No demographic export type exists');
      }
    });

    it('rejects export when staff lacks required source permissions', async () => {
      // Trying to export profit_loss without finance.view
      await expect(
        exportService.createExport(
          { reportType: 'profit_loss', filters: {} },
          staffExporterNoFinance.staffId,
          staffExporterNoFinance,
        ),
      ).rejects.toThrow(DomainException);

      try {
        await exportService.createExport(
          { reportType: 'profit_loss', filters: {} },
          staffExporterNoFinance.staffId,
          staffExporterNoFinance,
        );
      } catch (err: any) {
        expect(err.code).toBe('PERMISSION_DENIED');
        expect(err.message).toContain('finance.view');
      }
    });

    it('creates an export record with 24-hour expiration horizon', async () => {
      const now = Date.now();
      const view = await exportService.createExport(
        { reportType: 'orders', filters: { startDate: '2026-04-15' } },
        staffSuperAdmin.staffId,
        staffSuperAdmin,
      );

      expect(view.id).toBeDefined();
      expect(view.status).toBe('ready');
      expect(view.format).toBe('csv');
      const expiresAtMs = new Date(view.expiresAt).getTime();
      // Should expire approximately 24 hours from now
      expect(expiresAtMs - now).toBeGreaterThanOrEqual(23.9 * 60 * 60 * 1000);
      expect(expiresAtMs - now).toBeLessThanOrEqual(24.1 * 60 * 60 * 1000);
    });

    it('replays identical export record when Idempotency-Key is reused', async () => {
      const idempotencyKey = 'idemp-export-test-123';
      const view1 = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffSuperAdmin.staffId,
        staffSuperAdmin,
        idempotencyKey,
      );

      const view2 = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffSuperAdmin.staffId,
        staffSuperAdmin,
        idempotencyKey,
      );

      expect(view2.id).toBe(view1.id);
      expect(view2.expiresAt).toBe(view1.expiresAt);
    });
  });

  describe('downloadExport — Ownership & 24-Hour Expiry', () => {
    it('rejects download by non-owner staff with 403 PERMISSION_DENIED', async () => {
      const view = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffExporterNoFinance.staffId, // Owned by staffExporterNoFinance
        staffExporterNoFinance,
      );

      const otherStaff: EffectiveStaffAuthority = {
        staffId: randomUUID(),
        userId: randomUUID(),
        roleCode: 'other_operator',
        staffStatus: 'active',
        userStatus: 'active',
        permissionRevision: 1,
        isSuperAdmin: false,
        isGovernance: false,
        permissions: new Set(['reports.export', 'reports.view', 'orders.view']),
        hasPermission: () => true,
        hasAllPermissions: () => true,
      };

      await expect(
        exportService.downloadExport(view.id, otherStaff.staffId, otherStaff),
      ).rejects.toThrow(DomainException);
    });

    it('rejects download of expired files (> 24 hours) with RESOURCE_EXPIRED', async () => {
      const view = await exportService.createExport(
        { reportType: 'orders', filters: {} },
        staffSuperAdmin.staffId,
        staffSuperAdmin,
      );

      // Artificially expire the record by backdating expires_at
      const rawExp = (exportService as any).memoryExports.get(view.id);
      expect(rawExp).toBeDefined();
      rawExp.expires_at = new Date(Date.now() - 1000); // Expired 1 second ago

      await expect(
        exportService.downloadExport(
          view.id,
          staffSuperAdmin.staffId,
          staffSuperAdmin,
        ),
      ).rejects.toThrow(DomainException);

      try {
        await exportService.downloadExport(
          view.id,
          staffSuperAdmin.staffId,
          staffSuperAdmin,
        );
      } catch (err: any) {
        expect(err.code).toBe('RESOURCE_EXPIRED');
        expect(err.message).toContain('expired');
      }
    });
  });
});
