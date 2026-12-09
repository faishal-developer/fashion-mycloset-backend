/**
 * Attribution & Converting Session Linkage Types
 * Conforms to API SPECIFICATION.md § 4.3 / § 6, ERD.schema.json order_attributions & conversion_sessions.
 */
import type pg from 'pg';

export type OrderAttributionModel = 'first_touch' | 'last_touch' | 'assisted';

export interface TouchSnapshot {
  source: string;
  medium: string;
  creative: string | null;
  touch_id: string | null;
  campaign_code: string | null;
  occurred_at: string;
}

export interface TrackedConversionContext {
  schema_version: 1;
  state: 'tracked';
  consent_policy_version: string;
}

export interface UntrackedConversionContext {
  schema_version: 1;
  state: 'untracked' | 'summarized' | 'withdrawn';
}

export type ConversionContext = TrackedConversionContext | UntrackedConversionContext;

export interface ResolvedConversionContext {
  sessionId: string | null;
  context: ConversionContext;
}

export interface OrderAttributionRecord {
  id: string;
  order_id: string;
  model: OrderAttributionModel;
  campaign_id: string | null;
  touch_snapshot: TouchSnapshot;
  attribution_window_days: number;
  definition_version: number;
  created_at: Date;
}

export interface RecordAttributionParams {
  orderId: string;
  placedAt: Date | string;
  sessionId: string | null;
  client?: pg.PoolClient;
}

export interface ConversionMetricsView {
  totalOrders: number;
  trackedOrders: number;
  untrackedOrders: number;
  distinctConvertingSessions: number;
  lastTouchBreakdown: Record<string, number>;
}
