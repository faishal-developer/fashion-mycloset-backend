export const ALLOWED_LAUNCH_EVENT_TYPES = [
  'page_view',
  'product_impression',
  'product_view',
  'search',
  'filter_change',
  'add_to_cart',
  'wishlist_add',
  'checkout_start',
  'web_vital',
] as const;

export type AllowedLaunchEventType =
  (typeof ALLOWED_LAUNCH_EVENT_TYPES)[number];

export const PROHIBITED_FINANCIAL_EVENT_TYPES = [
  'purchase',
  'order_paid',
  'payment_completed',
  'payment_collected',
  'refund',
  'order_refunded',
  'credit_created',
] as const;

export const TRACKING_COOKIE_NAMES = {
  secure: '__Secure-cm_tracking',
  insecure: 'cm_tracking',
} as const;

export const TRACKING_COOKIE_PATH = '/api/v1';

export const SESSION_INACTIVITY_MS = 30 * 60 * 1000; // 30 minutes
export const SESSION_ABSOLUTE_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours
export const VISITOR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const ATTRIBUTION_WINDOW_DAYS = 30;
export const ATTRIBUTION_DEFINITION_VERSION = 1;

export const MAX_EVENT_BATCH_COUNT = 20;
export const MAX_EVENT_BATCH_BYTES = 16384; // 16 KiB
export const MAX_PROPERTIES_BYTES = 1024; // 1 KiB
export const MAX_SESSION_EVENTS_PER_MINUTE = 120;

export const EVENT_LATENESS_WINDOW_MS = 72 * 60 * 60 * 1000; // 72 hours
export const EVENT_FUTURE_SKEW_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

export const EVENT_KEY_REGEX =
  /^[0-9]{13}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const SENSITIVE_PROPERTY_KEYS = new Set([
  'password',
  'token',
  'secret',
  'auth',
  'authorization',
  'bearer',
  'email',
  'phone',
  'mobile',
  'credit_card',
  'card_number',
  'cvv',
  'address',
  'ip',
  'raw_ip',
  'ssn',
  'national_id',
]);

// ANL-003 Rollup & Watermark Constants
export const BEHAVIORAL_MAX_SESSION_HOURS = 24;
export const BEHAVIORAL_LATENESS_HOURS = 72;
export const BEHAVIORAL_FINALIZATION_HORIZON_HOURS = 96; // 24h max session duration + 72h lateness
export const MAX_ROLLUP_CHUNK_SIZE = 200;
export const DEFAULT_DEFINITION_VERSION = 1;
export const DAILY_ROLLUP_JOB_KEY = 'daily_rollup';
export const DAILY_ROLLUP_HANDLER_KEY = 'daily_rollup';
