export interface CreateFaqCategoryDto {
  slug: string;
  name: {
    en: string;
    bn: string;
  };
  description?: {
    en: string;
    bn: string;
  };
  sortOrder?: number;
  enabled?: boolean;
}

export interface UpdateFaqCategoryDto {
  slug?: string;
  name?: {
    en?: string;
    bn?: string;
  };
  description?: {
    en?: string;
    bn?: string;
  };
  sortOrder?: number;
  enabled?: boolean;
}

export interface CreateFaqItemDto {
  categoryId: string;
  question: {
    en: string;
    bn: string;
  };
  answer: {
    en: string;
    bn: string;
  };
  sortOrder?: number;
  status?: 'draft' | 'published' | 'archived';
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
}

export interface UpdateFaqItemDto {
  categoryId?: string;
  question?: {
    en?: string;
    bn?: string;
  };
  answer?: {
    en?: string;
    bn?: string;
  };
  sortOrder?: number;
  status?: 'draft' | 'published' | 'archived';
  relatedProductId?: string | null;
  relatedCategoryId?: string | null;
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
}

export interface ReorderFaqItemsDto {
  orderedItemIds: string[];
}

export interface ReorderFaqCategoriesDto {
  orderedCategoryIds: string[];
}

