import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  validateLocalizedText,
  validateLocalizedSeo,
  validateCategoryCreateInput,
  validateCategoryPatchInput,
  validateCategoryArchiveInput,
  validatePublicChildrenQuery,
  validateAdminCategoryQuery,
} from '../../src/modules/catalog/category.dto.js';
import {
  CANONICAL_ROOT_CATEGORIES,
  MAX_CATEGORY_TREE_DEPTH,
  CATEGORY_TREE_ADVISORY_LOCK_KEY,
} from '../../src/modules/catalog/category.constants.js';
import { CategoryService } from '../../src/modules/catalog/category.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('CAT-001: Category Tree & Hierarchy Invariants (Unit Tests)', () => {
  describe('1. Canonical Root Category Constants', () => {
    it('defines exactly four canonical root categories with stable identities', () => {
      expect(CANONICAL_ROOT_CATEGORIES).toHaveLength(4);
      const keys = CANONICAL_ROOT_CATEGORIES.map((c) => c.rootKey);
      expect(keys).toEqual([
        'clothing',
        'bags',
        'baby-products',
        'jewellery-imitation-gold',
      ]);
    });

    it('each root category has non-empty English and Bangla names and slugs', () => {
      for (const root of CANONICAL_ROOT_CATEGORIES) {
        expect(root.name.en).toBeTruthy();
        expect(root.name.bn).toBeTruthy();
        expect(root.slug).toBeTruthy();
        expect(root.description.en).toBeTruthy();
        expect(root.description.bn).toBeTruthy();
        expect(root.sortOrder).toBeGreaterThan(0);
      }
    });

    it('depth limit is set to exactly 3', () => {
      expect(MAX_CATEGORY_TREE_DEPTH).toBe(3);
    });

    it('advisory lock key is defined', () => {
      expect(CATEGORY_TREE_ADVISORY_LOCK_KEY).toBe(400101);
    });
  });

  describe('2. DTO Validation: LocalizedText', () => {
    it('accepts valid bilingual localized text', () => {
      const valid = validateLocalizedText(
        { en: 'Casual Shirts', bn: 'নৈমিত্তিক শার্ট' },
        'name',
        { requiredLocale: 'en', maxLength: 120 },
      );
      expect(valid.en).toBe('Casual Shirts');
      expect(valid.bn).toBe('নৈমিত্তিক শার্ট');
    });

    it('accepts English-only localized text when launch locale is present', () => {
      const valid = validateLocalizedText({ en: 'Casual Shirts' }, 'name', {
        requiredLocale: 'en',
      });
      expect(valid.en).toBe('Casual Shirts');
      expect(valid.bn).toBeUndefined();
    });

    it('rejects non-object value', () => {
      expect(() =>
        validateLocalizedText('Not an object', 'name', {
          requiredLocale: 'en',
        }),
      ).toThrow(DomainException);
    });

    it('rejects unsupported locale keys', () => {
      expect(() =>
        validateLocalizedText({ en: 'Shirts', fr: 'Chemises' }, 'name', {
          requiredLocale: 'en',
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing required launch locale (en)', () => {
      expect(() =>
        validateLocalizedText({ bn: 'পোশাক' }, 'name', {
          requiredLocale: 'en',
        }),
      ).toThrow(DomainException);
    });

    it('rejects empty or whitespace-only text', () => {
      expect(() =>
        validateLocalizedText({ en: '   ' }, 'name', {
          requiredLocale: 'en',
        }),
      ).toThrow(DomainException);
    });

    it('rejects string exceeding maxLength', () => {
      const longStr = 'a'.repeat(121);
      expect(() =>
        validateLocalizedText({ en: longStr }, 'name', {
          requiredLocale: 'en',
          maxLength: 120,
        }),
      ).toThrow(DomainException);
    });
  });

  describe('3. DTO Validation: LocalizedSeo', () => {
    it('accepts valid localized SEO object', () => {
      const seo = validateLocalizedSeo({
        en: {
          title: 'Shirts Online',
          description: 'Best shirts store',
          primaryKeyword: 'shirts',
          secondaryKeywords: ['casual shirts', 'formal shirts'],
        },
      });
      expect(seo.en?.title).toBe('Shirts Online');
      expect(seo.en?.secondaryKeywords).toHaveLength(2);
    });

    it('rejects title exceeding 70 characters', () => {
      expect(() =>
        validateLocalizedSeo({
          en: { title: 'a'.repeat(71) },
        }),
      ).toThrow(DomainException);
    });

    it('rejects description exceeding 180 characters', () => {
      expect(() =>
        validateLocalizedSeo({
          en: { description: 'a'.repeat(181) },
        }),
      ).toThrow(DomainException);
    });

    it('rejects secondaryKeywords exceeding 10 items', () => {
      const items = Array.from({ length: 11 }, (_, i) => `kw${i}`);
      expect(() =>
        validateLocalizedSeo({
          en: { secondaryKeywords: items },
        }),
      ).toThrow(DomainException);
    });
  });

  describe('4. DTO Validation: CategoryCreateInput', () => {
    const parentId = randomUUID();

    it('accepts valid category creation payload', () => {
      const input = {
        parentId,
        slug: 'mens-formal-shirts',
        name: { en: "Men's Formal Shirts", bn: 'পুরুষদের ফরমাল শার্ট' },
        description: { en: 'Premium formal shirts' },
        sortOrder: 5,
      };

      const validated = validateCategoryCreateInput(input);
      expect(validated.parentId).toBe(parentId.toLowerCase());
      expect(validated.slug).toBe('mens-formal-shirts');
      expect(validated.name.en).toBe("Men's Formal Shirts");
      expect(validated.sortOrder).toBe(5);
    });

    it('rejects missing or null parentId (prevents 5th root creation)', () => {
      const input = {
        slug: 'independent-root',
        name: { en: 'Independent Category' },
      };

      expect(() => validateCategoryCreateInput(input)).toThrow(DomainException);
    });

    it('rejects invalid parentId format', () => {
      const input = {
        parentId: 'not-a-valid-uuid',
        slug: 'mens-shirts',
        name: { en: "Men's Shirts" },
      };

      expect(() => validateCategoryCreateInput(input)).toThrow(DomainException);
    });

    it('rejects invalid slug format with spaces or special characters', () => {
      const input = {
        parentId,
        slug: 'Men Shirts!',
        name: { en: "Men's Shirts" },
      };

      expect(() => validateCategoryCreateInput(input)).toThrow(DomainException);
    });

    it('rejects disallowed extra fields (anti-mass-assignment)', () => {
      const input = {
        parentId,
        slug: 'mens-shirts',
        name: { en: "Men's Shirts" },
        rootKey: 'clothing', // Prohibited!
        revision: 99, // Prohibited!
      };

      expect(() => validateCategoryCreateInput(input)).toThrow(DomainException);
    });
  });

  describe('5. DTO Validation: CategoryPatchInput', () => {
    it('accepts valid partial patch payload', () => {
      const input = {
        name: { en: 'Updated Shirts Title' },
        sortOrder: 15,
      };

      const validated = validateCategoryPatchInput(input);
      expect(validated.name?.en).toBe('Updated Shirts Title');
      expect(validated.sortOrder).toBe(15);
    });

    it('rejects null parentId (prevents root reparenting or root detachment)', () => {
      const input = {
        parentId: null,
      };

      expect(() => validateCategoryPatchInput(input)).toThrow(DomainException);
    });

    it('rejects empty patch body', () => {
      expect(() => validateCategoryPatchInput({})).toThrow(DomainException);
    });

    it('rejects disallowed fields in patch', () => {
      const input = {
        name: { en: 'New Name' },
        status: 'archived', // Prohibited in patch; must use /archive route
      };

      expect(() => validateCategoryPatchInput(input)).toThrow(DomainException);
    });
  });

  describe('6. DTO Validation: CategoryArchiveInput', () => {
    it('accepts valid archive reason', () => {
      const validated = validateCategoryArchiveInput({
        reason: 'Seasonal collection discontinued',
      });
      expect(validated.reason).toBe('Seasonal collection discontinued');
    });

    it('rejects missing or empty reason', () => {
      expect(() => validateCategoryArchiveInput({})).toThrow(DomainException);
      expect(() => validateCategoryArchiveInput({ reason: '  ' })).toThrow(
        DomainException,
      );
    });

    it('rejects reason shorter than 3 characters', () => {
      expect(() => validateCategoryArchiveInput({ reason: 'no' })).toThrow(
        DomainException,
      );
    });
  });

  describe('7. Query Validation: Public & Admin Queries', () => {
    it('clamps public children query limit to max 48', () => {
      const query = validatePublicChildrenQuery({ limit: 100, locale: 'bn' });
      expect(query.limit).toBe(48);
      expect(query.locale).toBe('bn');
    });

    it('clamps admin category query limit to max 100', () => {
      const query = validateAdminCategoryQuery({
        limit: 200,
        includeArchived: 'true',
      });
      expect(query.limit).toBe(100);
      expect(query.includeArchived).toBe(true);
    });

    it('validates parentId UUID in admin query', () => {
      const pid = randomUUID();
      const query = validateAdminCategoryQuery({ parentId: pid });
      expect(query.parentId).toBe(pid.toLowerCase());

      expect(() =>
        validateAdminCategoryQuery({ parentId: 'invalid-uuid' }),
      ).toThrow(DomainException);
    });
  });

  describe('8. CategoryService Domain Logic Mocks', () => {
    let service: CategoryService;
    let mockDb: any;
    let mockUow: any;
    let mockEtagService: any;
    let mockCursorService: any;

    beforeEach(() => {
      mockDb = {
        query: vi.fn(),
        getClient: vi.fn(),
      };
      mockUow = {
        execute: vi.fn().mockImplementation((fn) => {
          const ctx = {
            client: {
              query: vi.fn(),
            },
            correlationId: 'test-correlation-id',
            recordAudit: vi.fn(),
            recordOutbox: vi.fn(),
          };
          return fn(ctx);
        }),
      };
      mockEtagService = {
        computeRevisionETag: vi.fn().mockReturnValue('"mock-etag"'),
        validateIfMatch: vi.fn(),
      };
      mockCursorService = {
        encodeCursor: vi.fn().mockReturnValue('mock.cursor'),
        decodeAndValidateCursor: vi.fn(),
      };

      service = new CategoryService(
        mockDb,
        mockUow,
        mockEtagService,
        mockCursorService,
      );
    });

    it('getPublicRoots maps rows to CategoryNode with depth 1 and locale fallback', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [
          {
            id: 'root-1',
            root_key: 'clothing',
            slug: 'clothing',
            name_i18n: { en: 'Clothing', bn: 'পোশাক' },
            sort_order: 1,
            has_children: true,
          },
        ],
      });

      const roots = await service.getPublicRoots('bn');
      expect(roots).toHaveLength(1);
      expect(roots[0].name).toBe('পোশাক');
      expect(roots[0].depth).toBe(1);
      expect(roots[0].rootKey).toBe('clothing');
      expect(roots[0].hasChildren).toBe(true);
    });

    it('createCategory rejects depth > 3', async () => {
      const parentId = randomUUID();
      mockUow.execute.mockImplementationOnce(async (fn: any) => {
        const client = {
          query: vi.fn().mockImplementation(async (sql: string) => {
            if (sql.includes('pg_advisory_xact_lock')) return {};
            if (
              sql.includes(
                'SELECT id, parent_id, root_key, status FROM categories',
              )
            ) {
              // Parent is depth 3 (has parent and grandparent)
              return {
                rows: [
                  {
                    id: parentId,
                    parent_id: 'grandparent-id',
                    root_key: null,
                    status: 'active',
                  },
                ],
              };
            }
            if (
              sql.includes('SELECT parent_id FROM categories WHERE id = $1')
            ) {
              // Grandparent has a parent (so parent is depth 3)
              return {
                rows: [{ parent_id: 'great-grandparent-id' }],
              };
            }
            return { rows: [] };
          }),
        };
        return fn({
          client,
          correlationId: 'c1',
          recordAudit: vi.fn(),
          recordOutbox: vi.fn(),
        });
      });

      await expect(
        service.createCategory(
          {
            parentId,
            slug: 'too-deep-category',
            name: { en: 'Too Deep' },
          },
          { id: 'staff-1', role: 'admin' },
        ),
      ).rejects.toThrow(DomainException);
    });

    it('archiveCategory rejects root categories', async () => {
      const rootId = randomUUID();
      mockUow.execute.mockImplementationOnce(async (fn: any) => {
        const client = {
          query: vi.fn().mockImplementation(async (sql: string) => {
            if (sql.includes('pg_advisory_xact_lock')) return {};
            if (
              sql.includes('SELECT id, parent_id, root_key, slug, name_i18n')
            ) {
              return {
                rows: [
                  {
                    id: rootId,
                    parent_id: null,
                    root_key: 'clothing',
                    status: 'active',
                    revision: 1,
                  },
                ],
              };
            }
            return { rows: [] };
          }),
        };
        return fn({
          client,
          correlationId: 'c1',
          recordAudit: vi.fn(),
          recordOutbox: vi.fn(),
        });
      });

      await expect(
        service.archiveCategory(
          rootId,
          'attempting to archive root',
          '"etag"',
          {
            id: 'staff-1',
            role: 'admin',
          },
        ),
      ).rejects.toThrow(DomainException);
    });
  });
});
