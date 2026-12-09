/**
 * Category Domain Constants
 * References:
 * - BRD.md § 2 (Four primary categories, three-level max depth)
 * - API SPECIFICATION.md §§ 4.1, 8.1, 8.2, 15.3 (categories schema & routes)
 * - TECHNICAL SPECIFICATION.md § 7.1
 * - ADR-010 (Four editable category identities)
 */

export const ROOT_CATEGORY_KEYS = [
  'clothing',
  'bags',
  'baby-products',
  'jewellery-imitation-gold',
] as const;

export type RootCategoryKey = (typeof ROOT_CATEGORY_KEYS)[number];

export interface RootCategoryDefinition {
  readonly rootKey: RootCategoryKey;
  readonly slug: string;
  readonly name: { readonly en: string; readonly bn: string };
  readonly description: { readonly en: string; readonly bn: string };
  readonly seo: {
    readonly en: { readonly title: string; readonly description: string };
    readonly bn: { readonly title: string; readonly description: string };
  };
  readonly sortOrder: number;
}

export const CANONICAL_ROOT_CATEGORIES: readonly RootCategoryDefinition[] = [
  {
    rootKey: 'clothing',
    slug: 'clothing',
    name: { en: 'Clothing', bn: 'পোশাক' },
    description: {
      en: 'Clothing collections for men, women, and children',
      bn: 'পুরুষ, মহিলা ও শিশুদের পোশাক সংগ্রহ',
    },
    seo: {
      en: {
        title: 'Clothing Online Store',
        description: 'Shop quality clothing collections',
      },
      bn: {
        title: 'অনলাইন পোশাক স্টোর',
        description: 'গুণমানসম্পন্ন পোশাক সংগ্রহ কিনুন',
      },
    },
    sortOrder: 1,
  },
  {
    rootKey: 'bags',
    slug: 'bags',
    name: { en: 'Bags', bn: 'ব্যাগ' },
    description: {
      en: 'Handbags, backpacks, and leather accessories',
      bn: 'হ্যান্ডব্যাগ, ব্যাকপ্যাক এবং চামড়ার আনুষাঙ্গিক',
    },
    seo: {
      en: {
        title: 'Bags & Accessories Online',
        description: 'Explore modern bags and backpacks',
      },
      bn: {
        title: 'অনলাইন ব্যাগ ও আনুষাঙ্গিক',
        description: 'আধুনিক ব্যাগ এবং ব্যাকপ্যাক দেখুন',
      },
    },
    sortOrder: 2,
  },
  {
    rootKey: 'baby-products',
    slug: 'baby-products',
    name: { en: 'Baby Products', bn: 'শিশু পণ্য' },
    description: {
      en: 'Essentials, care products, and clothing for babies and toddlers',
      bn: 'শিশুদের প্রয়োজনীয় যত্ন সামগ্রী ও পোশাক',
    },
    seo: {
      en: {
        title: 'Baby Products Online Store',
        description: 'Shop safe and quality baby essentials',
      },
      bn: {
        title: 'অনলাইন শিশু পণ্য স্টোর',
        description: 'নিরাপদ ও নির্ভরযোগ্য শিশু সামগ্রী কিনুন',
      },
    },
    sortOrder: 3,
  },
  {
    rootKey: 'jewellery-imitation-gold',
    slug: 'jewellery-imitation-gold',
    name: { en: 'Jewellery & Imitation Gold', bn: 'জুয়েলারি ও ইমিটেশন গোল্ড' },
    description: {
      en: 'Exquisite jewellery and imitation gold ornaments for all occasions',
      bn: 'সকল অনুষ্ঠানের জন্য চমৎকার জুয়েলারি ও ইমিটেশন গোল্ড অলঙ্কার',
    },
    seo: {
      en: {
        title: 'Jewellery & Imitation Gold Online',
        description: 'Shop stunning jewellery and ornaments',
      },
      bn: {
        title: 'অনলাইন জুয়েলারি ও ইমিটেশন গোল্ড',
        description: 'চমৎকার জুয়েলারি অলঙ্কার কিনুন',
      },
    },
    sortOrder: 4,
  },
];

export const MAX_CATEGORY_TREE_DEPTH = 3;

/**
 * 32-bit integer advisory lock key for serializing category tree restructuring
 * in PostgreSQL via pg_advisory_xact_lock.
 */
export const CATEGORY_TREE_ADVISORY_LOCK_KEY = 400101;

export const DEFAULT_PUBLIC_CHILDREN_LIMIT = 20;
export const MAX_PUBLIC_CHILDREN_LIMIT = 48;

export const DEFAULT_ADMIN_CATEGORY_LIMIT = 50;
export const MAX_ADMIN_CATEGORY_LIMIT = 100;

export const MAX_ADMIN_TREE_CAP = 500;
