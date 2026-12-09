import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { AuthSessionService } from '../../src/modules/identity/session/auth-session.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-007 AuthSessionService (Unit Tests)', () => {
  let authSessionService: AuthSessionService;
  let tokenService: TokenService;
  let mockDatabaseService: any;
  let mockUnitOfWorkService: any;
  let mockThrottlerService: any;
  let mockPasswordHasher: any;
  let mockCursorService: any;
  let mockPermissionEvaluator: any;
  let mockClient: any;

  const TEST_USER_ID = '11111111-1111-4111-8111-111111111111';
  const TEST_STAFF_ID = '22222222-2222-4222-8222-222222222222';
  const TEST_SESSION_ID = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    process.env.JWT_SIGNING_KEY = 'test-signing-key-minimum-32-chars-long!';
    process.env.JWT_ISSUER = 'b2c-cloth-mart';

    tokenService = new TokenService();

    mockClient = {
      query: vi.fn(),
    };

    mockDatabaseService = {
      query: vi.fn(),
    };

    mockUnitOfWorkService = {
      execute: vi.fn(async (work: (ctx: any) => Promise<any>) => {
        const auditEvents: any[] = [];
        return work({
          client: mockClient,
          correlationId: 'test-corr-id',
          recordAudit: (evt: any) => auditEvents.push(evt),
        });
      }),
    };

    mockThrottlerService = {
      assertAllowed: vi.fn().mockResolvedValue(undefined),
    };

    mockPasswordHasher = {
      verifyPassword: vi.fn().mockResolvedValue(true),
      hashPassword: vi.fn().mockResolvedValue('$scrypt$mockNewHash'),
    };

    mockCursorService = {
      resolvePageLimit: vi.fn((limit?: number) =>
        limit && limit > 0 && limit <= 50 ? limit : 20,
      ),
      decodeAndValidateCursor: vi.fn(),
      buildPage: vi.fn((items: any[], limit: number) => ({
        data: items.slice(0, limit),
        meta: {
          pagination: {
            limit,
            hasMore: items.length > limit,
            nextCursor: items.length > limit ? 'mock-next-cursor' : null,
          },
        },
      })),
    };

    mockPermissionEvaluator = {
      evaluateAuthority: vi.fn().mockResolvedValue({
        roleCode: 'admin',
        permissionRevision: 1,
        permissions: new Set(['catalog.view', 'orders.manage']),
      }),
    };

    authSessionService = new AuthSessionService(
      mockDatabaseService,
      tokenService,
      mockUnitOfWorkService,
      mockThrottlerService,
      mockPasswordHasher,
      mockCursorService,
      mockPermissionEvaluator,
    );
  });

  describe('TokenService Absolute Expiry Bounds', () => {
    it('preserves absolute expiration during rotation and does not extend it', () => {
      const originalAbsoluteExpiry = new Date(
        Math.floor((Date.now() + 100000) / 1000) * 1000,
      );

      const pair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
        absoluteExpiresAt: originalAbsoluteExpiry,
      });

      expect(pair.absoluteExpiresAt.getTime()).toBe(
        originalAbsoluteExpiry.getTime(),
      );
      // Access TTL is 600s, but since only 100s remain on absolute expiry, access token must be capped!
      expect(pair.accessExpiresAt.getTime()).toBe(
        originalAbsoluteExpiry.getTime(),
      );
    });
  });

  describe('rotateSessionTokens', () => {
    it('throws AUTH_REQUIRED if refresh token is missing or empty', async () => {
      await expect(
        authSessionService.rotateSessionTokens('customer', '', '127.0.0.1'),
      ).rejects.toThrow(DomainException);

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          undefined,
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('throws AUTH_REQUIRED if refresh token signature is tampered', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      const tampered = `${validPair.refreshToken}tampered`;

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          tampered,
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('enforces SESSION_REFRESH rate limiting', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      mockThrottlerService.assertAllowed.mockRejectedValueOnce(
        new DomainException('RATE_LIMITED', { message: 'Rate limited' }),
      );

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          validPair.refreshToken,
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('rejects if session is not found in database', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      mockClient.query.mockResolvedValueOnce({ rows: [] });

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          validPair.refreshToken,
          '127.0.0.1',
        ),
      ).rejects.toThrow('Session not found');
    });

    it('rejects if session is already revoked', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      mockClient.query.mockResolvedValueOnce({
        rows: [
          {
            id: TEST_SESSION_ID,
            user_id: TEST_USER_ID,
            audience: 'customer',
            auth_revision: 1,
            expires_at: new Date(Date.now() + 60000).toISOString(),
            revoked_at: new Date().toISOString(),
            refresh_token_hash: 'some-hash',
          },
        ],
      });

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          validPair.refreshToken,
          '127.0.0.1',
        ),
      ).rejects.toThrow('Session has been revoked');
    });

    it('rejects if session has expired', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      mockClient.query.mockResolvedValueOnce({
        rows: [
          {
            id: TEST_SESSION_ID,
            user_id: TEST_USER_ID,
            audience: 'customer',
            auth_revision: 1,
            expires_at: new Date(Date.now() - 1000).toISOString(),
            revoked_at: null,
            refresh_token_hash: 'some-hash',
          },
        ],
      });

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          validPair.refreshToken,
          '127.0.0.1',
        ),
      ).rejects.toThrow('Session has expired');
    });

    it('TOKEN REUSE DETECTION: revokes session immediately if token hash does not match stored hash', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      // Stored hash belongs to a rotated token (not this one)
      const rotatedHash = createHash('sha256')
        .update('different-token')
        .digest('hex');

      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_SESSION_ID,
              user_id: TEST_USER_ID,
              audience: 'customer',
              auth_revision: 1,
              expires_at: new Date(Date.now() + 600000).toISOString(),
              revoked_at: null,
              refresh_token_hash: rotatedHash,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }); // Update query revoking session

      let thrownError: any;
      try {
        await authSessionService.rotateSessionTokens(
          'customer',
          validPair.refreshToken,
          '127.0.0.1',
        );
      } catch (err) {
        thrownError = err;
      }

      expect(thrownError).toBeInstanceOf(DomainException);
      expect(thrownError.code).toBe('AUTH_REQUIRED');
      expect(thrownError.message).toContain(
        'Refresh token reuse detected. Session revoked.',
      );

      // Verify that revocation query was issued
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE auth_sessions SET revoked_at = NOW()'),
        [TEST_SESSION_ID],
      );
    });

    it('rejects if user auth_revision has bumped and revokes session', async () => {
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      const tokenHash = createHash('sha256')
        .update(validPair.refreshToken)
        .digest('hex');

      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_SESSION_ID,
              user_id: TEST_USER_ID,
              audience: 'customer',
              auth_revision: 1,
              expires_at: new Date(Date.now() + 600000).toISOString(),
              revoked_at: null,
              refresh_token_hash: tokenHash,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_USER_ID,
              status: 'active',
              auth_revision: 2, // Changed revision!
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }); // Revoke session

      await expect(
        authSessionService.rotateSessionTokens(
          'customer',
          validPair.refreshToken,
          '127.0.0.1',
        ),
      ).rejects.toThrow(
        'Authentication revision changed. Please log in again.',
      );
    });

    it('rotates successfully for customer, preserves absolute expiry, and updates session hash', async () => {
      const absoluteExpiry = new Date(Date.now() + 500000);
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
        absoluteExpiresAt: absoluteExpiry,
      });

      const tokenHash = createHash('sha256')
        .update(validPair.refreshToken)
        .digest('hex');

      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_SESSION_ID,
              user_id: TEST_USER_ID,
              audience: 'customer',
              auth_revision: 1,
              expires_at: absoluteExpiry.toISOString(),
              revoked_at: null,
              refresh_token_hash: tokenHash,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_USER_ID,
              status: 'active',
              auth_revision: 1,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'cust-prof-id',
              display_name: 'Aisha Customer',
              locale: 'bn',
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }); // UPDATE auth_sessions SET refresh_token_hash = $1

      const result = await authSessionService.rotateSessionTokens(
        'customer',
        validPair.refreshToken,
        '127.0.0.1',
      );

      expect(result.tokens).toBeDefined();
      expect(result.tokens.accessToken).toBeDefined();
      expect(result.tokens.refreshToken).toBeDefined();
      expect(result.tokens.refreshToken).not.toBe(validPair.refreshToken);
      expect(result.authContext.user.displayName).toBe('Aisha Customer');
      expect(result.authContext.audience).toBe('customer');

      // Verify that absoluteExpiresAt is preserved
      expect(result.tokens.absoluteExpiresAt.toISOString()).toBe(
        absoluteExpiry.toISOString(),
      );
    });

    it('rotates successfully for staff and attaches live evaluated permissions', async () => {
      const absoluteExpiry = new Date(Date.now() + 400000);
      const validPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'staff',
        authRevision: 1,
        staffId: TEST_STAFF_ID,
        permissionRevision: 1,
        absoluteExpiresAt: absoluteExpiry,
      });

      const tokenHash = createHash('sha256')
        .update(validPair.refreshToken)
        .digest('hex');

      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_SESSION_ID,
              user_id: TEST_USER_ID,
              audience: 'staff',
              auth_revision: 1,
              expires_at: absoluteExpiry.toISOString(),
              revoked_at: null,
              refresh_token_hash: tokenHash,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_USER_ID,
              status: 'active',
              auth_revision: 1,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: TEST_STAFF_ID,
              role_id: 'role-admin',
              display_name: 'Admin Staff',
              status: 'active',
              permission_revision: 1,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const result = await authSessionService.rotateSessionTokens(
        'staff',
        validPair.refreshToken,
        '127.0.0.1',
      );

      expect(result.tokens).toBeDefined();
      expect(result.authContext.audience).toBe('staff');
      expect(result.authContext.staff).toBeDefined();
      expect(result.authContext.staff?.role).toBe('admin');
      expect(result.authContext.staff?.permissions).toContain('orders.manage');
    });
  });

  describe('logout', () => {
    it('revokes session using access token when valid', async () => {
      const pair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      mockDatabaseService.query.mockResolvedValueOnce({ rows: [] });

      await authSessionService.logout('customer', pair.accessToken, undefined);

      expect(mockDatabaseService.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE auth_sessions'),
        [TEST_SESSION_ID, 'customer'],
      );
    });

    it('falls back to refresh token when access token is expired', async () => {
      const expiredClaims = {
        iss: 'b2c-cloth-mart',
        aud: 'customer',
        type: 'access',
        sub: TEST_USER_ID,
        sid: TEST_SESSION_ID,
        jti: 'jti-1',
        iat: Math.floor(Date.now() / 1000) - 1000,
        exp: Math.floor(Date.now() / 1000) - 400,
        rev: 1,
      };
      const expiredAccess = tokenService.signJwt(expiredClaims);

      const refreshPair = tokenService.issueTokenPair({
        userId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        audience: 'customer',
        authRevision: 1,
      });

      mockDatabaseService.query.mockResolvedValueOnce({ rows: [] });

      await authSessionService.logout(
        'customer',
        expiredAccess,
        refreshPair.refreshToken,
      );

      expect(mockDatabaseService.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE auth_sessions'),
        [TEST_SESSION_ID, 'customer'],
      );
    });

    it('gracefully completes without error when neither token is valid', async () => {
      await expect(
        authSessionService.logout('customer', 'bad-access', 'bad-refresh'),
      ).resolves.not.toThrow();

      expect(mockDatabaseService.query).not.toHaveBeenCalled();
    });
  });

  describe('listSessions', () => {
    it('returns cursor-paginated active sessions without sensitive token hashes', async () => {
      const now = new Date();
      mockDatabaseService.query.mockResolvedValueOnce({
        rows: [
          {
            id: TEST_SESSION_ID,
            audience: 'customer',
            created_at: now.toISOString(),
            expires_at: new Date(now.getTime() + 600000).toISOString(),
            last_seen_at: now.toISOString(),
          },
          {
            id: '44444444-4444-4444-8444-444444444444',
            audience: 'customer',
            created_at: new Date(now.getTime() - 10000).toISOString(),
            expires_at: new Date(now.getTime() + 500000).toISOString(),
            last_seen_at: null,
          },
        ],
      });

      const page = await authSessionService.listSessions(
        TEST_USER_ID,
        'customer',
        TEST_SESSION_ID,
        { limit: 10 },
      );

      expect(page.data.length).toBe(2);
      expect(page.data[0].id).toBe(TEST_SESSION_ID);
      expect(page.data[0].current).toBe(true);
      expect(page.data[1].current).toBe(false);

      // Verify no sensitive fields exist on items
      expect((page.data[0] as any).refresh_token_hash).toBeUndefined();
      expect((page.data[0] as any).ip).toBeUndefined();
    });
  });

  describe('revokeSession', () => {
    it('revokes target session and identifies if it is the current session', async () => {
      mockDatabaseService.query.mockResolvedValueOnce({ rows: [] });

      const resCurrent = await authSessionService.revokeSession(
        TEST_USER_ID,
        'customer',
        TEST_SESSION_ID,
        TEST_SESSION_ID,
      );

      expect(resCurrent.isCurrentSession).toBe(true);

      const otherSessionId = '55555555-5555-4555-8555-555555555555';
      const resOther = await authSessionService.revokeSession(
        TEST_USER_ID,
        'customer',
        otherSessionId,
        TEST_SESSION_ID,
      );

      expect(resOther.isCurrentSession).toBe(false);
    });

    it('ignores invalid non-UUID session IDs gracefully', async () => {
      const res = await authSessionService.revokeSession(
        TEST_USER_ID,
        'customer',
        'not-a-valid-uuid',
        TEST_SESSION_ID,
      );

      expect(res.isCurrentSession).toBe(false);
      expect(mockDatabaseService.query).not.toHaveBeenCalled();
    });
  });

  describe('changePassword', () => {
    it('rejects if new password equals current password', async () => {
      await expect(
        authSessionService.changePassword(
          TEST_USER_ID,
          'customer',
          { currentPassword: 'Password123!@#', newPassword: 'Password123!@#' },
          '127.0.0.1',
        ),
      ).rejects.toThrow(
        'New password must be different from current password.',
      );
    });

    it('rejects if user does not exist or is inactive', async () => {
      mockDatabaseService.query.mockResolvedValueOnce({ rows: [] });

      await expect(
        authSessionService.changePassword(
          TEST_USER_ID,
          'customer',
          {
            currentPassword: 'OldPassword123!',
            newPassword: 'NewPassword123!',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow('Active user required');
    });

    it('rejects if current password verification fails', async () => {
      mockDatabaseService.query.mockResolvedValueOnce({
        rows: [
          {
            id: TEST_USER_ID,
            status: 'active',
            password_hash: '$scrypt$existingHash',
          },
        ],
      });

      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(false);

      await expect(
        authSessionService.changePassword(
          TEST_USER_ID,
          'customer',
          {
            currentPassword: 'WrongPassword123!',
            newPassword: 'NewPassword123!',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow('Current password does not match.');
    });

    it('updates password hash, increments auth_revision, and revokes all sessions', async () => {
      mockDatabaseService.query.mockResolvedValueOnce({
        rows: [
          {
            id: TEST_USER_ID,
            status: 'active',
            password_hash: '$scrypt$existingHash',
          },
        ],
      });

      mockPasswordHasher.verifyPassword.mockResolvedValueOnce(true);
      mockPasswordHasher.hashPassword.mockResolvedValueOnce(
        '$scrypt$newComputedHash',
      );

      await authSessionService.changePassword(
        TEST_USER_ID,
        'customer',
        { currentPassword: 'OldPassword123!', newPassword: 'NewPassword123!' },
        '127.0.0.1',
      );

      expect(mockPasswordHasher.hashPassword).toHaveBeenCalledWith(
        'NewPassword123!',
      );

      // Check transaction queries
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE users'),
        ['$scrypt$newComputedHash', TEST_USER_ID],
      );

      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE auth_sessions'),
        [TEST_USER_ID],
      );
    });
  });
});
