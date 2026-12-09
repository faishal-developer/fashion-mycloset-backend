import { describe, it, expect, beforeEach, vi } from 'vitest';
import { OtpDeliveryService } from '../../src/modules/identity/otp/otp-delivery.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { DurableThrottlerService } from '../../src/modules/identity/throttling/durable-throttler.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-004: OTP Delivery Service Unit Tests', () => {
  let deliveryService: OtpDeliveryService;
  let cryptoService: OtpCryptoService;
  let throttlerService: DurableThrottlerService;
  let mockDbService: DatabaseService;
  let mockUowService: UnitOfWorkService;

  beforeEach(() => {
    cryptoService = new OtpCryptoService();
    mockDbService = {
      isConfigured: () => false,
      getClient: () => Promise.reject(new Error('offline')),
      query: () => Promise.resolve({ rows: [], rowCount: 0 }),
    } as unknown as DatabaseService;

    throttlerService = new DurableThrottlerService(mockDbService);
    mockUowService = {
      execute: async (fn: (ctx: any) => Promise<any>) =>
        fn({ client: null, recordOutbox: () => {} }),
      recordOutbox: () => {},
    } as unknown as UnitOfWorkService;

    deliveryService = new OtpDeliveryService(
      mockDbService,
      mockUowService,
      cryptoService,
      throttlerService,
    );
  });

  describe('1. Challenge Generation Lifecycle', () => {
    it('creates a challenge with generation 1 and 5-minute expiry', async () => {
      const result = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
        locale: 'bn',
      });

      expect(result.challengeId).toBeDefined();
      expect(result.deliveryState).toBe('accepted');
      expect(result.resendAfterSeconds).toBe(60);

      const expires = new Date(result.expiresAt).getTime();
      const now = Date.now();
      expect(expires - now).toBeGreaterThan(4 * 60 * 1000);
      expect(expires - now).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);
    });

    it('rejects rapid resend with 429 RATE_LIMITED (60-second cooldown)', async () => {
      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      // Immediate resend should violate the 60-second cooldown
      await expect(
        deliveryService.resendChallenge(challenge.challengeId),
      ).rejects.toThrow(DomainException);
    });

    it('increments generation to 2 when cooldown has elapsed', async () => {
      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      // Simulate time passing (cooldown elapsed)
      const internalChallenge = (deliveryService as any).memoryChallenges.get(
        challenge.challengeId,
      );
      internalChallenge.lastSentAt = new Date(Date.now() - 65 * 1000);

      const resendResult = await deliveryService.resendChallenge(
        challenge.challengeId,
      );
      expect(resendResult.challengeId).toBe(challenge.challengeId);
      expect(internalChallenge.generation).toBe(2);
      expect(internalChallenge.attemptCount).toBe(0);
    });
  });

  describe('2. Code Verification & Attempt Counting', () => {
    it('verifies a valid code and marks challenge consumed', async () => {
      const codeSpy = vi
        .spyOn(cryptoService, 'generateNumericCode')
        .mockReturnValue('654321');

      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      const internalRecord = (deliveryService as any).memoryChallenges.get(
        challenge.challengeId,
      );
      expect(internalRecord).toBeDefined();

      const verifyResult = await deliveryService.verifyChallenge({
        challengeId: challenge.challengeId,
        code: '654321',
        purpose: 'registration',
      });

      expect(verifyResult.verified).toBe(true);
      expect(verifyResult.challengeId).toBe(challenge.challengeId);
      expect(internalRecord.consumedAt).toBeDefined();

      codeSpy.mockRestore();
    });

    it('increments attempt count on invalid code and rejects', async () => {
      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      const internalRecord = (deliveryService as any).memoryChallenges.get(
        challenge.challengeId,
      );

      await expect(
        deliveryService.verifyChallenge({
          challengeId: challenge.challengeId,
          code: '000000',
          purpose: 'registration',
        }),
      ).rejects.toThrow(DomainException);

      expect(internalRecord.attemptCount).toBe(1);
    });

    it('locks out verification after 5 failed attempts', async () => {
      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      const internalRecord = (deliveryService as any).memoryChallenges.get(
        challenge.challengeId,
      );
      internalRecord.attemptCount = 5;

      await expect(
        deliveryService.verifyChallenge({
          challengeId: challenge.challengeId,
          code: '123456',
          purpose: 'registration',
        }),
      ).rejects.toThrow(DomainException);
    });

    it('rejects verification on expired challenge', async () => {
      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      const internalRecord = (deliveryService as any).memoryChallenges.get(
        challenge.challengeId,
      );
      internalRecord.expiresAt = new Date(Date.now() - 1000); // Expired

      await expect(
        deliveryService.verifyChallenge({
          challengeId: challenge.challengeId,
          code: '123456',
          purpose: 'registration',
        }),
      ).rejects.toThrow(DomainException);
    });

    it('rejects verification on already consumed challenge', async () => {
      const challenge = await deliveryService.createChallenge({
        purpose: 'registration',
        target: '01712345678',
        channel: 'sms',
      });

      const internalRecord = (deliveryService as any).memoryChallenges.get(
        challenge.challengeId,
      );
      internalRecord.consumedAt = new Date();

      await expect(
        deliveryService.verifyChallenge({
          challengeId: challenge.challengeId,
          code: '123456',
          purpose: 'registration',
        }),
      ).rejects.toThrow(DomainException);
    });
  });
});
