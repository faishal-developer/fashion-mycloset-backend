/**
 * ANL-005: Stable Monthly Audience Releases and Disclosure Controls
 * Contracts for order-audience reporting, suppression, rounding, and release states.
 */

export type AudienceDimension = 'area' | 'age_band' | 'gender';

export type AudienceReleaseState = 'published' | 'withdrawn';

export interface AudienceReportQuery {
  dimension: AudienceDimension;
  month?: string; // YYYY-MM
  period?: string; // e.g. 'this_month', 'last_30_days' (legacy query check)
  campaignId?: string;
}

export interface AudienceGroupItem {
  key: string;
  label: string;
  orderCount: number | null;
  suppressed: boolean;
}

export interface AudienceReportView {
  dimension: AudienceDimension;
  model: 'last_touch';
  basis: 'placed_orders';
  period: string;
  releaseId: string | null;
  asOf: string;
  approximate: boolean;
  coverage: 'complete' | 'insufficient_data' | 'unavailable';
  reason?: string;
  groups: AudienceGroupItem[];
  knownOrderCount: number | null;
  unknownOrderCount: number | null;
  suppressionApplied: boolean;
}

export interface AudienceReleaseMetadata {
  schema_version: 1;
  release_id: string;
  dimension: AudienceDimension;
  month: string;
  state: AudienceReleaseState;
  withdrawn_at?: string;
  withdrawal_reason?: string;
}

export interface RawDemographicCell {
  key: string;
  label: string;
  count: number;
}
