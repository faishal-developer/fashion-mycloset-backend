import type { CartView } from './cart.types.js';

export interface CheckoutAddress {
  recipientName: string;
  phone: string;
  countryCode: 'BD';
  district: string;
  area: string;
  addressLine: string;
  districtCode: string;
  areaCode: string;
  email?: string;
}

export interface DirectItemInput {
  variantId: string;
  quantity: number;
}

export interface QuoteInput {
  cartRevision?: string | number;
  directItem?: DirectItemInput;
  shippingAddress: CheckoutAddress;
  billingAddress?: CheckoutAddress;
  deliveryMethodCode: string;
  paymentMethod: 'cod';
  couponCode?: string;
  locale?: string;
}

export interface QuoteItemView {
  variantId: string;
  productId: string;
  title: string;
  sku: string;
  quantity: number;
  unitPriceMinor: string;
  lineSubtotalMinor: string;
}

export interface QuoteDeliveryView {
  methodCode: string;
  zoneCode: string;
  amountMinor: string;
}

export interface QuoteDiscountView {
  code?: string;
  title: string;
  amountMinor: string;
  kind: 'automatic' | 'coupon';
}

export interface QuoteTotalsView {
  subtotalMinor: string;
  discountMinor: string;
  deliveryMinor: string;
  taxMinor: string;
  payableMinor: string;
}

export interface QuoteView {
  checkoutId: string;
  quoteFingerprint: string;
  expiresAt: string;
  cartRevision: string;
  currency: 'BDT';
  items: QuoteItemView[];
  shippingAddress: CheckoutAddress;
  billingAddress?: CheckoutAddress;
  delivery: QuoteDeliveryView;
  discounts: QuoteDiscountView[];
  totals: QuoteTotalsView;
  warnings: string[];
  paymentMethod: 'cod';
  status: 'quoted';
  placement?: {
    requestHash: string;
    placedAt: string;
    orderId: string;
  };
}

export interface CheckoutAttemptRecord {
  id: string;
  cart_id: string | null;
  conversion_session_id: string | null;
  conversion_context: Record<string, unknown>;
  customer_id: string | null;
  guest_subject_hash: string | null;
  idempotency_key: string;
  request_hash: string;
  quoted_total_minor: string | number | bigint;
  quote_snapshot: QuoteView;
  currency: 'BDT';
  status: 'started' | 'quoted' | 'submitted' | 'expired' | 'failed';
  expires_at: string;
  updated_at: string;
  created_at: string;
  initiated_by_staff_id: string | null;
}

export type AgeBand =
  '18_24' | '25_34' | '35_44' | '45_54' | '55_64' | '65_plus' | 'unknown';

export type Gender =
  | 'woman'
  | 'man'
  | 'non_binary'
  | 'another_identity'
  | 'prefer_not_to_say'
  | 'unknown';

export interface DemographicsConsentInput {
  decision: 'grant';
  policyVersion: string;
}

export interface DemographicsInput {
  ageBand: AgeBand;
  gender: Gender;
  consent: DemographicsConsentInput;
}

export interface MarketingConsentInput {
  policyVersion: string;
  decision: 'grant' | 'withdraw';
}

export interface PlaceOrderInput {
  quoteFingerprint: string;
  acceptedTermsVersion: string;
  demographics?: DemographicsInput;
  marketingConsent?: MarketingConsentInput;
  campaignCode?: string;
}

export interface PlacedOrderData {
  orderId: string;
  publicNumber: string;
  checkoutId: string;
  fulfillmentStatus: 'pending';
  paymentStatus: 'pending';
  paymentMethod: 'cod';
  payableMinor: string;
  currency: 'BDT';
  placedAt: string;
  receiptToken: string | null;
}

export interface PlacedOrderEnvelope {
  data: PlacedOrderData;
}

export interface OrderRecord {
  id: string;
  checkout_id: string;
  customer_id: string | null;
  public_number: string;
  placed_as_guest: boolean;
  fulfillment_status:
    | 'pending'
    | 'confirmed'
    | 'processing'
    | 'packed'
    | 'shipped'
    | 'out_for_delivery'
    | 'delivered'
    | 'cancelled'
    | 'failed_delivery'
    | 'partially_returned'
    | 'returned';
  payment_status:
    | 'unpaid'
    | 'pending'
    | 'paid'
    | 'partially_paid'
    | 'partially_refunded'
    | 'refunded'
    | 'failed';
  currency: 'BDT';
  subtotal_minor: string | number | bigint;
  discount_minor: string | number | bigint;
  delivery_minor: string | number | bigint;
  tax_minor: string | number | bigint;
  payable_minor: string | number | bigint;
  cost_basis_snapshot: Record<string, unknown>;
  placed_at: string;
  delivered_at: string | null;
  cancelled_at: string | null;
  revision: string | number | bigint;
  updated_at: string;
  created_at: string;
  guest_access_token_hash: string | null;
  demographic_consent_id: string | null;
  demographic_snapshot: Record<string, unknown>;
}

export interface OrderAddressRecord {
  id: string;
  order_id: string;
  kind: 'shipping' | 'billing';
  recipient_name: string;
  phone_e164: string;
  email: string | null;
  country_code: string;
  district: string;
  area: string;
  postal_code: string | null;
  address_line: string;
  delivery_zone_snapshot: Record<string, unknown>;
  created_at: string;
  district_code: string | null;
  area_code: string | null;
}

export interface OrderItemRecord {
  id: string;
  order_id: string;
  variant_id: string;
  product_id: string;
  category_id: string;
  line_number: number;
  sku_snapshot: string;
  name_snapshot: string;
  options_snapshot: Record<string, unknown>;
  quantity: number;
  unit_price_minor: string | number | bigint;
  line_subtotal_minor: string | number | bigint;
  discount_minor: string | number | bigint;
  tax_minor: string | number | bigint;
  line_total_minor: string | number | bigint;
  unit_cost: string;
  returned_quantity: number;
  created_at: string;
}

export interface OrderDiscountRecord {
  id: string;
  order_id: string;
  order_item_id: string | null;
  promotion_id: string;
  coupon_claim_id: string | null;
  allocation_key: string;
  scope: 'merchandise' | 'delivery';
  amount_minor: string | number | bigint;
  rule_snapshot: Record<string, unknown>;
  created_at: string;
}

export interface OrderStatusEventRecord {
  id: string;
  order_id: string;
  dimension: 'fulfillment' | 'payment' | 'return';
  previous_status: string | null;
  next_status: string;
  reason: string | null;
  actor_staff_id: string | null;
  operation_key: string;
  occurred_at: string;
  created_at: string;
}

export interface AdminQuoteItemInput {
  variantId: string;
  quantity: number;
}

export interface AdminQuoteInput {
  items: AdminQuoteItemInput[];
  shippingAddress: CheckoutAddress;
  deliveryMethodCode: string;
  paymentMethod: 'cod';
  billingAddress?: CheckoutAddress;
  locale?: 'en' | 'bn';
  customerId?: string;
  replacementForReturnId?: string;
}

export interface AdminPlaceOrderInput {
  quoteFingerprint: string;
  acceptedTermsVersion: string;
}
