import { describe, it, expect } from 'vitest';
import {
  validateDhakaDateString,
  getDhakaDateString,
  dhakaDateToUtcInterval,
  dhakaDateRangeToUtcInterval,
  resolvePeriodToDhakaDates,
  resolveReportInterval,
} from './dhaka-time.util.js';
import { DomainException } from '../errors/domain-exception.js';

describe('FND-006: Asia/Dhaka Business Time Primitives', () => {
  describe('API SPEC § 2.4 Canonical Example', () => {
    it('satisfies exact specification: 20 October 2026 in Dhaka is [2026-10-19T18:00:00.000Z, 2026-10-20T18:00:00.000Z)', () => {
      const interval = dhakaDateToUtcInterval('2026-10-20');
      expect(interval.startUtc).toBe('2026-10-19T18:00:00.000Z');
      expect(interval.endUtc).toBe('2026-10-20T18:00:00.000Z');
    });
  });

  describe('validateDhakaDateString', () => {
    it('accepts valid YYYY-MM-DD dates', () => {
      expect(() => validateDhakaDateString('2026-10-20')).not.toThrow();
      expect(() => validateDhakaDateString('2024-02-29')).not.toThrow(); // Leap year
    });

    it('rejects invalid formats and non-existent calendar dates', () => {
      expect(() => validateDhakaDateString('2026-02-29')).toThrow(
        DomainException,
      ); // 2026 is not leap
      expect(() => validateDhakaDateString('2026-13-01')).toThrow(
        DomainException,
      );
      expect(() => validateDhakaDateString('20-10-2026')).toThrow(
        DomainException,
      );
      expect(() => validateDhakaDateString('2026/10/20')).toThrow(
        DomainException,
      );
      expect(() => validateDhakaDateString('invalid')).toThrow(DomainException);
    });
  });

  describe('dhakaDateRangeToUtcInterval', () => {
    it('converts multi-day inclusive range to half-open UTC interval', () => {
      // 2026-10-10 to 2026-10-20 inclusive
      // Starts: 2026-10-10 00:00:00 Dhaka = 2026-10-09 18:00:00 UTC
      // Ends: 2026-10-20 24:00:00 Dhaka = 2026-10-20 18:00:00 UTC
      const interval = dhakaDateRangeToUtcInterval('2026-10-10', '2026-10-20');
      expect(interval.startUtc).toBe('2026-10-09T18:00:00.000Z');
      expect(interval.endUtc).toBe('2026-10-20T18:00:00.000Z');
    });

    it('handles year transitions across midnight', () => {
      // 2026-12-31 to 2027-01-01
      const interval = dhakaDateRangeToUtcInterval('2026-12-31', '2027-01-01');
      expect(interval.startUtc).toBe('2026-12-30T18:00:00.000Z');
      expect(interval.endUtc).toBe('2027-01-01T18:00:00.000Z');
    });

    it('rejects from > to', () => {
      expect(() =>
        dhakaDateRangeToUtcInterval('2026-10-21', '2026-10-20'),
      ).toThrow(DomainException);
    });
  });

  describe('getDhakaDateString', () => {
    it('correctly shifts UTC instant into Dhaka local date', () => {
      // 2026-10-19T17:59:59.000Z in UTC -> 23:59:59 on Oct 19 in Dhaka
      const date1 = new Date('2026-10-19T17:59:59.000Z');
      expect(getDhakaDateString(date1)).toBe('2026-10-19');

      // 2026-10-19T18:00:00.000Z in UTC -> 00:00:00 on Oct 20 in Dhaka
      const date2 = new Date('2026-10-19T18:00:00.000Z');
      expect(getDhakaDateString(date2)).toBe('2026-10-20');
    });
  });

  describe('resolvePeriodToDhakaDates', () => {
    const fixedNow = new Date('2026-10-20T03:15:00.000Z'); // 09:15:00 Dhaka on 2026-10-20

    it('resolves today', () => {
      expect(resolvePeriodToDhakaDates('today', fixedNow)).toEqual({
        from: '2026-10-20',
        to: '2026-10-20',
      });
    });

    it('resolves yesterday', () => {
      expect(resolvePeriodToDhakaDates('yesterday', fixedNow)).toEqual({
        from: '2026-10-19',
        to: '2026-10-19',
      });
    });

    it('resolves last_7_days', () => {
      expect(resolvePeriodToDhakaDates('last_7_days', fixedNow)).toEqual({
        from: '2026-10-14',
        to: '2026-10-20',
      });
    });

    it('resolves last_30_days', () => {
      expect(resolvePeriodToDhakaDates('last_30_days', fixedNow)).toEqual({
        from: '2026-09-21',
        to: '2026-10-20',
      });
    });

    it('resolves this_month', () => {
      expect(resolvePeriodToDhakaDates('this_month', fixedNow)).toEqual({
        from: '2026-10-01',
        to: '2026-10-20',
      });
    });

    it('rejects unsupported period strings', () => {
      expect(() => resolvePeriodToDhakaDates('last_year', fixedNow)).toThrow(
        DomainException,
      );
    });
  });

  describe('resolveReportInterval', () => {
    const fixedNow = new Date('2026-10-20T03:15:00.000Z');

    it('resolves valid period parameter', () => {
      const interval = resolveReportInterval({ period: 'today' }, fixedNow);
      expect(interval.startUtc).toBe('2026-10-19T18:00:00.000Z');
      expect(interval.endUtc).toBe('2026-10-20T18:00:00.000Z');
    });

    it('resolves explicit from/to dates', () => {
      const interval = resolveReportInterval(
        { from: '2026-10-15', to: '2026-10-20' },
        fixedNow,
      );
      expect(interval.startUtc).toBe('2026-10-14T18:00:00.000Z');
      expect(interval.endUtc).toBe('2026-10-20T18:00:00.000Z');
    });

    it('strictly rejects a mixture of period and explicit dates (API Spec § 2.4)', () => {
      expect(() =>
        resolveReportInterval(
          { period: 'today', from: '2026-10-20' },
          fixedNow,
        ),
      ).toThrow(DomainException);
      expect(() =>
        resolveReportInterval({ period: 'today', to: '2026-10-20' }, fixedNow),
      ).toThrow(DomainException);
    });

    it('rejects when only one of from/to is provided', () => {
      expect(() =>
        resolveReportInterval({ from: '2026-10-20' }, fixedNow),
      ).toThrow(DomainException);
      expect(() =>
        resolveReportInterval({ to: '2026-10-20' }, fixedNow),
      ).toThrow(DomainException);
    });

    it('rejects when neither period nor from/to is provided', () => {
      expect(() => resolveReportInterval({}, fixedNow)).toThrow(
        DomainException,
      );
    });
  });
});
