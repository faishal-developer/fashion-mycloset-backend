/**
 * Delivery Domain Types and Contracts
 * Strictly conforming to:
 * - API SPECIFICATION.md §§ 4.1, 4.2, 6.5, 8.4
 * - docs/BACKEND-DECISIONS.md § 4
 * - ERD.schema.json (delivery_zones, delivery_rates)
 */

export interface District {
  code: string;
  name: string;
}

export interface Area {
  code: string;
  name: string;
  districtCode: string;
  deliveryAvailable: boolean;
}

export interface DeliveryAreaRules {
  districtCodes?: string[];
  areaCodes?: string[];
  postalPrefixes?: string[];
  isFallback?: boolean;
}

export interface DeliveryZoneRecord {
  id: string;
  code: string;
  name: string;
  country_code: string;
  area_rules: DeliveryAreaRules;
  active: boolean;
  updated_at: string;
  created_at: string;
}

export interface DeliveryRateRecord {
  id: string;
  zone_id: string;
  method_code: string;
  base_minor: string | bigint | number;
  per_kg_minor: string | bigint | number;
  cod_fee_minor: string | bigint | number;
  free_threshold_minor: string | bigint | number | null;
  active: boolean;
  updated_at: string;
  created_at: string;
}

export interface DeliveryRateView {
  id: string;
  zoneId: string;
  methodCode: string;
  baseMinor: number;
  perKgMinor: number;
  codFeeMinor: number;
  freeThresholdMinor: number | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryZoneView {
  id: string;
  code: string;
  name: string;
  countryCode: string;
  areaRules: DeliveryAreaRules;
  active: boolean;
  rates?: DeliveryRateView[];
  createdAt: string;
  updatedAt: string;
}

export interface CheckoutAddress {
  recipientName?: string;
  phone?: string;
  email?: string;
  countryCode: string;
  district?: string;
  area?: string;
  addressLine?: string;
  districtCode?: string;
  areaCode?: string;
  postalCode?: string;
}

export interface DeliveryOptionItem {
  variantId: string;
  quantity: number;
}

export interface DeliveryOptionsInput {
  shippingAddress: CheckoutAddress;
  items: DeliveryOptionItem[];
}

export interface DeliveryOption {
  methodCode: string;
  zoneCode: string;
  label: string;
  estimatedAmountMinor: number;
  currency: string;
  warnings: string[];
}

export interface DeliveryZoneInput {
  code: string;
  name: string;
  countryCode?: string;
  areaRules: DeliveryAreaRules;
  active?: boolean;
}

export interface DeliveryZonePatchInput {
  code?: string;
  name?: string;
  countryCode?: string;
  areaRules?: DeliveryAreaRules;
  active?: boolean;
}

export interface DeliveryRateInput {
  methodCode: string;
  baseMinor: number;
  perKgMinor: number;
  codFeeMinor: number;
  freeThresholdMinor?: number | null;
  active?: boolean;
}

export interface DeliveryRatePatchInput {
  methodCode?: string;
  baseMinor?: number;
  perKgMinor?: number;
  codFeeMinor?: number;
  freeThresholdMinor?: number | null;
  active?: boolean;
}

export interface DeliveryZoneQuery {
  cursor?: string;
  limit?: number;
  active?: boolean;
}

export interface DeliveryAreaQuery {
  districtCode: string;
  cursor?: string;
  limit?: number;
  locale?: 'en' | 'bn';
}
