import { describe, expect, it, vi, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  validateStaffCreateInput,
  validateStaffPatchInput,
  validatePermissionOverridesInput,
  validateRevokeSessionsInput,
  validateStaffQueryInput,
  validatePermissionQueryInput,
} from '../../src/modules/identity/admin-staff/admin-staff.dto.js';
import { AdminStaffService } from '../../src/modules/identity/admin-staff/admin-staff.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';
import type { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { LastOwnerService } from '../../src/modules/identity/last-owner.service.js';

describe('IAM-011: Staff Governance DTO Validation Tests', () => {
  const validUserId = randomUUID();

  describe('validateStaffCreateInput', () => {
    it('accepts valid staff creation input', () => {
      const input = {
        userId: validUserId,
        displayName: 'John SuperAdmin',
        role: 'super_admin',
        reason: 'Initial setup for business management',
      };

      const result = validateStaffCreateInput(input);
      expect(result.userId).toBe(validUserId);
      expect(result.displayName).toBe('John SuperAdmin');
      expect(result.role).toBe('super_admin');
      expect(result.reason).toBe('Initial setup for business management');
    });

    it('rejects invalid or non-UUID userId', () => {
      expect(() =>
        validateStaffCreateInput({
          userId: 'invalid-not-a-uuid',
          displayName: 'Test Staff',
          role: 'admin',
          reason: 'Valid assignment reason',
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid role not in (super_admin, admin, maker_agent)', () => {
      expect(() =>
        validateStaffCreateInput({
          userId: validUserId,
          displayName: 'Test Staff',
          role: 'customer_support_manager',
          reason: 'Valid assignment reason',
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing or empty displayName', () => {
      expect(() =>
        validateStaffCreateInput({
          userId: validUserId,
          displayName: '',
          role: 'admin',
          reason: 'Valid assignment reason',
        }),
      ).toThrow(DomainException);
    });

    it('rejects reason shorter than 5 characters or longer than 500 characters', () => {
      expect(() =>
        validateStaffCreateInput({
          userId: validUserId,
          displayName: 'Admin User',
          role: 'admin',
          reason: 'ok',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateStaffCreateInput({
          userId: validUserId,
          displayName: 'Admin User',
          role: 'admin',
          reason: 'a'.repeat(501),
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown fields in payload', () => {
      expect(() =>
        validateStaffCreateInput({
          userId: validUserId,
          displayName: 'Admin User',
          role: 'admin',
          reason: 'Valid assignment reason',
          extraField: 'not-allowed',
        }),
      ).toThrow(DomainException);
    });
  });

  describe('validateStaffPatchInput', () => {
    it('accepts valid partial updates', () => {
      const res1 = validateStaffPatchInput({
        displayName: 'Updated Name',
        reason: 'Name change requested',
      });
      expect(res1.displayName).toBe('Updated Name');

      const res2 = validateStaffPatchInput({
        role: 'maker_agent',
        status: 'disabled',
        reason: 'Temporary suspension of agent account',
      });
      expect(res2.role).toBe('maker_agent');
      expect(res2.status).toBe('disabled');
    });

    it('rejects empty patch without any updatable field', () => {
      expect(() =>
        validateStaffPatchInput({
          reason: 'Reason without any field update',
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid status', () => {
      expect(() =>
        validateStaffPatchInput({
          status: 'suspended_pending_review',
          reason: 'Status change',
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown fields', () => {
      expect(() =>
        validateStaffPatchInput({
          displayName: 'New Name',
          salary: 50000,
          reason: 'Valid reason',
        }),
      ).toThrow(DomainException);
    });
  });

  describe('validatePermissionOverridesInput', () => {
    it('accepts valid override payload within 200 items', () => {
      const input = {
        overrides: [
          { permissionCode: 'orders.create', effect: 'allow' },
          { permissionCode: 'catalog.delete', effect: 'deny' },
        ],
        reason: 'Granting order creation and revoking product deletion',
      };

      const result = validatePermissionOverridesInput(input);
      expect(result.overrides).toHaveLength(2);
      expect(result.overrides[0].permissionCode).toBe('orders.create');
      expect(result.overrides[0].effect).toBe('allow');
    });

    it('rejects duplicate permissionCode in same payload', () => {
      expect(() =>
        validatePermissionOverridesInput({
          overrides: [
            { permissionCode: 'orders.create', effect: 'allow' },
            { permissionCode: 'orders.create', effect: 'deny' },
          ],
          reason: 'Conflicting duplicate override test',
        }),
      ).toThrow(DomainException);
    });

    it('rejects overrides array exceeding 200 items', () => {
      const excessiveOverrides = Array.from({ length: 201 }, (_, i) => ({
        permissionCode: `module_${i}.action`,
        effect: 'allow',
      }));

      expect(() =>
        validatePermissionOverridesInput({
          overrides: excessiveOverrides,
          reason: 'Testing override cap exceeded',
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid effect outside allow or deny', () => {
      expect(() =>
        validatePermissionOverridesInput({
          overrides: [
            { permissionCode: 'catalog.edit', effect: 'conditional' },
          ],
          reason: 'Invalid effect value',
        }),
      ).toThrow(DomainException);
    });
  });

  describe('validateRevokeSessionsInput', () => {
    it('accepts valid revocation reason', () => {
      const res = validateRevokeSessionsInput({
        reason: 'Device lost, forced immediate session revocation',
      });
      expect(res.reason).toBe(
        'Device lost, forced immediate session revocation',
      );
    });

    it('rejects missing or short reason', () => {
      expect(() => validateRevokeSessionsInput({})).toThrow(DomainException);
      expect(() => validateRevokeSessionsInput({ reason: 'abc' })).toThrow(
        DomainException,
      );
    });
  });

  describe('validateStaffQueryInput & validatePermissionQueryInput', () => {
    it('validates query filters', () => {
      const q1 = validateStaffQueryInput({ status: 'active', limit: '15' });
      expect(q1.status).toBe('active');
      expect(q1.limit).toBe(15);

      const q2 = validatePermissionQueryInput({ module: 'CATALOG' });
      expect(q2.module).toBe('catalog');
    });

    it('rejects invalid status filter in staff query', () => {
      expect(() => validateStaffQueryInput({ status: 'deleted' })).toThrow(
        DomainException,
      );
    });
  });
});

describe('IAM-011: AdminStaffService Unit Logic Tests', () => {
  let mockDb: any;
  let mockCursorService: any;
  let mockETagService: any;
  let mockLastOwnerService: any;
  let service: AdminStaffService;

  beforeEach(() => {
    mockDb = {
      query: vi.fn(),
      getClient: vi.fn(),
    };
    mockCursorService = {
      resolvePageLimit: vi.fn().mockReturnValue(20),
      decodeAndValidateCursor: vi.fn(),
      buildPage: vi.fn(),
      encodeCursor: vi.fn(),
    };
    mockETagService = {
      computeRevisionETag: vi.fn().mockReturnValue('"mock-etag"'),
    };
    mockLastOwnerService = {
      assertCanDeactivateStaff: vi.fn().mockResolvedValue(undefined),
    };

    service = new AdminStaffService(
      mockDb as DatabaseService,
      mockCursorService as CursorService,
      mockETagService as ETagService,
      mockLastOwnerService as LastOwnerService,
    );
  });

  it('listRoles returns the three seeded fixed roles', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 3,
      rows: [
        {
          id: 'role-1',
          code: 'super_admin',
          name: 'Super Admin',
          default_business_access: true,
        },
        {
          id: 'role-2',
          code: 'admin',
          name: 'Admin',
          default_business_access: true,
        },
        {
          id: 'role-3',
          code: 'maker_agent',
          name: 'Maker Agent',
          default_business_access: false,
        },
      ],
    });

    const roles = await service.listRoles();
    expect(roles).toHaveLength(3);
    expect(roles[0].code).toBe('super_admin');
    expect(roles[1].code).toBe('admin');
    expect(roles[2].code).toBe('maker_agent');
  });

  it('createStaff rejects if target user does not exist', async () => {
    mockDb.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

    await expect(
      service.createStaff(
        {
          userId: randomUUID(),
          displayName: 'Test Admin',
          role: 'admin',
          reason: 'New staff creation',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow(DomainException);
  });

  it('createStaff rejects if target user is not active', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          id: 'user-1',
          status: 'pending_registration',
          email_verified_at: new Date(),
          phone_verified_at: null,
        },
      ],
    });

    await expect(
      service.createStaff(
        {
          userId: randomUUID(),
          displayName: 'Test Admin',
          role: 'admin',
          reason: 'New staff creation',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow(DomainException);
  });

  it('createStaff rejects if target user is unverified', async () => {
    mockDb.query.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        {
          id: 'user-1',
          status: 'active',
          email_verified_at: null,
          phone_verified_at: null,
        },
      ],
    });

    await expect(
      service.createStaff(
        {
          userId: randomUUID(),
          displayName: 'Test Admin',
          role: 'admin',
          reason: 'New staff creation',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow(DomainException);
  });

  it('createStaff rejects if user already has a staff profile', async () => {
    mockDb.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: 'user-1',
            status: 'active',
            email_verified_at: new Date(),
            phone_verified_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'existing-staff-id' }],
      });

    await expect(
      service.createStaff(
        {
          userId: randomUUID(),
          displayName: 'Test Admin',
          role: 'admin',
          reason: 'New staff creation',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow(DomainException);
  });

  it('updatePermissionOverrides rejects when target is a Super Admin', async () => {
    const mockClient = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('SELECT sp.id')) {
          return Promise.resolve({
            rowCount: 1,
            rows: [
              {
                id: 'staff-sa',
                user_id: 'user-sa',
                status: 'active',
                permission_revision: '1',
                role_code: 'super_admin',
              },
            ],
          });
        }
        return Promise.resolve({ rowCount: 0, rows: [] });
      }),
      release: vi.fn(),
    };
    mockDb.getClient.mockResolvedValue(mockClient);

    await expect(
      service.updatePermissionOverrides(
        'staff-sa',
        {
          overrides: [{ permissionCode: 'orders.create', effect: 'allow' }],
          reason: 'Invalid attempt to override Super Admin',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow(DomainException);
  });

  it('updatePermissionOverrides rejects when granting governance-only permission to Admin', async () => {
    const mockClient = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('SELECT sp.id')) {
          return Promise.resolve({
            rowCount: 1,
            rows: [
              {
                id: 'staff-admin',
                user_id: 'user-admin',
                status: 'active',
                permission_revision: '1',
                role_code: 'admin',
              },
            ],
          });
        }
        if (sql.includes('SELECT id, code, governance_only')) {
          return Promise.resolve({
            rowCount: 1,
            rows: [
              {
                id: 'perm-audit',
                code: 'audit.view',
                governance_only: true,
              },
            ],
          });
        }
        return Promise.resolve({ rowCount: 0, rows: [] });
      }),
      release: vi.fn(),
    };
    mockDb.getClient.mockResolvedValue(mockClient);

    await expect(
      service.updatePermissionOverrides(
        'staff-admin',
        {
          overrides: [{ permissionCode: 'audit.view', effect: 'allow' }],
          reason: 'Illegal privilege escalation attempt',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow(DomainException);
  });

  it('patchStaff enforces LastOwnerService check when disabling a Super Admin', async () => {
    const mockClient = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('SELECT sp.id')) {
          return Promise.resolve({
            rowCount: 1,
            rows: [
              {
                id: 'staff-sa-last',
                user_id: 'user-sa-last',
                role_id: 'role-sa-id',
                display_name: 'Last Owner',
                status: 'active',
                permission_revision: '1',
                role_code: 'super_admin',
              },
            ],
          });
        }
        return Promise.resolve({ rowCount: 0, rows: [] });
      }),
      release: vi.fn(),
    };
    mockDb.getClient.mockResolvedValue(mockClient);

    mockLastOwnerService.assertCanDeactivateStaff.mockRejectedValueOnce(
      new DomainException('RESOURCE_IN_USE', {
        message: 'Cannot disable or delete the last active Super Admin',
      }),
    );

    await expect(
      service.patchStaff(
        'staff-sa-last',
        {
          status: 'disabled',
          reason: 'Attempting to disable lone super admin',
        },
        'actor-staff-1',
      ),
    ).rejects.toThrow('Cannot disable or delete the last active Super Admin');

    expect(mockLastOwnerService.assertCanDeactivateStaff).toHaveBeenCalledWith(
      'staff-sa-last',
      mockClient,
    );
  });
});
