import { describe, it, expect, beforeEach } from 'vitest';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';

describe('IAM-004: OTP Cryptographic Services Unit Tests', () => {
  let service: OtpCryptoService;

  beforeEach(() => {
    service = new OtpCryptoService();
  });

  describe('1. 6-Digit Numeric CSPRNG Generation', () => {
    it('generates a 6-digit numeric string within 100000..999999', () => {
      for (let i = 0; i < 50; i++) {
        const code = service.generateNumericCode();
        expect(code).toMatch(/^\d{6}$/);
        const num = parseInt(code, 10);
        expect(num).toBeGreaterThanOrEqual(100000);
        expect(num).toBeLessThanOrEqual(999999);
      }
    });

    it('produces distinct codes across successive invocations', () => {
      const codes = new Set<string>();
      for (let i = 0; i < 20; i++) {
        codes.add(service.generateNumericCode());
      }
      expect(codes.size).toBeGreaterThan(1);
    });
  });

  describe('2. Keyed Token Hash & Constant-Time Verification', () => {
    const challengeId = '11111111-2222-3333-4444-555555555555';
    const purpose = 'registration';
    const generation = 1;
    const code = '123456';

    it('computes a deterministic 64-character hex HMAC-SHA256 hash', () => {
      const hash1 = service.computeTokenHash(
        challengeId,
        purpose,
        generation,
        code,
      );
      const hash2 = service.computeTokenHash(
        challengeId,
        purpose,
        generation,
        code,
      );
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
      expect(hash1).toBe(hash2);
    });

    it('binds the generation into the HMAC hash', () => {
      const gen1Hash = service.computeTokenHash(challengeId, purpose, 1, code);
      const gen2Hash = service.computeTokenHash(challengeId, purpose, 2, code);
      expect(gen1Hash).not.toBe(gen2Hash);
    });

    it('binds the challenge ID and purpose into the HMAC hash', () => {
      const hashReg = service.computeTokenHash(
        challengeId,
        'registration',
        generation,
        code,
      );
      const hashReset = service.computeTokenHash(
        challengeId,
        'password_reset',
        generation,
        code,
      );
      expect(hashReg).not.toBe(hashReset);
    });

    it('verifies valid candidate code using constant-time comparison', () => {
      const storedHash = service.computeTokenHash(
        challengeId,
        purpose,
        generation,
        code,
      );
      const isValid = service.verifyTokenHash(
        storedHash,
        challengeId,
        purpose,
        generation,
        code,
      );
      expect(isValid).toBe(true);
    });

    it('rejects invalid candidate codes', () => {
      const storedHash = service.computeTokenHash(
        challengeId,
        purpose,
        generation,
        code,
      );
      const isValid = service.verifyTokenHash(
        storedHash,
        challengeId,
        purpose,
        generation,
        '654321',
      );
      expect(isValid).toBe(false);
    });

    it('rejects codes from older generations against a newer generation hash', () => {
      const gen2Hash = service.computeTokenHash(challengeId, purpose, 2, code);
      const isValid = service.verifyTokenHash(
        gen2Hash,
        challengeId,
        purpose,
        1,
        code,
      );
      expect(isValid).toBe(false);
    });
  });

  describe('3. Target Hashing & PII Normalization', () => {
    it('normalizes Bangladesh mobile numbers to E.164 (+880...) format', () => {
      expect(service.normalizeTarget('01712345678', 'sms')).toBe(
        '+8801712345678',
      );
      expect(service.normalizeTarget('8801712345678', 'sms')).toBe(
        '+8801712345678',
      );
      expect(service.normalizeTarget('+8801712345678', 'sms')).toBe(
        '+8801712345678',
      );
    });

    it('normalizes email addresses to lowercase trimmed format', () => {
      expect(service.normalizeTarget(' User@Example.COM ', 'email')).toBe(
        'user@example.com',
      );
    });

    it('computes consistent keyed target hash for zero-PII database storage', () => {
      const hash1 = service.computeTargetHash('+8801712345678');
      const hash2 = service.computeTargetHash('+8801712345678');
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
      expect(hash1).toBe(hash2);
    });

    it('masks destinations for log safety', () => {
      expect(service.maskTarget('+8801712345678')).toBe('+8801****678');
      expect(service.maskTarget('customer@domain.com')).toBe(
        'c***r@domain.com',
      );
      expect(service.maskTarget('ab@domain.com')).toBe('a*@domain.com');
    });
  });

  describe('4. AES-256-GCM Envelope Encryption & Decryption', () => {
    it('encrypts and decrypts plaintext strings faithfully', () => {
      const secret = '123456';
      const envelope = service.encrypt(secret);

      expect(envelope.iv).toBeDefined();
      expect(envelope.authTag).toBeDefined();
      expect(envelope.ciphertext).toBeDefined();
      expect(envelope.ciphertext).not.toBe(secret);

      const decrypted = service.decrypt(envelope);
      expect(decrypted).toBe(secret);
    });

    it('produces distinct random IVs and ciphertexts for the same plaintext', () => {
      const secret = '123456';
      const enc1 = service.encrypt(secret);
      const enc2 = service.encrypt(secret);

      expect(enc1.iv).not.toBe(enc2.iv);
      expect(enc1.ciphertext).not.toBe(enc2.ciphertext);
    });

    it('fails decryption when auth tag is tampered', () => {
      const secret = 'sensitive-payload';
      const envelope = service.encrypt(secret);
      // Tamper auth tag
      const tamperedTag = Buffer.from(envelope.authTag, 'base64url');
      tamperedTag[0] = (tamperedTag[0] ?? 0) ^ 0xff;
      envelope.authTag = tamperedTag.toString('base64url');

      expect(() => service.decrypt(envelope)).toThrow();
    });

    it('packs and unpacks compact BYTEA Buffer correctly', () => {
      const phone = '+8801712345678';
      const bytea = service.encryptToBytea(phone);
      expect(Buffer.isBuffer(bytea)).toBe(true);
      expect(bytea.length).toBeGreaterThan(28); // 12 (IV) + 16 (authTag) + len

      const decrypted = service.decryptFromBytea(bytea);
      expect(decrypted).toBe(phone);
    });
  });
});
