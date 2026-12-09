import type {
  TRIGGER_TYPES,
  BENEFIT_TYPES,
  TARGET_SCOPES,
  DELIVERY_POLICIES,
  PROMOTION_STATUSES,
  TARGET_KINDS,
  COUPON_STATUSES,
  CUSTOMER_SCOPES,
  CLAIM_STATUSES,
} from './pricing.constants.js';

export type TriggerType = (typeof TRIGGER_TYPES)[number];
export type BenefitType = (typeof BENEFIT_TYPES)[number];
export type TargetScope = (typeof TARGET_SCOPES)[number];
export type DeliveryPolicy = (typeof DELIVERY_POLICIES)[number];
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];
export type TargetKind = (typeof TARGET_KINDS)[number];
export type CouponStatus = (typeof COUPON_STATUSES)[number];
export type CustomerScope = (typeof CUSTOMER_SCOPES)[number];
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export interface TargetInput {
  kind: TargetKind;
  targetId: string;
  priority?: number;
}

export interface PromotionTierInput {
  minQuantity: number;
  benefitType: 'fixed' | 'percentage';
  amountMinor?: string;
  percentage?: string;
}

export interface PromotionInput {
  name: string;
  triggerType: TriggerType;
  benefitType: BenefitType;
  startsAt: string;
  endsAt?: string | null;
  amountMinor?: string | null;
  percentage?: string | null;
  minSubtotalMinor?: string;
  minQuantity?: number;
  maxDiscountMinor?: string | null;
  targetScope?: TargetScope;
  targets?: TargetInput[];
  tiers?: PromotionTierInput[];
  deliveryPolicy?: DeliveryPolicy;
  stackingGroup?: string | null;
  stackable?: boolean;
  priority?: number;
  status?: PromotionStatus;
}

export interface PromotionPatchInput {
  name?: string;
  triggerType?: TriggerType;
  benefitType?: BenefitType;
  startsAt?: string;
  endsAt?: string | null;
  amountMinor?: string | null;
  percentage?: string | null;
  minSubtotalMinor?: string;
  minQuantity?: number;
  maxDiscountMinor?: string | null;
  targetScope?: TargetScope;
  targets?: TargetInput[];
  tiers?: PromotionTierInput[];
  deliveryPolicy?: DeliveryPolicy;
  stackingGroup?: string | null;
  stackable?: boolean;
  priority?: number;
  status?: PromotionStatus;
}

export interface PromotionQuery {
  limit?: number;
  cursor?: string;
  triggerType?: TriggerType;
  status?: PromotionStatus;
}

export interface PromotionTargetRecord {
  id: string;
  promotion_id: string;
  product_id: string | null;
  category_id: string | null;
  collection_id: string | null;
  created_at: string | Date;
}

export interface PromotionTargetView {
  id: string;
  promotionId: string;
  kind: TargetKind;
  targetId: string;
  createdAt: string;
}

export interface PromotionRecord {
  id: string;
  name: string;
  trigger_type: TriggerType;
  benefit_type: BenefitType;
  amount_minor: string | null;
  percentage: string | null;
  min_subtotal_minor: string;
  min_quantity: number;
  max_discount_minor: string | null;
  target_scope: TargetScope;
  delivery_policy: DeliveryPolicy;
  stacking_group: string | null;
  stackable: boolean;
  priority: number;
  starts_at: string | Date;
  ends_at: string | Date | null;
  rule_version: number;
  status: PromotionStatus;
  updated_at: string | Date;
  created_at: string | Date;
}

export interface PromotionTierRecord {
  id: string;
  promotion_id: string;
  min_quantity: number;
  benefit_type: 'fixed' | 'percentage';
  amount_minor: string | null;
  percentage: string | null;
  created_at: string | Date;
}

export interface PromotionTierView {
  id: string;
  promotionId: string;
  minQuantity: number;
  benefitType: 'fixed' | 'percentage';
  amountMinor: string | null;
  percentage: string | null;
  createdAt: string;
}

export interface PromotionView {
  id: string;
  name: string;
  triggerType: TriggerType;
  benefitType: BenefitType;
  startsAt: string;
  endsAt: string | null;
  amountMinor: string | null;
  percentage: string | null;
  minSubtotalMinor: string;
  minQuantity: number;
  maxDiscountMinor: string | null;
  targetScope: TargetScope;
  targets: PromotionTargetView[];
  tiers?: PromotionTierView[];
  deliveryPolicy: DeliveryPolicy;
  stackingGroup: string | null;
  stackable: boolean;
  priority: number;
  ruleVersion: number;
  status: PromotionStatus;
  updatedAt: string;
  createdAt: string;
}

/**
 * Line item presented to pricing calculation engine.
 */
export interface PricingLineItem {
  id: string;
  lineNumber?: number;
  variantId: string;
  productId: string;
  categoryId: string;
  collectionIds?: string[];
  unitPriceMinor: string | bigint;
  quantity: number;
  weightGrams?: number | null;
}

export interface PricingContext {
  now?: Date;
  customerId?: string | null;
}

export interface LineDiscountAllocation {
  lineId: string;
  lineNumber: number;
  variantId?: string;
  quantity?: number;
  unitPriceMinor?: string;
  lineSubtotalMinor: string;
  discountMinor: string;
  lineTotalMinor: string;
  appliedPromotionIds: string[];
}

export interface AppliedPromotionSnapshot {
  promotionId: string;
  name: string;
  triggerType: TriggerType;
  benefitType: BenefitType;
  discountMinor: string;
  ruleVersion: number;
  tierApplied?: {
    minQuantity: number;
    benefitType: 'fixed' | 'percentage';
  };
}

export interface PricingCalculationResult {
  subtotalMinor: string;
  discountMinor: string;
  netTotalMinor: string;
  appliedPromotions: AppliedPromotionSnapshot[];
  lineAllocations: LineDiscountAllocation[];
}

export interface PromotionPreviewItem {
  variantId: string;
  quantity: number;
}

export interface PromotionPreviewInput {
  items: PromotionPreviewItem[];
  deliveryZoneId: string;
  deliveryRateId?: string;
  customerId?: string | null;
  couponCode?: string | null;
  proposedPromotion?: PromotionInput;
}

export interface DeliveryPricingBreakdown {
  zoneId: string;
  rateId: string;
  methodCode: string;
  baseMinor: string;
  weightChargeMinor: string;
  codFeeMinor: string;
  billableKg: number;
  waivedByPolicy: 'none' | 'eligible_items' | 'whole_order' | 'threshold';
}

export interface PricingPreview {
  previewOnly: true;
  subtotalMinor: string;
  discountMinor: string;
  merchandiseTotalMinor: string;
  deliveryChargeMinor: string;
  deliveryDetails: DeliveryPricingBreakdown;
  taxMinor: string;
  netPayableMinor: string;
  appliedPromotions: AppliedPromotionSnapshot[];
  lineAllocations: LineDiscountAllocation[];
  ruleWarnings: string[];
}

export interface CouponRecord {
  id: string;
  promotion_id: string;
  campaign_id: string | null;
  code_normalized: string;
  max_redemptions: number | null;
  per_customer_limit: number;
  customer_scope: CustomerScope;
  expires_at: string | Date | null;
  status: CouponStatus;
  updated_at: string | Date;
  created_at: string | Date;
}

export interface CouponCustomerRecord {
  id: string;
  coupon_id: string;
  customer_id: string;
  created_at: string | Date;
}

export interface CouponClaimRecord {
  id: string;
  coupon_id: string;
  customer_id: string;
  checkout_id: string;
  order_id: string | null;
  status: ClaimStatus;
  expires_at: string | Date;
  redeemed_at: string | Date | null;
  released_at: string | Date | null;
  created_at: string | Date;
}

export interface CouponInput {
  promotionId: string;
  code: string;
  campaignId?: string | null;
  maxRedemptions?: number | null;
  perCustomerLimit?: number;
  customerScope?: CustomerScope;
  customerIds?: string[];
  expiresAt?: string | null;
  status?: CouponStatus;
}

export interface CouponPatchInput {
  promotionId?: string;
  code?: string;
  campaignId?: string | null;
  maxRedemptions?: number | null;
  perCustomerLimit?: number;
  customerScope?: CustomerScope;
  customerIds?: string[];
  expiresAt?: string | null;
  status?: CouponStatus;
}

export interface CouponQuery {
  limit?: number;
  cursor?: string;
  status?: CouponStatus;
  code?: string;
}

export interface CouponView {
  id: string;
  promotionId: string;
  campaignId: string | null;
  code: string;
  maxRedemptions: number | null;
  perCustomerLimit: number;
  customerScope: CustomerScope;
  customerIds?: string[];
  expiresAt: string | null;
  status: CouponStatus;
  claimedCount: number;
  redeemedCount: number;
  updatedAt: string;
  createdAt: string;
}

export interface CouponEvaluationResult {
  coupon: CouponRecord;
  promotion: PromotionRecord;
  targets: PromotionTargetRecord[];
  tiers: PromotionTierRecord[];
  discountMinor: string;
  savingBigInt: bigint;
  allocations: Map<string, bigint>;
}

export interface CouponClaimResult {
  claimId: string;
  couponId: string;
  customerId: string;
  checkoutId: string;
  status: ClaimStatus;
  expiresAt: string;
}
