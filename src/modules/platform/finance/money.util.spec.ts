import { describe, it, expect } from 'vitest';
import {
  parseMoney,
  parseSignedMoney,
  formatMoney,
  formatSignedMoney,
  addMoney,
  subtractMoney,
  addSignedMoney,
  subtractSignedMoney,
  compareMoney,
  divideHalfUp,
  applyPercentageDiscount,
  PG_BIGINT_MAX,
  PG_BIGINT_MIN,
} from './money.util.js';
import { DomainException } from '../errors/domain-exception.js';

describe('FND-006: Money & Decimal Arithmetic Primitives', () => {
  describe('parseMoney & formatMoney', () => {
    it('parses valid non-negative base-10 integer strings', () => {
      expect(parseMoney('0')).toBe(0n);
      expect(parseMoney('150000')).toBe(150000n);
      expect(parseMoney(PG_BIGINT_MAX.toString())).toBe(PG_BIGINT_MAX);
    });

    it('rejects invalid formats, decimals, signs, and leading zeroes', () => {
      expect(() => parseMoney('015')).toThrow(DomainException);
      expect(() => parseMoney('+100')).toThrow(DomainException);
      expect(() => parseMoney('-100')).toThrow(DomainException);
      expect(() => parseMoney('15.5')).toThrow(DomainException);
      expect(() => parseMoney('1e5')).toThrow(DomainException);
      expect(() => parseMoney('')).toThrow(DomainException);
      expect(() => parseMoney('abc')).toThrow(DomainException);
    });

    it('rejects values beyond 64-bit integer limit (PG_BIGINT_MAX)', () => {
      const overflow = (PG_BIGINT_MAX + 1n).toString();
      expect(() => parseMoney(overflow)).toThrow(DomainException);
      expect(() => parseMoney(PG_BIGINT_MAX + 1n)).toThrow(DomainException);
    });

    it('formats BigInt into canonical string round-trip', () => {
      expect(formatMoney(0n)).toBe('0');
      expect(formatMoney(150000n)).toBe('150000');
      expect(formatMoney(PG_BIGINT_MAX)).toBe('9223372036854775807');
    });
  });

  describe('parseSignedMoney & formatSignedMoney', () => {
    it('parses negative, zero, and positive adjustments within 64-bit bounds', () => {
      expect(parseSignedMoney('0')).toBe(0n);
      expect(parseSignedMoney('-5000')).toBe(-5000n);
      expect(parseSignedMoney('5000')).toBe(5000n);
      expect(parseSignedMoney(PG_BIGINT_MIN.toString())).toBe(PG_BIGINT_MIN);
      expect(parseSignedMoney(PG_BIGINT_MAX.toString())).toBe(PG_BIGINT_MAX);
    });

    it('rejects malformed signed strings', () => {
      expect(() => parseSignedMoney('-0')).toThrow(DomainException);
      expect(() => parseSignedMoney('+500')).toThrow(DomainException);
      expect(() => parseSignedMoney('-05')).toThrow(DomainException);
      expect(() => parseSignedMoney('5.0')).toThrow(DomainException);
    });

    it('formats signed BigInt correctly', () => {
      expect(formatSignedMoney(-5000n)).toBe('-5000');
      expect(formatSignedMoney(5000n)).toBe('5000');
      expect(formatSignedMoney(0n)).toBe('0');
    });
  });

  describe('addMoney & subtractMoney', () => {
    it('sums multiple money strings and BigInts safely', () => {
      expect(addMoney('1000', '2500', 500n)).toBe('4000');
      expect(addMoney('0', '0')).toBe('0');
    });

    it('enforces non-negative subtraction constraint (minuend >= subtrahend)', () => {
      expect(subtractMoney('5000', '2000')).toBe('3000');
      expect(subtractMoney('2000', '2000')).toBe('0');
      expect(() => subtractMoney('2000', '5000')).toThrow(DomainException);
    });

    it('throws on addition overflow beyond PG_BIGINT_MAX', () => {
      expect(() => addMoney(PG_BIGINT_MAX.toString(), '1')).toThrow(
        DomainException,
      );
    });
  });

  describe('addSignedMoney & subtractSignedMoney', () => {
    it('performs signed addition and subtraction for adjustment records', () => {
      expect(addSignedMoney('-500', '200', '-100')).toBe('-400');
      expect(subtractSignedMoney('100', '300')).toBe('-200');
      expect(subtractSignedMoney('-100', '-300')).toBe('200');
    });
  });

  describe('compareMoney', () => {
    it('compares money values accurately', () => {
      expect(compareMoney('100', '200')).toBe(-1);
      expect(compareMoney('200', '100')).toBe(1);
      expect(compareMoney('100', '100')).toBe(0);
      expect(compareMoney('-100', '50')).toBe(-1);
    });
  });

  describe('divideHalfUp', () => {
    it('implements exact half-up rounding rules', () => {
      // 1 / 2 = 0.5 -> 1
      expect(divideHalfUp(1n, 2n)).toBe(1n);
      // 1 / 3 = 0.333... -> 0
      expect(divideHalfUp(1n, 3n)).toBe(0n);
      // 2 / 3 = 0.666... -> 1
      expect(divideHalfUp(2n, 3n)).toBe(1n);
      // 3 / 2 = 1.5 -> 2
      expect(divideHalfUp(3n, 2n)).toBe(2n);
      // 7 / 4 = 1.75 -> 2
      expect(divideHalfUp(7n, 4n)).toBe(2n);
      // 5 / 4 = 1.25 -> 1
      expect(divideHalfUp(5n, 4n)).toBe(1n);
    });

    it('handles negative half-up rounding', () => {
      // -1 / 2 = -0.5 -> -1 (away from zero)
      expect(divideHalfUp(-1n, 2n)).toBe(-1n);
      // -3 / 2 = -1.5 -> -2
      expect(divideHalfUp(-3n, 2n)).toBe(-2n);
    });

    it('throws on division by zero', () => {
      expect(() => divideHalfUp(100n, 0n)).toThrow(DomainException);
    });
  });

  describe('applyPercentageDiscount', () => {
    it('calculates percentage discounts with half-up rounding', () => {
      // 10000 minor units (BDT 100), 10% discount -> 1000 minor units
      expect(applyPercentageDiscount('10000', '10')).toBe('1000');
      // 10000 minor units, 15.5% discount -> 1550 minor units
      expect(applyPercentageDiscount('10000', '15.5')).toBe('1550');
      // 10000 minor units, 15.255% discount -> 1526 minor units (1525.5 -> 1526)
      expect(applyPercentageDiscount('10000', '15.255')).toBe('1526');
      // 100 minor units, 33.3333% discount -> 33 minor units (33.3333 -> 33)
      expect(applyPercentageDiscount('100', '33.3333')).toBe('33');
    });

    it('clamps discount to eligible base minor (0 <= discount <= base)', () => {
      expect(applyPercentageDiscount('5000', '120')).toBe('5000');
      expect(applyPercentageDiscount('0', '50')).toBe('0');
    });

    it('rejects invalid percentage formats (> 4 decimal places, negative, non-numeric)', () => {
      expect(() => applyPercentageDiscount('1000', '15.12345')).toThrow(
        DomainException,
      );
      expect(() => applyPercentageDiscount('1000', '-10')).toThrow(
        DomainException,
      );
      expect(() => applyPercentageDiscount('1000', 'abc')).toThrow(
        DomainException,
      );
    });
  });
});
