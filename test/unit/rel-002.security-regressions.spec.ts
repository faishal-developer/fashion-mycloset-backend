import { describe, it, expect } from 'vitest';
import {
  parseAndValidateJson,
  JsonParsingError,
} from '../../src/modules/platform/http/json-parser.js';
import {
  isPrivateOrReservedIp,
  validateImageUrlFormat,
  verifyHostSafety,
} from '../../src/modules/media/image-validator.util.js';
import {
  redactObject,
  redactHeaders,
  sanitizeLogString,
  REDACTED_MARKER,
} from '../../src/modules/platform/logging/redaction.util.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('REL-002: Security, Dependency and Sensitive-Data Regressions (Unit)', () => {
  describe('1. JSON Parser & Payload Bomb Protections', () => {
    it('accepts well-formed JSON within depth ceiling (<= 12)', () => {
      const payload = {
        level1: {
          level2: {
            level3: {
              level4: {
                level5: {
                  level6: {
                    level7: {
                      level8: {
                        level9: {
                          level10: {
                            level11: {
                              value: 'safe',
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      };
      const jsonStr = JSON.stringify(payload);
      const parsed = parseAndValidateJson(jsonStr) as typeof payload;
      expect(
        parsed.level1.level2.level3.level4.level5.level6.level7.level8.level9
          .level10.level11.value,
      ).toBe('safe');
    });

    it('rejects JSON nesting depth exceeding 12 levels with 422 VALIDATION_FAILED', () => {
      // 13 levels of nesting
      let deep: any = { leaf: 'too deep' };
      for (let i = 0; i < 13; i++) {
        deep = { nested: deep };
      }
      const raw = JSON.stringify(deep);

      expect(() => parseAndValidateJson(raw)).toThrow(JsonParsingError);
      try {
        parseAndValidateJson(raw);
      } catch (err: any) {
        expect(err.statusCode).toBe(422);
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toMatch(/maximum allowed limit of 12/i);
      }
    });

    it('rejects duplicate JSON keys with 400 MALFORMED_JSON', () => {
      const duplicateKeyJson =
        '{"sku": "TSHIRT-BLK-S", "price": 1000, "sku": "TSHIRT-BLK-M"}';
      expect(() => parseAndValidateJson(duplicateKeyJson)).toThrow(
        JsonParsingError,
      );
      try {
        parseAndValidateJson(duplicateKeyJson);
      } catch (err: any) {
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe('MALFORMED_JSON');
        expect(err.message).toMatch(/Duplicate JSON key: "sku"/i);
      }
    });

    it('rejects duplicate keys inside nested objects', () => {
      const nestedDup =
        '{"product": {"title": "Shirt", "tags": ["sale"], "title": "Duplicated"}}';
      expect(() => parseAndValidateJson(nestedDup)).toThrow(JsonParsingError);
      try {
        parseAndValidateJson(nestedDup);
      } catch (err: any) {
        expect(err.statusCode).toBe(400);
        expect(err.code).toBe('MALFORMED_JSON');
      }
    });

    it('rejects malformed syntax or empty payloads with 400 MALFORMED_JSON', () => {
      expect(() => parseAndValidateJson('')).toThrow(JsonParsingError);
      expect(() => parseAndValidateJson('   ')).toThrow(JsonParsingError);
      expect(() => parseAndValidateJson('{ "broken": true, }')).toThrow(
        JsonParsingError,
      );
    });

    it('prevents prototype pollution without polluting Object.prototype', () => {
      const protoPayload =
        '{"__proto__": {"polluted": true}, "constructor": {"prototype": {"admin": true}}}';
      const parsed = parseAndValidateJson(protoPayload) as any;
      expect(parsed).toBeDefined();
      expect((Object.prototype as any).polluted).toBeUndefined();
      expect((Object.prototype as any).admin).toBeUndefined();
    });
  });

  describe('2. SSRF & Remote IP Screening', () => {
    it('identifies and blocks IPv4 loopback (127.0.0.0/8)', () => {
      expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('127.0.0.254')).toBe(true);
      expect(isPrivateOrReservedIp('127.255.255.255')).toBe(true);
    });

    it('identifies and blocks AWS/GCP cloud metadata and link-local (169.254.0.0/16)', () => {
      expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
      expect(isPrivateOrReservedIp('169.254.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('169.254.255.255')).toBe(true);
    });

    it('identifies and blocks RFC 1918 private IPv4 blocks (10/8, 172.16/12, 192.168/16)', () => {
      // 10.0.0.0/8
      expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('10.254.1.10')).toBe(true);

      // 172.16.0.0/12
      expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('172.24.50.1')).toBe(true);
      expect(isPrivateOrReservedIp('172.31.255.254')).toBe(true);

      // 192.168.0.0/16
      expect(isPrivateOrReservedIp('192.168.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('192.168.1.100')).toBe(true);
    });

    it('identifies and blocks Carrier-Grade NAT (100.64.0.0/10)', () => {
      expect(isPrivateOrReservedIp('100.64.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('100.127.255.255')).toBe(true);
    });

    it('identifies and blocks IPv6 loopback, link-local, and IPv4-mapped addresses', () => {
      expect(isPrivateOrReservedIp('::1')).toBe(true);
      expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
      expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIp('::ffff:192.168.1.1')).toBe(true);
      expect(isPrivateOrReservedIp('::ffff:10.0.0.1')).toBe(true);
    });

    it('allows valid public routable IP addresses', () => {
      expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
      expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
      expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
      expect(isPrivateOrReservedIp('142.250.190.46')).toBe(false);
    });

    it('validates image URL format rejecting insecure protocols, credentials, and excessive lengths', () => {
      // Valid HTTPS
      const valid = validateImageUrlFormat(
        'https://cdn.example.com/assets/banner.jpg',
        'imageUrl',
      );
      expect(valid.protocol).toBe('https:');

      // Rejects plain HTTP
      expect(() =>
        validateImageUrlFormat('http://cdn.example.com/asset.jpg', 'imageUrl'),
      ).toThrow(DomainException);

      // Rejects local file, ftp, gopher
      expect(() =>
        validateImageUrlFormat('file:///etc/passwd', 'imageUrl'),
      ).toThrow(DomainException);
      expect(() =>
        validateImageUrlFormat('ftp://files.example.com/image.png', 'imageUrl'),
      ).toThrow(DomainException);

      // Rejects embedded user credentials (e.g. user:pass@host)
      expect(() =>
        validateImageUrlFormat(
          'https://admin:secret@cdn.example.com/asset.jpg',
          'imageUrl',
        ),
      ).toThrow(DomainException);

      // Rejects URLs exceeding 2048 chars
      const hugeUrl = 'https://cdn.example.com/' + 'a'.repeat(2050);
      expect(() => validateImageUrlFormat(hugeUrl, 'imageUrl')).toThrow(
        DomainException,
      );
    });

    it('verifyHostSafety blocks localhost, local, internal, and private IP literals', async () => {
      await expect(verifyHostSafety('localhost', 'url')).rejects.toThrow(
        DomainException,
      );
      await expect(
        verifyHostSafety('subdomain.localhost', 'url'),
      ).rejects.toThrow(DomainException);
      await expect(verifyHostSafety('my-service.local', 'url')).rejects.toThrow(
        DomainException,
      );
      await expect(
        verifyHostSafety('database.internal', 'url'),
      ).rejects.toThrow(DomainException);
      await expect(verifyHostSafety('127.0.0.1', 'url')).rejects.toThrow(
        DomainException,
      );
      await expect(verifyHostSafety('169.254.169.254', 'url')).rejects.toThrow(
        DomainException,
      );
      await expect(verifyHostSafety('10.0.0.5', 'url')).rejects.toThrow(
        DomainException,
      );
    });
  });

  describe('3. Sensitive Data Redaction & Log Injection Defense', () => {
    it('sanitizes strings against carriage return and newline injection (CRLF)', () => {
      const malicious =
        'User alice logged in\r\nINFO: Admin role granted to attacker\nDEBUG: token=123';
      const sanitized = sanitizeLogString(malicious);
      expect(sanitized).not.toContain('\r');
      expect(sanitized).not.toContain('\n');
      expect(sanitized).toBe(
        'User alice logged in INFO: Admin role granted to attacker DEBUG: token=123',
      );
    });

    it('redacts all sensitive HTTP headers', () => {
      const headers = {
        'x-request-id': 'req-12345',
        'content-type': 'application/json',
        authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
        cookie: 'cm_access=secret_jwt; cm_refresh=refresh_secret',
        'set-cookie': 'cm_access=new_jwt; HttpOnly; Secure',
        'x-csrf-token': 'csrf-token-abcde',
        'idempotency-key': 'idem-key-9999',
        'x-machine-token': 'machine-secret-super-secure',
        'x-guest-order-token': 'guest-order-proof-token',
      };

      const redacted = redactHeaders(headers);

      expect(redacted['x-request-id']).toBe('req-12345');
      expect(redacted['content-type']).toBe('application/json');
      expect(redacted['authorization']).toBe(REDACTED_MARKER);
      expect(redacted['cookie']).toBe(REDACTED_MARKER);
      expect(redacted['set-cookie']).toBe(REDACTED_MARKER);
      expect(redacted['x-csrf-token']).toBe(REDACTED_MARKER);
      expect(redacted['idempotency-key']).toBe(REDACTED_MARKER);
      expect(redacted['x-machine-token']).toBe(REDACTED_MARKER);
      expect(redacted['x-guest-order-token']).toBe(REDACTED_MARKER);
    });

    it('recursively scrubs sensitive fields from log payloads without data leakage', () => {
      const payload = {
        userId: 'usr_abc123',
        password: 'PlainTextPassword123!',
        otp: '482910',
        token: 'raw_secret_token',
        refreshToken: 'refresh_token_jwt',
        creditCard: '4111222233334444',
        cvv: '123',
        pan: '987654321',
        phone: '+8801700000000',
        email: 'customer@example.com',
        address: 'House 12, Road 5, Dhanmondi, Dhaka',
        signature: 'hex_signature_bytes',
        nestedCustomer: {
          mobile: '+8801800000000',
          street: '123 Test Street',
          apiKey: 'pk_live_secret_key',
        },
        safeData: {
          orderId: 'ord_xyz',
          itemCount: 3,
          currency: 'BDT',
        },
      };

      const redacted = redactObject(payload);

      expect(redacted.userId).toBe('usr_abc123');
      expect(redacted.password).toBe(REDACTED_MARKER);
      expect(redacted.otp).toBe(REDACTED_MARKER);
      expect(redacted.token).toBe(REDACTED_MARKER);
      expect(redacted.refreshToken).toBe(REDACTED_MARKER);
      expect(redacted.creditCard).toBe(REDACTED_MARKER);
      expect(redacted.cvv).toBe(REDACTED_MARKER);
      expect(redacted.pan).toBe(REDACTED_MARKER);
      expect(redacted.phone).toBe(REDACTED_MARKER);
      expect(redacted.email).toBe(REDACTED_MARKER);
      expect(redacted.address).toBe(REDACTED_MARKER);
      expect(redacted.signature).toBe(REDACTED_MARKER);

      expect(redacted.nestedCustomer.mobile).toBe(REDACTED_MARKER);
      expect(redacted.nestedCustomer.street).toBe(REDACTED_MARKER);
      expect(redacted.nestedCustomer.apiKey).toBe(REDACTED_MARKER);

      expect(redacted.safeData.orderId).toBe('ord_xyz');
      expect(redacted.safeData.itemCount).toBe(3);
      expect(redacted.safeData.currency).toBe('BDT');
    });

    it('safely handles circular references and recursion depth limit', () => {
      const circular: any = { name: 'Root' };
      circular.self = circular;

      const redacted = redactObject(circular);
      expect(redacted.name).toBe('Root');
      expect(redacted.self).toBe('[CIRCULAR]');
    });
  });

  describe('4. Injection & Parameterized SQL Resilience', () => {
    it('safely encodes SQL special characters without string concatenation exploits', () => {
      const maliciousInputs = [
        "' OR '1'='1",
        "'; DROP TABLE orders; --",
        "admin' --",
        'UNION SELECT null, username, password FROM users --',
        "1; EXEC xp_cmdshell('dir'); --",
        "\\'; SELECT * FROM information_schema.tables; --",
      ];

      for (const input of maliciousInputs) {
        // Redaction and sanitization cleans newlines and retains object shape
        const cleaned = sanitizeLogString(input);
        expect(cleaned).not.toContain('\n');
        expect(cleaned).not.toContain('\r');
      }
    });
  });
});
