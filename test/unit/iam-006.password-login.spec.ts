import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  PasswordLoginService,
  normalizeIdentifier,
} from '../../src/modules/identity/login/password-login.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-006: PasswordLoginService Unit Tests', () => {
  let service: PasswordLoginService;
  let mockDb: any;
  let mockUow: any;
  let mockPasswordHasher: any;
  let mockThrottler: any;
  let mockAuthSessionService: any;
  let mockPermissionEvaluator: any;

  beforeEach(() => {
    mockDb = {
      query: vi.fn(),
    };
    mockUow = {
      execute: vi.fn(async (cb: any) => {
        return cb({
          client: mockDb,
          correlationId: randomUUID(),
          recordAudit: vi.fn(),
        });
      }),
    };
    mockPasswordHasher = {
      verifyPassword: vi.fn(),
      verifyDummyPassword: vi.fn(),
    };
    mockThrottler = {
      assertAllowed: vi.fn().mockResolvedValue(undefined),
      reset: vi.fn().mockResolvedValue(undefined),
    };
    mockAuthSessionService = {
      createSessionAndTokens: vi.fn().mockResolvedValue({
        pair: {
          accessToken: 'mock-access-token',
          refreshToken: 'mock-refresh-token',
          accessExpiresAt: new Date(Date.now() + 600000),
          absoluteExpiresAt: new Date(Date.now() + 604800000),
          sessionId: randomUUID(),
          jti: randomUUID(),
        },
        sessionId: randomUUID(),
      }),
    };
    mockPermissionEvaluator = {
      evaluateAuthority: vi.fn().mockResolvedValue({
        staffId: randomUUID(),
        userId: randomUUID(),
        roleCode: 'admin',
        staffStatus: 'active',
        userStatus: 'active',
        isGovernance: false,
        isSuperAdmin: false,
        permissionRevision: 1,
        permissions: new Set(['catalog.view']),
      }),
    };

    service = new PasswordLoginService(
      mockDb,
      mockUow,
      mockPasswordHasher,
      mockThrottler,
      mockAuthSessionService,
      mockPermissionEvaluator,
    );
  });

  describe('normalizeIdentifier', () => {
    it('normalizes email with lowercase and trimming', () => {
      const res = normalizeIdentifier('  Test.User@Example.COM  ');
      expect(res.email).toBe('test.user@example.com');
      expect(res.phone).toBeUndefined();
    });

    it('normalizes 11-digit Bangladeshi phone to E.164', () => {
      const res = normalizeIdentifier('01712345678');
      expect(res.phone).toBe('+8801712345678');
      expect(res.email).toBeUndefined();
    });

    it('normalizes 13-digit 8801... phone to E.164', () => {
      const res = normalizeIdentifier('8801712345678');
      expect(res.phone).toBe('+8801712345678');
    });
  });

  describe('login - customer', () => {
    it('successfully logs in an active customer with correct password', async () => {
      const userId = randomUUID();
      mockDb.query
        // 1. users lookup
        .mockResolvedValueOnce({
          rows: [
            {
              id: userId,
              email_normalized: 'customer@example.com',
              phone_e164: null,
              password_hash: '$scrypt$validhash',
              status: 'active',
              auth_revision: 1,
            },
          ],
        })
        // 2. customer_profiles lookup
        .mockResolvedValueOnce({
          rows: [
            {
              id: randomUUID(),
              display_name: 'Jane Doe',
              locale: 'en',
            },
          ],
        });

      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(true);

      const result = await service.login(
        'customer',
        { identifier: 'customer@example.com', password: 'password123456' },
        '127.0.0.1',
      );

      expect(result.tokens).toBeDefined();
      expect(result.authContext.user.id).toBe(userId);
      expect(result.authContext.user.displayName).toBe('Jane Doe');
      expect(result.authContext.audience).toBe('customer');
      expect(result.authContext.staff).toBeUndefined();
      expect(mockUow.execute).toHaveBeenCalled();
      expect(mockThrottler.reset).toHaveBeenCalled();
    });

    it('generic 401 INVALID_CREDENTIALS and runs dummy hash when user does not exist', async () => {
      mockDb.query.mockResolvedValueOnce({ rows: [] });

      await expect(
        service.login(
          'customer',
          { identifier: 'unknown@example.com', password: 'password123456' },
          '127.0.0.1',
        ),
      ).rejects.toThrowError(DomainException);

      expect(mockPasswordHasher.verifyDummyPassword).toHaveBeenCalledWith(
        'password123456',
      );
    });

    it('generic 401 INVALID_CREDENTIALS and runs dummy hash when user is pending_registration', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [
          {
            id: randomUUID(),
            email_normalized: 'pending@example.com',
            status: 'pending_registration',
            password_hash: '$scrypt$hash',
            auth_revision: 1,
          },
        ],
      });

      await expect(
        service.login(
          'customer',
          { identifier: 'pending@example.com', password: 'password123456' },
          '127.0.0.1',
        ),
      ).rejects.toThrowError(DomainException);

      expect(mockPasswordHasher.verifyDummyPassword).toHaveBeenCalled();
    });

    it('generic 401 INVALID_CREDENTIALS and runs dummy hash when user is disabled', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [
          {
            id: randomUUID(),
            email_normalized: 'disabled@example.com',
            status: 'disabled',
            password_hash: '$scrypt$hash',
            auth_revision: 1,
          },
        ],
      });

      await expect(
        service.login(
          'customer',
          { identifier: 'disabled@example.com', password: 'password123456' },
          '127.0.0.1',
        ),
      ).rejects.toThrowError(DomainException);

      expect(mockPasswordHasher.verifyDummyPassword).toHaveBeenCalled();
    });

    it('generic 401 INVALID_CREDENTIALS when password is incorrect', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [
          {
            id: randomUUID(),
            email_normalized: 'customer@example.com',
            status: 'active',
            password_hash: '$scrypt$hash',
            auth_revision: 1,
          },
        ],
      });
      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(false);

      await expect(
        service.login(
          'customer',
          { identifier: 'customer@example.com', password: 'wrongpassword123' },
          '127.0.0.1',
        ),
      ).rejects.toThrowError(DomainException);
    });

    it('generic 401 INVALID_CREDENTIALS when customer profile is missing', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: randomUUID(),
              email_normalized: 'customer@example.com',
              status: 'active',
              password_hash: '$scrypt$hash',
              auth_revision: 1,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }); // no customer_profile

      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(true);

      await expect(
        service.login(
          'customer',
          { identifier: 'customer@example.com', password: 'password123456' },
          '127.0.0.1',
        ),
      ).rejects.toThrowError(DomainException);
    });
  });

  describe('login - staff', () => {
    it('successfully logs in an active staff member and includes live permissions', async () => {
      const userId = randomUUID();
      const staffId = randomUUID();

      mockDb.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: userId,
              email_normalized: 'admin@example.com',
              status: 'active',
              password_hash: '$scrypt$hash',
              auth_revision: 1,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: staffId,
              user_id: userId,
              role_id: randomUUID(),
              display_name: 'Admin User',
              status: 'active',
              permission_revision: 1,
            },
          ],
        });

      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(true);

      const result = await service.login(
        'staff',
        { identifier: 'admin@example.com', password: 'password123456' },
        '127.0.0.1',
      );

      expect(result.tokens).toBeDefined();
      expect(result.authContext.audience).toBe('staff');
      expect(result.authContext.staff).toBeDefined();
      expect(result.authContext.staff?.role).toBe('admin');
      expect(result.authContext.staff?.permissions).toContain('catalog.view');
      expect(mockPermissionEvaluator.evaluateAuthority).toHaveBeenCalledWith(
        staffId,
      );
    });

    it('generic 401 INVALID_CREDENTIALS when staff profile is disabled', async () => {
      mockDb.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: randomUUID(),
              email_normalized: 'admin@example.com',
              status: 'active',
              password_hash: '$scrypt$hash',
              auth_revision: 1,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: randomUUID(),
              display_name: 'Admin User',
              status: 'disabled',
              permission_revision: 1,
            },
          ],
        });

      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(true);

      await expect(
        service.login(
          'staff',
          { identifier: 'admin@example.com', password: 'password123456' },
          '127.0.0.1',
        ),
      ).rejects.toThrowError(DomainException);
    });
  });
});
