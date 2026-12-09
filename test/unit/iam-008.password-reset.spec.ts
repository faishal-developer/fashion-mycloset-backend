import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PasswordResetService } from '../../src/modules/identity/password-reset/password-reset.service.js';
import {
  validatePasswordResetRequestInput,
  validateResetPasswordInput,
} from '../../src/modules/identity/password-reset/password-reset.dto.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
import { DurableThrottlerService } from '../../src/modules/identity/throttling/durable-throttler.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-008: Password Reset Unit Tests', () => {
  let service: PasswordResetService;
  let otpCryptoService: OtpCryptoService;
  let passwordHasher: PasswordHasherService;
  let throttlerService: DurableThrottlerService;

  // Mock OtpDeliveryService
  const mockOtpDeliveryService = {
    createChallenge: vi.fn(),
    resendChallenge: vi.fn(),
  };

  // Mock DatabaseService (unconfigured so service uses in-memory mode)
  const mockDatabaseService = {
    isConfigured: () => false,
    query: vi.fn(),
    getClient: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_ORIGIN = 'http://localhost:3000';
    process.env.OTP_HMAC_KEY = 'test-otp-hmac-key-for-unit-tests-32chars!';
    process.env.OTP_ENCRYPTION_KEY = 'test-otp-encryption-key-32-bytes!';

    otpCryptoService = new OtpCryptoService();
    passwordHasher = new PasswordHasherService();
    throttlerService = new DurableThrottlerService(mockDatabaseService as any);

    service = new PasswordResetService(
      mockDatabaseService as any,
      otpCryptoService,
      mockOtpDeliveryService as any,
      passwordHasher,
      throttlerService,
    );
  });

  describe('DTO Validation', () => {
    describe('validatePasswordResetRequestInput', () => {
      it('validates a correct email identifier', () => {
        const result = validatePasswordResetRequestInput({
          identifier: 'customer@clothmart.local',
        });
        expect(result.identifier).toBe('customer@clothmart.local');
      });

      it('validates a correct Bangladeshi phone number identifier', () => {
        const result = validatePasswordResetRequestInput({
          identifier: '+8801712345678',
        });
        expect(result.identifier).toBe('+8801712345678');
      });

      it('rejects missing or empty identifier', () => {
        expect(() => validatePasswordResetRequestInput({})).toThrow(
          DomainException,
        );
        expect(() =>
          validatePasswordResetRequestInput({ identifier: '   ' }),
        ).toThrow(DomainException);
      });

      it('rejects malformed identifier', () => {
        expect(() =>
          validatePasswordResetRequestInput({
            identifier: 'not-an-email-or-phone',
          }),
        ).toThrow(DomainException);
      });

      it('rejects non-object payload', () => {
        expect(() => validatePasswordResetRequestInput('invalid')).toThrow(
          DomainException,
        );
        expect(() => validatePasswordResetRequestInput(null)).toThrow(
          DomainException,
        );
      });
    });

    describe('validateResetPasswordInput', () => {
      it('validates correct reset password input', () => {
        const validUuid = randomUUID();
        const result = validateResetPasswordInput({
          challengeId: validUuid,
          code: '123456',
          newPassword: 'SuperStrongPassword123!',
        });
        expect(result.challengeId).toBe(validUuid);
        expect(result.code).toBe('123456');
        expect(result.newPassword).toBe('SuperStrongPassword123!');
      });

      it('rejects invalid challengeId format', () => {
        expect(() =>
          validateResetPasswordInput({
            challengeId: 'not-a-uuid',
            code: '123456',
            newPassword: 'SuperStrongPassword123!',
          }),
        ).toThrow(DomainException);
      });

      it('rejects invalid code format (not 6 digits)', () => {
        const validUuid = randomUUID();
        expect(() =>
          validateResetPasswordInput({
            challengeId: validUuid,
            code: '12345',
            newPassword: 'SuperStrongPassword123!',
          }),
        ).toThrow(DomainException);

        expect(() =>
          validateResetPasswordInput({
            challengeId: validUuid,
            code: 'abcdef',
            newPassword: 'SuperStrongPassword123!',
          }),
        ).toThrow(DomainException);
      });

      it('rejects too short or too long password', () => {
        const validUuid = randomUUID();
        expect(() =>
          validateResetPasswordInput({
            challengeId: validUuid,
            code: '123456',
            newPassword: 'short', // < 12 chars
          }),
        ).toThrow(DomainException);

        expect(() =>
          validateResetPasswordInput({
            challengeId: validUuid,
            code: '123456',
            newPassword: 'a'.repeat(129), // > 128 chars
          }),
        ).toThrow(DomainException);
      });
    });
  });

  describe('PasswordResetService.requestReset & Anti-Enumeration', () => {
    it('initiates challenge and dispatches OTP for an active user with verified email', async () => {
      const userId = randomUUID();
      service.seedMemoryUser({
        id: userId,
        email_normalized: 'verified@clothmart.local',
        phone_e164: null,
        password_hash: 'old-hash',
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        updated_at: new Date(),
      });

      mockOtpDeliveryService.createChallenge.mockResolvedValueOnce({
        challengeId: 'challenge-uuid-1',
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        resendAfterSeconds: 60,
        deliveryState: 'accepted',
      });

      const res = await service.requestReset(
        'verified@clothmart.local',
        '127.0.0.1',
      );
      expect(res.challengeId).toBe('challenge-uuid-1');
      expect(res.deliveryState).toBe('accepted');
      expect(res.resendAfterSeconds).toBe(60);
      expect(mockOtpDeliveryService.createChallenge).toHaveBeenCalledTimes(1);
      expect(mockOtpDeliveryService.createChallenge).toHaveBeenCalledWith(
        expect.objectContaining({
          purpose: 'password_reset',
          channel: 'email',
          target: 'verified@clothmart.local',
          userId,
        }),
      );
    });

    it('returns indistinguishable 202 without dispatching OTP for nonexistent account', async () => {
      const res = await service.requestReset(
        'unknown@clothmart.local',
        '127.0.0.1',
      );

      expect(res.challengeId).toBeDefined();
      expect(res.deliveryState).toBe('accepted');
      expect(res.resendAfterSeconds).toBe(60);
      // Ensure no delivery was attempted
      expect(mockOtpDeliveryService.createChallenge).not.toHaveBeenCalled();

      // Silent challenge must be tracked in memory
      const silentCh = service.getMemoryChallenge(res.challengeId);
      expect(silentCh).toBeDefined();
      expect(silentCh?.user_id).toBeNull();
      expect(silentCh?.purpose).toBe('password_reset');
    });

    it('returns indistinguishable 202 without dispatching OTP for pending_registration account', async () => {
      const userId = randomUUID();
      service.seedMemoryUser({
        id: userId,
        email_normalized: 'pending@clothmart.local',
        phone_e164: null,
        password_hash: 'hash',
        status: 'pending_registration',
        auth_revision: 1,
        email_verified_at: null,
        phone_verified_at: null,
        updated_at: new Date(),
      });

      const res = await service.requestReset(
        'pending@clothmart.local',
        '127.0.0.1',
      );
      expect(res.deliveryState).toBe('accepted');
      expect(mockOtpDeliveryService.createChallenge).not.toHaveBeenCalled();
    });

    it('returns indistinguishable 202 without dispatching OTP for disabled account', async () => {
      const userId = randomUUID();
      service.seedMemoryUser({
        id: userId,
        email_normalized: 'disabled@clothmart.local',
        phone_e164: null,
        password_hash: 'hash',
        status: 'disabled',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        updated_at: new Date(),
      });

      const res = await service.requestReset(
        'disabled@clothmart.local',
        '127.0.0.1',
      );
      expect(res.deliveryState).toBe('accepted');
      expect(mockOtpDeliveryService.createChallenge).not.toHaveBeenCalled();
    });

    it('returns indistinguishable 202 without dispatching OTP for unverified email on active account', async () => {
      const userId = randomUUID();
      service.seedMemoryUser({
        id: userId,
        email_normalized: 'unverified@clothmart.local',
        phone_e164: null,
        password_hash: 'hash',
        status: 'active',
        auth_revision: 1,
        email_verified_at: null, // Unverified contact!
        phone_verified_at: null,
        updated_at: new Date(),
      });

      const res = await service.requestReset(
        'unverified@clothmart.local',
        '127.0.0.1',
      );
      expect(res.deliveryState).toBe('accepted');
      expect(mockOtpDeliveryService.createChallenge).not.toHaveBeenCalled();
    });

    it('enforces 3 requests per identifier per hour rate limit', async () => {
      mockOtpDeliveryService.createChallenge.mockResolvedValue({
        challengeId: 'uuid',
        expiresAt: new Date().toISOString(),
        resendAfterSeconds: 60,
        deliveryState: 'accepted',
      });

      const userId = randomUUID();
      service.seedMemoryUser({
        id: userId,
        email_normalized: 'active@clothmart.local',
        phone_e164: null,
        password_hash: 'hash',
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        updated_at: new Date(),
      });

      // 3 attempts succeed
      await service.requestReset('active@clothmart.local', '10.0.0.1');
      await service.requestReset('active@clothmart.local', '10.0.0.2');
      await service.requestReset('active@clothmart.local', '10.0.0.3');

      // 4th attempt is rate-limited
      await expect(
        service.requestReset('active@clothmart.local', '10.0.0.4'),
      ).rejects.toThrow(DomainException);
    });
  });

  describe('PasswordResetService.resendReset', () => {
    it('enforces 60-second cooldown from last_sent_at', async () => {
      const challengeId = randomUUID();
      service.seedMemoryChallenge({
        id: challengeId,
        user_id: randomUUID(),
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'token',
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(Date.now() - 10000), // 10s ago (< 60s)
      });

      await expect(
        service.resendReset(challengeId, '127.0.0.1'),
      ).rejects.toThrow(DomainException);
    });

    it('successfully resends after 60 seconds and updates generation', async () => {
      const challengeId = randomUUID();
      service.seedMemoryChallenge({
        id: challengeId,
        user_id: randomUUID(),
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'token',
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(Date.now() - 70000), // 70s ago (> 60s)
      });

      mockOtpDeliveryService.resendChallenge.mockResolvedValueOnce({
        challengeId,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        resendAfterSeconds: 60,
        deliveryState: 'accepted',
      });

      const res = await service.resendReset(challengeId, '127.0.0.1');
      expect(res.deliveryState).toBe('accepted');
      expect(mockOtpDeliveryService.resendChallenge).toHaveBeenCalledTimes(1);
    });

    it('handles resend for silent challenge without triggering delivery provider', async () => {
      const challengeId = randomUUID();
      service.seedMemoryChallenge({
        id: challengeId,
        user_id: null, // Silent challenge
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'token-gen-1',
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(Date.now() - 65000),
      });

      const res = await service.resendReset(challengeId, '127.0.0.1');
      expect(res.deliveryState).toBe('accepted');
      expect(mockOtpDeliveryService.resendChallenge).not.toHaveBeenCalled();

      const updated = service.getMemoryChallenge(challengeId);
      expect(updated?.generation).toBe(2);
      expect(updated?.token_hash).not.toBe('token-gen-1');
    });

    it('rejects resend of already consumed challenge', async () => {
      const challengeId = randomUUID();
      service.seedMemoryChallenge({
        id: challengeId,
        user_id: randomUUID(),
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'token',
        attempt_count: 1,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: new Date(),
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(Date.now() - 70000),
      });

      await expect(
        service.resendReset(challengeId, '127.0.0.1'),
      ).rejects.toThrow(DomainException);
    });
  });

  describe('PasswordResetService.resetPassword Execution', () => {
    it('successfully resets password, bumps auth_revision, consumes challenge, and revokes sessions', async () => {
      const userId = randomUUID();
      const challengeId = randomUUID();
      const code = '749201';
      const target = 'customer@clothmart.local';
      const targetHash = otpCryptoService.computeTargetHash(target);
      const tokenHash = otpCryptoService.computeTokenHash(
        challengeId,
        'password_reset',
        1,
        code,
      );

      service.seedMemoryUser({
        id: userId,
        email_normalized: target,
        phone_e164: null,
        password_hash: await passwordHasher.hashPassword('OldPassword123!'),
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        updated_at: new Date(),
      });

      service.seedMemoryChallenge({
        id: challengeId,
        user_id: userId,
        purpose: 'password_reset',
        target_hash: targetHash,
        token_hash: tokenHash,
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      const sessionId1 = randomUUID();
      const sessionId2 = randomUUID();
      service.seedMemorySession({
        id: sessionId1,
        user_id: userId,
        audience: 'customer',
        revoked_at: null,
      });
      service.seedMemorySession({
        id: sessionId2,
        user_id: userId,
        audience: 'staff',
        revoked_at: null,
      });

      // Execute password reset
      await service.resetPassword(
        {
          challengeId,
          code,
          newPassword: 'BrandNewSecurePassword123!',
        },
        '127.0.0.1',
      );

      // Verify user updated
      const updatedUser = service.getMemoryUser(userId)!;
      expect(updatedUser.auth_revision).toBe(2);
      const newHashValid = await passwordHasher.verifyPassword(
        'BrandNewSecurePassword123!',
        updatedUser.password_hash!,
      );
      expect(newHashValid).toBe(true);
      const oldHashValid = await passwordHasher.verifyPassword(
        'OldPassword123!',
        updatedUser.password_hash!,
      );
      expect(oldHashValid).toBe(false);

      // Verify challenge consumed
      const updatedChallenge = service.getMemoryChallenge(challengeId)!;
      expect(updatedChallenge.consumed_at).not.toBeNull();
      expect(updatedChallenge.attempt_count).toBe(1);

      // Verify all sessions revoked across both customer and staff audiences
      expect(service.getMemorySession(sessionId1)?.revoked_at).not.toBeNull();
      expect(service.getMemorySession(sessionId2)?.revoked_at).not.toBeNull();

      // Verify audit recorded
      const audits = service.getMemoryAudit();
      expect(audits.some((a) => a.action === 'auth.password_reset')).toBe(true);
    });

    it('rejects incorrect code, increments attempt count, and preserves challenge', async () => {
      const userId = randomUUID();
      const challengeId = randomUUID();
      const code = '749201';
      const target = 'customer@clothmart.local';
      const targetHash = otpCryptoService.computeTargetHash(target);
      const tokenHash = otpCryptoService.computeTokenHash(
        challengeId,
        'password_reset',
        1,
        code,
      );

      service.seedMemoryUser({
        id: userId,
        email_normalized: target,
        phone_e164: null,
        password_hash: 'hash',
        status: 'active',
        auth_revision: 1,
        email_verified_at: new Date(),
        phone_verified_at: null,
        updated_at: new Date(),
      });

      service.seedMemoryChallenge({
        id: challengeId,
        user_id: userId,
        purpose: 'password_reset',
        target_hash: targetHash,
        token_hash: tokenHash,
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      await expect(
        service.resetPassword(
          {
            challengeId,
            code: '999999', // Incorrect code!
            newPassword: 'BrandNewSecurePassword123!',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);

      const ch = service.getMemoryChallenge(challengeId)!;
      expect(ch.attempt_count).toBe(1);
      expect(ch.consumed_at).toBeNull();
    });

    it('locks challenge permanently after 5 failed attempts', async () => {
      const userId = randomUUID();
      const challengeId = randomUUID();
      service.seedMemoryChallenge({
        id: challengeId,
        user_id: userId,
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'hash',
        attempt_count: 5, // Exhausted
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      await expect(
        service.resetPassword(
          {
            challengeId,
            code: '123456',
            newPassword: 'BrandNewSecurePassword123!',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('rejects expired challenge', async () => {
      const userId = randomUUID();
      const challengeId = randomUUID();
      service.seedMemoryChallenge({
        id: challengeId,
        user_id: userId,
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: 'hash',
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() - 1000), // Expired!
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      await expect(
        service.resetPassword(
          {
            challengeId,
            code: '123456',
            newPassword: 'BrandNewSecurePassword123!',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('rejects silent challenge (user_id = null)', async () => {
      const challengeId = randomUUID();
      const code = '123456';
      const tokenHash = otpCryptoService.computeTokenHash(
        challengeId,
        'password_reset',
        1,
        code,
      );

      service.seedMemoryChallenge({
        id: challengeId,
        user_id: null, // Silent challenge
        purpose: 'password_reset',
        target_hash: 'hash',
        token_hash: tokenHash,
        attempt_count: 0,
        max_attempts: 5,
        expires_at: new Date(Date.now() + 300000),
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });

      await expect(
        service.resetPassword(
          {
            challengeId,
            code,
            newPassword: 'BrandNewSecurePassword123!',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });
  });
});
