import type { AllowedLaunchEventType } from './analytics.constants.js';

export interface AnalyticsVisitorRecord {
  id: string;
  subject_hash: string;
  first_seen_at: Date | string;
  last_seen_at: Date | string;
  expires_at: Date | string;
  created_at: Date | string;
}

export interface AnalyticsSessionRecord {
  id: string;
  visitor_id: string | null;
  session_hash: string;
  started_at: Date | string;
  last_activity_at: Date | string;
  consent_policy_version: string;
  landing_path: string;
  device_class: string;
  expires_at: Date | string;
  created_at: Date | string;
}

export interface AnalyticsEventRecord {
  id: string;
  session_id: string | null;
  product_id: string | null;
  variant_id: string | null;
  campaign_id: string | null;
  event_key: string;
  event_type: string;
  source: 'browser' | 'server';
  schema_version: number;
  occurred_at: Date | string;
  received_at: Date | string;
  sampling_fraction: number;
  properties: Record<string, unknown>;
  created_at: Date | string;
}

export interface CampaignTouchRecord {
  id: string;
  session_id: string | null;
  campaign_id: string | null;
  occurred_at: Date | string;
  source: string;
  medium: string;
  creative: string | null;
  expires_at: Date | string;
  created_at: Date | string;
}

export interface TrackingSessionInput {
  campaignCode?: string;
  landingPath: string;
  deviceClass: string;
}

export interface TrackingContextView {
  trackingEnabled: boolean;
  sessionExpiresAt: string | null;
}

export interface RawTelemetryEvent {
  eventKey: string;
  type: string;
  occurredAt: string;
  productId?: string | null;
  variantId?: string | null;
  campaignCode?: string | null;
  properties?: Record<string, unknown>;
}

export interface EventBatchInput {
  events: RawTelemetryEvent[];
}

export type EventOutcome = 'accepted' | 'duplicate' | 'rejected';

export interface EventItemResult {
  index: number;
  outcome: EventOutcome;
  code?: string;
}

export interface EventBatchResult {
  accepted: number;
  duplicate: number;
  rejected: number;
  results: EventItemResult[];
}

export interface BrowserDiagnosticBatchInput {
  events: Record<string, unknown>[];
}
