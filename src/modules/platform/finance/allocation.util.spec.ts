import { describe, it, expect } from 'vitest';
import {
  allocateLargestRemainder,
  type AllocationItem,
} from './allocation.util.js';
import { DomainException } from '../errors/domain-exception.js';

describe('FND-006: Largest Remainder Allocation Primitives', () => {
  it('satisfies core acceptance criterion: 100 minor units across 3 equal bases gives 34/33/33', () => {
    const items: AllocationItem[] = [
      { id: 'item-1', lineNumber: 1, baseAmount: '1000' },
      { id: 'item-2', lineNumber: 2, baseAmount: '1000' },
      { id: 'item-3', lineNumber: 3, baseAmount: '1000' },
    ];

    const results = allocateLargestRemainder('100', items);

    expect(results).toHaveLength(3);
    expect(results[0].allocatedMinor).toBe('34');
    expect(results[1].allocatedMinor).toBe('33');
    expect(results[2].allocatedMinor).toBe('33');

    // Conservation check
    const sum = results.reduce((acc, r) => acc + BigInt(r.allocatedMinor), 0n);
    expect(sum).toBe(100n);
  });

  it('preserves input ordering while allocating remainders to highest remainder items', () => {
    const items: AllocationItem[] = [
      { id: 'item-a', lineNumber: 1, baseAmount: '20' }, // 20/70 of 10 = 2.857 -> int 2, rem 60
      { id: 'item-b', lineNumber: 2, baseAmount: '10' }, // 10/70 of 10 = 1.428 -> int 1, rem 30
      { id: 'item-c', lineNumber: 3, baseAmount: '40' }, // 40/70 of 10 = 5.714 -> int 5, rem 50
    ];
    // sumInt = 2 + 1 + 5 = 8. Total = 10. Remainder = 2 units.
    // Ranked by remainder: item-a (60) gets +1 -> 3. item-c (50) gets +1 -> 6. item-b (30) gets 0 -> 1.
    const results = allocateLargestRemainder('10', items);

    expect(results[0]).toEqual({ id: 'item-a', allocatedMinor: '3' });
    expect(results[1]).toEqual({ id: 'item-b', allocatedMinor: '1' });
    expect(results[2]).toEqual({ id: 'item-c', allocatedMinor: '6' });

    const sum = results.reduce((acc, r) => acc + BigInt(r.allocatedMinor), 0n);
    expect(sum).toBe(10n);
  });

  it('breaks ties deterministically using ordinal when lineNumbers are identical', () => {
    const items: AllocationItem[] = [
      { id: 'item-1', lineNumber: 1, ordinal: 2, baseAmount: '10' },
      { id: 'item-2', lineNumber: 1, ordinal: 1, baseAmount: '10' },
    ];

    // Total = 1 minor unit. Each gets int 0, rem 10.
    // Ordinal 1 (item-2) wins tie-break over ordinal 2 (item-1).
    const results = allocateLargestRemainder('1', items);
    expect(results[0]).toEqual({ id: 'item-1', allocatedMinor: '0' });
    expect(results[1]).toEqual({ id: 'item-2', allocatedMinor: '1' });
  });

  it('breaks ties deterministically using UUID when lineNumber and ordinal are identical', () => {
    const items: AllocationItem[] = [
      {
        id: 'b0000000-0000-0000-0000-000000000002',
        lineNumber: 1,
        ordinal: 1,
        baseAmount: '10',
      },
      {
        id: 'a0000000-0000-0000-0000-000000000001',
        lineNumber: 1,
        ordinal: 1,
        baseAmount: '10',
      },
    ];

    // Total = 1 minor unit. id 'a...' wins over id 'b...'.
    const results = allocateLargestRemainder('1', items);
    expect(results[0].allocatedMinor).toBe('0');
    expect(results[1].allocatedMinor).toBe('1');
  });

  it('falls back to allocating by quantity when all eligible bases are zero (Decisions § 4)', () => {
    const items: AllocationItem[] = [
      { id: 'item-1', lineNumber: 1, baseAmount: '0', quantity: 1 },
      { id: 'item-2', lineNumber: 2, baseAmount: '0', quantity: 2 },
    ];

    // 100 minor units allocated by quantity (1:2 ratio)
    // Item 1: 100 * 1 / 3 = 33 (rem 1) -> 33
    // Item 2: 100 * 2 / 3 = 66 (rem 2) -> 66 + 1 = 67
    const results = allocateLargestRemainder('100', items);
    expect(results[0].allocatedMinor).toBe('33');
    expect(results[1].allocatedMinor).toBe('67');
  });

  it('handles 0 total minor allocation by returning 0 for all items', () => {
    const items: AllocationItem[] = [
      { id: 'item-1', baseAmount: '500' },
      { id: 'item-2', baseAmount: '1000' },
    ];

    const results = allocateLargestRemainder('0', items);
    expect(results[0].allocatedMinor).toBe('0');
    expect(results[1].allocatedMinor).toBe('0');
  });

  it('enforces maximum 50 cart lines ceiling', () => {
    const items: AllocationItem[] = Array.from({ length: 51 }, (_, i) => ({
      id: `item-${i + 1}`,
      baseAmount: '100',
    }));

    expect(() => allocateLargestRemainder('100', items)).toThrow(
      DomainException,
    );
  });

  it('handles single item allocation by assigning entire total', () => {
    const items: AllocationItem[] = [{ id: 'solo', baseAmount: '12345' }];
    const results = allocateLargestRemainder('98765', items);
    expect(results[0].allocatedMinor).toBe('98765');
  });

  it('guarantees conservation property across diverse random sums and bases', () => {
    const items: AllocationItem[] = [
      { id: 'i1', lineNumber: 1, baseAmount: '333' },
      { id: 'i2', lineNumber: 2, baseAmount: '777' },
      { id: 'i3', lineNumber: 3, baseAmount: '111' },
      { id: 'i4', lineNumber: 4, baseAmount: '999' },
      { id: 'i5', lineNumber: 5, baseAmount: '555' },
    ];

    const testTotals = ['1', '7', '10', '100', '1000', '9999999', '123456789'];
    for (const total of testTotals) {
      const results = allocateLargestRemainder(total, items);
      const sum = results.reduce(
        (acc, r) => acc + BigInt(r.allocatedMinor),
        0n,
      );
      expect(sum.toString()).toBe(total);
    }
  });
});
