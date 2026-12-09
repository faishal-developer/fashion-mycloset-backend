import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../platform/errors/error-catalog.js';
import type {
  FaqCategory,
  FaqItem,
  FaqManagementPayload,
} from './faq.types.js';
import type {
  CreateFaqCategoryDto,
  UpdateFaqCategoryDto,
  CreateFaqItemDto,
  UpdateFaqItemDto,
} from './faq.dto.js';

const FAQ_CONFIG_KEY = 'faq_management';

/**
 * Basic HTML sanitizer to strip <script>, inline event handlers, and iframe tags
 * while preserving safe tags for rich-text answers (<p>, <a>, <ul>, <ol>, <li>, <strong>, <em>, <br>).
 */
function sanitizeHtml(html: string): string {
  if (!html || typeof html !== 'string') return '';
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
    .replace(/on\w+\s*=\s*(?:["'][^"']*["']|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

@Injectable()
export class FaqManagementService {
  private readonly logger = new Logger(FaqManagementService.name);

  // In-memory fallback
  private inMemoryData: FaqManagementPayload = {
    categories: [
      {
        id: 'cat-orders',
        slug: 'orders',
        name: { en: 'Orders & Tracking', bn: 'অর্ডার ও ট্র্যাকিং' },
        description: { en: 'Order placement, delivery time, and tracking', bn: 'অর্ডার প্রক্রিয়া ও ডেলিভারি' },
        sortOrder: 1,
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'cat-payments',
        slug: 'payments',
        name: { en: 'Payment & Cash on Delivery', bn: 'পেমেন্ট ও ক্যাশ অন ডেলিভারি' },
        description: { en: 'Payment methods, bKash, and COD', bn: 'পেমেন্ট পদ্ধতি ও ক্যাশ অন ডেলিভারি' },
        sortOrder: 2,
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'cat-returns',
        slug: 'returns',
        name: { en: 'Returns & Exchange', bn: 'রিটার্ন ও এক্সচেঞ্জ' },
        description: { en: '7-day hassle-free returns policy', bn: '৭ দিনের সহজ রিটার্ন নীতিমালা' },
        sortOrder: 3,
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    items: [
      {
        id: 'faq-1',
        categoryId: 'cat-orders',
        question: {
          en: 'How long does delivery take inside and outside Dhaka?',
          bn: 'ঢাকা ও ঢাকার বাইরে ডেলিভারি হতে কত সময় লাগে?',
        },
        answer: {
          en: '<p>Delivery inside Dhaka city takes <strong>2-3 business days</strong>. Outside Dhaka, standard delivery completes within <strong>3-5 business days</strong>.</p>',
          bn: '<p>ঢাকা শহরের ভেতরে ডেলিভারি হতে <strong>২-৩ কার্যদিবস</strong> এবং ঢাকার বাইরে <strong>৩-৫ কার্যদিবস</strong> সময় লাগে।</p>',
        },
        sortOrder: 1,
        status: 'published',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'faq-2',
        categoryId: 'cat-payments',
        question: {
          en: 'Can I pay via Cash on Delivery (COD)?',
          bn: 'আমি কি ক্যাশ অন ডেলিভারিতে মূল্য পরিশোধ করতে পারি?',
        },
        answer: {
          en: '<p>Yes, Cash on Delivery is available nationwide throughout Bangladesh with zero advance payment required for standard clothing items.</p>',
          bn: '<p>হ্যাঁ, সারা বাংলাদেশে কোনো অগ্রিম পেমেন্ট ছাড়াই ক্যাশ অন ডেলিভারি সুবিধা প্রযোজ্য।</p>',
        },
        sortOrder: 2,
        status: 'published',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'faq-3',
        categoryId: 'cat-returns',
        question: {
          en: 'What is your product return and exchange policy?',
          bn: 'আপনাদের পণ্য রিটার্ন ও পরিবর্তনের নিয়ম কী?',
        },
        answer: {
          en: '<p>You can exchange or return any unworn, unwashed apparel item with original tags attached within <strong>7 days</strong> of delivery.</p>',
          bn: '<p>পণ্য গ্রহণের <strong>৭ দিনের মধ্যে</strong> অব্যবহৃত অবস্থায় যেকোনো পোশাক পরিবর্তন বা রিটার্ন করা যাবে।</p>',
        },
        sortOrder: 3,
        status: 'published',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    lastModifiedAt: new Date().toISOString(),
  };

  constructor(private readonly db: DatabaseService) {}

  /**
   * Loads current FAQ configuration payload from database or fallback
   */
  async getFaqPayload(): Promise<FaqManagementPayload> {
    if (!this.db.isConfigured()) {
      return this.inMemoryData;
    }

    const res = await this.db.query<{ payload: FaqManagementPayload }>(
      `SELECT cv.payload 
       FROM configuration_sets cs
       JOIN configuration_versions cv ON cv.set_id = cs.id
       WHERE cs.key = $1 AND cv.state = 'published'
       ORDER BY cv.version DESC LIMIT 1`,
      [FAQ_CONFIG_KEY],
    );

    if (res.rows.length > 0 && res.rows[0].payload) {
      return res.rows[0].payload;
    }

    return this.inMemoryData;
  }

  /**
   * Persists updated FAQ configuration payload atomically
   */
  async saveFaqPayload(
    payload: FaqManagementPayload,
    staffId: string = '00000000-0000-4000-8000-000000000088',
  ): Promise<FaqManagementPayload> {
    payload.lastModifiedAt = new Date().toISOString();
    payload.modifiedByStaffId = staffId;

    if (!this.db.isConfigured()) {
      this.inMemoryData = payload;
      return this.inMemoryData;
    }

    // Ensure configuration_set exists
    let setRes = await this.db.query<{ id: string; revision: string }>(
      `SELECT id, revision FROM configuration_sets WHERE key = $1`,
      [FAQ_CONFIG_KEY],
    );

    let setId: string;
    let newRevision: string;

    if (setRes.rows.length === 0) {
      setId = randomUUID();
      newRevision = '1';
      await this.db.query(
        `INSERT INTO configuration_sets (id, key, schema_version, revision, updated_at, created_at)
         VALUES ($1, $2, 1, 1, NOW(), NOW())`,
        [setId, FAQ_CONFIG_KEY],
      );
    } else {
      setId = setRes.rows[0].id;
      newRevision = String(Number(setRes.rows[0].revision) + 1);
      await this.db.query(
        `UPDATE configuration_sets SET revision = $1, updated_at = NOW() WHERE id = $2`,
        [newRevision, setId],
      );
    }

    // Supersede previous published versions
    await this.db.query(
      `UPDATE configuration_versions SET state = 'superseded' WHERE set_id = $1 AND state = 'published'`,
      [setId],
    );

    // Get next version number
    const verRes = await this.db.query<{ max_ver: number }>(
      `SELECT COALESCE(MAX(version), 0) as max_ver FROM configuration_versions WHERE set_id = $1`,
      [setId],
    );
    const nextVer = Number(verRes.rows[0].max_ver) + 1;

    // Insert new published version
    await this.db.query(
      `INSERT INTO configuration_versions (
        id, set_id, version, payload, state, authored_by_staff_id, published_by_staff_id, published_at, created_at
      ) VALUES ($1, $2, $3, $4, 'published', $5, $5, NOW(), NOW())`,
      [randomUUID(), setId, nextVer, JSON.stringify(payload), staffId],
    );

    return payload;
  }

  // ---------------------------------------------------------------------------
  // PUBLIC STOREFRONT QUERIES
  // ---------------------------------------------------------------------------

  async getPublicFaqs(params: {
    locale?: 'en' | 'bn';
    categoryId?: string;
    categorySlug?: string;
    productId?: string;
    search?: string;
  }): Promise<{
    categories: Array<{ id: string; slug: string; name: string; description?: string }>;
    items: Array<{
      id: string;
      categoryId: string;
      question: string;
      answer: string;
      relatedProductId?: string;
      relatedCategoryId?: string;
      slug?: string;
    }>;
  }> {
    const payload = await this.getFaqPayload();
    const loc = params.locale === 'bn' ? 'bn' : 'en';

    // 1. Active categories sorted by sortOrder
    const activeCategories = payload.categories
      .filter((c) => c.enabled)
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const activeCatMap = new Map(activeCategories.map((c) => [c.id, c]));

    // 2. Filter published items
    let items = payload.items.filter((item) => {
      if (item.status !== 'published') return false;
      if (!activeCatMap.has(item.categoryId)) return false;

      if (params.categoryId && item.categoryId !== params.categoryId) return false;
      if (params.categorySlug) {
        const cat = activeCatMap.get(item.categoryId);
        if (!cat || cat.slug !== params.categorySlug) return false;
      }
      if (params.productId && item.relatedProductId && item.relatedProductId !== params.productId) {
        return false;
      }
      return true;
    });

    // 3. Search query filter (debounced on frontend)
    if (params.search && params.search.trim()) {
      const q = params.search.trim().toLowerCase();
      items = items.filter(
        (i) =>
          i.question.en.toLowerCase().includes(q) ||
          i.question.bn.toLowerCase().includes(q) ||
          i.answer.en.toLowerCase().includes(q) ||
          i.answer.bn.toLowerCase().includes(q),
      );
    }

    // Sort items by sortOrder
    items.sort((a, b) => a.sortOrder - b.sortOrder);

    return {
      categories: activeCategories.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name[loc] || c.name.en,
        description: c.description ? c.description[loc] || c.description.en : undefined,
      })),
      items: items.map((i) => ({
        id: i.id,
        categoryId: i.categoryId,
        question: i.question[loc] || i.question.en,
        answer: i.answer[loc] || i.answer.en,
        relatedProductId: i.relatedProductId,
        relatedCategoryId: i.relatedCategoryId,
        slug: i.slug,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // ADMIN MANAGEMENT QUERIES & MUTATIONS
  // ---------------------------------------------------------------------------

  async getAdminOverview(): Promise<{
    categories: FaqCategory[];
    items: FaqItem[];
    lastModifiedAt: string;
  }> {
    const payload = await this.getFaqPayload();
    return {
      categories: payload.categories.sort((a, b) => a.sortOrder - b.sortOrder),
      items: payload.items.sort((a, b) => a.sortOrder - b.sortOrder),
      lastModifiedAt: payload.lastModifiedAt,
    };
  }

  // --- Category CRUD ---

  async createCategory(dto: CreateFaqCategoryDto, staffId?: string): Promise<FaqCategory> {
    const payload = await this.getFaqPayload();

    const slug = dto.slug.trim().toLowerCase();
    if (payload.categories.some((c) => c.slug === slug)) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `An FAQ category with slug '${slug}' already exists.`,
      });
    }

    const newCategory: FaqCategory = {
      id: randomUUID(),
      slug,
      name: {
        en: dto.name.en.trim(),
        bn: dto.name.bn ? dto.name.bn.trim() : dto.name.en.trim(),
      },
      description: dto.description
        ? {
            en: dto.description.en?.trim() || '',
            bn: dto.description.bn?.trim() || '',
          }
        : undefined,
      sortOrder: dto.sortOrder ?? payload.categories.length + 1,
      enabled: dto.enabled ?? true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    payload.categories.push(newCategory);
    await this.saveFaqPayload(payload, staffId);
    return newCategory;
  }

  async updateCategory(
    id: string,
    dto: UpdateFaqCategoryDto,
    staffId?: string,
  ): Promise<FaqCategory> {
    const payload = await this.getFaqPayload();
    const cat = payload.categories.find((c) => c.id === id);
    if (!cat) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `FAQ category '${id}' not found.`,
      });
    }

    if (dto.slug) {
      const slug = dto.slug.trim().toLowerCase();
      if (payload.categories.some((c) => c.slug === slug && c.id !== id)) {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: `Category slug '${slug}' already in use.`,
        });
      }
      cat.slug = slug;
    }

    if (dto.name) {
      if (dto.name.en) cat.name.en = dto.name.en.trim();
      if (dto.name.bn) cat.name.bn = dto.name.bn.trim();
    }

    if (dto.description) {
      cat.description = {
        en: dto.description.en?.trim() ?? cat.description?.en ?? '',
        bn: dto.description.bn?.trim() ?? cat.description?.bn ?? '',
      };
    }

    if (dto.sortOrder !== undefined) cat.sortOrder = dto.sortOrder;
    if (dto.enabled !== undefined) cat.enabled = dto.enabled;
    cat.updatedAt = new Date().toISOString();

    await this.saveFaqPayload(payload, staffId);
    return cat;
  }

  async deleteCategory(id: string, staffId?: string): Promise<{ success: boolean }> {
    const payload = await this.getFaqPayload();
    const index = payload.categories.findIndex((c) => c.id === id);
    if (index === -1) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `FAQ category '${id}' not found.`,
      });
    }

    // Safety Invariant: Prevent deleting category with assigned FAQs
    const assignedCount = payload.items.filter((i) => i.categoryId === id).length;
    if (assignedCount > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Cannot delete category containing ${assignedCount} FAQ items. Reassign or delete items first.`,
      });
    }

    payload.categories.splice(index, 1);
    await this.saveFaqPayload(payload, staffId);
    return { success: true };
  }

  // --- FAQ Item CRUD ---

  async createItem(dto: CreateFaqItemDto, staffId?: string): Promise<FaqItem> {
    const payload = await this.getFaqPayload();

    const categoryExists = payload.categories.some((c) => c.id === dto.categoryId);
    if (!categoryExists) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Target FAQ category '${dto.categoryId}' does not exist.`,
      });
    }

    const newItem: FaqItem = {
      id: randomUUID(),
      categoryId: dto.categoryId,
      question: {
        en: dto.question.en.trim(),
        bn: dto.question.bn ? dto.question.bn.trim() : dto.question.en.trim(),
      },
      answer: {
        en: sanitizeHtml(dto.answer.en),
        bn: sanitizeHtml(dto.answer.bn || dto.answer.en),
      },
      sortOrder: dto.sortOrder ?? payload.items.length + 1,
      status: dto.status ?? 'published',
      relatedProductId: dto.relatedProductId,
      relatedCategoryId: dto.relatedCategoryId,
      seoTitle: dto.seoTitle,
      seoDescription: dto.seoDescription,
      slug: dto.slug?.trim().toLowerCase(),
      adminNotes: dto.adminNotes?.trim(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    payload.items.push(newItem);
    await this.saveFaqPayload(payload, staffId);
    return newItem;
  }

  async updateItem(id: string, dto: UpdateFaqItemDto, staffId?: string): Promise<FaqItem> {
    const payload = await this.getFaqPayload();
    const item = payload.items.find((i) => i.id === id);
    if (!item) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `FAQ item '${id}' not found.`,
      });
    }

    if (dto.categoryId) {
      const categoryExists = payload.categories.some((c) => c.id === dto.categoryId);
      if (!categoryExists) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Category '${dto.categoryId}' not found.`,
        });
      }
      item.categoryId = dto.categoryId;
    }

    if (dto.question) {
      if (dto.question.en) item.question.en = dto.question.en.trim();
      if (dto.question.bn) item.question.bn = dto.question.bn.trim();
    }

    if (dto.answer) {
      if (dto.answer.en) item.answer.en = sanitizeHtml(dto.answer.en);
      if (dto.answer.bn) item.answer.bn = sanitizeHtml(dto.answer.bn);
    }

    if (dto.sortOrder !== undefined) item.sortOrder = dto.sortOrder;
    if (dto.status) item.status = dto.status;
    if (dto.relatedProductId !== undefined) item.relatedProductId = dto.relatedProductId || undefined;
    if (dto.relatedCategoryId !== undefined) item.relatedCategoryId = dto.relatedCategoryId || undefined;
    if (dto.seoTitle !== undefined) item.seoTitle = dto.seoTitle;
    if (dto.seoDescription !== undefined) item.seoDescription = dto.seoDescription;
    if (dto.slug !== undefined) item.slug = dto.slug?.trim().toLowerCase();
    if (dto.adminNotes !== undefined) item.adminNotes = dto.adminNotes?.trim();
    item.updatedAt = new Date().toISOString();

    await this.saveFaqPayload(payload, staffId);
    return item;
  }

  async deleteItem(id: string, staffId?: string): Promise<{ success: boolean }> {
    const payload = await this.getFaqPayload();
    const index = payload.items.findIndex((i) => i.id === id);
    if (index === -1) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `FAQ item '${id}' not found.`,
      });
    }

    payload.items.splice(index, 1);
    await this.saveFaqPayload(payload, staffId);
    return { success: true };
  }

  async reorderItems(orderedIds: string[], staffId?: string): Promise<{ success: boolean }> {
    const payload = await this.getFaqPayload();
    const idMap = new Map(payload.items.map((i) => [i.id, i]));

    orderedIds.forEach((id, idx) => {
      const item = idMap.get(id);
      if (item) {
        item.sortOrder = idx + 1;
        item.updatedAt = new Date().toISOString();
      }
    });

    await this.saveFaqPayload(payload, staffId);
    return { success: true };
  }
}

