import { describe, it, expect } from 'vitest';
import {
  computeKeyedSubjectHash,
  extractClientIp,
  normalizeIp,
} from '../../src/modules/identity/throttling/proxy-trust.util.js';
import { CANONICAL_THROTTLE_POLICIES } from '../../src/modules/identity/throttling/throttler.types.js';

describe('IAM-003: Durable Throttler & Proxy Trust Unit Tests', () => {
  describe('Keyed Subject Hashing', () => {
    it('generates deterministic HMAC-SHA256 hex digest without leaking raw subject', () => {
      const scope = 'auth.login.identifier';
      const email = 'user@example.com';
      const secret = 'test-secret-key-12345678901234567890';

      const hash1 = computeKeyedSubjectHash(scope, email, secret);
      const hash2 = computeKeyedSubjectHash(scope, email, secret);

      expect(hash1).toBe(hash2);
      expect(hash1.length).toBe(64); // SHA-256 hex
      expect(hash1).not.toContain(email);
      expect(hash1).not.toContain('user');
    });

    it('isolates identical subjects under different scopes', () => {
      const subject = '192.168.1.100';
      const secret = 'test-secret-key-12345678901234567890';

      const loginHash = computeKeyedSubjectHash(
        'auth.login.network',
        subject,
        secret,
      );
      const registerHash = computeKeyedSubjectHash(
        'auth.register.network',
        subject,
        secret,
      );

      expect(loginHash).not.toBe(registerHash);
    });

    it('normalizes subject casing and whitespace', () => {
      const scope = 'auth.login.identifier';
      const secret = 'test-secret';

      const hash1 = computeKeyedSubjectHash(
        scope,
        '  Owner@Example.COM ',
        secret,
      );
      const hash2 = computeKeyedSubjectHash(scope, 'owner@example.com', secret);

      expect(hash1).toBe(hash2);
    });
  });

  describe('Proxy-Trust & Anti-Spoofing Controls', () => {
    it('strictly ignores X-Forwarded-For when trustProxy is false (anti-spoof)', () => {
      const headers = {
        'x-forwarded-for': '203.0.113.195, 10.0.0.1',
      };
      const socketRemoteAddress = '198.51.100.5';

      // Attacker attempts to spoof 203.0.113.195
      const extractedIp = extractClientIp(headers, socketRemoteAddress, false);

      expect(extractedIp).toBe('198.51.100.5'); // Socket IP is used, spoof ignored
      expect(extractedIp).not.toBe('203.0.113.195');
    });

    it('extracts client IP from X-Forwarded-For when trustProxy is true', () => {
      const headers = {
        'x-forwarded-for': '203.0.113.195, 10.0.0.1',
      };
      const socketRemoteAddress = '10.0.0.1';

      const extractedIp = extractClientIp(headers, socketRemoteAddress, true);

      expect(extractedIp).toBe('203.0.113.195');
    });

    it('rejects client-injected leftmost IP in X-Forwarded-For when behind a reverse proxy (anti-spoofing FND-VER-020)', () => {
      const headers = {
        'x-forwarded-for': '1.1.1.1, 203.0.113.195',
      };
      const socketRemoteAddress = '10.0.0.1';

      // Attacker injected 1.1.1.1, but actual caller is 203.0.113.195
      const extractedIp = extractClientIp(headers, socketRemoteAddress, true);

      expect(extractedIp).toBe('203.0.113.195');
      expect(extractedIp).not.toBe('1.1.1.1');
    });

    it('skips private intermediate reverse proxy hops to extract real public client IP', () => {
      const headers = {
        'x-forwarded-for': '1.1.1.1, 198.51.100.22, 10.0.0.2',
      };
      const socketRemoteAddress = '10.0.0.1';

      // 10.0.0.2 is internal proxy; 198.51.100.22 is real client; 1.1.1.1 is spoof
      const extractedIp = extractClientIp(headers, socketRemoteAddress, true);

      expect(extractedIp).toBe('198.51.100.22');
      expect(extractedIp).not.toBe('1.1.1.1');
    });

    it('normalizes IPv4-mapped IPv6 addresses', () => {
      expect(normalizeIp('::ffff:192.168.1.50')).toBe('192.168.1.50');
      expect(normalizeIp('192.168.1.50')).toBe('192.168.1.50');
      expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    });

    it('falls back to 127.0.0.1 when socket remoteAddress is missing', () => {
      expect(extractClientIp({}, undefined, false)).toBe('127.0.0.1');
    });
  });

  describe('Canonical Throttle Policies Catalog', () => {
    it('defines canonical launch limits per API § 15.2 and BACKEND-DECISIONS.md § 7', () => {
      expect(CANONICAL_THROTTLE_POLICIES.LOGIN_IDENTIFIER).toEqual({
        scope: 'auth.login.identifier',
        maxAttempts: 5,
        windowSeconds: 900,
        cooldownSeconds: 900,
      });

      expect(CANONICAL_THROTTLE_POLICIES.LOGIN_NETWORK).toEqual({
        scope: 'auth.login.network',
        maxAttempts: 30,
        windowSeconds: 900,
        cooldownSeconds: 900,
      });

      expect(CANONICAL_THROTTLE_POLICIES.REGISTRATION_CONTACT).toEqual({
        scope: 'auth.register.contact',
        maxAttempts: 3,
        windowSeconds: 900,
        cooldownSeconds: 900,
      });

      expect(CANONICAL_THROTTLE_POLICIES.REGISTRATION_NETWORK).toEqual({
        scope: 'auth.register.network',
        maxAttempts: 10,
        windowSeconds: 3600,
        cooldownSeconds: 3600,
      });
    });
  });
});
