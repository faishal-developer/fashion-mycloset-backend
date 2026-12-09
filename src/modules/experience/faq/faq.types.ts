export interface FaqCategory {
  id: string;
  slug: string;
  name: {
    en: string;
    bn: string;
  };
  description?: {
    en: string;
    bn: string;
  };
  sortOrder: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FaqItem {
  id: string;
  categoryId: string;
  question: {
    en: string;
    bn: string;
  };
  answer: {
    en: string;
    bn: string;
  };
  sortOrder: number;
  status: 'draft' | 'published' | 'archived';
  relatedProductId?: string;
  relatedCategoryId?: string;
  seoTitle?: {
    en?: string;
    bn?: string;
  };
  seoDescription?: {
    en?: string;
    bn?: string;
  };
  slug?: string;
  adminNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FaqManagementPayload {
  categories: FaqCategory[];
  items: FaqItem[];
  lastModifiedAt: string;
  modifiedByStaffId?: string;
}

