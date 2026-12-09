export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const PERCENTAGE_REGEX = /^(0|[1-9]\d*)(\.\d{1,4})?$/;

export const TRIGGER_TYPES = ['automatic', 'coupon'] as const;
export const BENEFIT_TYPES = [
  'fixed',
  'percentage',
  'free_delivery',
  'quantity_tier',
] as const;
export const TARGET_SCOPES = ['all', 'selected'] as const;
export const DELIVERY_POLICIES = [
  'none',
  'eligible_items',
  'whole_order',
] as const;
export const PROMOTION_STATUSES = [
  'draft',
  'active',
  'paused',
  'archived',
] as const;
export const TARGET_KINDS = ['product', 'category', 'collection'] as const;
export const COUPON_STATUSES = ['active', 'paused', 'archived'] as const;
export const CUSTOMER_SCOPES = ['all_registered', 'selected'] as const;
export const CLAIM_STATUSES = ['reserved', 'redeemed', 'released'] as const;

export const COUPON_CODE_REGEX = /^[A-Z0-9_-]{1,64}$/;

export const PRICING_CONSTANTS = {
  MAX_NAME_LENGTH: 160,
  MAX_TARGETS: 100,
  MAX_CART_LINES: 50,
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,
  MIN_TARGET_PRIORITY: 0,
  MAX_TARGET_PRIORITY: 1000,
  MAX_TIERS: 10,
  MAX_COUPON_CODE_LENGTH: 64,
  MAX_COUPON_CUSTOMERS: 500,
  DEFAULT_PER_CUSTOMER_LIMIT: 1,
  CLAIM_EXPIRY_MINUTES: 10,
  DEFAULT_STATUS: 'draft' as const,
  DEFAULT_COUPON_STATUS: 'active' as const,
  DEFAULT_CUSTOMER_SCOPE: 'all_registered' as const,
  DEFAULT_TRIGGER_TYPE: 'automatic' as const,
  DEFAULT_TARGET_SCOPE: 'all' as const,
  DEFAULT_DELIVERY_POLICY: 'none' as const,
  DEFAULT_MIN_SUBTOTAL_MINOR: '0',
  DEFAULT_MIN_QUANTITY: 1,
  DEFAULT_PRIORITY: 0,
  DEFAULT_STACKABLE: false,
  DEFAULT_RULE_VERSION: 1,
} as const;
