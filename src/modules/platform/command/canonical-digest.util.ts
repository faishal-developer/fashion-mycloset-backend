import { createHash } from 'node:crypto';
import type { ActorScope, RequestReceipt } from './command-receipt.types.js';
import { RECEIPT_BYTE_LIMIT } from './command-receipt.types.js';
import { redactObject } from '../logging/redaction.util.js';

/**
 * Serializes arbitrary values into a deterministic, whitespace-normalized,
 * recursively key-sorted JSON string.
 *
 * Handles BigInt safely by formatting to exact string representations.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }

  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }

  const valueType = typeof value;

  if (valueType === 'number') {
    if (!Number.isFinite(value)) {
      return 'null';
    }
    return JSON.stringify(value);
  }

  if (valueType === 'string' || valueType === 'boolean') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (
        item === undefined ||
        typeof item === 'symbol' ||
        typeof item === 'function'
      ) {
        return 'null';
      }
      return canonicalizeJson(item);
    });
    return `[${items.join(',')}]`;
  }

  if (valueType === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort();
    const pairs: string[] = [];

    for (const key of sortedKeys) {
      const val = obj[key];
      // Skip undefined, functions, and symbols, matching standard JSON.stringify behavior
      if (
        val === undefined ||
        typeof val === 'symbol' ||
        typeof val === 'function'
      ) {
        continue;
      }
      pairs.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`);
    }

    return `{${pairs.join(',')}}`;
  }

  return 'null';
}

/**
 * Sanitizes input payload for command receipt hashing by redacting raw capabilities,
 * tokens, secrets, and raw PII prior to canonical hashing (FND-005 Acceptance Criteria § 14).
 */
export function sanitizePayloadForDigest<T>(payload: T): T {
  if (payload === null || typeof payload !== 'object') {
    return payload;
  }
  return redactObject(payload);
}

/**
 * Computes a SHA-256 canonical hash of the accepted command payload.
 */
export function computeRequestHash(payload: unknown): string {
  const sanitized = sanitizePayloadForDigest(payload);
  const canonical = canonicalizeJson(sanitized);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Computes a durable actor scope hash from stable user/guest identity.
 *
 * Strictly adheres to API SPECIFICATION.md § 2.5:
 * "Scope identity uses the stable persisted user/guest identity, not a JWT token ID,
 * current session ID or request ID; key rotation must preserve lookup of earlier receipts."
 */
export function computeActorScopeHash(actor: ActorScope): string {
  if (!actor || !actor.actorId || !actor.actorType) {
    throw new Error('ActorScope requires non-empty actorType and actorId');
  }

  const normalizedScope = `${actor.actorType.toLowerCase()}:${actor.actorId.trim().toLowerCase()}`;
  return createHash('sha256').update(normalizedScope, 'utf8').digest('hex');
}

/**
 * Validates the byte size of a RequestReceipt when UTF-8 serialized.
 */
export function validateReceiptSize(receipt: RequestReceipt): {
  valid: boolean;
  byteLength: number;
} {
  const serialized = canonicalizeJson(receipt);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  return {
    valid: byteLength <= RECEIPT_BYTE_LIMIT,
    byteLength,
  };
}

/**
 * Serializes a RequestReceipt into canonical JSON, strictly enforcing the 512-byte limit.
 */
export function serializeReceipt(receipt: RequestReceipt): string {
  const serialized = canonicalizeJson(receipt);
  const byteLength = Buffer.byteLength(serialized, 'utf8');

  if (byteLength > RECEIPT_BYTE_LIMIT) {
    throw new Error(
      `RequestReceipt exceeds maximum allowed size of ${RECEIPT_BYTE_LIMIT} bytes (measured: ${byteLength} bytes).`,
    );
  }

  return serialized;
}
