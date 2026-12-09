import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  BRAND_CONSTANTS,
  COLLECTION_CONSTANTS,
  TAG_CONSTANTS,
  PRODUCT_LINKS_CONSTANTS,
  SLUG_REGEX,
} from '../../src/modules/catalog/brand.constants.js';
import {
  validateBrandInput,
  validateBrandPatchInput,
  validatePublicBrandQuery,
  validateAdminBrandQuery,
} from '../../src/modules/catalog/brand.dto.js';
import {
  validateCollectionInput,
  validateCollectionPatchInput,
  validateCollectionProductsInput,
  validatePublicCollectionQuery,
  validateAdminCollectionQuery,
  validateCollectionProductQuery,
} from '../../src/modules/catalog/collection.dto.js';
import {
  validateTagInput,
  validateTagPatchInput,
  validateAdminTagQuery,
} from '../../src/modules/catalog/tag.dto.js';
import { validateProductLinksInput } from '../../src/modules/catalog/product-links.dto.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('CAT-002: Brands, Tags, Collections & Product Relationships (Unit Tests)', () => {
  const etagService = new ETagService(null as any, null as any);

  describe('1. Brand DTO Validation', () => {
    it('accepts valid brand input with default active status', () => {
      const valid = validateBrandInput({
        name: 'Aarong Handcrafts',
        slug: 'aarong-handcrafts',
        description: 'Authentic Bangladeshi fashion and crafts.',
      });
      expect(valid.name).toBe('Aarong Handcrafts');
      expect(valid.slug).toBe('aarong-handcrafts');
      expect(valid.description).toBe(
        'Authentic Bangladeshi fashion and crafts.',
      );
      expect(valid.status).toBe('active');
      expect(valid.logoAssetId).toBeNull();
    });

    it('accepts valid brand input with UUID logoAssetId and explicit archived status', () => {
      const assetId = randomUUID();
      const valid = validateBrandInput({
        name: 'Ecstasy',
        slug: 'ecstasy',
        logoAssetId: assetId,
        status: 'archived',
      });
      expect(valid.logoAssetId).toBe(assetId);
      expect(valid.status).toBe('archived');
    });

    it('rejects brand input without name', () => {
      expect(() =>
        validateBrandInput({
          slug: 'brand-without-name',
        }),
      ).toThrow(DomainException);
    });

    it('rejects brand name longer than 120 chars', () => {
      expect(() =>
        validateBrandInput({
          name: 'A'.repeat(121),
          slug: 'too-long-name',
        }),
      ).toThrow(DomainException);
    });

    it('rejects brand slug with uppercase letters or invalid punctuation', () => {
      expect(() =>
        validateBrandInput({
          name: 'Invalid Slug Brand',
          slug: 'Invalid_Slug!',
        }),
      ).toThrow(DomainException);
    });

    it('rejects brand description longer than 2000 chars', () => {
      expect(() =>
        validateBrandInput({
          name: 'Valid Name',
          slug: 'valid-slug',
          description: 'A'.repeat(2001),
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid logoAssetId non-UUID string', () => {
      expect(() =>
        validateBrandInput({
          name: 'Valid Name',
          slug: 'valid-slug',
          logoAssetId: 'not-a-uuid',
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown status enum for brand', () => {
      expect(() =>
        validateBrandInput({
          name: 'Valid Name',
          slug: 'valid-slug',
          status: 'draft',
        }),
      ).toThrow(DomainException);
    });

    it('rejects unrecognized extra fields on brand create', () => {
      expect(() =>
        validateBrandInput({
          name: 'Valid Name',
          slug: 'valid-slug',
          unrecognizedField: 'malicious-data',
        }),
      ).toThrow(DomainException);
    });

    it('validates brand patch input correctly and rejects empty patch', () => {
      expect(() => validateBrandPatchInput({})).toThrow(DomainException);

      const partial = validateBrandPatchInput({
        description: null,
        status: 'archived',
      });
      expect(partial.description).toBeNull();
      expect(partial.status).toBe('archived');
      expect(partial.name).toBeUndefined();
    });

    it('validates public and admin brand queries correctly', () => {
      const pubQuery = validatePublicBrandQuery({ limit: '50', cursor: 'xyz' });
      expect(pubQuery.limit).toBe(50);
      expect(pubQuery.cursor).toBe('xyz');

      expect(() => validatePublicBrandQuery({ limit: '101' })).toThrow(
        DomainException,
      );

      const adminQuery = validateAdminBrandQuery({
        limit: '30',
        q: 'craft',
        status: 'active',
      });
      expect(adminQuery.limit).toBe(30);
      expect(adminQuery.q).toBe('craft');
      expect(adminQuery.status).toBe('active');
    });
  });

  describe('2. Collection DTO Validation', () => {
    it('accepts valid collection input with bilingual names', () => {
      const valid = validateCollectionInput({
        slug: 'eid-collection-2026',
        name: { en: 'Eid Collection 2026', bn: 'ঈদ কালেকশন ২০২৬' },
        description: { en: 'Exclusive festival outfits', bn: 'উৎসবের পোশাক' },
        status: 'published',
      });
      expect(valid.slug).toBe('eid-collection-2026');
      expect(valid.name.en).toBe('Eid Collection 2026');
      expect(valid.name.bn).toBe('ঈদ কালেকশন ২০২৬');
      expect(valid.status).toBe('published');
    });

    it('defaults collection status to draft if omitted', () => {
      const valid = validateCollectionInput({
        slug: 'monsoon-specials',
        name: { en: 'Monsoon Specials' },
      });
      expect(valid.status).toBe('draft');
    });

    it('rejects collection without required English name', () => {
      expect(() =>
        validateCollectionInput({
          slug: 'no-en-name',
          name: { bn: 'শুধুমাত্র বাংলা' },
        }),
      ).toThrow(DomainException);
    });

    it('rejects unknown locale keys in collection name or description', () => {
      expect(() =>
        validateCollectionInput({
          slug: 'unsupported-locale',
          name: { en: 'Summer Sale', es: 'Venta de Verano' },
        }),
      ).toThrow(DomainException);
    });

    it('rejects collection name exceeding 120 characters', () => {
      expect(() =>
        validateCollectionInput({
          slug: 'too-long-collection-name',
          name: { en: 'A'.repeat(121) },
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid collection slug pattern', () => {
      expect(() =>
        validateCollectionInput({
          slug: 'Invalid-Slug--DoubleHyphen',
          name: { en: 'Double Hyphen' },
        }),
      ).toThrow(DomainException);
    });

    it('validates collection patch and rejects empty patch', () => {
      expect(() => validateCollectionPatchInput({})).toThrow(DomainException);

      const patch = validateCollectionPatchInput({
        status: 'published',
      });
      expect(patch.status).toBe('published');
    });

    describe('Collection Products Membership Validation (Cap 500)', () => {
      it('accepts valid collection products array with distinct product IDs', () => {
        const id1 = randomUUID();
        const id2 = randomUUID();
        const valid = validateCollectionProductsInput({
          items: [
            { productId: id1, sortOrder: 1 },
            { productId: id2, sortOrder: 2 },
          ],
        });
        expect(valid.items).toHaveLength(2);
        expect(valid.items[0].productId).toBe(id1);
        expect(valid.items[1].productId).toBe(id2);
      });

      it('rejects duplicate product IDs in membership array', () => {
        const duplicateId = randomUUID();
        expect(() =>
          validateCollectionProductsInput({
            items: [
              { productId: duplicateId, sortOrder: 1 },
              { productId: duplicateId, sortOrder: 2 },
            ],
          }),
        ).toThrow(DomainException);
      });

      it('rejects membership array exceeding 500 products', () => {
        const items = Array.from({ length: 501 }, (_, i) => ({
          productId: randomUUID(),
          sortOrder: i + 1,
        }));
        expect(() => validateCollectionProductsInput({ items })).toThrow(
          DomainException,
        );
      });

      it('rejects negative or non-integer sortOrder', () => {
        expect(() =>
          validateCollectionProductsInput({
            items: [{ productId: randomUUID(), sortOrder: -1 }],
          }),
        ).toThrow(DomainException);

        expect(() =>
          validateCollectionProductsInput({
            items: [{ productId: randomUUID(), sortOrder: 1.5 }],
          }),
        ).toThrow(DomainException);
      });
    });
  });

  describe('3. Tag DTO Validation', () => {
    it('accepts valid tag input with bilingual labels', () => {
      const valid = validateTagInput({
        slug: 'pure-silk',
        label: { en: 'Pure Silk', bn: 'খাঁটি রেশম' },
      });
      expect(valid.slug).toBe('pure-silk');
      expect(valid.label.en).toBe('Pure Silk');
      expect(valid.label.bn).toBe('খাঁটি রেশম');
    });

    it('rejects tag without English label', () => {
      expect(() =>
        validateTagInput({
          slug: 'no-en-tag',
          label: { bn: 'বাংলা ট্যাগ' },
        }),
      ).toThrow(DomainException);
    });

    it('rejects tag label exceeding 100 characters', () => {
      expect(() =>
        validateTagInput({
          slug: 'too-long-tag-label',
          label: { en: 'A'.repeat(101) },
        }),
      ).toThrow(DomainException);
    });

    it('validates tag patch input', () => {
      expect(() => validateTagPatchInput({})).toThrow(DomainException);
      const patch = validateTagPatchInput({
        label: { en: 'Organic Cotton' },
      });
      expect(patch.label?.en).toBe('Organic Cotton');
    });
  });

  describe('4. Product Links DTO Validation (Cap 16, Kind, No Self-Links)', () => {
    const mainProductId = randomUUID();

    it('accepts valid links input with related and complementary kinds up to 16 links', () => {
      const target1 = randomUUID();
      const target2 = randomUUID();
      const valid = validateProductLinksInput(
        {
          items: [
            { relatedProductId: target1, kind: 'related', sortOrder: 1 },
            { relatedProductId: target2, kind: 'complementary', sortOrder: 2 },
          ],
        },
        mainProductId,
      );
      expect(valid.items).toHaveLength(2);
      expect(valid.items[0].kind).toBe('related');
      expect(valid.items[1].kind).toBe('complementary');
    });

    it('prohibits self-linking (relatedProductId === productId)', () => {
      expect(() =>
        validateProductLinksInput(
          {
            items: [
              {
                relatedProductId: mainProductId,
                kind: 'related',
                sortOrder: 1,
              },
            ],
          },
          mainProductId,
        ),
      ).toThrow(DomainException);
    });

    it('rejects duplicate (relatedProductId, kind) link pairs', () => {
      const target = randomUUID();
      expect(() =>
        validateProductLinksInput(
          {
            items: [
              { relatedProductId: target, kind: 'related', sortOrder: 1 },
              { relatedProductId: target, kind: 'related', sortOrder: 2 },
            ],
          },
          mainProductId,
        ),
      ).toThrow(DomainException);
    });

    it('allows same relatedProductId with different kinds (related and complementary)', () => {
      const target = randomUUID();
      const valid = validateProductLinksInput(
        {
          items: [
            { relatedProductId: target, kind: 'related', sortOrder: 1 },
            { relatedProductId: target, kind: 'complementary', sortOrder: 2 },
          ],
        },
        mainProductId,
      );
      expect(valid.items).toHaveLength(2);
    });

    it('rejects product links array exceeding 16 links', () => {
      const items = Array.from({ length: 17 }, (_, i) => ({
        relatedProductId: randomUUID(),
        kind: 'related' as const,
        sortOrder: i + 1,
      }));
      expect(() => validateProductLinksInput({ items }, mainProductId)).toThrow(
        DomainException,
      );
    });

    it('rejects unknown link kind', () => {
      expect(() =>
        validateProductLinksInput(
          {
            items: [
              {
                relatedProductId: randomUUID(),
                kind: 'upsell' as any,
                sortOrder: 1,
              },
            ],
          },
          mainProductId,
        ),
      ).toThrow(DomainException);
    });
  });

  describe('5. Concurrency ETag Generation Invariants', () => {
    it('produces deterministic strong state ETags for identical state objects regardless of key ordering', () => {
      const id = randomUUID();
      const etag1 = etagService.computeStateETag('brand', id, {
        name: 'Brand A',
        slug: 'brand-a',
        status: 'active',
      });
      const etag2 = etagService.computeStateETag('brand', id, {
        status: 'active',
        slug: 'brand-a',
        name: 'Brand A',
      });
      expect(etag1).toBe(etag2);
      expect(etag1.startsWith('"')).toBe(true);
      expect(etag1.endsWith('"')).toBe(true);
    });

    it('produces distinct state ETags when any property changes', () => {
      const id = randomUUID();
      const etag1 = etagService.computeStateETag('collection', id, {
        slug: 'summer-sale',
        status: 'draft',
      });
      const etag2 = etagService.computeStateETag('collection', id, {
        slug: 'summer-sale',
        status: 'published',
      });
      expect(etag1).not.toBe(etag2);
    });

    it('produces distinct revision ETags for incremented product revisions', () => {
      const productId = randomUUID();
      const rev1ETag = etagService.computeRevisionETag('product', productId, 1);
      const rev2ETag = etagService.computeRevisionETag('product', productId, 2);
      expect(rev1ETag).not.toBe(rev2ETag);
    });
  });
});
