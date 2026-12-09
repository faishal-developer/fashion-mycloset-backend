import { describe, it, expect, vi, beforeEach } from 'vitest';
import { validateProfilePatchInput } from '../../src/modules/identity/customer-profile/customer-profile.dto.js';
import {
  validateAdminCustomerStatusInput,
  validateAdminCustomerQueryInput,
} from '../../src/modules/identity/admin-customer/admin-customer.dto.js';
import { CustomerProfileService } from '../../src/modules/identity/customer-profile/customer-profile.service.js';
import { AdminCustomerService } from '../../src/modules/identity/admin-customer/admin-customer.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';
import type { LastOwnerService } from '../../src/modules/identity/last-owner.service.js';
import type { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('IAM-009: Customer Profile and Governed Status Management (Unit Tests)', () => {
  describe('DTO & Input Validation', () => {
    describe('validateProfilePatchInput', () => {
      it('accepts valid display name, locale, and preferences', () => {
        const input = {
          displayName: 'Updated Name',
          locale: 'bn',
          preferences: {
            preferredLocale: 'bn',
            marketingEmail: true,
            marketingSms: false,
          },
        };

        const result = validateProfilePatchInput(input);
        expect(result.displayName).toBe('Updated Name');
        expect(result.locale).toBe('bn');
        expect(result.preferences).toEqual({
          preferredLocale: 'bn',
          marketingEmail: true,
          marketingSms: false,
        });
      });

      it('rejects empty body', () => {
        expect(() => validateProfilePatchInput({})).toThrow(DomainException);
        try {
          validateProfilePatchInput({});
        } catch (err: any) {
          expect(err.code).toBe('VALIDATION_FAILED');
          expect(err.details[0].field).toBe('body');
        }
      });

      it('rejects non-object body', () => {
        expect(() => validateProfilePatchInput('not-an-object')).toThrow(
          DomainException,
        );
        expect(() => validateProfilePatchInput(null)).toThrow(DomainException);
        expect(() => validateProfilePatchInput([])).toThrow(DomainException);
      });

      it('rejects forbidden/protected fields (anti-mass-assignment)', () => {
        const forbiddenPayloads = [
          { status: 'active' },
          { email: 'hacker@evil.com' },
          { phone: '+8801999999999' },
          { password: 'new-password' },
          { roles: ['super_admin'] },
          { permissions: ['customers.manage'] },
          { id: '10000000-0000-4000-8000-000000000001' },
          { userId: '10000000-0000-4000-8000-000000000002' },
          { authRevision: 10 },
          { verifiedContacts: { email: 'fake@example.com' } },
        ];

        for (const payload of forbiddenPayloads) {
          expect(() => validateProfilePatchInput(payload)).toThrow(
            DomainException,
          );
        }
      });

      it('rejects unknown fields', () => {
        expect(() =>
          validateProfilePatchInput({
            displayName: 'John',
            unapprovedField: 123,
          }),
        ).toThrow(DomainException);
      });

      it('rejects displayName exceeding 100 characters or empty', () => {
        expect(() => validateProfilePatchInput({ displayName: '' })).toThrow(
          DomainException,
        );
        expect(() =>
          validateProfilePatchInput({ displayName: 'a'.repeat(101) }),
        ).toThrow(DomainException);
      });

      it('rejects unsupported locales', () => {
        expect(() => validateProfilePatchInput({ locale: 'fr' })).toThrow(
          DomainException,
        );
        expect(() => validateProfilePatchInput({ locale: 'es' })).toThrow(
          DomainException,
        );
      });

      it('rejects preferences exceeding 2048 bytes', () => {
        const largeString = 'x'.repeat(2100);
        expect(() =>
          validateProfilePatchInput({
            preferences: {
              preferredLocale: 'en',
              large: largeString,
            },
          }),
        ).toThrow(DomainException);
      });

      it('rejects unauthorized keys inside preferences', () => {
        expect(() =>
          validateProfilePatchInput({
            preferences: {
              preferredLocale: 'en',
              unapprovedKey: true,
            },
          }),
        ).toThrow(DomainException);
      });

      it('rejects non-boolean marketing preferences', () => {
        expect(() =>
          validateProfilePatchInput({
            preferences: {
              marketingEmail: 'yes' as any,
            },
          }),
        ).toThrow(DomainException);
      });
    });

    describe('validateAdminCustomerStatusInput', () => {
      it('accepts valid active status with reason', () => {
        const result = validateAdminCustomerStatusInput({
          status: 'active',
          reason: 'Customer verified phone through manual review',
        });
        expect(result.status).toBe('active');
        expect(result.reason).toBe(
          'Customer verified phone through manual review',
        );
      });

      it('accepts valid disabled status with reason', () => {
        const result = validateAdminCustomerStatusInput({
          status: 'disabled',
          reason: 'Repeated COD refusal / abuse policy A-12',
        });
        expect(result.status).toBe('disabled');
      });

      it('rejects invalid statuses (e.g. pending, banned, deleted)', () => {
        expect(() =>
          validateAdminCustomerStatusInput({
            status: 'banned',
            reason: 'Rule violation',
          }),
        ).toThrow(DomainException);
      });

      it('rejects missing or short reason (< 5 characters)', () => {
        expect(() =>
          validateAdminCustomerStatusInput({
            status: 'disabled',
            reason: 'bad',
          }),
        ).toThrow(DomainException);
      });

      it('rejects unknown fields in status payload', () => {
        expect(() =>
          validateAdminCustomerStatusInput({
            status: 'disabled',
            reason: 'Valid reason here',
            role: 'super_admin',
          }),
        ).toThrow(DomainException);
      });
    });

    describe('validateAdminCustomerQueryInput', () => {
      it('parses valid query parameters', () => {
        const result = validateAdminCustomerQueryInput({
          cursor: 'eyJ2IjoxLCJzb3J0Ijoi...signed',
          q: 'test@example.com',
          status: 'active',
          limit: '25',
        });

        expect(result.cursor).toBe('eyJ2IjoxLCJzb3J0Ijoi...signed');
        expect(result.q).toBe('test@example.com');
        expect(result.status).toBe('active');
        expect(result.limit).toBe(25);
      });

      it('rejects search query longer than 100 characters', () => {
        expect(() =>
          validateAdminCustomerQueryInput({ q: 'a'.repeat(101) }),
        ).toThrow(DomainException);
      });

      it('rejects invalid limit', () => {
        expect(() => validateAdminCustomerQueryInput({ limit: '0' })).toThrow(
          DomainException,
        );
        expect(() => validateAdminCustomerQueryInput({ limit: '101' })).toThrow(
          DomainException,
        );
      });
    });
  });

  describe('CustomerProfileService', () => {
    let service: CustomerProfileService;
    let mockDb: any;
    let mockETagService: any;
    let mockClient: any;

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };

      mockDb = {
        query: vi.fn(),
        getClient: vi.fn().mockResolvedValue(mockClient),
      };

      mockETagService = {
        computeStateETag: vi
          .fn()
          .mockReturnValue('"customer-profile-strong-etag"'),
        validateIfMatch: vi.fn(),
      };

      service = new CustomerProfileService(
        mockDb as DatabaseService,
        mockETagService as ETagService,
      );
    });

    it('getProfile: returns profile with verified contacts only and computes ETag', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: 'cp-uuid-1',
            user_id: 'user-uuid-1',
            display_name: 'Jane Customer',
            locale: 'en',
            preferences: { marketingEmail: true },
            created_at: new Date('2026-10-20T10:00:00Z'),
            updated_at: new Date('2026-10-20T10:00:00Z'),
            email_normalized: 'jane@example.com',
            phone_e164: '+8801700000001',
            email_verified_at: new Date('2026-10-20T10:00:00Z'),
            phone_verified_at: null, // Phone not verified
          },
        ],
      });

      const result = await service.getProfile('user-uuid-1');

      expect(result.profile.id).toBe('cp-uuid-1');
      expect(result.profile.displayName).toBe('Jane Customer');
      expect(result.profile.verifiedContacts.email).toBe('jane@example.com');
      expect(result.profile.verifiedContacts.phone).toBeUndefined(); // Phone omitted because unverified
      expect(result.etag).toBe('"customer-profile-strong-etag"');
      expect(mockETagService.computeStateETag).toHaveBeenCalledWith(
        'customer_profile',
        'cp-uuid-1',
        expect.any(Object),
      );
    });

    it('getProfile: throws 404 when profile not found', async () => {
      mockDb.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(service.getProfile('non-existent')).rejects.toThrow(
        DomainException,
      );
    });

    it('updateProfile: enforces If-Match header and updates permitted fields under row lock', async () => {
      // 1. BEGIN
      mockClient.query.mockResolvedValueOnce({});
      // 2. SELECT FOR UPDATE
      mockClient.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: 'cp-uuid-1',
            user_id: 'user-uuid-1',
            display_name: 'Old Name',
            locale: 'en',
            preferences: { marketingEmail: false },
            created_at: new Date('2026-10-20T10:00:00Z'),
            updated_at: new Date('2026-10-20T10:00:00Z'),
            email_normalized: 'user@example.com',
            phone_e164: '+8801700000001',
            email_verified_at: new Date('2026-10-20T10:00:00Z'),
            phone_verified_at: new Date('2026-10-20T10:00:00Z'),
          },
        ],
      });
      // 3. UPDATE RETURNING updated_at
      mockClient.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ updated_at: new Date('2026-10-26T12:00:00Z') }],
      });
      // 4. COMMIT
      mockClient.query.mockResolvedValueOnce({});

      const result = await service.updateProfile(
        'user-uuid-1',
        { displayName: 'New Name', locale: 'bn' },
        '"current-etag"',
      );

      expect(mockETagService.validateIfMatch).toHaveBeenCalledWith(
        '"current-etag"',
        '"customer-profile-strong-etag"',
      );
      expect(result.profile.displayName).toBe('New Name');
      expect(result.profile.locale).toBe('bn');
      expect(mockClient.release).toHaveBeenCalled();
    });

    it('updateProfile: rolls back transaction if ETag check or update fails', async () => {
      mockClient.query.mockResolvedValueOnce({}); // BEGIN
      mockClient.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: 'cp-uuid-1',
            user_id: 'user-uuid-1',
            display_name: 'Old Name',
            locale: 'en',
            preferences: {},
            created_at: new Date(),
            updated_at: new Date(),
            email_normalized: null,
            phone_e164: null,
            email_verified_at: null,
            phone_verified_at: null,
          },
        ],
      }); // SELECT FOR UPDATE

      mockETagService.validateIfMatch.mockImplementationOnce(() => {
        throw new DomainException('EDIT_CONFLICT', {
          message: 'ETag mismatch',
        });
      });

      await expect(
        service.updateProfile(
          'user-uuid-1',
          { displayName: 'New Name' },
          '"stale-etag"',
        ),
      ).rejects.toThrow(DomainException);

      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK;');
      expect(mockClient.release).toHaveBeenCalled();
    });
  });

  describe('AdminCustomerService', () => {
    let service: AdminCustomerService;
    let mockDb: any;
    let mockCursorService: any;
    let mockETagService: any;
    let mockLastOwnerService: any;
    let mockUow: any;

    beforeEach(() => {
      mockDb = {
        query: vi.fn(),
      };

      mockCursorService = {
        resolvePageLimit: vi.fn().mockReturnValue(20),
        decodeAndValidateCursor: vi.fn(),
        buildPage: vi.fn((items, limit) => ({
          data: items,
          meta: { pagination: { limit, hasMore: false, nextCursor: null } },
        })),
      };

      mockETagService = {
        computeStateETag: vi.fn().mockReturnValue('"admin-customer-etag"'),
        validateIfMatch: vi.fn(),
      };

      mockLastOwnerService = {
        assertCanDeactivateUser: vi.fn().mockResolvedValue(undefined),
      };

      mockUow = {
        execute: vi.fn(async (work, options) => {
          const fakeCtx = {
            client: {
              query: vi.fn(),
            },
            correlationId: options?.correlationId ?? 'corr-123',
            recordAudit: vi.fn(),
          };
          return await work(fakeCtx);
        }),
      };

      service = new AdminCustomerService(
        mockDb as DatabaseService,
        mockCursorService as CursorService,
        mockETagService as ETagService,
        mockLastOwnerService as LastOwnerService,
        mockUow as UnitOfWorkService,
      );
    });

    it('listCustomers: returns Page<AdminCustomerResponse> with bounded order summary', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: 'cp-uuid-1',
            user_id: 'u-uuid-1',
            display_name: 'Customer 1',
            locale: 'en',
            status: 'active',
            created_at: new Date('2026-10-20T10:00:00Z'),
            email_normalized: 'c1@example.com',
            phone_e164: '+8801700000001',
            email_verified_at: new Date('2026-10-20T10:00:00Z'),
            phone_verified_at: new Date('2026-10-20T10:00:00Z'),
            total_orders: 5,
            last_order_at: new Date('2026-10-25T10:00:00Z'),
          },
        ],
      });

      const page = await service.listCustomers({ limit: 20 });
      expect(page.data).toHaveLength(1);
      expect(page.data[0].displayName).toBe('Customer 1');
      expect(page.data[0].orderSummary.totalOrders).toBe(5);
      expect(mockCursorService.buildPage).toHaveBeenCalled();
    });

    it('getCustomer: throws 404 when customer not found', async () => {
      mockDb.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(service.getCustomer('non-existent')).rejects.toThrow(
        DomainException,
      );
    });

    it('updateCustomerStatus: rejects transition on anonymized account (409 INVALID_TRANSITION)', async () => {
      mockUow.execute.mockImplementationOnce(async (work: any) => {
        const fakeCtx = {
          client: {
            query: vi.fn().mockResolvedValueOnce({
              rowCount: 1,
              rows: [{ id: 'cp-1', user_id: 'u-1', status: 'anonymized' }],
            }),
          },
          recordAudit: vi.fn(),
        };
        return await work(fakeCtx);
      });

      await expect(
        service.updateCustomerStatus(
          'cp-1',
          { status: 'active', reason: 'Attempted reactivation' },
          { isSuperAdmin: true } as EffectiveStaffAuthority,
          'actor-user-id',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('updateCustomerStatus: rejects pending_registration -> active (409 INVALID_TRANSITION)', async () => {
      mockUow.execute.mockImplementationOnce(async (work: any) => {
        const fakeCtx = {
          client: {
            query: vi.fn().mockResolvedValueOnce({
              rowCount: 1,
              rows: [
                { id: 'cp-1', user_id: 'u-1', status: 'pending_registration' },
              ],
            }),
          },
          recordAudit: vi.fn(),
        };
        return await work(fakeCtx);
      });

      await expect(
        service.updateCustomerStatus(
          'cp-1',
          { status: 'active', reason: 'Bypass OTP verification' },
          { isSuperAdmin: true } as EffectiveStaffAuthority,
          'actor-user-id',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('updateCustomerStatus: enforces lastOwnerService check and revokes sessions on disable', async () => {
      const mockClient = {
        query: vi
          .fn()
          // 1. SELECT FOR UPDATE
          .mockResolvedValueOnce({
            rowCount: 1,
            rows: [
              {
                id: 'cp-1',
                user_id: 'u-1',
                status: 'active',
                display_name: 'Target Customer',
                locale: 'en',
              },
            ],
          })
          // 2. UPDATE users
          .mockResolvedValueOnce({})
          // 3. UPDATE customer_profiles
          .mockResolvedValueOnce({})
          // 4. UPDATE auth_sessions
          .mockResolvedValueOnce({})
          // 5. fetchCustomerDetail
          .mockResolvedValueOnce({
            rowCount: 1,
            rows: [
              {
                id: 'cp-1',
                user_id: 'u-1',
                display_name: 'Target Customer',
                locale: 'en',
                status: 'disabled',
                created_at: new Date(),
                total_orders: 1,
                last_order_at: null,
              },
            ],
          }),
      };

      const recordAuditMock = vi.fn();

      mockUow.execute.mockImplementationOnce(async (work: any) => {
        const fakeCtx = {
          client: mockClient,
          recordAudit: recordAuditMock,
        };
        return await work(fakeCtx);
      });

      const staffAuthority = {
        isSuperAdmin: true,
        staffId: 'staff-admin-1',
        roleCode: 'super_admin',
      } as EffectiveStaffAuthority;

      const result = await service.updateCustomerStatus(
        'cp-1',
        { status: 'disabled', reason: 'Suspended due to policy violation' },
        staffAuthority,
        'actor-staff-user-id',
      );

      // Verify LastOwnerService assertion was invoked
      expect(mockLastOwnerService.assertCanDeactivateUser).toHaveBeenCalledWith(
        'u-1',
        staffAuthority,
        mockClient,
      );

      // Verify sessions revoked
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE auth_sessions'),
        ['u-1'],
      );

      // Verify audit recorded
      expect(recordAuditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'customer.status_change',
          resourceType: 'customer',
          resourceIdentity: 'cp-1',
          beforeRedacted: { status: 'active' },
          afterRedacted: { status: 'disabled' },
          reason: 'Suspended due to policy violation',
        }),
      );

      expect(result.customer.status).toBe('disabled');
      expect(result.etag).toBe('"admin-customer-etag"');
    });

    it('updateCustomerStatus: bubbles up permission denial when non-super-admin attempts to disable staff account', async () => {
      mockLastOwnerService.assertCanDeactivateUser.mockRejectedValueOnce(
        new DomainException('PERMISSION_DENIED', {
          message:
            'Customer management cannot disable an account with an associated staff profile; Super Admin governance required',
        }),
      );

      mockUow.execute.mockImplementationOnce(async (work: any) => {
        const fakeCtx = {
          client: {
            query: vi.fn().mockResolvedValueOnce({
              rowCount: 1,
              rows: [
                {
                  id: 'cp-1',
                  user_id: 'staff-user-id',
                  status: 'active',
                },
              ],
            }),
          },
          recordAudit: vi.fn(),
        };
        return await work(fakeCtx);
      });

      await expect(
        service.updateCustomerStatus(
          'cp-1',
          { status: 'disabled', reason: 'Disabling a staff user' },
          { isSuperAdmin: false } as EffectiveStaffAuthority,
          'actor-user-id',
        ),
      ).rejects.toThrow(DomainException);
    });
  });
});
