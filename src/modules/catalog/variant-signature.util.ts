import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

export interface OptionValuePair {
  optionCode: string;
  valueCode: string;
}

/**
 * Computes a deterministic canonical variant signature from an array of option-value pairs.
 *
 * Rules:
 * 1. Empty or absent option-values return '' (the canonical default variant signature for products without choices).
 * 2. Option and value codes are trimmed and converted to lowercase.
 * 3. Neither optionCode nor valueCode may contain delimiter characters (':' or '|').
 * 4. Exactly one value per option axis is allowed; duplicate option codes trigger an error.
 * 5. Pairs are sorted alphabetically in ascending order by optionCode.
 * 6. Joined as "optionCode:valueCode" with pipe "|" as the multi-axis separator (e.g. "color:navy-blue|size:xl").
 */
export function computeCanonicalSignature(pairs: OptionValuePair[]): string {
  if (!pairs || pairs.length === 0) {
    return '';
  }

  const seenOptionCodes = new Set<string>();
  const normalized: OptionValuePair[] = [];

  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid option-value pair structure in variant signature.',
      });
    }

    const optionCode = String(pair.optionCode ?? '')
      .trim()
      .toLowerCase();
    const valueCode = String(pair.valueCode ?? '')
      .trim()
      .toLowerCase();

    if (!optionCode || !valueCode) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Both optionCode and valueCode must be non-empty strings.',
      });
    }

    if (
      optionCode.includes(':') ||
      optionCode.includes('|') ||
      valueCode.includes(':') ||
      valueCode.includes('|')
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Option and value codes cannot contain delimiter characters (":" or "|").',
      });
    }

    if (seenOptionCodes.has(optionCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Duplicate option code "${optionCode}" in variant configuration. Each option axis must have exactly one selected value.`,
        details: [
          {
            field: 'optionValues',
            code: 'DUPLICATE_OPTION_AXIS',
            message: `Duplicate axis: ${optionCode}`,
          },
        ],
      });
    }

    seenOptionCodes.add(optionCode);
    normalized.push({ optionCode, valueCode });
  }

  // Deterministically sort by optionCode ascending
  normalized.sort((a, b) => a.optionCode.localeCompare(b.optionCode));

  return normalized.map((p) => `${p.optionCode}:${p.valueCode}`).join('|');
}

/**
 * Parses a canonical signature string into structured option-value pairs.
 */
export function parseCanonicalSignature(signature: string): OptionValuePair[] {
  if (!signature || signature.trim() === '') {
    return [];
  }

  const segments = signature.trim().split('|');
  const pairs: OptionValuePair[] = [];

  for (const segment of segments) {
    const colonIndex = segment.indexOf(':');
    if (colonIndex === -1) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Malformed variant signature segment: "${segment}".`,
      });
    }
    const optionCode = segment.slice(0, colonIndex).trim().toLowerCase();
    const valueCode = segment
      .slice(colonIndex + 1)
      .trim()
      .toLowerCase();
    pairs.push({ optionCode, valueCode });
  }

  return pairs;
}
