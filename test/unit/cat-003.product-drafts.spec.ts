import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  PRODUCT_CONSTANTS,
  SLUG_REGEX,
  SKU_REGEX,
  YOUTUBE_ID_REGEX,
} from '../../src/modules/catalog/product.constants.js';
import {
  validateProductCreateInput,
  validateProductPatchInput,
  validateProductTranslationInput,
  validateVariantInput,
  validateSpecifications,
  validateAdminProductQuery,
  parseYouTubeVideoId,
} from '../../src/modules/catalog/product.dto.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('CAT-003: Product Drafts, Translations & Projections (Unit Tests)', () => {
  const validCategoryId = randomUUID();
  const validBrandId = randomUUID();

  describe('1. YouTube Video ID Parsing', () => {
    it('parses standard watch URL', () => {
      expect(
        parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      ).toBe('dQw4w9WgXcQ');
    });

    it('parses youtu.be short URL', () => {
      expect(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe(
        'dQw4w9WgXcQ',
      );
    });

    it('parses embed URL', () => {
      expect(
        parseYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'),
      ).toBe('dQw4w9WgXcQ');
    });

    it('parses direct 11-character video ID', () => {
      expect(parseYouTubeVideoId('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    });

    it('returns null for null, undefined, or empty string', () => {
      expect(parseYouTubeVideoId(null)).toBeNull();
      expect(parseYouTubeVideoId(undefined)).toBeNull();
      expect(parseYouTubeVideoId('')).toBeNull();
      expect(parseYouTubeVideoId('   ')).toBeNull();
    });

    it('throws VALIDATION_FAILED for invalid YouTube URL format', () => {
      expect(() => parseYouTubeVideoId('https://vimeo.com/12345678')).toThrow(
        DomainException,
      );
      expect(() => parseYouTubeVideoId('invalid-id-too-short')).toThrow(
        DomainException,
      );
    });
  });

  describe('2. Product Translation Input Validation', () => {
    it('validates a complete and correct translation', () => {
      const valid = validateProductTranslationInput(
        {
          title: 'Premium Panjabi',
          slug: 'premium-panjabi',
          description: 'Finest cotton fabric with hand embroidery.',
          material: '100% Cotton',
          seoTitle: 'Premium Panjabi Online',
          metaDescription:
            'Shop high quality handcrafted panjabi in Bangladesh.',
          primaryKeyword: 'panjabi',
          secondaryKeywords: ['cotton panjabi', 'mens fashion'],
        },
        'en',
      );

      expect(valid.title).toBe('Premium Panjabi');
      expect(valid.slug).toBe('premium-panjabi');
      expect(valid.description).toBe(
        'Finest cotton fabric with hand embroidery.',
      );
      expect(valid.material).toBe('100% Cotton');
      expect(valid.seoTitle).toBe('Premium Panjabi Online');
      expect(valid.metaDescription).toBe(
        'Shop high quality handcrafted panjabi in Bangladesh.',
      );
      expect(valid.primaryKeyword).toBe('panjabi');
      expect(valid.secondaryKeywords).toEqual([
        'cotton panjabi',
        'mens fashion',
      ]);
    });

    it('rejects missing title', () => {
      expect(() =>
        validateProductTranslationInput(
          {
            slug: 'valid-slug',
            description: 'Some description',
          },
          'en',
        ),
      ).toThrow(DomainException);
    });

    it('rejects title exceeding 200 characters', () => {
      expect(() =>
        validateProductTranslationInput(
          {
            title: 'a'.repeat(PRODUCT_CONSTANTS.TITLE_MAX_LENGTH + 1),
            slug: 'valid-slug',
            description: 'Some description',
          },
          'en',
        ),
      ).toThrow(DomainException);
    });

    it('rejects non-kebab-case slug', () => {
      expect(() =>
        validateProductTranslationInput(
          {
            title: 'Title',
            slug: 'Invalid Slug With Spaces',
            description: 'Some description',
          },
          'en',
        ),
      ).toThrow(DomainException);

      expect(() =>
        validateProductTranslationInput(
          {
            title: 'Title',
            slug: 'invalid_slug_with_underscores',
            description: 'Some description',
          },
          'en',
        ),
      ).toThrow(DomainException);
    });

    it('rejects slug exceeding 160 characters', () => {
      expect(() =>
        validateProductTranslationInput(
          {
            title: 'Title',
            slug: 'a'.repeat(PRODUCT_CONSTANTS.SLUG_MAX_LENGTH + 1),
            description: 'Some description',
          },
          'en',
        ),
      ).toThrow(DomainException);
    });

    it('rejects description exceeding 12 KiB', () => {
      const hugeDescription = 'x'.repeat(
        PRODUCT_CONSTANTS.DESCRIPTION_MAX_BYTES + 10,
      );
      expect(() =>
        validateProductTranslationInput(
          {
            title: 'Title',
            slug: 'valid-slug',
            description: hugeDescription,
          },
          'en',
        ),
      ).toThrow(DomainException);
    });

    it('rejects secondaryKeywords containing more than 10 items', () => {
      const items = Array.from({ length: 11 }, (_, i) => `kw-${i}`);
      expect(() =>
        validateProductTranslationInput(
          {
            title: 'Title',
            slug: 'valid-slug',
            description: 'Desc',
            secondaryKeywords: items,
          },
          'en',
        ),
      ).toThrow(DomainException);
    });
  });

  describe('3. Variant Input Validation', () => {
    it('accepts valid variant input', () => {
      const valid = validateVariantInput({
        sku: 'PANJABI-BLK-001',
        priceMinor: '250000',
        compareAtMinor: '300000',
        weightGrams: 450,
        lowStockThreshold: 5,
      });

      expect(valid.sku).toBe('PANJABI-BLK-001');
      expect(valid.priceMinor).toBe('250000');
      expect(valid.compareAtMinor).toBe('300000');
      expect(valid.weightGrams).toBe(450);
      expect(valid.lowStockThreshold).toBe(5);
    });

    it('rejects invalid SKU format', () => {
      expect(() =>
        validateVariantInput({
          sku: 'INVALID SKU WITH SPACES!',
          priceMinor: '1000',
        }),
      ).toThrow(DomainException);
    });

    it('rejects negative or non-integer priceMinor', () => {
      expect(() =>
        validateVariantInput({
          sku: 'VALID-SKU',
          priceMinor: '-100',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateVariantInput({
          sku: 'VALID-SKU',
          priceMinor: '12.50',
        }),
      ).toThrow(DomainException);
    });

    it('rejects compareAtMinor less than priceMinor', () => {
      expect(() =>
        validateVariantInput({
          sku: 'VALID-SKU',
          priceMinor: '2000',
          compareAtMinor: '1500', // Lower than selling price
        }),
      ).toThrow(DomainException);
    });

    it('rejects weightGrams exceeding 100000 grams', () => {
      expect(() =>
        validateVariantInput({
          sku: 'VALID-SKU',
          priceMinor: '1000',
          weightGrams: 100001,
        }),
      ).toThrow(DomainException);
    });
  });

  describe('4. Specifications Validation', () => {
    it('accepts valid specifications map', () => {
      const specs = validateSpecifications({
        Fabric: 'Georgette',
        Fit: 'Slim Fit',
        Care: 'Dry Clean Only',
      });
      expect(specs.Fabric).toBe('Georgette');
      expect(specs.Fit).toBe('Slim Fit');
      expect(specs.Care).toBe('Dry Clean Only');
    });

    it('rejects specifications with more than 40 keys', () => {
      const bigMap: Record<string, string> = {};
      for (let i = 0; i < 41; i++) {
        bigMap[`key-${i}`] = `value-${i}`;
      }
      expect(() => validateSpecifications(bigMap)).toThrow(DomainException);
    });

    it('rejects specifications exceeding 8 KiB total payload', () => {
      const bigMap: Record<string, string> = {};
      for (let i = 0; i < 20; i++) {
        bigMap[`attribute-long-key-${i}`] = 'x'.repeat(450);
      }
      expect(() => validateSpecifications(bigMap)).toThrow(DomainException);
    });
  });

  describe('5. ProductCreate Input Validation', () => {
    const baseValidInput = {
      translations: {
        en: {
          title: 'Jamdani Saree',
          slug: 'jamdani-saree',
          description: 'Handwoven traditional Dhakai Jamdani Saree.',
        },
      },
      primaryCategoryId: validCategoryId,
      defaultVariant: {
        sku: 'JAMDANI-001',
        priceMinor: '1500000',
      },
    };

    it('accepts complete draft input without photos or optional fields', () => {
      const valid = validateProductCreateInput(baseValidInput);
      expect(valid.primaryCategoryId).toBe(validCategoryId);
      expect(valid.translations.en.title).toBe('Jamdani Saree');
      expect(valid.translations.en.slug).toBe('jamdani-saree');
      expect(valid.defaultVariant.sku).toBe('JAMDANI-001');
      expect(valid.defaultVariant.priceMinor).toBe('1500000');
      expect(valid.brandId).toBeNull();
      expect(valid.additionalCategoryIds).toEqual([]);
      expect(valid.tagIds).toEqual([]);
      expect(valid.specifications).toEqual({});
      expect(valid.youtubeUrl).toBeNull();
      expect(valid.videoThumbnailAssetId).toBeNull();
    });

    it('rejects draft creation missing launch locale ("en")', () => {
      expect(() =>
        validateProductCreateInput({
          translations: {
            bn: {
              title: 'জামদানি শাড়ি',
              slug: 'jamdani-saree-bn',
              description: 'ঐতিহ্যবাহী জামদানি শাড়ি।',
            },
          },
          primaryCategoryId: validCategoryId,
          defaultVariant: {
            sku: 'JAMDANI-001',
            priceMinor: '1500000',
          },
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown locale in translations', () => {
      expect(() =>
        validateProductCreateInput({
          translations: {
            en: {
              title: 'Jamdani Saree',
              slug: 'jamdani-saree',
              description: 'Handwoven traditional Dhakai Jamdani Saree.',
            },
            fr: {
              title: 'Sari Jamdani',
              slug: 'sari-jamdani',
              description: 'Description en francais.',
            },
          },
          primaryCategoryId: validCategoryId,
          defaultVariant: {
            sku: 'JAMDANI-001',
            priceMinor: '1500000',
          },
        }),
      ).toThrow(DomainException);
    });

    it('rejects additionalCategoryIds containing primaryCategoryId', () => {
      expect(() =>
        validateProductCreateInput({
          ...baseValidInput,
          additionalCategoryIds: [validCategoryId],
        }),
      ).toThrow(DomainException);
    });

    it('rejects additionalCategoryIds exceeding 10 items', () => {
      const catIds = Array.from({ length: 11 }, () => randomUUID());
      expect(() =>
        validateProductCreateInput({
          ...baseValidInput,
          additionalCategoryIds: catIds,
        }),
      ).toThrow(DomainException);
    });

    it('rejects tagIds exceeding 20 items', () => {
      const tagIds = Array.from({ length: 21 }, () => randomUUID());
      expect(() =>
        validateProductCreateInput({
          ...baseValidInput,
          tagIds,
        }),
      ).toThrow(DomainException);
    });

    it('rejects videoThumbnailAssetId without youtubeUrl', () => {
      expect(() =>
        validateProductCreateInput({
          ...baseValidInput,
          videoThumbnailAssetId: randomUUID(),
        }),
      ).toThrow(DomainException);
    });
  });

  describe('6. ProductPatch Input Validation', () => {
    it('accepts partial translation patch', () => {
      const patch = validateProductPatchInput({
        translations: {
          bn: {
            title: 'নতুন শিরোনাম',
            slug: 'notun-shironam',
            description: 'নতুন বিবরণী।',
          },
        },
      });
      expect(patch.translations?.bn?.title).toBe('নতুন শিরোনাম');
      expect(patch.translations?.bn?.slug).toBe('notun-shironam');
    });

    it('accepts null to clear brandId and youtubeUrl', () => {
      const patch = validateProductPatchInput({
        brandId: null,
        youtubeUrl: null,
      });
      expect(patch.brandId).toBeNull();
      expect(patch.youtubeUrl).toBeNull();
      expect(patch.youtubeVideoId).toBeNull();
    });

    it('rejects forbidden or status field in ProductPatch', () => {
      expect(() =>
        validateProductPatchInput({
          status: 'published',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateProductPatchInput({
          defaultVariant: {
            sku: 'NEW-SKU',
          },
        }),
      ).toThrow(DomainException);
    });
  });

  describe('7. AdminProductQuery Validation', () => {
    it('applies default limit of 20', () => {
      const q = validateAdminProductQuery({});
      expect(q.limit).toBe(PRODUCT_CONSTANTS.DEFAULT_LIMIT);
      expect(q.status).toBeUndefined();
    });

    it('validates limit bounds 1..100', () => {
      expect(validateAdminProductQuery({ limit: 50 }).limit).toBe(50);
      expect(() => validateAdminProductQuery({ limit: 0 })).toThrow(
        DomainException,
      );
      expect(() => validateAdminProductQuery({ limit: 101 })).toThrow(
        DomainException,
      );
    });

    it('validates status filter', () => {
      expect(validateAdminProductQuery({ status: 'draft' }).status).toBe(
        'draft',
      );
      expect(validateAdminProductQuery({ status: 'published' }).status).toBe(
        'published',
      );
      expect(validateAdminProductQuery({ status: 'archived' }).status).toBe(
        'archived',
      );
      expect(() => validateAdminProductQuery({ status: 'deleted' })).toThrow(
        DomainException,
      );
    });

    it('validates categoryId UUID', () => {
      const catId = randomUUID();
      expect(validateAdminProductQuery({ categoryId: catId }).categoryId).toBe(
        catId,
      );
      expect(() =>
        validateAdminProductQuery({ categoryId: 'not-a-uuid' }),
      ).toThrow(DomainException);
    });
  });
});
