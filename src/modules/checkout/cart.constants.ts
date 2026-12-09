export const CART_CONSTANTS = {
  MAX_CART_LINES: 50,
  MIN_ITEM_QUANTITY: 1,
  MAX_ITEM_QUANTITY: 100,
  CART_EXPIRY_DAYS: 30,
  CART_EXPIRY_SECONDS: 30 * 24 * 60 * 60, // 2,592,000s
  GUEST_TOKEN_BYTES: 32,
  COOKIE_NAMES: {
    secureGuestCart: '__Secure-cm_guest_cart',
    insecureGuestCart: 'cm_guest_cart',
  },
  DEFAULT_CURRENCY: 'BDT' as const,
  DEFAULT_REVISION: 1,
  STATUS: {
    ACTIVE: 'active' as const,
    CONVERTED: 'converted' as const,
    MERGED: 'merged' as const,
    ABANDONED: 'abandoned' as const,
  },
  WARNINGS: {
    QUANTITY_CAPPED_MAX: 'QUANTITY_CAPPED_MAX' as const,
    CART_LINE_LIMIT_EXCEEDED: 'CART_LINE_LIMIT_EXCEEDED' as const,
    VARIANT_UNAVAILABLE: 'VARIANT_UNAVAILABLE' as const,
    OUT_OF_STOCK: 'OUT_OF_STOCK' as const,
    INSUFFICIENT_STOCK: 'INSUFFICIENT_STOCK' as const,
    SOME_ITEMS_UNAVAILABLE: 'SOME_ITEMS_UNAVAILABLE' as const,
    SOME_ITEMS_OUT_OF_STOCK: 'SOME_ITEMS_OUT_OF_STOCK' as const,
    SOME_ITEMS_INSUFFICIENT_STOCK: 'SOME_ITEMS_INSUFFICIENT_STOCK' as const,
  },
} as const;

export const ALLOWED_CART_ITEM_PUT_FIELDS = new Set(['quantity']);
