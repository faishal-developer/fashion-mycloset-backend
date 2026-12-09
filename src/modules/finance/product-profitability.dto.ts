export interface ProfitabilityFilterDto {
  from?: string;
  to?: string;
  preset?: 'today' | 'yesterday' | 'last_7_days' | 'this_month' | 'last_month' | 'this_year' | 'custom';
  categoryId?: string;
}

export interface RecordFailedDeliveryCourierCostDto {
  shipmentId?: string;
  outboundCourierMinor: number;
  returnCourierMinor: number;
  courierProvider?: string;
  disposition: 'restocked_saleable' | 'damaged' | 'lost';
  damagedWriteOffMinor?: number;
  reason?: string;
}

