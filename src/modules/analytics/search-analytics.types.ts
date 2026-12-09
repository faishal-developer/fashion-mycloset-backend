export interface SearchKeywordSummary {
  keyword: string;
  normalizedKeyword: string;
  searchCount: number;
  uniqueUsers: number;
  resultsFoundAvg: number;
  clicksCount: number;
  cartCount: number;
  purchaseCount: number;
  ctr: number; // Click-through rate %
  conversionRate: number; // Purchase rate %
  lastSearchedAt: string;
}

export interface TrendingSearchKeyword {
  keyword: string;
  currentPeriodCount: number;
  previousPeriodCount: number;
  percentageChange: number;
  direction: 'up' | 'down' | 'new';
}

export interface ZeroResultSearchKeyword {
  keyword: string;
  normalizedKeyword: string;
  searchCount: number;
  uniqueUsers: number;
  lastSearchedAt: string;
  convertedToRequest: boolean;
  productRequestId?: string;
}

export interface CategorySearchDemand {
  categoryId?: string;
  categoryName: string;
  categorySlug?: string;
  searchCount: number;
  percentageOfTotal: number;
  clicksCount: number;
}

export interface SearchOpportunityItem {
  id: string;
  keyword: string;
  searchCount: number;
  uniqueUsers: number;
  desiredName: string;
  categoryId?: string;
  categoryName?: string;
  minPriceMinor?: number;
  maxPriceMinor?: number;
  status: 'new' | 'reviewing' | 'available' | 'contacted' | 'closed' | 'rejected';
  createdAt: string;
  notes?: string;
}

export interface SearchAnalyticsOverview {
  totalSearches: number;
  uniqueSearches: number;
  searchingVisitors: number;
  zeroResultSearches: number;
  zeroResultRate: number;
  searchesWithClicks: number;
  ctr: number;
  searchesWithPurchases: number;
  conversionRate: number;
  topKeyword: string | null;
  avgResultsCount: number;
  timeline: Array<{
    date: string;
    totalSearches: number;
    zeroResults: number;
    clicks: number;
  }>;
}

