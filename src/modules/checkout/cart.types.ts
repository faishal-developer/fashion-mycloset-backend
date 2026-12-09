export type CartStatus = 'active' | 'converted' | 'merged' | 'abandoned';

export interface CartRecord {
  id: string;
  customer_id: string | null;
  guest_token_hash: string | null;
  status: CartStatus;
  last_activity_at: string;
  expires_at: string;
  revision: number;
  updated_at: string;
  created_at: string;
}

export interface CartItemRecord {
  id: string;
  cart_id: string;
  variant_id: string;
  quantity: number;
  updated_at: string;
  created_at: string;
}

export interface CartItemPutInput {
  quantity: number;
}

export interface CartItemView {
  variantId: string;
  productId: string;
  categoryId?: string;
  title: string;
  sku: string;
  image: string | null;
  options: Record<string, string>;
  quantity: number;
  unitPriceMinor: string;
  lineSubtotalMinor: string;
  available: boolean;
  warnings: string[];
}

export interface CartView {
  id: string;
  revision: number;
  status: CartStatus;
  items: CartItemView[];
  subtotalMinor: string;
  estimatedDiscountMinor: string;
  currency: 'BDT';
  warnings: string[];
  updatedAt: string;
}

export interface CallerCartContext {
  type: 'customer' | 'guest';
  customerId?: string;
  rawGuestToken?: string;
  guestTokenHash?: string;
  isNewGuestToken?: boolean;
}

export interface VariantSeed {
  id: string;
  productId: string;
  sku: string;
  optionSignature?: string;
  priceMinor: string | number;
  compareAtMinor?: string | number | null;
  weightGrams?: number | null;
  status?: 'active' | 'archived';
  title?: string;
  imageUrl?: string | null;
  categoryId?: string;
}

export interface ProductSeed {
  id: string;
  title: string;
  slug: string;
  status?: 'draft' | 'published' | 'archived';
  categoryId?: string;
}

export interface BalanceSeed {
  variantId: string;
  sellableOnHand: number;
  reservedQuantity: number;
  weightedAverageCost?: string;
}
