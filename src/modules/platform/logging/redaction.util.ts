/**
 * Central redaction utility strictly conforming to:
 * - API SPECIFICATION.md § 15.3 (Redact credentials, tokens, contacts, addresses)
 * - TECHNICAL SPECIFICATION.md § 15.2 (Structured logging and log injection defense)
 */

export const REDACTED_MARKER = '[REDACTED]';

const SENSITIVE_HEADERS = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'x-csrf-token',
  'idempotency-key',
  'x-guest-order-token',
  'x-conversation-token',
  'x-machine-token',
  'x-machine-signature',
]);

const SENSITIVE_KEY_REGEX =
  /^(password|pwd|pass|otp|secret|token|refreshtoken|accesstoken|creditcard|cvv|pan|phone|phonenumber|mobile|email|address|street|database_url|db_url|apikey|api_key|signature)$/i;

/**
 * Sanitizes strings against newline and carriage-return log injection.
 */
export function sanitizeLogString(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Redacts sensitive HTTP headers from incoming or outgoing header maps.
 */
export function redactHeaders(
  headers: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_HEADERS.has(lowerKey)) {
      result[key] = REDACTED_MARKER;
    } else if (typeof val === 'string') {
      result[key] = sanitizeLogString(val);
    } else {
      result[key] = val;
    }
  }

  return result;
}

/**
 * Recursively redacts sensitive keys from an arbitrary object, array, or primitive.
 * Guards against circular references and log injection.
 */
export function redactObject<T>(data: T, maxDepth = 6): T {
  const seen = new WeakSet<object>();

  function traverse(current: unknown, depth: number): unknown {
    if (current === null || current === undefined) {
      return current;
    }

    if (typeof current === 'string') {
      return sanitizeLogString(current);
    }

    if (typeof current !== 'object') {
      return current;
    }

    if (depth > maxDepth) {
      return '[DEPTH_LIMIT]';
    }

    if (seen.has(current)) {
      return '[CIRCULAR]';
    }
    seen.add(current);

    if (Array.isArray(current)) {
      return current.map((item) => traverse(item, depth + 1));
    }

    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(current)) {
      if (SENSITIVE_KEY_REGEX.test(key)) {
        output[key] = REDACTED_MARKER;
      } else {
        output[key] = traverse(value, depth + 1);
      }
    }

    return output;
  }

  return traverse(data, 0) as T;
}
