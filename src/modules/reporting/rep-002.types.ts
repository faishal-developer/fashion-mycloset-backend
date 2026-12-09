export interface ProfitLossQuery {
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  preset?: 'today' | 'yesterday' | 'this_month' | 'last_month' | 'custom';
  basis?: 'delivered';
}

export interface ProfitLossPeriod {
  from: string; // ISO UTC string
  to: string; // ISO UTC string
  startDateDhaka: string;
  endDateDhaka: string;
  timezone: 'Asia/Dhaka';
  basis: 'delivered';
}

export interface ProfitLossReport {
  period: ProfitLossPeriod;
  source: string;
  basis: 'delivered';
  netSalesMinor: string;
  cogsMinor: string;
  grossProfitMinor: string;
  deliveryRevenueMinor: string;
  variableCostsMinor: string;
  contributionProfitMinor: string;
  advertisingMinor: string;
  operatingExpensesMinor: string;
  netProfitMinor: string;
  unallocatedMinor: string;
  asOf: string;
  coverage: 'complete' | 'provisional' | 'insufficient_data';
}

export interface CodReconciliationQuery {
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  preset?: 'today' | 'yesterday' | 'custom';
  status?: string;
  cursor?: string;
  limit?: number;
}

export interface CodReconciliationPeriod {
  from: string;
  to: string;
  startDateDhaka: string;
  endDateDhaka: string;
  timezone: 'Asia/Dhaka';
}

export interface CodUnmatchedRow {
  id: string;
  orderId: string | null;
  publicNumber: string | null;
  provider: string;
  externalReference: string;
  amountMinor: string;
  status: 'unmatched' | 'disputed' | 'partially_matched';
  occurredAt: string;
  note: string | null;
}

export interface CodReconciliationReport {
  period: CodReconciliationPeriod;
  collectedMinor: string;
  refundedMinor: string;
  remittedMinor: string;
  feesMinor: string;
  adjustmentsMinor: string;
  outstandingMinor: string;
  unmatchedRows: CodUnmatchedRow[];
  pagination: {
    nextCursor: string | null;
    hasMore: boolean;
  };
  asOf: string;
}

export interface InMemFinancialFact {
  // Delivered order merchandise and delivery revenue
  deliveredMerchandiseMinor: bigint;
  creditedMerchandiseMinor: bigint;
  deliveredDeliveryMinor: bigint;
  creditedDeliveryMinor: bigint;
  // COGS
  deliveredCogsMinor: bigint;
  reversedCogsMinor: bigint;
  damagedLossMinor: bigint;
  // Variable costs
  deliveryCostsMinor: bigint;
  packagingExpensesMinor: bigint;
  settlementFeesMinor: bigint;
  // Operating expenses
  advertisingExpensesMinor: bigint;
  operatingExpensesMinor: bigint;
  unallocatedExpensesMinor: bigint;
  // Timestamp
  occurredAt: string; // ISO string
}

export interface InMemCodFact {
  id: string;
  orderId: string;
  publicNumber: string;
  collectedMinor: bigint;
  refundedMinor: bigint;
  remittedMinor: bigint;
  feesMinor: bigint;
  adjustmentsMinor: bigint;
  status: 'matched' | 'unmatched' | 'disputed' | 'partially_matched';
  provider: string;
  externalReference: string;
  occurredAt: string;
  note: string | null;
}
