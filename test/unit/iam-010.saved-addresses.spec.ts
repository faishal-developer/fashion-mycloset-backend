import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  validateSavedAddressInput,
  validateSavedAddressPatchInput,
  validateAddressQueryInput,
} from '../../src/modules/identity/customer-address/customer-address.dto.js';
import { CustomerAddressService } from '../../src/modules/identity/customer-address/customer-address.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import type { CursorService } from '../../src/modules/platform/pagination/cursor.service.js';

describe('IAM-010: Saved Addresses Unit Tests', () => {
  describe('Input Validation', () => {
    it('rejects non-object body on address creation', () => {
      expect(() => validateSavedAddressInput(null)).toThrow(DomainException);
      expect(() => validateSavedAddressInput('string')).toThrow(
        DomainException,
      );
      expect(() => validateSavedAddressInput([1, 2, 3])).toThrow(
        DomainException,
      );
    });

    it('rejects extraneous non-allowlisted fields to prevent mass assignment', () => {
      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
          customerId: '00000000-0000-0000-0000-000000000000', // forbidden
        }),
      ).toThrow(DomainException);
    });

    it('validates label length (1..50)', () => {
      expect(() =>
        validateSavedAddressInput({
          label: '',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateSavedAddressInput({
          label: 'A'.repeat(51),
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).toThrow(DomainException);
    });

    it('validates recipientName length (1..100)', () => {
      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: '',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'A'.repeat(101),
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).toThrow(DomainException);
    });

    it('validates E.164 phone format', () => {
      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '01712345678', // missing leading +
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).toThrow(DomainException);

      const valid = validateSavedAddressInput({
        label: 'Home',
        recipientName: 'Sakib Khan',
        phone: '+8801712345678',
        countryCode: 'BD',
        district: 'Dhaka',
        area: 'Dhanmondi',
        addressLine: 'House 12, Road 5',
      });
      expect(valid.phone).toBe('+8801712345678');
    });

    it('requires countryCode strictly "BD"', () => {
      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'US' as any,
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).toThrow(DomainException);
    });

    it('validates addressLine minimum 5 and maximum 500 characters', () => {
      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: '123', // < 5 chars
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'A'.repeat(501),
        }),
      ).toThrow(DomainException);
    });

    it('validates optional postalCode (<= 20)', () => {
      expect(() =>
        validateSavedAddressInput({
          label: 'Home',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
          postalCode: '1'.repeat(21),
        }),
      ).toThrow(DomainException);

      const valid = validateSavedAddressInput({
        label: 'Home',
        recipientName: 'Sakib Khan',
        phone: '+8801712345678',
        countryCode: 'BD',
        district: 'Dhaka',
        area: 'Dhanmondi',
        addressLine: 'House 12, Road 5',
        postalCode: '1209',
        isDefault: true,
      });
      expect(valid.postalCode).toBe('1209');
      expect(valid.isDefault).toBe(true);
    });

    it('validates patch input: rejects empty body and non-allowlisted fields', () => {
      expect(() => validateSavedAddressPatchInput({})).toThrow(DomainException);
      expect(() =>
        validateSavedAddressPatchInput({
          unknownField: 'value',
        }),
      ).toThrow(DomainException);

      const validPatch = validateSavedAddressPatchInput({
        label: 'Office',
        isDefault: true,
      });
      expect(validPatch.label).toBe('Office');
      expect(validPatch.isDefault).toBe(true);
    });

    it('validates query pagination: cursor and limit (1..20)', () => {
      expect(validateAddressQueryInput({})).toEqual({ limit: 20 });
      expect(validateAddressQueryInput({ limit: '15' })).toEqual({ limit: 15 });
      expect(() => validateAddressQueryInput({ limit: 0 })).toThrow(
        DomainException,
      );
      expect(() => validateAddressQueryInput({ limit: 25 })).toThrow(
        DomainException,
      );
      expect(() => validateAddressQueryInput({ cursor: '' })).toThrow(
        DomainException,
      );
    });
  });

  describe('CustomerAddressService Operations', () => {
    let service: CustomerAddressService;
    let mockDb: {
      query: ReturnType<typeof vi.fn>;
      getClient: ReturnType<typeof vi.fn>;
    };
    let mockClient: {
      query: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    let mockEtagService: {
      computeStateETag: ReturnType<typeof vi.fn>;
      validateIfMatch: ReturnType<typeof vi.fn>;
    };
    let mockCursorService: {
      decodeAndValidateCursor: ReturnType<typeof vi.fn>;
      buildPage: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      mockClient = {
        query: vi.fn(),
        release: vi.fn(),
      };
      mockDb = {
        query: vi.fn(),
        getClient: vi.fn().mockResolvedValue(mockClient),
      };
      mockEtagService = {
        computeStateETag: vi.fn().mockReturnValue('"etag-addr-1"'),
        validateIfMatch: vi.fn(),
      };
      mockCursorService = {
        decodeAndValidateCursor: vi.fn(),
        buildPage: vi.fn((items, _limit) => ({
          data: items,
          meta: {
            pagination: {
              limit: 20,
              nextCursor: null,
              hasMore: false,
            },
          },
        })),
      };

      service = new CustomerAddressService(
        mockDb as unknown as DatabaseService,
        mockEtagService as unknown as ETagService,
        mockCursorService as unknown as CursorService,
      );
    });

    it('resolveCustomerId throws 404 NOT_FOUND when customer profile does not exist', async () => {
      mockDb.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      await expect(service.resolveCustomerId('user-uuid-1')).rejects.toThrow(
        DomainException,
      );
    });

    it('createAddress creates address and returns ETag', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      // Transaction queries: BEGIN, lock profile, count check, insert, COMMIT
      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // FOR UPDATE
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ count: '2' }] }) // count
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'addr-uuid-1',
              customer_id: 'cust-profile-uuid',
              label: 'Home',
              recipient_name: 'Sakib Khan',
              phone_e164: '+8801712345678',
              country_code: 'BD',
              district: 'Dhaka',
              area: 'Dhanmondi',
              postal_code: '1209',
              address_line: 'House 12, Road 5',
              is_default: false,
              created_at: new Date('2026-10-26T10:00:00Z'),
              updated_at: new Date('2026-10-26T10:00:00Z'),
            },
          ],
        }) // insert
        .mockResolvedValueOnce({}); // COMMIT

      const res = await service.createAddress('user-uuid-1', {
        label: 'Home',
        recipientName: 'Sakib Khan',
        phone: '+8801712345678',
        countryCode: 'BD',
        district: 'Dhaka',
        area: 'Dhanmondi',
        addressLine: 'House 12, Road 5',
        postalCode: '1209',
        isDefault: false,
      });

      expect(res.address.id).toBe('addr-uuid-1');
      expect(res.address.isDefault).toBe(false);
      expect(res.etag).toBe('"etag-addr-1"');
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('createAddress enforces maximum 20 addresses cap with 409 RESOURCE_IN_USE', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // lock
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ count: '20' }] }) // count = 20
        .mockResolvedValueOnce({}); // ROLLBACK

      await expect(
        service.createAddress('user-uuid-1', {
          label: '21st Address',
          recipientName: 'Sakib Khan',
          phone: '+8801712345678',
          countryCode: 'BD',
          district: 'Dhaka',
          area: 'Dhanmondi',
          addressLine: 'House 12, Road 5',
        }),
      ).rejects.toThrow(DomainException);

      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('createAddress unsets prior default address when isDefault is true', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: 'cust-profile-uuid' }],
        }) // lock
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ count: '1' }] }) // count
        .mockResolvedValueOnce({ rowCount: 1 }) // UPDATE prior default
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'addr-uuid-2',
              customer_id: 'cust-profile-uuid',
              label: 'Work',
              recipient_name: 'Sakib Khan',
              phone_e164: '+8801712345678',
              country_code: 'BD',
              district: 'Dhaka',
              area: 'Gulshan',
              postal_code: null,
              address_line: 'House 1, Road 2',
              is_default: true,
              created_at: new Date('2026-10-26T10:00:00Z'),
              updated_at: new Date('2026-10-26T10:00:00Z'),
            },
          ],
        }) // insert
        .mockResolvedValueOnce({}); // COMMIT

      const res = await service.createAddress('user-uuid-1', {
        label: 'Work',
        recipientName: 'Sakib Khan',
        phone: '+8801712345678',
        countryCode: 'BD',
        district: 'Dhaka',
        area: 'Gulshan',
        addressLine: 'House 1, Road 2',
        isDefault: true,
      });

      expect(res.address.isDefault).toBe(true);
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE customer_addresses'),
        ['cust-profile-uuid'],
      );
    });

    it('updateAddress requires If-Match and throws 404 if address not owned by customer', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // address not found for customer
        .mockResolvedValueOnce({}); // ROLLBACK

      await expect(
        service.updateAddress(
          'user-uuid-1',
          'addr-other-cust',
          { label: 'Hacked' },
          '"some-etag"',
        ),
      ).rejects.toThrow(DomainException);

      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('updateAddress validates If-Match and updates address fields', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'addr-uuid-1',
              customer_id: 'cust-profile-uuid',
              label: 'Home',
              recipient_name: 'Sakib Khan',
              phone_e164: '+8801712345678',
              country_code: 'BD',
              district: 'Dhaka',
              area: 'Dhanmondi',
              postal_code: '1209',
              address_line: 'House 12, Road 5',
              is_default: false,
              created_at: new Date('2026-10-26T10:00:00Z'),
              updated_at: new Date('2026-10-26T10:00:00Z'),
            },
          ],
        }) // lock address
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [
            {
              id: 'addr-uuid-1',
              customer_id: 'cust-profile-uuid',
              label: 'Sweet Home',
              recipient_name: 'Sakib Khan',
              phone_e164: '+8801712345678',
              country_code: 'BD',
              district: 'Dhaka',
              area: 'Dhanmondi',
              postal_code: '1209',
              address_line: 'House 12, Road 5',
              is_default: false,
              created_at: new Date('2026-10-26T10:00:00Z'),
              updated_at: new Date('2026-10-26T11:00:00Z'),
            },
          ],
        }) // update
        .mockResolvedValueOnce({}); // COMMIT

      const res = await service.updateAddress(
        'user-uuid-1',
        'addr-uuid-1',
        { label: 'Sweet Home' },
        '"etag-addr-1"',
      );

      expect(mockEtagService.validateIfMatch).toHaveBeenCalledWith(
        '"etag-addr-1"',
        '"etag-addr-1"',
      );
      expect(res.address.label).toBe('Sweet Home');
    });

    it('deleteAddress throws 404 if address does not exist or belongs to another customer', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // not found
        .mockResolvedValueOnce({}); // ROLLBACK

      await expect(
        service.deleteAddress('user-uuid-1', 'addr-other-user'),
      ).rejects.toThrow(DomainException);
    });

    it('deleteAddress physically deletes address and preserves isolation', async () => {
      mockDb.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: 'cust-profile-uuid' }],
      });

      mockClient.query
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'addr-uuid-1' }] }) // select
        .mockResolvedValueOnce({}) // delete
        .mockResolvedValueOnce({}); // COMMIT

      await service.deleteAddress('user-uuid-1', 'addr-uuid-1');

      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM customer_addresses'),
        ['addr-uuid-1', 'cust-profile-uuid'],
      );
    });
  });
});
