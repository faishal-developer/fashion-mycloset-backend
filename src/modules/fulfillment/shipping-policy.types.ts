export interface FreeDeliveryPolicy {
  enabled: boolean;
  minThresholdMinor: number; // integer minor units BDT (e.g. 300000 = ৳3,000)
  applicableZones: string[]; // ['*'] for nationwide or zone codes/IDs
  startDate?: string | null;
  endDate?: string | null;
  description?: string;
}

export interface FreeDeliveryPolicyAdminView extends FreeDeliveryPolicy {
  lastUpdatedBy?: string;
  lastUpdatedAt: string;
  version: number;
  history?: Array<{
    version: number;
    enabled: boolean;
    minThresholdMinor: number;
    updatedBy?: string;
    updatedAt: string;
    reason?: string;
  }>;
}

export interface ShippingAnalyticsKpis {
  totalOrders: number;
  freeShippingOrders: number;
  paidShippingOrders: number;
  freeShippingPercentage: number;
  totalShippingCollectedMinor: number;
  totalFreeShippingBenefitMinor: number;
  averagePaidShippingFeeMinor: number;
  qualifyingOrderCount: number;
  nonQualifyingOrderCount: number;
}

export interface ShippingComparisonMetric {
  metric: string;
  freeShipping: string | number;
  paidShipping: string | number;
}

export interface ShippingTrendPoint {
  date: string;
  freeShippingOrders: number;
  paidShippingOrders: number;
  shippingFeesCollectedMinor: number;
  freeShippingBenefitMinor: number;
}

export interface DistrictShippingStats {
  district: string;
  districtCode: string;
  freeOrders: number;
  paidOrders: number;
  shippingCollectedMinor: number;
  freeBenefitMinor: number;
  averageOrderValueMinor: number;
}

export interface NearThresholdDistribution {
  bucket: string; // '0-10%', '10-20%', '20-30%', '>30%'
  orderCount: number;
  percentageOfNonQualifying: number;
  avgMissingAmountMinor: number;
}

export interface ShippingAnalyticsReport {
  kpis: ShippingAnalyticsKpis;
  comparison: ShippingComparisonMetric[];
  timeline: ShippingTrendPoint[];
  districtDistribution: DistrictShippingStats[];
  nearThresholdDistribution: NearThresholdDistribution[];
}

