import { describe, it, expect } from 'vitest';
import {
  canonicalizeJson,
  computeRequestHash,
  computeActorScopeHash,
  serializeReceipt,
  validateReceiptSize,
} from '../../src/modules/platform/command/canonical-digest.util.js';
import type {
  ActorScope,
  RequestReceipt,
} from '../../src/modules/platform/command/command-receipt.types.js';
import { RECEIPT_BYTE_LIMIT } from '../../src/modules/platform/command/command-receipt.types.js';

describe('FND-005: Canonical Digest and Command Receipt Utility', () => {
  describe('canonicalizeJson', () => {
    it('recursively sorts object keys alphabetically regardless of insertion order', () => {
      const obj1 = {
        zeta: 1,
        alpha: {
          delta: 4,
          beta: 2,
        },
        gamma: [3, 2, 1],
      };

      const obj2 = {
        alpha: {
          beta: 2,
          delta: 4,
        },
        gamma: [3, 2, 1],
        zeta: 1,
      };

      expect(canonicalizeJson(obj1)).toBe(canonicalizeJson(obj2));
      expect(canonicalizeJson(obj1)).toBe(
        '{"alpha":{"beta":2,"delta":4},"gamma":[3,2,1],"zeta":1}',
      );
    });

    it('safely serializes BigInt values into exact string representations without throwing', () => {
      const bigPayload = {
        amountMinor: 1000000000000000000n,
        sequence: 9999999999999999n,
      };

      const canonical = canonicalizeJson(bigPayload);
      expect(canonical).toBe(
        '{"amountMinor":"1000000000000000000","sequence":"9999999999999999"}',
      );
    });

    it('handles Date instances deterministically as ISO strings', () => {
      const date = new Date('2026-10-25T12:00:00.000Z');
      const payload = { timestamp: date };
      expect(canonicalizeJson(payload)).toBe(
        '{"timestamp":"2026-10-25T12:00:00.000Z"}',
      );
    });

    it('handles primitives, arrays, nulls, and ignores undefined values', () => {
      const payload = {
        active: true,
        count: 42,
        items: [null, 'text', false],
        skipped: undefined,
      };

      expect(canonicalizeJson(payload)).toBe(
        '{"active":true,"count":42,"items":[null,"text",false]}',
      );
    });
  });

  describe('computeRequestHash', () => {
    it('produces a 64-character hex SHA-256 digest', () => {
      const payload = { sku: 'TSHIRT-RED-M', qty: 2, priceMinor: 50000n };
      const hash = computeRequestHash(payload);

      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('returns the identical hash regardless of key order or whitespace', () => {
      const payloadA = { a: 1, b: 2, c: { d: 4, e: 5 } };
      const payloadB = { c: { e: 5, d: 4 }, b: 2, a: 1 };

      expect(computeRequestHash(payloadA)).toBe(computeRequestHash(payloadB));
    });

    it('returns a different hash when any value or child property diverges', () => {
      const base = { sku: 'TSHIRT-RED-M', qty: 2 };
      const changed = { sku: 'TSHIRT-RED-M', qty: 3 };

      expect(computeRequestHash(base)).not.toBe(computeRequestHash(changed));
    });

    it('sanitizes and redacts raw credentials and passwords before hashing (Criteria § 14)', () => {
      const withPlainPassword = {
        username: 'alice',
        password: 'my-secret-password-123',
      };
      const withDifferentPassword = {
        username: 'alice',
        password: 'another-different-password-456',
      };

      // Both passwords should be redacted to '[REDACTED]' before hashing,
      // preventing sensitive secrets from entering digest calculation
      expect(computeRequestHash(withPlainPassword)).toBe(
        computeRequestHash(withDifferentPassword),
      );
    });
  });

  describe('computeActorScopeHash', () => {
    it('generates a stable 64-character hex SHA-256 digest for customer actor', () => {
      const actor: ActorScope = {
        actorType: 'customer',
        actorId: 'e25e0bc0-7e44-4861-bf28-dfb798cf0c05',
      };
      const hash1 = computeActorScopeHash(actor);
      const hash2 = computeActorScopeHash({ ...actor });

      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
      expect(hash1).toBe(hash2);
    });

    it('generates different hashes for different actors or different actor types', () => {
      const customer: ActorScope = {
        actorType: 'customer',
        actorId: 'e25e0bc0-7e44-4861-bf28-dfb798cf0c05',
      };
      const staff: ActorScope = {
        actorType: 'staff',
        actorId: 'e25e0bc0-7e44-4861-bf28-dfb798cf0c05',
      };
      const otherCustomer: ActorScope = {
        actorType: 'customer',
        actorId: '99999999-7e44-4861-bf28-dfb798cf0c05',
      };

      expect(computeActorScopeHash(customer)).not.toBe(
        computeActorScopeHash(staff),
      );
      expect(computeActorScopeHash(customer)).not.toBe(
        computeActorScopeHash(otherCustomer),
      );
    });

    it('rejects empty or missing actor scope identities', () => {
      expect(() =>
        computeActorScopeHash({ actorType: 'customer', actorId: '' }),
      ).toThrow(/requires non-empty/);
    });
  });

  describe('Receipt Size and Limits (<= 512 bytes budget)', () => {
    it('enforces that standard RequestReceipt fits comfortably under 512 bytes', () => {
      const receipt: RequestReceipt = {
        operation: 'checkout.place_order',
        requestHash:
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        resourceId: '9fa85678-b112-4d2a-a924-f761d4719001',
        actorScopeHash:
          'f4b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b899',
        capabilityKeyVersion: 'v1',
        payloadVersion: 1,
      };

      const size = validateReceiptSize(receipt);
      expect(size.valid).toBe(true);
      expect(size.byteLength).toBeLessThanOrEqual(RECEIPT_BYTE_LIMIT);
      // Measured standard receipt is ~250-300 bytes, well below the 512-byte limit
      expect(size.byteLength).toBeLessThanOrEqual(350);

      const serialized = serializeReceipt(receipt);
      expect(Buffer.byteLength(serialized, 'utf8')).toBe(size.byteLength);
    });

    it('throws when serialized receipt exceeds the 512-byte limit', () => {
      const oversizedReceipt: RequestReceipt = {
        operation: 'oversized_op_'.repeat(25),
        requestHash:
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        resourceId: 'resource_'.repeat(30),
        actorScopeHash:
          'f4b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b899',
        payloadVersion: 1,
      };

      const size = validateReceiptSize(oversizedReceipt);
      expect(size.valid).toBe(false);
      expect(size.byteLength).toBeGreaterThan(RECEIPT_BYTE_LIMIT);

      expect(() => serializeReceipt(oversizedReceipt)).toThrow(
        /exceeds maximum allowed size of 512 bytes/,
      );
    });
  });
});
