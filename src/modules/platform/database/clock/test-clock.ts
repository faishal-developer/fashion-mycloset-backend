import { Injectable } from '@nestjs/common';
import type { Clock } from './clock.interface.js';

const DHAKA_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

@Injectable()
export class TestClock implements Clock {
  private currentEpochMs: number;

  constructor(initialDate: Date | number = new Date()) {
    this.currentEpochMs =
      typeof initialDate === 'number' ? initialDate : initialDate.getTime();
  }

  now(): Date {
    return new Date(this.currentEpochMs);
  }

  nowMillis(): number {
    return this.currentEpochMs;
  }

  dhakaDateString(): string {
    return DHAKA_FORMATTER.format(new Date(this.currentEpochMs));
  }

  setTime(dateOrMs: Date | number): void {
    this.currentEpochMs =
      typeof dateOrMs === 'number' ? dateOrMs : dateOrMs.getTime();
  }

  advanceMillis(ms: number): void {
    this.currentEpochMs += ms;
  }

  advanceSeconds(seconds: number): void {
    this.advanceMillis(seconds * 1000);
  }

  advanceMinutes(minutes: number): void {
    this.advanceMillis(minutes * 60 * 1000);
  }

  advanceDays(days: number): void {
    this.advanceMillis(days * 24 * 60 * 60 * 1000);
  }
}
