export interface DashboardOrdersWidget {
  orderCount: number;
  units: number;
  payableMinor: string;
}

export interface DashboardRevenueWidget {
  netSalesMinor: string;
  grossProfitMinor: string;
}

export interface DashboardView {
  period: {
    from: string;
    to: string;
    timezone: 'Asia/Dhaka';
  };
  transactionalAsOf: string;
  summaryAsOf: string;
  orders: DashboardOrdersWidget | null;
  revenue: DashboardRevenueWidget | null;
  netContribution: string | null;
  lowStockCount: number | null;
  unreadConversations: number | null;
  newProductRequests: number | null;
  warnings: string[];
}

export type TrendMetric =
  'signups' | 'active_users' | 'orders' | 'revenue' | 'profit';
export type TrendInterval = 'day' | 'week' | 'month';

export interface TrendQuery {
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  preset?: 'today' | 'yesterday' | 'this_month' | 'last_30_days' | 'custom';
  metric: TrendMetric;
  interval: TrendInterval;
  basis?: 'placed' | 'delivered' | 'collected';
}

export interface TrendPoint {
  bucketStart: string;
  bucketEnd: string;
  value: string | number | null;
  numerator?: number;
  denominator?: number;
  status: 'complete' | 'provisional' | 'empty';
}

export interface TrendSeries {
  metric: TrendMetric;
  unit: string;
  basis: string | null;
  definitionVersion: string;
  identityBasis: string;
  samplingFraction: number;
  approximate: boolean;
  coverage: 'complete' | 'provisional' | 'insufficient_data';
  asOf: string;
  points: TrendPoint[];
}

export interface CampaignReportQuery {
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  preset?: 'today' | 'yesterday' | 'last_30_days' | 'custom';
  campaignId?: string;
  model?: 'last_touch';
  revenueBasis?: 'placed' | 'delivered' | 'collected';
  cursor?: string;
  limit?: number;
}

export interface CampaignReportRow {
  campaignId: string;
  campaignCode: string;
  campaignName: string;
  views: number;
  sessions: number;
  convertingSessions: number;
  orders: number;
  conversionRate: number | null;
  revenueMinor: string | null;
  spendMinor: string | null;
  cpaMinor: string | null;
  roas: number | null;
}

export interface CampaignReport {
  model: 'last_touch';
  period: {
    from: string;
    to: string;
    timezone: 'Asia/Dhaka';
  };
  revenueBasis: 'placed' | 'delivered' | 'collected';
  coverage: 'complete' | 'provisional';
  acquisitionBasis: string;
  campaigns: CampaignReportRow[];
  pagination: {
    nextCursor: string | null;
    hasMore: boolean;
  };
  asOf: string;
}
