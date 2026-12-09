import type { AdminOrderSummary } from '../orders/orders.types.js';

export type OrderReportDateBasis = 'placed' | 'delivered' | 'collected';

export interface OrderReportQuery {
  preset?: 'today' | 'yesterday' | 'custom';
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  dateBasis?: OrderReportDateBasis;
  fulfillmentStatus?: string;
  paymentStatus?: string;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface ResolvedOrderReportQuery {
  dateBasis: OrderReportDateBasis;
  startUtc: Date;
  endUtc: Date;
  startDateDhaka: string;
  endDateDhaka: string;
  fulfillmentStatus?: string;
  paymentStatus?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

export interface OrderReportTotals {
  orderCount: number;
  units: number;
  payableMinor: string;
  collectedMinor: string;
  refundedMinor: string;
}

export interface OrderReportPeriod {
  from: string; // ISO UTC string
  to: string; // ISO UTC string
  startDateDhaka: string;
  endDateDhaka: string;
  timezone: 'Asia/Dhaka';
  basis: OrderReportDateBasis;
}

export interface OrderReportPagination {
  nextCursor: string | null;
  hasMore: boolean;
}

export interface OrderReport {
  basis: OrderReportDateBasis;
  period: OrderReportPeriod;
  asOf: string;
  totals: OrderReportTotals;
  rows: AdminOrderSummary[];
  pagination: OrderReportPagination;
}

export interface InMemEligibleOrder {
  id: string;
  publicNumber: string;
  customerId: string | null;
  customerDisplayName: string | null;
  placedAsGuest: boolean;
  fulfillmentStatus: string;
  paymentStatus: string;
  payableMinor: string;
  currency: 'BDT';
  placedAt: string;
  deliveredAt: string | null;
  collectedAt: string | null;
  revision: number | string;
  itemCount: number;
  units: number;
  collectedMinor: string;
  refundedMinor: string;
  shippingRecipientName?: string;
  shippingPhone?: string;
}
