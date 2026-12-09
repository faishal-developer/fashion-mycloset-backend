import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { LastOwnerService } from '../../src/modules/identity/last-owner.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';

describe('IAM-001: PermissionEvaluatorService Unit Tests', () => {
  let mockDb: any;
  let service: PermissionEvaluatorService;

  beforeEach(() => {
    mockDb = {
      query: vi.fn(),
    };
    service = new PermissionEvaluatorService(mockDb as DatabaseService);
  });

  it('evaluates Super Admin as having unrestricted access and governance authority', async () => {
    mockDb.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            staff_id: 'staff-sa-1',
            user_id: 'user-sa-1',
            staff_status: 'active',
            user_status: 'active',
            permission_revision: '1',
            role_code: 'super_admin',
          },
        ],
      })
      .mockResolvedValueOnce({
        rowCount: 3,
        rows: [
          { code: 'catalog.view' },
          { code: 'audit.view' },
          { code: 'settings.manage' },
        ],
      });

    const authority = await service.evaluateAuthority('staff-sa-1');

    expect(authority.isSuperAdmin).toBe(true);
    expect(authority.isGovernance).toBe(true);
    expect(authority.hasPermission('catalog.view')).toBe(true);
    expect(authority.hasPermission('audit.view')).toBe(true);
    expect(authority.hasPermission('arbitrary.permission')).toBe(true); // Super Admin bypass
    expect(authority.hasAllPermissions('catalog.view', 'backups.execute')).toBe(
      true,
    );
  });

  it('evaluates Admin as having business defaults minus explicit deny overrides', async () => {
    mockDb.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            staff_id: 'staff-admin-1',
            user_id: 'user-admin-1',
            staff_status: 'active',
            user_status: 'active',
            permission_revision: '1',
            role_code: 'admin',
          },
        ],
      })
      .mockResolvedValueOnce({
        // role defaults
        rowCount: 3,
        rows: [
          { code: 'catalog.view' },
          { code: 'catalog.edit' },
          { code: 'orders.view' },
        ],
      })
      .mockResolvedValueOnce({
        // overrides: deny catalog.edit
        rowCount: 1,
        rows: [{ code: 'catalog.edit', effect: 'deny' }],
      });

    const authority = await service.evaluateAuthority('staff-admin-1');

    expect(authority.isSuperAdmin).toBe(false);
    expect(authority.isGovernance).toBe(false);
    expect(authority.hasPermission('catalog.view')).toBe(true);
    expect(authority.hasPermission('orders.view')).toBe(true);
    expect(authority.hasPermission('catalog.edit')).toBe(false); // subtracted by deny override
    expect(authority.hasPermission('audit.view')).toBe(false); // governance permission excluded
  });

  it('evaluates Maker Agent as having zero defaults plus explicit allow overrides', async () => {
    mockDb.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            staff_id: 'staff-maker-1',
            user_id: 'user-maker-1',
            staff_status: 'active',
            user_status: 'active',
            permission_revision: '1',
            role_code: 'maker_agent',
          },
        ],
      })
      .mockResolvedValueOnce({
        // overrides: allow catalog.create
        rowCount: 1,
        rows: [{ code: 'catalog.create', effect: 'allow' }],
      });

    const authority = await service.evaluateAuthority('staff-maker-1');

    expect(authority.isSuperAdmin).toBe(false);
    expect(authority.isGovernance).toBe(false);
    expect(authority.hasPermission('catalog.create')).toBe(true);
    expect(authority.hasPermission('catalog.view')).toBe(false); // not granted
    expect(authority.hasPermission('orders.view')).toBe(false); // not granted
  });

  it('rejects access immediately if staff profile is disabled', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          staff_id: 'staff-disabled-1',
          user_id: 'user-1',
          staff_status: 'disabled',
          user_status: 'active',
          permission_revision: '1',
          role_code: 'admin',
        },
      ],
    });

    await expect(service.evaluateAuthority('staff-disabled-1')).rejects.toThrow(
      DomainException,
    );
  });

  it('rejects access immediately if underlying user account is not active', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          staff_id: 'staff-1',
          user_id: 'user-inactive-1',
          staff_status: 'active',
          user_status: 'disabled',
          permission_revision: '1',
          role_code: 'admin',
        },
      ],
    });

    await expect(service.evaluateAuthority('staff-1')).rejects.toThrow(
      DomainException,
    );
  });

  it('serves repeated requests from cache and invalidates on revision bump', async () => {
    // Request 1: revision 1
    mockDb.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            staff_id: 'staff-cache-1',
            user_id: 'user-cache-1',
            staff_status: 'active',
            user_status: 'active',
            permission_revision: '1',
            role_code: 'super_admin',
          },
        ],
      })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ code: 'catalog.view' }],
      });

    const auth1 = await service.evaluateAuthority('staff-cache-1');
    expect(auth1.permissionRevision).toBe(1);
    expect(mockDb.query).toHaveBeenCalledTimes(2);

    // Request 2: revision 1 (hits cache, no new permission query)
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          staff_id: 'staff-cache-1',
          user_id: 'user-cache-1',
          staff_status: 'active',
          user_status: 'active',
          permission_revision: '1',
          role_code: 'super_admin',
        },
      ],
    });

    const auth2 = await service.evaluateAuthority('staff-cache-1');
    expect(auth2).toBe(auth1);
    expect(mockDb.query).toHaveBeenCalledTimes(3); // only status query

    // Request 3: revision bumped to 2 (bypasses cache, forces reload)
    mockDb.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            staff_id: 'staff-cache-1',
            user_id: 'user-cache-1',
            staff_status: 'active',
            user_status: 'active',
            permission_revision: '2',
            role_code: 'super_admin',
          },
        ],
      })
      .mockResolvedValueOnce({
        rowCount: 2,
        rows: [{ code: 'catalog.view' }, { code: 'catalog.edit' }],
      });

    const auth3 = await service.evaluateAuthority('staff-cache-1');
    expect(auth3.permissionRevision).toBe(2);
    expect(auth3).not.toBe(auth1);
    expect(mockDb.query).toHaveBeenCalledTimes(5);
  });
});

describe('IAM-001: LastOwnerService Unit Tests', () => {
  let mockDb: any;
  let service: LastOwnerService;

  beforeEach(() => {
    mockDb = {
      query: vi.fn(),
      getClient: vi.fn(),
    };
    const mockClient = {
      query: vi.fn(async (sql: string, ...rest: any[]) => {
        if (
          typeof sql === 'string' &&
          (sql.startsWith('BEGIN') ||
            sql.startsWith('COMMIT') ||
            sql.startsWith('ROLLBACK'))
        ) {
          return { rowCount: 0, rows: [] };
        }
        return mockDb.query(sql, ...rest);
      }),
      release: vi.fn(),
    };
    mockDb.getClient.mockResolvedValue(mockClient);
    service = new LastOwnerService(mockDb as DatabaseService);
  });

  it('prevents disabling the last active Super Admin', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{ id: 'sole-super-admin-id', status: 'active' }],
    });

    await expect(
      service.assertCanDeactivateStaff('sole-super-admin-id'),
    ).rejects.toThrow(DomainException);
  });

  it('allows disabling a Super Admin if at least one other active Super Admin remains', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 2,
      rows: [
        { id: 'super-admin-1', status: 'active' },
        { id: 'super-admin-2', status: 'active' },
      ],
    });

    await expect(
      service.assertCanDeactivateStaff('super-admin-1'),
    ).resolves.toBeUndefined();
  });

  it('allows disabling an Admin or Maker Agent without triggering last owner block', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{ id: 'sole-super-admin-id', status: 'active' }],
    });

    // target is an ordinary admin, not the active super admin
    await expect(
      service.assertCanDeactivateStaff('some-other-staff-id'),
    ).resolves.toBeUndefined();
  });

  it('prevents non-SuperAdmin from disabling a user who has a staff profile', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [{ id: 'staff-id-1', status: 'active', role_code: 'maker_agent' }],
    });

    const regularAdminActor = {
      isSuperAdmin: false,
    } as any;

    await expect(
      service.assertCanDeactivateUser('target-user-id', regularAdminActor),
    ).rejects.toThrow(DomainException);
  });
});
