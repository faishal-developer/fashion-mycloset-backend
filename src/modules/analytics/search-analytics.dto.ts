export interface SearchAnalyticsFilterDto {
  from?: string;
  to?: string;
  query?: string;
  categoryId?: string;
  limit?: number;
  offset?: number;
}

export interface CreateSearchOpportunityDto {
  keyword: string;
  desiredName: string;
  categoryId?: string;
  minPriceMinor?: number;
  maxPriceMinor?: number;
  preferredVariation?: string;
  notes?: string;
}

export interface UpdateSearchOpportunityStatusDto {
  status: 'new' | 'reviewing' | 'available' | 'contacted' | 'closed' | 'rejected';
  notes?: string;
}
