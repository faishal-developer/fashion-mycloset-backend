import { describe, it, expect } from 'vitest';
import { SystemClock } from './system-clock.js';
import { TestClock } from './test-clock.js';

describe('Platform Clock (FND-004)', () => {
  it('SystemClock provides current Date and Dhaka formatted calendar date', () => {
    const clock = new SystemClock();
    const now = clock.now();
    expect(now).toBeInstanceOf(Date);
    expect(clock.nowMillis()).toBeGreaterThan(0);

    const dhakaDate = clock.dhakaDateString();
    expect(dhakaDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('TestClock initializes with fixed time and advances deterministically', () => {
    // 2026-10-21 12:00:00 UTC (18:00:00 Dhaka +06)
    const fixedTime = new Date('2026-10-21T12:00:00.000Z');
    const clock = new TestClock(fixedTime);

    expect(clock.now().toISOString()).toBe('2026-10-21T12:00:00.000Z');
    expect(clock.dhakaDateString()).toBe('2026-10-21');

    clock.advanceSeconds(30);
    expect(clock.now().toISOString()).toBe('2026-10-21T12:00:30.000Z');

    clock.advanceMinutes(5);
    expect(clock.now().toISOString()).toBe('2026-10-21T12:05:30.000Z');

    // Advance 6 hours -> 18:05:30 UTC -> 00:05:30 Dhaka next day (2026-10-22)
    clock.advanceMinutes(360);
    expect(clock.dhakaDateString()).toBe('2026-10-22');

    clock.advanceDays(2);
    expect(clock.dhakaDateString()).toBe('2026-10-24');
  });
});
