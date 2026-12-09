/**
 * Reservation Constants
 * Governed by:
 * - TECHNICAL SPECIFICATION.md § 9.3 (Inventory invariants)
 * - docs/BACKEND-DECISIONS.md §§ 4, 9 (Locking hierarchy, 24h pending expiry, split consumption)
 * - task-backlog.md#inv-002
 */

export const RESERVATION_CONSTANTS = {
  /**
   * Pending COD reservation lifetime before expiration: 24 hours.
   */
  PENDING_RESERVATION_TTL_HOURS: 24,
  PENDING_RESERVATION_TTL_MS: 24 * 60 * 60 * 1000,

  /**
   * Maximum batch limit for background watchdog reservation sweep.
   */
  MAX_EXPIRY_BATCH_SIZE: 200,
} as const;

export const RESERVATION_STATUSES = [
  'active',
  'released',
  'consumed',
  'expired',
] as const;
