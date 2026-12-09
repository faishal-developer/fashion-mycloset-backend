export interface UpdateFreeDeliveryPolicyDto {
  enabled: boolean;
  minThresholdMinor: number;
  applicableZones?: string[];
  startDate?: string | null;
  endDate?: string | null;
  description?: string;
  reason?: string;
}

export interface ShippingAnalyticsFilterDto {
  from?: string;
  to?: string;
  districtCode?: string;
}

