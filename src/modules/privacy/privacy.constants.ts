/**
 * Privacy and Consent Constants
 * References: API SPECIFICATION.md § 4.3; ERD.schema.json consent_events; ADR-011.
 */

export const ALL_CONSENT_PURPOSES = [
  'analytics',
  'marketing',
  'restock',
  'support',
  'review_publication',
  'order_demographics',
] as const;

export type AllConsentPurpose = (typeof ALL_CONSENT_PURPOSES)[number];

export const USER_CONSENT_PURPOSES = [
  'analytics',
  'marketing',
  'restock',
  'order_demographics',
] as const;

export type UserConsentPurpose = (typeof USER_CONSENT_PURPOSES)[number];

export const CONSENT_DECISIONS = ['grant', 'withdraw'] as const;
export type ConsentDecision = (typeof CONSENT_DECISIONS)[number];

export const PRIVACY_COOKIE_NAMES = {
  secure: '__Secure-cm_privacy_consent',
  insecure: 'cm_privacy_consent',
} as const;

export const PRIVACY_COOKIE_PATH = '/api/v1';
export const PRIVACY_COOKIE_MAX_AGE_SECONDS = 31536000; // 1 year

export const DEFAULT_PRIVACY_POLICY_VERSION = '2026-10-20';

export const REDACTION_BATCH_SIZE = 200;
export const REDACTION_SLA_TARGET_MS = 300000; // 5 minutes SLA budget
export const REDACTION_OUTBOX_TOPIC = 'privacy.redaction.orders';

export const WITHDRAWN_DEMOGRAPHIC_SNAPSHOT = {
  schema_version: 1,
  age_band: 'unknown',
  gender: 'unknown',
  source: 'withdrawn',
} as const;
