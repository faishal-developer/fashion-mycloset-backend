export interface ProductLifecycleEvent {
  id: string;
  productId: string;
  variantId?: string;
  eventType:
    | 'product_created'
    | 'product_updated'
    | 'cost_configured'
    | 'stock_received'
    | 'stock_adjusted'
    | 'order_placed'
    | 'stock_reserved'
    | 'order_shipped'
    | 'order_delivered'
    | 'delivery_failed'
    | 'product_returned'
    | 'product_restocked'
    | 'product_damaged';
  title: string;
  description: string;
  quantity?: number;
  costMinor?: number;
  sellingPriceMinor?: number;
  actorId?: string;
  actorName?: string;
  orderId?: string;
  shipmentId?: string;
  occurredAt: string;
}

export interface ProductProfitabilitySummary {
  productId: string;
  title: string;
  currentSellingPriceMinor: number;
  currentBaseCostMinor: number;
  currentSellableStock: number;
  orderedUnits: number;
  deliveredUnits: number;
  returnedUnits: number;
  failedDeliveryUnits: number;
  grossMerchandiseRevenueMinor: number;
  totalDeliveredCogsMinor: number;
  grossProductProfitMinor: number;
  profitMarginPercent: number;
  estimatedReturnLossMinor: number;
}

export interface OrderItemFinancialDetail {
  orderItemId: string;
  productId: string;
  variantId: string;
  name: string;
  sku: string;
  quantity: number;
  unitPriceMinor: number;
  lineSubtotalMinor: number;
  discountMinor: number;
  netRevenueMinor: number;
  unitCostMinor: number;
  totalCogsMinor: number;
  productProfitMinor: number;
  isDelivered: boolean;
  returnedQuantity: number;
}

export interface OrderFinancialSummary {
  orderId: string;
  publicNumber: string;
  fulfillmentStatus: string;
  paymentStatus: string;
  placedAt: string;
  deliveredAt: string | null;
  items: OrderItemFinancialDetail[];
  merchandiseSubtotalMinor: number;
  orderDiscountMinor: number;
  netMerchandiseRevenueMinor: number;
  totalCogsMinor: number;
  recognizedProductProfitMinor: number;
  customerDeliveryFeeMinor: number;
  actualCourierExpenseMinor: number;
  courierLossMinor: number;
  netOrderContributionMinor: number;
}

export interface ProfitabilityKpis {
  netMerchandiseRevenueMinor: number;
  deliveredCogsMinor: number;
  grossProductProfitMinor: number;
  grossProfitMarginPercent: number;
  successfulCourierExpenseMinor: number;
  failedCourierLossMinor: number;
  campaignExpensesMinor: number;
  operatingExpensesMinor: number;
  transportationExpensesMinor: number;
  packagingExpensesMinor: number;
  damagedInventoryLossMinor: number;
  totalExpensesMinor: number;
  netBusinessProfitMinor: number;
  netProfitMarginPercent: number;
}

export interface ProfitabilityTimelinePoint {
  date: string;
  netRevenueMinor: number;
  productProfitMinor: number;
  totalExpensesMinor: number;
  netProfitMinor: number;
}

export interface ProductProfitabilityLeaderboardItem {
  productId: string;
  title: string;
  sku: string;
  deliveredUnits: number;
  netRevenueMinor: number;
  cogsMinor: number;
  profitMinor: number;
  profitMarginPercent: number;
  returnsCount: number;
}

export interface FailedDeliveryLossItem {
  orderId: string;
  publicNumber: string;
  orderDate: string;
  failedDate: string;
  customerDistrict: string;
  itemCount: number;
  outboundCourierMinor: number;
  returnCourierMinor: number;
  totalCourierLossMinor: number;
  disposition: 'restocked_saleable' | 'damaged' | 'pending_inspection';
  damagedLossMinor: number;
}

export interface ProfitabilityOverviewReport {
  kpis: ProfitabilityKpis;
  timeline: ProfitabilityTimelinePoint[];
  productLeaderboard: ProductProfitabilityLeaderboardItem[];
  failedDeliveryLosses: FailedDeliveryLossItem[];
}

