/**
 * Inventory Module Constants
 * Governed by:
 * - API SPECIFICATION.md § 11.4 (Inventory and low-stock visibility)
 * - docs/BACKEND-DECISIONS.md § 2 (Stock valuation and posted shipment costs)
 * - task-backlog.md (INV-001: Implement atomic stock receipts, adjustments and valuation)
 */

export const INVENTORY_CONSTANTS = {
  MIN_RECEIPT_QUANTITY: 1,
  MAX_RECEIPT_QUANTITY: 100000,
  MIN_DELTA: -100000,
  MAX_DELTA: 100000,
  MIN_REASON_LENGTH: 1,
  MAX_REASON_LENGTH: 500,
  DEFAULT_PAGE_LIMIT: 20,
  MAX_PAGE_LIMIT: 100,
  MIN_THRESHOLD: 0,
  MAX_THRESHOLD: 10000,
} as const;

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const VALID_MOVEMENT_KINDS = [
  'receive',
  'reserve',
  'release',
  'ship',
  'return_receive',
  'inspection',
  'adjust',
  'reverse',
] as const;

export const REVERSIBLE_MOVEMENT_KINDS = ['receive', 'adjust'] as const;

export const AVAILABILITY_FILTERS = [
  'all',
  'in_stock',
  'low_stock',
  'out_of_stock',
] as const;
