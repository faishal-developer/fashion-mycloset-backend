import { describe, it, expect } from 'vitest';
import {
  parseUnitCost,
  formatUnitCost,
  calculateWeightedAverageCost,
  computeTotalCostMinor,
  calculatePartialReturnCogsReversal,
} from './unit-cost.util.js';
import { DomainException } from '../errors/domain-exception.js';

describe('FND-006: UnitCost & Moving WAC Primitives', () => {
  describe('parseUnitCost & formatUnitCost', () => {
    it('parses valid UnitCost string with up to 6 decimal places', () => {
      expect(parseUnitCost('0')).toBe(0n);
      expect(parseUnitCost('75000.000000')).toBe(75000000000n);
      expect(parseUnitCost('12.345678')).toBe(12345678n);
      expect(parseUnitCost('12.5')).toBe(12500000n);
      expect(parseUnitCost('99999999999999.999999')).toBe(
        99999999999999999999n,
      );
    });

    it('formats scaled BigInt back to exact 6-decimal string', () => {
      expect(formatUnitCost(0n)).toBe('0.000000');
      expect(formatUnitCost(75000000000n)).toBe('75000.000000');
      expect(formatUnitCost(12345678n)).toBe('12.345678');
    });

    it('rejects invalid decimal strings, negative values, and precision overflow', () => {
      // More than 6 fractional digits
      expect(() => parseUnitCost('10.1234567')).toThrow(DomainException);
      // Negative
      expect(() => parseUnitCost('-10.50')).toThrow(DomainException);
      // More than 14 integer digits
      expect(() => parseUnitCost('100000000000000.000000')).toThrow(
        DomainException,
      );
      // Non-numeric
      expect(() => parseUnitCost('abc')).toThrow(DomainException);
    });
  });

  describe('calculateWeightedAverageCost (WAC)', () => {
    it('calculates exact moving weighted average cost with 6 decimal places', () => {
      // 10 units @ BDT 100 (10000.000000 minor) + 10 units @ BDT 200 (20000.000000 minor) -> 20 units @ BDT 150 (15000.000000)
      const wac = calculateWeightedAverageCost(
        10,
        '10000.000000',
        10,
        '20000.000000',
      );
      expect(wac).toBe('15000.000000');
    });

    it('performs half-up rounding at the 6th decimal place', () => {
      // 1 unit @ 10.000000 + 2 units @ 20.000000 = (10 + 40) / 3 = 16.66666666... -> 16.666667
      const wac = calculateWeightedAverageCost(1, '10.000000', 2, '20.000000');
      expect(wac).toBe('16.666667');
    });

    it('handles initial zero inventory', () => {
      // 0 units @ 0.000000 + 5 units @ 50000.000000 -> 50000.000000
      const wac = calculateWeightedAverageCost(
        0,
        '0.000000',
        5,
        '50000.000000',
      );
      expect(wac).toBe('50000.000000');
    });

    it('rejects negative or zero received units', () => {
      expect(() =>
        calculateWeightedAverageCost(10, '10000.000000', 0, '20000.000000'),
      ).toThrow(DomainException);
      expect(() =>
        calculateWeightedAverageCost(-1, '10000.000000', 5, '20000.000000'),
      ).toThrow(DomainException);
    });
  });

  describe('computeTotalCostMinor', () => {
    it('computes total integer minor units from quantity and UnitCost with half-up rounding', () => {
      // 3 units @ 33.333333 -> 99.999999 -> 100 minor units
      expect(computeTotalCostMinor(3, '33.333333')).toBe('100');
      // 3 units @ 33.333330 -> 99.999990 -> 100 minor units
      expect(computeTotalCostMinor(3, '33.333330')).toBe('100');
      // 3 units @ 33.100000 -> 99.300000 -> 99 minor units
      expect(computeTotalCostMinor(3, '33.100000')).toBe('99');
    });

    it('rejects negative quantity', () => {
      expect(() => computeTotalCostMinor(-1, '50.000000')).toThrow(
        DomainException,
      );
    });
  });

  describe('calculatePartialReturnCogsReversal (Conservation across partial returns)', () => {
    it('conserves exactly 100 poisha across three 1-unit returns (33 + 34 + 33)', () => {
      // 3 delivered units, total COGS = 100 poisha
      const rev1 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 3,
        totalOriginalCogsMinor: 100,
        priorReturnedQty: 0,
        incrementalReturnedQty: 1,
      });
      expect(rev1).toBe(33n);

      const rev2 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 3,
        totalOriginalCogsMinor: 100,
        priorReturnedQty: 1,
        incrementalReturnedQty: 1,
      });
      expect(rev2).toBe(34n);

      const rev3 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 3,
        totalOriginalCogsMinor: 100,
        priorReturnedQty: 2,
        incrementalReturnedQty: 1,
      });
      expect(rev3).toBe(33n);

      expect(rev1 + rev2 + rev3).toBe(100n);
    });

    it('handles multi-unit batch partial returns with exact conservation', () => {
      // 5 units, total COGS = 247 poisha
      // Return 2 units, then 3 units
      const rev1 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 5,
        totalOriginalCogsMinor: 247,
        priorReturnedQty: 0,
        incrementalReturnedQty: 2,
      });
      const rev2 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 5,
        totalOriginalCogsMinor: 247,
        priorReturnedQty: 2,
        incrementalReturnedQty: 3,
      });
      expect(rev1 + rev2).toBe(247n);
    });

    it('rejects returns exceeding original delivered quantity', () => {
      expect(() =>
        calculatePartialReturnCogsReversal({
          originalDeliveredQty: 2,
          totalOriginalCogsMinor: 50,
          priorReturnedQty: 1,
          incrementalReturnedQty: 2,
        }),
      ).toThrow(DomainException);
    });
  });
});
