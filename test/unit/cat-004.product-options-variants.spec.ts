import { describe, it, expect } from 'vitest';
import {
  computeCanonicalSignature,
  parseCanonicalSignature,
} from '../../src/modules/catalog/variant-signature.util.js';
import {
  validateProductOptionsInput,
  validateVariantInput,
  validateVariantPatchInput,
  validateVariantOptionValues,
} from '../../src/modules/catalog/variant.dto.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('CAT-004: Product Options and Canonical Variant Signature (Unit Tests)', () => {
  describe('1. Canonical Variant Signature Generation & Parsing', () => {
    it('returns empty string for empty or missing option values', () => {
      expect(computeCanonicalSignature([])).toBe('');
      expect(parseCanonicalSignature('')).toEqual([]);
      expect(parseCanonicalSignature('   ')).toEqual([]);
    });

    it('sorts option axes alphabetically regardless of input order', () => {
      const sig1 = computeCanonicalSignature([
        { optionCode: 'size', valueCode: 'xl' },
        { optionCode: 'color', valueCode: 'navy-blue' },
      ]);
      const sig2 = computeCanonicalSignature([
        { optionCode: 'color', valueCode: 'navy-blue' },
        { optionCode: 'size', valueCode: 'xl' },
      ]);

      expect(sig1).toBe('color:navy-blue|size:xl');
      expect(sig2).toBe('color:navy-blue|size:xl');
    });

    it('normalizes lowercase and trims whitespace', () => {
      const sig = computeCanonicalSignature([
        { optionCode: ' COLOR  ', valueCode: ' NAVY-BLUE ' },
        { optionCode: 'Size ', valueCode: ' XL' },
      ]);
      expect(sig).toBe('color:navy-blue|size:xl');
    });

    it('formats single option dimension signature', () => {
      const sig = computeCanonicalSignature([
        { optionCode: 'size', valueCode: 'm' },
      ]);
      expect(sig).toBe('size:m');
    });

    it('rejects duplicate option dimension axis with VALIDATION_FAILED', () => {
      expect(() =>
        computeCanonicalSignature([
          { optionCode: 'color', valueCode: 'blue' },
          { optionCode: 'color', valueCode: 'red' },
        ]),
      ).toThrow(DomainException);

      try {
        computeCanonicalSignature([
          { optionCode: 'color', valueCode: 'blue' },
          { optionCode: 'color', valueCode: 'red' },
        ]);
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.details[0].code).toBe('DUPLICATE_OPTION_AXIS');
      }
    });

    it('rejects delimiter characters in optionCode or valueCode', () => {
      expect(() =>
        computeCanonicalSignature([
          { optionCode: 'col:or', valueCode: 'blue' },
        ]),
      ).toThrow(DomainException);
      expect(() =>
        computeCanonicalSignature([
          { optionCode: 'color', valueCode: 'blue|red' },
        ]),
      ).toThrow(DomainException);
    });

    it('parses valid multi-axis canonical signatures', () => {
      const parsed = parseCanonicalSignature('color:navy-blue|size:xl');
      expect(parsed).toEqual([
        { optionCode: 'color', valueCode: 'navy-blue' },
        { optionCode: 'size', valueCode: 'xl' },
      ]);
    });

    it('throws VALIDATION_FAILED on malformed signature string', () => {
      expect(() => parseCanonicalSignature('color-navy-blue|size:xl')).toThrow(
        DomainException,
      );
    });
  });

  describe('2. Product Options Input DTO Validation', () => {
    it('validates valid options payload with localized labels', () => {
      const valid = validateProductOptionsInput({
        options: [
          {
            code: 'color',
            label: { en: 'Color', bn: 'রং' },
            sortOrder: 0,
            values: [
              {
                code: 'navy-blue',
                label: { en: 'Navy Blue', bn: 'নেভি ব্লু' },
                sortOrder: 0,
              },
              { code: 'black', label: { en: 'Black' }, sortOrder: 1 },
            ],
          },
          {
            code: 'size',
            label: { en: 'Size' },
            sortOrder: 1,
            values: [
              { code: 'm', label: { en: 'Medium' }, sortOrder: 0 },
              { code: 'l', label: { en: 'Large' }, sortOrder: 1 },
            ],
          },
        ],
      });

      expect(valid.options).toHaveLength(2);
      expect(valid.options[0].code).toBe('color');
      expect(valid.options[0].values).toHaveLength(2);
      expect(valid.options[1].code).toBe('size');
    });

    it('rejects payload with unknown top-level properties', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [],
          unexpectedField: true,
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown properties inside an option definition', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              extraProp: 123,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown properties inside an option value definition', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [
                {
                  code: 'red',
                  label: { en: 'Red' },
                  sortOrder: 0,
                  invalidKey: 'test',
                },
              ],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects more than 10 option dimensions per product', () => {
      const elevenOptions = Array.from({ length: 11 }, (_, i) => ({
        code: `opt-${i}`,
        label: { en: `Option ${i}` },
        sortOrder: i,
        values: [{ code: 'val', label: { en: 'Val' }, sortOrder: 0 }],
      }));

      expect(() =>
        validateProductOptionsInput({ options: elevenOptions }),
      ).toThrow(DomainException);
    });

    it('rejects more than 50 values per option dimension', () => {
      const fiftyOneValues = Array.from({ length: 51 }, (_, i) => ({
        code: `val-${i}`,
        label: { en: `Value ${i}` },
        sortOrder: i,
      }));

      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'size',
              label: { en: 'Size' },
              sortOrder: 0,
              values: fiftyOneValues,
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects duplicate option dimension codes', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { en: 'Color 1' },
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
            {
              code: 'color',
              label: { en: 'Color 2' },
              sortOrder: 1,
              values: [{ code: 'blue', label: { en: 'Blue' }, sortOrder: 0 }],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects duplicate value codes within an option dimension', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [
                { code: 'red', label: { en: 'Red' }, sortOrder: 0 },
                { code: 'red', label: { en: 'Red Again' }, sortOrder: 1 },
              ],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid option code format (uppercase, spaces, special chars)', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'Color With Spaces',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing launch locale (en) in label', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { bn: 'রং' } as any,
              sortOrder: 0,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects negative sortOrder', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: -1,
              values: [{ code: 'red', label: { en: 'Red' }, sortOrder: 0 }],
            },
          ],
        }),
      ).toThrow(DomainException);
    });

    it('rejects empty values array in option', () => {
      expect(() =>
        validateProductOptionsInput({
          options: [
            {
              code: 'color',
              label: { en: 'Color' },
              sortOrder: 0,
              values: [],
            },
          ],
        }),
      ).toThrow(DomainException);
    });
  });

  describe('3. Variant Input DTO Validation', () => {
    it('validates a complete and correct VariantInput', () => {
      const valid = validateVariantInput({
        sku: 'CLOTH-NAVY-XL-001',
        priceMinor: '185000',
        compareAtMinor: '220000',
        weightGrams: 450,
        lowStockThreshold: 10,
        optionValues: [
          { optionCode: 'color', valueCode: 'navy-blue' },
          { optionCode: 'size', valueCode: 'xl' },
        ],
      });

      expect(valid.sku).toBe('CLOTH-NAVY-XL-001');
      expect(valid.priceMinor).toBe('185000');
      expect(valid.compareAtMinor).toBe('220000');
      expect(valid.weightGrams).toBe(450);
      expect(valid.lowStockThreshold).toBe(10);
      expect(valid.optionValues).toHaveLength(2);
    });

    it('rejects compareAtMinor less than priceMinor', () => {
      expect(() =>
        validateVariantInput({
          sku: 'CLOTH-001',
          priceMinor: '200000',
          compareAtMinor: '150000',
        }),
      ).toThrow(DomainException);

      try {
        validateVariantInput({
          sku: 'CLOTH-001',
          priceMinor: '200000',
          compareAtMinor: '150000',
        });
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.details[0].code).toBe('COMPARE_AT_LESS_THAN_PRICE');
      }
    });

    it('allows compareAtMinor equal to priceMinor', () => {
      const valid = validateVariantInput({
        sku: 'CLOTH-002',
        priceMinor: '200000',
        compareAtMinor: '200000',
      });
      expect(valid.compareAtMinor).toBe('200000');
    });

    it('rejects invalid or non-integer priceMinor', () => {
      expect(() =>
        validateVariantInput({
          sku: 'CLOTH-001',
          priceMinor: '-100',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateVariantInput({
          sku: 'CLOTH-001',
          priceMinor: '19.99',
        }),
      ).toThrow(DomainException);
    });

    it('rejects weightGrams exceeding 100,000 grams (100 kg)', () => {
      expect(() =>
        validateVariantInput({
          sku: 'CLOTH-001',
          priceMinor: '10000',
          weightGrams: 100001,
        }),
      ).toThrow(DomainException);
    });

    it('rejects lowStockThreshold exceeding 10,000', () => {
      expect(() =>
        validateVariantInput({
          sku: 'CLOTH-001',
          priceMinor: '10000',
          lowStockThreshold: 10001,
        }),
      ).toThrow(DomainException);
    });

    it('rejects duplicate option dimension axis in optionValues', () => {
      expect(() =>
        validateVariantOptionValues([
          { optionCode: 'color', valueCode: 'blue' },
          { optionCode: 'color', valueCode: 'red' },
        ]),
      ).toThrow(DomainException);
    });
  });

  describe('4. Variant Patch Input DTO Validation', () => {
    it('validates partial fields for patching', () => {
      const patch = validateVariantPatchInput({
        priceMinor: '210000',
        status: 'archived',
      });

      expect(patch.priceMinor).toBe('210000');
      expect(patch.status).toBe('archived');
      expect(patch.sku).toBeUndefined();
    });

    it('allows clearing compareAtMinor by setting to null', () => {
      const patch = validateVariantPatchInput({
        compareAtMinor: null,
      });
      expect(patch.compareAtMinor).toBeNull();
    });

    it('rejects invalid status enum', () => {
      expect(() =>
        validateVariantPatchInput({
          status: 'deleted' as any,
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown properties in patch payload', () => {
      expect(() =>
        validateVariantPatchInput({
          priceMinor: '1000',
          bogusKey: 'not-allowed',
        }),
      ).toThrow(DomainException);
    });
  });
});
