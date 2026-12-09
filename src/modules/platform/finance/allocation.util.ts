/**
 * Deterministic Largest Remainder Allocation Primitives
 * Strictly adhering to:
 * - task-backlog.md#fnd-006 (100 minor units across 3 equal bases gives 34/33/33)
 * - docs/BACKEND-DECISIONS.md §§ 1, 4 (Deterministic largest remainders: line number, ordinal, UUID tie-break)
 */

import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';
import { parseMoney, formatMoney } from './money.util.js';

export interface AllocationItem {
  id: string;
  lineNumber?: number;
  ordinal?: number;
  baseAmount: string | bigint;
  quantity?: number;
}

export interface AllocationResult {
  id: string;
  allocatedMinor: string;
}

/**
 * Allocates a total integer minor amount across items using the Largest Remainder Method (Hare-Niemeyer).
 * - Guarantees exact conservation: sum(allocatedMinor) === totalMinor.
 * - Handles zero-valued bases by falling back to allocating by quantity (Decisions § 4).
 * - Bounded to <= 50 items (per Cart/Allocation ceiling).
 * - Breaks ties deterministically:
 *   1. Fractional remainder descending
 *   2. lineNumber ascending
 *   3. ordinal ascending
 *   4. UUID/id ascending (string localeCompare)
 */
export function allocateLargestRemainder(
  totalMinor: string | bigint,
  items: AllocationItem[],
): AllocationResult[] {
  const total = parseMoney(totalMinor);

  if (items.length === 0) {
    if (total === 0n) {
      return [];
    }
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: 'Cannot allocate non-zero amount across empty item list',
      details: [
        { field: 'items', code: 'EMPTY_LIST', message: 'Item list is empty' },
      ],
    });
  }

  if (items.length > 50) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `Allocation list exceeds maximum ceiling of 50 lines (received ${items.length})`,
      details: [
        {
          field: 'items',
          code: 'EXCEEDED_CEILING',
          message: 'Maximum 50 items allowed',
        },
      ],
    });
  }

  if (total === 0n) {
    return items.map((item) => ({
      id: item.id,
      allocatedMinor: '0',
    }));
  }

  // Parse all bases and compute sum
  const parsedItems = items.map((item, index) => {
    const base = parseMoney(item.baseAmount);
    const qty =
      item.quantity !== undefined ? BigInt(Math.max(0, item.quantity)) : 1n;
    return {
      id: item.id,
      originalIndex: index,
      lineNumber: item.lineNumber ?? index + 1,
      ordinal: item.ordinal ?? index + 1,
      base,
      quantity: qty,
    };
  });

  const sumBase = parsedItems.reduce((acc, curr) => acc + curr.base, 0n);

  // If sum of bases is 0, fall back to allocating by quantity (Decisions § 4)
  const useQuantityFallback = sumBase === 0n;
  const effectiveDenominator = useQuantityFallback
    ? parsedItems.reduce((acc, curr) => acc + curr.quantity, 0n)
    : sumBase;

  if (effectiveDenominator === 0n) {
    // Both base amounts and quantities are zero: allocate to first item
    return items.map((item, idx) => ({
      id: item.id,
      allocatedMinor: idx === 0 ? formatMoney(total) : '0',
    }));
  }

  // Calculate integer parts and exact integer remainders
  interface Candidate {
    id: string;
    originalIndex: number;
    lineNumber: number;
    ordinal: number;
    integerPart: bigint;
    remainder: bigint; // remainder of (numerator % denominator)
  }

  const candidates: Candidate[] = [];
  let sumAllocated = 0n;

  for (const item of parsedItems) {
    const weight = useQuantityFallback ? item.quantity : item.base;
    const unroundedScaled = total * weight;
    const integerPart = unroundedScaled / effectiveDenominator;
    const remainder = unroundedScaled % effectiveDenominator;

    sumAllocated += integerPart;
    candidates.push({
      id: item.id,
      originalIndex: item.originalIndex,
      lineNumber: item.lineNumber,
      ordinal: item.ordinal,
      integerPart,
      remainder,
    });
  }

  // Remainder units to distribute
  let remainderUnits = Number(total - sumAllocated);

  // Sort candidates by remainder priority
  const sorted = [...candidates].sort((a, b) => {
    // 1. Remainder descending
    if (b.remainder !== a.remainder) {
      return b.remainder > a.remainder ? 1 : -1;
    }
    // 2. Line number ascending
    if (a.lineNumber !== b.lineNumber) {
      return a.lineNumber - b.lineNumber;
    }
    // 3. Ordinal ascending
    if (a.ordinal !== b.ordinal) {
      return a.ordinal - b.ordinal;
    }
    // 4. ID ascending
    return a.id.localeCompare(b.id);
  });

  // Distribute 1 unit to each top candidate
  for (let i = 0; i < remainderUnits && i < sorted.length; i++) {
    sorted[i].integerPart += 1n;
  }

  // Restore original ordering
  sorted.sort((a, b) => a.originalIndex - b.originalIndex);

  // Verify conservation invariant
  const totalAllocated = sorted.reduce((acc, c) => acc + c.integerPart, 0n);
  if (totalAllocated !== total) {
    throw new DomainException(DOMAIN_ERROR_CODES.INTERNAL_ERROR, {
      message: `Allocation conservation failed: allocated ${totalAllocated.toString()} != total ${total.toString()}`,
    });
  }

  return sorted.map((c) => ({
    id: c.id,
    allocatedMinor: formatMoney(c.integerPart),
  }));
}
