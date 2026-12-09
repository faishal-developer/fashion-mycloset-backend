import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  validateRegistrationInput,
  validateRegistrationVerifyInput,
} from '../../src/modules/identity/registration/registration.dto.js';
import {
  CURRENT_TERMS_VERSION,
  type RegistrationInput,
} from '../../src/modules/identity/registration/registration.types.js';
import { CustomerRegistrationService } from '../../src/modules/identity/registration/customer-registration.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-005: Customer Registration Unit Tests', () => {
  describe('DTO Validation: validateRegistrationInput', () => {
    const validRegistrationInput: RegistrationInput = {
      displayName: 'Jane Doe',
      password: 'StrongPassword123!',
      contact: {
        channel: 'email',
        value: 'jane.doe@example.com',
      },
      locale: 'en',
    };

    it('passes valid email registration input', () => {
      const result = validateRegistrationInput(validRegistrationInput);
      expect(result.displayName).toBe('Jane Doe');
      expect(result.password).toBe('StrongPassword123!');
      expect(result.contact.channel).toBe('email');
      expect(result.contact.value).toBe('jane.doe@example.com');
      expect(result.locale).toBe('en');
    });

    it('passes valid SMS registration input with Bangladesh phone number', () => {
      const result = validateRegistrationInput({
        displayName: 'Rahim Khan',
        password: 'ValidPassword1234',
        contact: {
          channel: 'sms',
          value: '+8801712345678',
        },
      });
      expect(result.contact.channel).toBe('sms');
      expect(result.contact.value).toBe('+8801712345678');
      expect(result.locale).toBe('en');
    });

    it('rejects non-object body', () => {
      expect(() => validateRegistrationInput(null)).toThrow(DomainException);
      expect(() => validateRegistrationInput('invalid')).toThrow(
        DomainException,
      );
      expect(() => validateRegistrationInput([])).toThrow(DomainException);
    });

    it('rejects disallowed injected fields (e.g. role, isAdmin, status)', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          role: 'admin',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          isAdmin: true,
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          status: 'active',
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing or empty displayName', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          displayName: '',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          displayName: '   ',
        }),
      ).toThrow(DomainException);
    });

    it('rejects displayName exceeding 100 characters', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          displayName: 'A'.repeat(101),
        }),
      ).toThrow(DomainException);
    });

    it('rejects password shorter than 12 characters', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          password: 'short',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          password: '12345678901', // 11 chars
        }),
      ).toThrow(DomainException);
    });

    it('rejects password exceeding 128 characters', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          password: 'A'.repeat(129),
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid email formats', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          contact: {
            channel: 'email',
            value: 'not-an-email',
          },
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          contact: {
            channel: 'email',
            value: 'missing@domain',
          },
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid phone number lengths', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          contact: {
            channel: 'sms',
            value: '123',
          },
        }),
      ).toThrow(DomainException);
    });

    it('rejects disallowed fields inside contact object', () => {
      expect(() =>
        validateRegistrationInput({
          ...validRegistrationInput,
          contact: {
            channel: 'email',
            value: 'jane.doe@example.com',
            verified: true,
          },
        }),
      ).toThrow(DomainException);
    });
  });

  describe('DTO Validation: validateRegistrationVerifyInput', () => {
    it('passes valid 6-digit code and current terms version', () => {
      const result = validateRegistrationVerifyInput({
        code: '123456',
        acceptedTermsVersion: CURRENT_TERMS_VERSION,
      });
      expect(result.code).toBe('123456');
      expect(result.acceptedTermsVersion).toBe(CURRENT_TERMS_VERSION);
    });

    it('rejects code that is not exactly 6 digits', () => {
      expect(() =>
        validateRegistrationVerifyInput({
          code: '12345',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationVerifyInput({
          code: '1234567',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateRegistrationVerifyInput({
          code: 'abcdef',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing or empty acceptedTermsVersion', () => {
      expect(() =>
        validateRegistrationVerifyInput({
          code: '123456',
          acceptedTermsVersion: '',
        }),
      ).toThrow(DomainException);
    });

    it('rejects mismatched terms version (TERMS_VERSION_MISMATCH)', () => {
      try {
        validateRegistrationVerifyInput({
          code: '123456',
          acceptedTermsVersion: 'terms-outdated-2020',
        });
        expect.unreachable('Should have thrown DomainException');
      } catch (err: any) {
        expect(err).toBeInstanceOf(DomainException);
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.details[0].code).toBe('TERMS_VERSION_MISMATCH');
      }
    });

    it('rejects disallowed extra fields in verify body', () => {
      expect(() =>
        validateRegistrationVerifyInput({
          code: '123456',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
          extraField: 'unexpected',
        }),
      ).toThrow(DomainException);
    });
  });

  describe('CustomerRegistrationService Logic', () => {
    let service: CustomerRegistrationService;
    let mockDb: any;
    let otpCryptoService: OtpCryptoService;
    let passwordHasher: PasswordHasherService;
    let mockOtpDelivery: any;
    let mockAuthSession: any;
    let mockThrottler: any;

    beforeEach(() => {
      otpCryptoService = new OtpCryptoService();
      passwordHasher = new PasswordHasherService();

      mockDb = {
        isConfigured: vi.fn().mockReturnValue(false),
        query: vi.fn(),
        getClient: vi.fn(),
      };

      mockOtpDelivery = {
        createChallenge: vi.fn().mockResolvedValue({
          challengeId: 'mock-challenge-uuid',
          expiresAt: new Date(Date.now() + 300000).toISOString(),
          resendAfterSeconds: 60,
          deliveryState: 'accepted',
        }),
        resendChallenge: vi.fn().mockResolvedValue({
          challengeId: 'mock-challenge-uuid',
          expiresAt: new Date(Date.now() + 300000).toISOString(),
          resendAfterSeconds: 60,
          deliveryState: 'accepted',
        }),
        verifyChallenge: vi.fn().mockResolvedValue({
          verified: true,
          challengeId: 'mock-challenge-uuid',
          userId: 'mock-user-uuid',
          targetHash: 'mock-target-hash',
        }),
      };

      mockAuthSession = {
        createSessionAndTokens: vi.fn().mockResolvedValue({
          pair: {
            accessToken: 'mock.access.jwt',
            refreshToken: 'mock.refresh.jwt',
            tokenType: 'Bearer',
            expiresIn: 900,
          },
          sessionId: 'mock-session-uuid',
        }),
        issueCookies: vi.fn(),
      };

      mockThrottler = {
        assertAllowed: vi.fn().mockResolvedValue(undefined),
        reset: vi.fn().mockResolvedValue(undefined),
      };

      service = new CustomerRegistrationService(
        mockDb,
        otpCryptoService,
        mockOtpDelivery,
        passwordHasher,
        mockAuthSession,
        mockThrottler,
      );
    });

    it('starts registration for a new user, creates challenge, and applies durable throttling', async () => {
      const res = await service.startRegistration(
        {
          displayName: 'Test User',
          password: 'StrongPassword123!',
          contact: { channel: 'email', value: 'new.user@example.com' },
        },
        '127.0.0.1',
      );

      expect(res.challengeId).toBe('mock-challenge-uuid');
      expect(res.deliveryState).toBe('accepted');
      expect(res.resendAfterSeconds).toBe(60);

      expect(mockThrottler.assertAllowed).toHaveBeenCalledTimes(2);
      expect(mockOtpDelivery.createChallenge).toHaveBeenCalledWith(
        expect.objectContaining({
          purpose: 'registration',
          channel: 'email',
          target: 'new.user@example.com',
        }),
      );
    });

    it('anti-enumeration: existing active user returns identical 202 challenge without delivering OTP', async () => {
      // First, simulate existing active user in memory
      (service as any).memoryUsers.set('existing-user-uuid', {
        id: 'existing-user-uuid',
        email_normalized: 'existing.active@example.com',
        phone_e164: null,
        password_hash: 'existing-hash',
        email_verified_at: new Date(),
        phone_verified_at: null,
        status: 'active',
        auth_revision: 1,
        last_login_at: new Date(),
      });

      const res = await service.startRegistration(
        {
          displayName: 'Impostor',
          password: 'AttackerPassword123!',
          contact: { channel: 'email', value: 'existing.active@example.com' },
        },
        '127.0.0.1',
      );

      expect(res.challengeId).toBeDefined();
      expect(res.deliveryState).toBe('accepted');
      expect(res.resendAfterSeconds).toBe(60);

      // Verify OTP delivery was NOT invoked for existing active user
      expect(mockOtpDelivery.createChallenge).not.toHaveBeenCalled();

      // Verify existing user password hash was NOT modified
      const existingUser = (service as any).memoryUsers.get(
        'existing-user-uuid',
      );
      expect(existingUser.password_hash).toBe('existing-hash');
    });

    it('resends registration code using OtpDeliveryService', async () => {
      const res = await service.resendRegistrationCode(
        'mock-challenge-uuid',
        '127.0.0.1',
      );
      expect(res.challengeId).toBe('mock-challenge-uuid');
      expect(res.deliveryState).toBe('accepted');
      expect(mockOtpDelivery.resendChallenge).toHaveBeenCalledWith(
        'mock-challenge-uuid',
        '127.0.0.1',
      );
    });

    it('verifies candidate OTP and atomically activates pending user', async () => {
      // Seed pending user
      (service as any).memoryUsers.set('mock-user-uuid', {
        id: 'mock-user-uuid',
        email_normalized: 'pending.customer@example.com',
        phone_e164: null,
        password_hash: 'hashed',
        email_verified_at: null,
        phone_verified_at: null,
        status: 'pending_registration',
        auth_revision: 1,
        last_login_at: null,
      });

      (service as any).memoryProfiles.set('mock-user-uuid', {
        id: 'mock-profile-uuid',
        user_id: 'mock-user-uuid',
        display_name: 'Pending Customer',
        locale: 'en',
      });

      const result = await service.verifyAndActivate(
        'mock-challenge-uuid',
        {
          code: '123456',
          acceptedTermsVersion: CURRENT_TERMS_VERSION,
        },
        '127.0.0.1',
      );

      expect(result.tokens).toBeDefined();
      expect(result.authContext.audience).toBe('customer');
      expect(result.authContext.user.id).toBe('mock-user-uuid');
      expect(result.authContext.user.displayName).toBe('Pending Customer');

      // Verify user in memory became active and email got verified
      const updatedUser = (service as any).memoryUsers.get('mock-user-uuid');
      expect(updatedUser.status).toBe('active');
      expect(updatedUser.email_verified_at).toBeDefined();
      expect(updatedUser.phone_verified_at).toBeNull();
    });

    it('rejects verification if terms version does not match active policy', async () => {
      await expect(
        service.verifyAndActivate(
          'mock-challenge-uuid',
          {
            code: '123456',
            acceptedTermsVersion: 'wrong-terms-version',
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });

    it('rejects verification if user was already activated', async () => {
      (service as any).memoryUsers.set('mock-user-uuid', {
        id: 'mock-user-uuid',
        email_normalized: 'active@example.com',
        phone_e164: null,
        password_hash: 'hashed',
        email_verified_at: new Date(),
        phone_verified_at: null,
        status: 'active', // Already active!
        auth_revision: 1,
        last_login_at: new Date(),
      });

      await expect(
        service.verifyAndActivate(
          'mock-challenge-uuid',
          {
            code: '123456',
            acceptedTermsVersion: CURRENT_TERMS_VERSION,
          },
          '127.0.0.1',
        ),
      ).rejects.toThrow(DomainException);
    });
  });
});
