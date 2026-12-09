export type StorageDegradationLevel =
  'NORMAL' | 'WARNING' | 'DEFERRED' | 'CRITICAL' | 'EXHAUSTED';

export interface StorageCapacityStatus {
  totalBytes: number;
  usedBytes: number;
  percentage: number;
  level: StorageDegradationLevel;
  allowHeavyExports: boolean;
  allowOptionalIntake: boolean;
  allowOrders: boolean;
  alertMessage: string | null;
  evaluatedAt: string;
}

export interface ExpiredArtifactsSummary {
  prunedOtpChallenges: number;
  expiredAuthSessions: number;
  expiredGuestCarts: number;
  expiredReportFiles: number;
  preservedLinkedCarts: number;
  executionDurationMs: number;
  executedAt: string;
}

export interface LogStorageAuditSummary {
  totalLogBytes: number;
  maxAllowedBytes: number;
  rotatedSegments: number;
  deletedBytes: number;
  auditEventsPreserved: number;
  executedAt: string;
}

export const STORAGE_LIMITS = {
  WARN_THRESHOLD_PERCENT: 70,
  DEFER_HEAVY_THRESHOLD_PERCENT: 80,
  REJECT_OPTIONAL_THRESHOLD_PERCENT: 90,
  EXHAUSTED_THRESHOLD_PERCENT: 100,

  MAX_LOG_BYTES_TOTAL: 200 * 1024 * 1024, // 200 MiB total log limit
  LOG_ROTATION_CHUNK_BYTES: 10 * 1024 * 1024, // 10 MiB rotation segment

  GUEST_CART_EXPIRY_DAYS: 30,
  AUTH_SESSION_EXPIRY_DAYS: 30,
  REPORT_EXPORT_EXPIRY_HOURS: 24,
} as const;
