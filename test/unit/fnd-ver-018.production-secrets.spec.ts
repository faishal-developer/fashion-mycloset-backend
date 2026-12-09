import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { deriveGuestReceiptToken } from '../../src/modules/checkout/checkout-placement.service.js';
import { deriveGuestConversationToken } from '../../src/modules/engagement/engagement.service.js';
import { MachineAuthGuard } from '../../src/modules/platform/health/machine-auth.guard.js';
import type { ExecutionContext } from '@nestjs/common';

describe('FND-VER-018: Fail-Closed Cryptographic Secrets in Production', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('TokenService (JWT secrets)', () => {
    it('throws in production when JWT_SIGNING_KEY and JWT_SECRET are missing', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.JWT_SIGNING_KEY;
      delete process.env.JWT_SECRET;

      expect(() => new TokenService()).toThrow(
        /Security configuration error: JWT_SIGNING_KEY or JWT_SECRET must be configured in production/,
      );
    });

    it('boots successfully in development using fallback key', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.JWT_SIGNING_KEY;
      delete process.env.JWT_SECRET;

      expect(() => new TokenService()).not.toThrow();
    });
  });

  describe('OtpCryptoService (OTP keys and secrets)', () => {
    it('throws in production when OTP_ENCRYPTION_KEY is missing', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.OTP_ENCRYPTION_KEY;

      expect(() => new OtpCryptoService()).toThrow(
        /Security configuration error: OTP_ENCRYPTION_KEY must be configured in production/,
      );
    });

    it('boots successfully in development using default OTP keys', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.OTP_ENCRYPTION_KEY;
      delete process.env.OTP_HMAC_SECRET;
      delete process.env.APP_SECRET;
      delete process.env.TARGET_HMAC_SECRET;
      delete process.env.THROTTLE_SECRET;

      expect(() => new OtpCryptoService()).not.toThrow();
    });
  });

  describe('deriveGuestReceiptToken', () => {
    it('throws in production when GUEST_RECEIPT_SECRET is missing', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.GUEST_RECEIPT_SECRET;

      expect(() =>
        deriveGuestReceiptToken(
          '10000000-0000-4000-8000-000000000001',
          '20000000-0000-4000-8000-000000000001',
        ),
      ).toThrow(
        /Security configuration error: GUEST_RECEIPT_SECRET must be configured in production/,
      );
    });

    it('works in development using fallback secret', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.GUEST_RECEIPT_SECRET;

      const result = deriveGuestReceiptToken(
        '10000000-0000-4000-8000-000000000001',
        '20000000-0000-4000-8000-000000000001',
      );
      expect(result.receiptToken).toBeDefined();
      expect(result.receiptTokenHash).toBeDefined();
    });
  });

  describe('deriveGuestConversationToken', () => {
    it('throws in production when GUEST_CONVERSATION_SECRET is missing', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.GUEST_CONVERSATION_SECRET;

      expect(() =>
        deriveGuestConversationToken(
          '10000000-0000-4000-8000-000000000001',
          'msg_init',
        ),
      ).toThrow(
        /Security configuration error: GUEST_CONVERSATION_SECRET must be configured in production/,
      );
    });

    it('works in development using fallback secret', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.GUEST_CONVERSATION_SECRET;

      const result = deriveGuestConversationToken(
        '10000000-0000-4000-8000-000000000001',
        'msg_init',
      );
      expect(result.startsWith('gct_v1_')).toBe(true);
    });
  });

  describe('MachineAuthGuard', () => {
    it('throws HTTP 500 in production when MACHINE_SECRET is missing', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.MACHINE_SECRET;

      const guard = new MachineAuthGuard();
      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { 'x-machine-token': 'any' },
          }),
        }),
      } as unknown as ExecutionContext;

      expect(() => guard.canActivate(mockContext)).toThrow(
        /Security configuration error: MACHINE_SECRET must be configured in production/,
      );
    });
  });
});
