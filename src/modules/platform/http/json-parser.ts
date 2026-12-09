/**
 * Custom JSON parser enforcing:
 * - Rejection of duplicate object keys (API Spec § 2.2 -> 400 MALFORMED_JSON)
 * - Maximum nesting depth of 12 (API Spec § 2.2 -> 422 VALIDATION_FAILED)
 * - Safe JSON parsing without prototype pollution
 */

export class JsonParsingError extends Error {
  constructor(
    public readonly code: 'MALFORMED_JSON' | 'VALIDATION_FAILED',
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'JsonParsingError';
  }
}

/**
 * Validates JSON structure for depth limits and duplicate keys, then parses it.
 *
 * @param raw - The raw JSON string
 * @param maxDepth - Maximum allowed nesting depth (default 12)
 * @returns The parsed JavaScript object/primitive
 */
export function parseAndValidateJson(raw: string, maxDepth = 12): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new JsonParsingError(
      'MALFORMED_JSON',
      400,
      'Request body cannot be empty.',
    );
  }

  // First verify with native JSON.parse for strict grammar/syntax
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new JsonParsingError(
      'MALFORMED_JSON',
      400,
      'Malformed JSON request body.',
    );
  }

  // Structural scan for duplicate keys and max depth
  validateJsonStructure(trimmed, maxDepth);

  return parsed;
}

interface Scope {
  type: 'object' | 'array';
  keys: Set<string>;
  expectingKey: boolean;
  expectingColon: boolean;
}

function validateJsonStructure(text: string, maxDepth: number): void {
  const stack: Scope[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    // Skip whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    if (ch === '"') {
      // String literal
      const start = i + 1;
      i++;
      let escaped = false;
      while (i < len) {
        if (escaped) {
          escaped = false;
          i++;
        } else if (text[i] === '\\') {
          escaped = true;
          i++;
        } else if (text[i] === '"') {
          break;
        } else {
          i++;
        }
      }
      if (i >= len) {
        throw new JsonParsingError(
          'MALFORMED_JSON',
          400,
          'Unterminated string in JSON.',
        );
      }
      const rawString = text.slice(start, i);
      let keyString: string;
      try {
        keyString = JSON.parse(`"${rawString}"`) as string;
      } catch {
        keyString = rawString;
      }
      i++; // skip closing quote

      const current = stack[stack.length - 1];
      if (current && current.type === 'object') {
        if (current.expectingKey) {
          if (current.keys.has(keyString)) {
            throw new JsonParsingError(
              'MALFORMED_JSON',
              400,
              `Duplicate JSON key: "${keyString}".`,
            );
          }
          current.keys.add(keyString);
          current.expectingKey = false;
          current.expectingColon = true;
        }
      }
      continue;
    }

    if (ch === ':') {
      const current = stack[stack.length - 1];
      if (current && current.type === 'object' && current.expectingColon) {
        current.expectingColon = false;
      }
      i++;
      continue;
    }

    if (ch === ',') {
      const current = stack[stack.length - 1];
      if (current && current.type === 'object') {
        current.expectingKey = true;
      }
      i++;
      continue;
    }

    if (ch === '{') {
      if (stack.length + 1 > maxDepth) {
        throw new JsonParsingError(
          'VALIDATION_FAILED',
          422,
          `JSON nesting depth exceeds maximum allowed limit of ${maxDepth}.`,
        );
      }
      stack.push({
        type: 'object',
        keys: new Set<string>(),
        expectingKey: true,
        expectingColon: false,
      });
      i++;
      continue;
    }

    if (ch === '}') {
      const current = stack.pop();
      if (!current || current.type !== 'object') {
        throw new JsonParsingError(
          'MALFORMED_JSON',
          400,
          'Unexpected closing brace "}".',
        );
      }
      i++;
      continue;
    }

    if (ch === '[') {
      if (stack.length + 1 > maxDepth) {
        throw new JsonParsingError(
          'VALIDATION_FAILED',
          422,
          `JSON nesting depth exceeds maximum allowed limit of ${maxDepth}.`,
        );
      }
      stack.push({
        type: 'array',
        keys: new Set<string>(),
        expectingKey: false,
        expectingColon: false,
      });
      i++;
      continue;
    }

    if (ch === ']') {
      const current = stack.pop();
      if (!current || current.type !== 'array') {
        throw new JsonParsingError(
          'MALFORMED_JSON',
          400,
          'Unexpected closing bracket "]".',
        );
      }
      i++;
      continue;
    }

    i++;
  }
}
