import { describe, it, expect } from 'vitest';
import {
  sanitizeLogString,
  redactHeaders,
  redactObject,
  REDACTED_MARKER,
} from './redaction.util.js';

describe('Redaction Utilities', () => {
  describe('sanitizeLogString', () => {
    it('replaces newline and carriage return characters with spaces', () => {
      const input = 'GET /api/v1/resource\r\nInjected-Log: fake\nSecond line';
      const output = sanitizeLogString(input);
      expect(output).not.toContain('\r');
      expect(output).not.toContain('\n');
      expect(output).toBe(
        'GET /api/v1/resource Injected-Log: fake Second line',
      );
    });
  });

  describe('redactHeaders', () => {
    it('redacts sensitive headers regardless of casing', () => {
      const headers = {
        authorization: 'Bearer secret-jwt-token',
        Cookie: '__Secure-access=xyz; other=123',
        'x-csrf-token': 'csrf-token-123',
        'Idempotency-Key': '10000000-0000-4000-8000-000000000001',
        'x-guest-order-token': 'guest-order-token-123',
        'x-conversation-token': 'convo-token-123',
        'x-machine-token': 'machine-secret-123',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0)',
        'content-type': 'application/json',
      };

      const redacted = redactHeaders(headers);

      expect(redacted['authorization']).toBe(REDACTED_MARKER);
      expect(redacted['Cookie']).toBe(REDACTED_MARKER);
      expect(redacted['x-csrf-token']).toBe(REDACTED_MARKER);
      expect(redacted['Idempotency-Key']).toBe(REDACTED_MARKER);
      expect(redacted['x-guest-order-token']).toBe(REDACTED_MARKER);
      expect(redacted['x-conversation-token']).toBe(REDACTED_MARKER);
      expect(redacted['x-machine-token']).toBe(REDACTED_MARKER);
      expect(redacted['user-agent']).toBe('Mozilla/5.0 (Windows NT 10.0)');
      expect(redacted['content-type']).toBe('application/json');
    });
  });

  describe('redactObject', () => {
    it('redacts sensitive credentials, tokens, PII and contacts', () => {
      const data = {
        userId: '10000000-0000-4000-8000-000000000001',
        password: 'PlainTextPassword123!',
        otp: '123456',
        token: 'secret-refresh-token',
        email: 'customer@example.com',
        phone: '+8801700000000',
        shippingAddress: {
          recipientName: 'Customer Name',
          street: '123 Test Street, Road 4',
          city: 'Dhaka',
        },
        items: [
          { sku: 'CLOTH-001', quantity: 2 },
          { sku: 'BAG-002', quantity: 1, secret: 'vendor-secret' },
        ],
      };

      const result = redactObject(data);

      expect(result.userId).toBe('10000000-0000-4000-8000-000000000001');
      expect(result.password).toBe(REDACTED_MARKER);
      expect(result.otp).toBe(REDACTED_MARKER);
      expect(result.token).toBe(REDACTED_MARKER);
      expect(result.email).toBe(REDACTED_MARKER);
      expect(result.phone).toBe(REDACTED_MARKER);
      expect(result.shippingAddress.street).toBe(REDACTED_MARKER);
      expect(result.shippingAddress.city).toBe('Dhaka');
      expect(result.items[0].sku).toBe('CLOTH-001');
      expect(result.items[1].secret).toBe(REDACTED_MARKER);
    });

    it('safely handles circular references without throwing', () => {
      const obj: Record<string, unknown> = { name: 'test' };
      obj.self = obj;

      expect(() => redactObject(obj)).not.toThrow();
      const redacted = redactObject(obj) as Record<string, unknown>;
      expect(redacted.name).toBe('test');
      expect(redacted.self).toBe('[CIRCULAR]');
    });

    it('safely respects depth limit', () => {
      let current: Record<string, unknown> = { leaf: 'value' };
      for (let i = 0; i < 10; i++) {
        current = { next: current };
      }

      const redacted = redactObject(current, 3) as Record<string, unknown>;
      expect(redacted).toBeDefined();
    });
  });
});
