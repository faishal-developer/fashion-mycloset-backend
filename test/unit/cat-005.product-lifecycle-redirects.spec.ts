import { describe, it, expect } from 'vitest';
import {
  normalizePath,
  validateRedirectInput,
  validateRedirectListQuery,
} from '../../src/modules/catalog/url-redirect.dto.js';
import {
  validateProductMediaInput,
  validateProductPublishInput,
  validateProductArchiveInput,
} from '../../src/modules/catalog/product.dto.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('CAT-005 Unit Tests: Product Lifecycle & URL Redirects', () => {
  describe('normalizePath', () => {
    it('normalizes paths with leading slash and removes trailing slash', () => {
      expect(normalizePath('/catalog/products/test/')).toBe(
        '/catalog/products/test',
      );
      expect(normalizePath('catalog/products/test')).toBe(
        '/catalog/products/test',
      );
      expect(normalizePath('  /test  ')).toBe('/test');
      expect(normalizePath('/')).toBe('/');
    });

    it('rejects query parameters in paths', () => {
      expect(() =>
        normalizePath('/catalog/products/test?ref=123'),
      ).toThrowError(DomainException);
      try {
        normalizePath('/catalog/products/test?ref=123');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.details[0].code).toBe('QUERY_OR_FRAGMENT_NOT_ALLOWED');
      }
    });

    it('rejects fragments in paths', () => {
      expect(() =>
        normalizePath('/catalog/products/test#section'),
      ).toThrowError(DomainException);
      try {
        normalizePath('/catalog/products/test#section');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.details[0].code).toBe('QUERY_OR_FRAGMENT_NOT_ALLOWED');
      }
    });

    it('rejects protocol-relative and external open redirects', () => {
      expect(() => normalizePath('//evil.com/hack')).toThrowError(
        DomainException,
      );
      expect(() => normalizePath('https://evil.com/phish')).toThrowError(
        DomainException,
      );
      expect(() => normalizePath('http://evil.com/phish')).toThrowError(
        DomainException,
      );
      expect(() => normalizePath('javascript:alert(1)')).toThrowError(
        DomainException,
      );
      try {
        normalizePath('https://evil.com');
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.details[0].code).toBe('OPEN_REDIRECT_NOT_PERMITTED');
      }
    });
  });

  describe('validateRedirectInput', () => {
    it('accepts valid 301 and 308 redirect payloads', () => {
      const res301 = validateRedirectInput({
        locale: 'en',
        oldPath: '/old-path',
        newPath: '/new-path',
        statusCode: 301,
      });
      expect(res301).toEqual({
        locale: 'en',
        oldPath: '/old-path',
        newPath: '/new-path',
        statusCode: 301,
      });

      const res308 = validateRedirectInput({
        locale: 'bn',
        oldPath: '/old-path',
        newPath: '/new-path',
        statusCode: 308,
      });
      expect(res308.statusCode).toBe(308);
      expect(res308.locale).toBe('bn');
    });

    it('defaults statusCode to 301 when omitted', () => {
      const res = validateRedirectInput({
        locale: 'en',
        oldPath: '/old-product',
        newPath: '/new-product',
      });
      expect(res.statusCode).toBe(301);
    });

    it('rejects self-redirects', () => {
      expect(() =>
        validateRedirectInput({
          locale: 'en',
          oldPath: '/same-path',
          newPath: '/same-path',
        }),
      ).toThrowError(DomainException);
      try {
        validateRedirectInput({
          locale: 'en',
          oldPath: '/same-path/',
          newPath: 'same-path',
        });
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
        expect(err.details[0].code).toBe('SELF_REDIRECT_PROHIBITED');
      }
    });

    it('rejects invalid status codes (e.g., 302, 200, 404)', () => {
      expect(() =>
        validateRedirectInput({
          locale: 'en',
          oldPath: '/old',
          newPath: '/new',
          statusCode: 302,
        }),
      ).toThrowError(DomainException);
      try {
        validateRedirectInput({
          locale: 'en',
          oldPath: '/old',
          newPath: '/new',
          statusCode: 302,
        });
      } catch (err: any) {
        expect(err.details[0].code).toBe('INVALID_STATUS_CODE');
      }
    });

    it('rejects unsupported locales', () => {
      expect(() =>
        validateRedirectInput({
          locale: 'fr',
          oldPath: '/old',
          newPath: '/new',
        }),
      ).toThrowError(DomainException);
      try {
        validateRedirectInput({
          locale: 'fr',
          oldPath: '/old',
          newPath: '/new',
        });
      } catch (err: any) {
        expect(err.details[0].code).toBe('INVALID_LOCALE');
      }
    });

    it('rejects unknown properties in redirect payload', () => {
      expect(() =>
        validateRedirectInput({
          locale: 'en',
          oldPath: '/old',
          newPath: '/new',
          extraProperty: 'not-allowed',
        }),
      ).toThrowError(DomainException);
      try {
        validateRedirectInput({
          locale: 'en',
          oldPath: '/old',
          newPath: '/new',
          extraProperty: 'not-allowed',
        });
      } catch (err: any) {
        expect(err.details[0].code).toBe('UNKNOWN_PROPERTY');
      }
    });

    it('rejects paths exceeding maximum length (512 chars)', () => {
      const longPath = '/' + 'a'.repeat(513);
      expect(() =>
        validateRedirectInput({
          locale: 'en',
          oldPath: longPath,
          newPath: '/new',
        }),
      ).toThrowError(DomainException);
      try {
        validateRedirectInput({
          locale: 'en',
          oldPath: longPath,
          newPath: '/new',
        });
      } catch (err: any) {
        expect(err.details[0].code).toBe('LENGTH_OUT_OF_BOUNDS');
      }
    });
  });

  describe('validateRedirectListQuery', () => {
    it('provides default limit 25 and parses optional locale', () => {
      const query = validateRedirectListQuery({ locale: 'EN' });
      expect(query.limit).toBe(25);
      expect(query.locale).toBe('en');
      expect(query.cursor).toBeUndefined();
    });

    it('parses valid limit within bounds (1..100)', () => {
      const query = validateRedirectListQuery({
        limit: '50',
        cursor: 'opaque-token',
      });
      expect(query.limit).toBe(50);
      expect(query.cursor).toBe('opaque-token');
    });

    it('rejects invalid limit (<1 or >100 or non-integer)', () => {
      expect(() => validateRedirectListQuery({ limit: '0' })).toThrowError(
        DomainException,
      );
      expect(() => validateRedirectListQuery({ limit: '101' })).toThrowError(
        DomainException,
      );
      expect(() => validateRedirectListQuery({ limit: 'abc' })).toThrowError(
        DomainException,
      );
    });
  });

  describe('validateProductMediaInput', () => {
    const validAssetId = '10000000-0000-4000-8000-000000000001';
    const validAssetId2 = '10000000-0000-4000-8000-000000000002';
    const validVariantId = '20000000-0000-4000-8000-000000000001';

    it('accepts valid media gallery with exactly one primary image', () => {
      const result = validateProductMediaInput({
        items: [
          {
            assetId: validAssetId,
            alt: { en: 'Front view', bn: 'সামনের দৃশ্য' },
            sortOrder: 0,
            isPrimary: true,
          },
          {
            assetId: validAssetId2,
            variantId: validVariantId,
            alt: { en: 'Navy variant view' },
            sortOrder: 1,
            isPrimary: false,
          },
        ],
      });

      expect(result.items.length).toBe(2);
      expect(result.items[0].isPrimary).toBe(true);
      expect(result.items[0].variantId).toBeNull();
      expect(result.items[1].variantId).toBe(validVariantId);
    });

    it('accepts empty media gallery', () => {
      const result = validateProductMediaInput({ items: [] });
      expect(result.items).toEqual([]);
    });

    it('rejects media gallery exceeding maximum 12 photos', () => {
      const items = Array.from({ length: 13 }, (_, i) => ({
        assetId: validAssetId,
        alt: { en: `Photo ${i}` },
        sortOrder: i,
        isPrimary: i === 0,
      }));

      expect(() => validateProductMediaInput({ items })).toThrowError(
        DomainException,
      );
      try {
        validateProductMediaInput({ items });
      } catch (err: any) {
        expect(err.details[0].code).toBe('MAX_MEDIA_EXCEEDED');
      }
    });

    it('rejects non-empty gallery with zero primary images', () => {
      const items = [
        {
          assetId: validAssetId,
          alt: { en: 'Photo 1' },
          sortOrder: 0,
          isPrimary: false,
        },
      ];

      expect(() => validateProductMediaInput({ items })).toThrowError(
        DomainException,
      );
      try {
        validateProductMediaInput({ items });
      } catch (err: any) {
        expect(err.details[0].code).toBe('EXACTLY_ONE_PRIMARY_REQUIRED');
      }
    });

    it('rejects gallery with multiple primary images without variant binding', () => {
      const items = [
        {
          assetId: validAssetId,
          alt: { en: 'Photo 1' },
          sortOrder: 0,
          isPrimary: true,
        },
        {
          assetId: validAssetId2,
          alt: { en: 'Photo 2' },
          sortOrder: 1,
          isPrimary: true,
        },
      ];

      expect(() => validateProductMediaInput({ items })).toThrowError(
        DomainException,
      );
      try {
        validateProductMediaInput({ items });
      } catch (err: any) {
        expect(err.details[0].code).toBe('EXACTLY_ONE_PRIMARY_REQUIRED');
      }
    });

    it('rejects invalid asset UUID or missing English alt text', () => {
      expect(() =>
        validateProductMediaInput({
          items: [
            {
              assetId: 'not-a-uuid',
              alt: { en: 'Valid' },
              sortOrder: 0,
              isPrimary: true,
            },
          ],
        }),
      ).toThrowError(DomainException);

      expect(() =>
        validateProductMediaInput({
          items: [
            {
              assetId: validAssetId,
              alt: { bn: 'শুধুমাত্র বাংলা' },
              sortOrder: 0,
              isPrimary: true,
            },
          ],
        }),
      ).toThrowError(DomainException);
    });

    it('rejects negative sortOrder', () => {
      expect(() =>
        validateProductMediaInput({
          items: [
            {
              assetId: validAssetId,
              alt: { en: 'Valid' },
              sortOrder: -1,
              isPrimary: true,
            },
          ],
        }),
      ).toThrowError(DomainException);
    });
  });

  describe('validateProductPublishInput & validateProductArchiveInput', () => {
    it('accepts optional publish reason up to 500 characters', () => {
      expect(validateProductPublishInput({})).toEqual({});
      expect(
        validateProductPublishInput({ reason: 'Initial release' }),
      ).toEqual({
        reason: 'Initial release',
      });
      expect(validateProductPublishInput(undefined)).toEqual({});
    });

    it('rejects publish reason exceeding 500 characters', () => {
      const longReason = 'x'.repeat(501);
      expect(() =>
        validateProductPublishInput({ reason: longReason }),
      ).toThrowError(DomainException);
    });

    it('requires non-empty archive reason up to 500 characters', () => {
      expect(
        validateProductArchiveInput({ reason: 'Discontinued product line' }),
      ).toEqual({
        reason: 'Discontinued product line',
      });
      expect(() => validateProductArchiveInput({})).toThrowError(
        DomainException,
      );
      expect(() => validateProductArchiveInput({ reason: '   ' })).toThrowError(
        DomainException,
      );
    });

    it('rejects archive reason exceeding 500 characters', () => {
      const longReason = 'x'.repeat(501);
      expect(() =>
        validateProductArchiveInput({ reason: longReason }),
      ).toThrowError(DomainException);
    });
  });
});
