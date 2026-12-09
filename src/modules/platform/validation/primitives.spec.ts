import { describe, it, expect } from 'vitest';
import {
  isCanonicalUuid,
  isMoney,
  isSignedMoney,
  isUnitCost,
  isCurrency,
  isDhakaDate,
  isLocale,
} from './primitives.js';

describe('Domain Primitive Validators', () => {
  describe('isCanonicalUuid', () => {
    it('accepts valid lowercase UUIDs', () => {
      expect(isCanonicalUuid('10000000-0000-4000-8000-000000000001')).toBe(
        true,
      );
      expect(isCanonicalUuid('a0b1c2d3-e4f5-4a6b-9c8d-7e8f9a0b1c2d')).toBe(
        true,
      );
    });

    it('rejects uppercase, invalid lengths, or non-UUID strings', () => {
      expect(isCanonicalUuid('10000000-0000-4000-8000-00000000000Z')).toBe(
        false,
      );
      expect(isCanonicalUuid('10000000-0000-4000-8000-00000000000A')).toBe(
        false,
      );
      expect(isCanonicalUuid('not-a-uuid')).toBe(false);
      expect(isCanonicalUuid(123)).toBe(false);
      expect(isCanonicalUuid(null)).toBe(false);
    });
  });

  describe('isMoney', () => {
    it('accepts valid non-negative minor unit strings fitting bigint', () => {
      expect(isMoney('0')).toBe(true);
      expect(isMoney('150000')).toBe(true);
      expect(isMoney('9223372036854775807')).toBe(true);
    });

    it('rejects negative, floats, exponents, leading plus, leading zeroes, and numbers', () => {
      expect(isMoney(150)).toBe(false);
      expect(isMoney('-100')).toBe(false);
      expect(isMoney('+100')).toBe(false);
      expect(isMoney('0150')).toBe(false);
      expect(isMoney('150.50')).toBe(false);
      expect(isMoney('1e5')).toBe(false);
      expect(isMoney('9223372036854775808')).toBe(false); // exceeds bigint max
      expect(isMoney('999999999999999999999999')).toBe(false);
      expect(isMoney('')).toBe(false);
    });
  });

  describe('isSignedMoney', () => {
    it('accepts valid signed integers fitting signed 64-bit int', () => {
      expect(isSignedMoney('0')).toBe(true);
      expect(isSignedMoney('500')).toBe(true);
      expect(isSignedMoney('-500')).toBe(true);
      expect(isSignedMoney('-9223372036854775808')).toBe(true);
      expect(isSignedMoney('9223372036854775807')).toBe(true);
    });

    it('rejects overflows and invalid format', () => {
      expect(isSignedMoney('-9223372036854775809')).toBe(false);
      expect(isSignedMoney('9223372036854775808')).toBe(false);
      expect(isSignedMoney('-0')).toBe(false);
      expect(isSignedMoney('+100')).toBe(false);
      expect(isSignedMoney('15.5')).toBe(false);
    });
  });

  describe('isUnitCost', () => {
    it('accepts decimal minor units with <= 6 decimal places', () => {
      expect(isUnitCost('0')).toBe(true);
      expect(isUnitCost('75000')).toBe(true);
      expect(isUnitCost('75000.000000')).toBe(true);
      expect(isUnitCost('0.5')).toBe(true);
      expect(isUnitCost('123.123456')).toBe(true);
    });

    it('rejects more than 6 decimal places or negative', () => {
      expect(isUnitCost('123.1234567')).toBe(false);
      expect(isUnitCost('-10.5')).toBe(false);
      expect(isUnitCost('abc')).toBe(false);
    });
  });

  describe('isCurrency', () => {
    it('only accepts BDT', () => {
      expect(isCurrency('BDT')).toBe(true);
      expect(isCurrency('USD')).toBe(false);
      expect(isCurrency('')).toBe(false);
    });
  });

  describe('isDhakaDate', () => {
    it('accepts valid YYYY-MM-DD dates', () => {
      expect(isDhakaDate('2026-10-20')).toBe(true);
      expect(isDhakaDate('2026-02-28')).toBe(true);
    });

    it('rejects invalid calendar dates', () => {
      expect(isDhakaDate('2026-02-30')).toBe(false);
      expect(isDhakaDate('2026-13-01')).toBe(false);
      expect(isDhakaDate('20-10-2026')).toBe(false);
      expect(isDhakaDate('invalid')).toBe(false);
    });
  });

  describe('isLocale', () => {
    it('accepts en and bn only', () => {
      expect(isLocale('en')).toBe(true);
      expect(isLocale('bn')).toBe(true);
      expect(isLocale('fr')).toBe(false);
    });
  });
});
