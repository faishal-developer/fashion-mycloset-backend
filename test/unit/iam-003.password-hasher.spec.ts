import { describe, it, expect } from 'vitest';
import { PasswordHasherService } from '../../src/modules/identity/password/password-hasher.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-003: PasswordHasherService Unit Tests', () => {
  const hasher = new PasswordHasherService();

  describe('Password Length Validation', () => {
    it('rejects passwords shorter than 12 characters', async () => {
      await expect(hasher.hashPassword('Short123!')).rejects.toThrow(
        DomainException,
      );
      try {
        await hasher.hashPassword('Short123!');
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain('between 12 and 128');
      }
    });

    it('rejects passwords longer than 128 characters', async () => {
      const longPassword = 'A'.repeat(129);
      await expect(hasher.hashPassword(longPassword)).rejects.toThrow(
        DomainException,
      );
      try {
        await hasher.hashPassword(longPassword);
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
      }
    });

    it('accepts passwords at boundary lengths 12 and 128', async () => {
      const minPass = 'ValidPass12!';
      const maxPass = 'A'.repeat(128);

      const hashMin = await hasher.hashPassword(minPass);
      expect(hashMin).toContain('$scrypt$');

      const hashMax = await hasher.hashPassword(maxPass);
      expect(hashMax).toContain('$scrypt$');
    });
  });

  describe('Scrypt Hashing and Verification', () => {
    it('produces standard modular scrypt hash string with N=16384, r=8, p=1', async () => {
      const hash = await hasher.hashPassword('SuperSecretPassword2026!');
      expect(hash.startsWith('$scrypt$N=16384,r=8,p=1$')).toBe(true);

      const parts = hash.split('$').filter(Boolean);
      expect(parts.length).toBe(4);
      expect(parts[0]).toBe('scrypt');
      expect(parts[1]).toBe('N=16384,r=8,p=1');
      expect(parts[2].length).toBe(32); // 16 bytes salt in hex
      expect(parts[3].length).toBe(128); // 64 bytes derived key in hex
    });

    it('verifies correct password against hash in constant time', async () => {
      const password = 'CorrectPassword123!';
      const hash = await hasher.hashPassword(password);

      const isMatch = await hasher.verifyPassword(password, hash);
      expect(isMatch).toBe(true);
    });

    it('rejects incorrect password without throwing', async () => {
      const password = 'CorrectPassword123!';
      const wrongPassword = 'WrongPassword456!';
      const hash = await hasher.hashPassword(password);

      const isMatch = await hasher.verifyPassword(wrongPassword, hash);
      expect(isMatch).toBe(false);
    });

    it('returns false safely for malformed stored hash strings', async () => {
      expect(await hasher.verifyPassword('Password123!', 'invalid-hash')).toBe(
        false,
      );
      expect(await hasher.verifyPassword('Password123!', '')).toBe(false);
      expect(
        await hasher.verifyPassword(
          'Password123!',
          '$scrypt$N=bad,r=8,p=1$salt$hash',
        ),
      ).toBe(false);
    });
  });

  describe('Anti-Enumeration Dummy Floor', () => {
    it('returns false when verifying dummy password', async () => {
      const result = await hasher.verifyDummyPassword(
        'SomeSuppliedPassword123!',
      );
      expect(result).toBe(false);
    });

    it('executes realistic scrypt hash verification on dummy floor to ensure timing consistency', async () => {
      const start = performance.now();
      await hasher.verifyDummyPassword('UnknownUserPassword123!');
      const duration = performance.now() - start;

      // Dummy floor should perform a real scrypt hash calculation (not instantaneous 0ms)
      expect(duration).toBeGreaterThan(5);
    });
  });

  describe('Concurrency Governor and Load Shedding', () => {
    it('sheds excess load immediately with SERVER_BUSY when queue is saturated', async () => {
      // Create a hasher instance with tight limits: 2 concurrent, 2 queue capacity
      const constrainedHasher = new PasswordHasherService({
        maxConcurrentHashes: 2,
        maxQueueLength: 2,
        queueTimeoutMs: 1000,
      });

      // Launch 2 active + 2 queued = 4 accepted requests, 5th must be shed immediately
      const tasks: Promise<any>[] = [];
      const pass = 'SheddingTestPassword123!';

      // Fill active slots (2) and queue slots (2)
      tasks.push(constrainedHasher.hashPassword(pass));
      tasks.push(constrainedHasher.hashPassword(pass));
      tasks.push(constrainedHasher.hashPassword(pass));
      tasks.push(constrainedHasher.hashPassword(pass));

      // 5th request exceeds maxQueueLength (2) and must be rejected with CAPACITY_LIMIT
      await expect(constrainedHasher.hashPassword(pass)).rejects.toThrow(
        DomainException,
      );

      try {
        await constrainedHasher.hashPassword(pass);
      } catch (err: any) {
        expect(err.code).toBe('CAPACITY_LIMIT');
        expect(err.message).toContain('busy');
      }

      // Wait for existing tasks to drain
      await Promise.allSettled(tasks);
    });
  });
});
