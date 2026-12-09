import { Injectable } from '@nestjs/common';
import type { Clock } from './clock.interface.js';

const DHAKA_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

@Injectable()
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowMillis(): number {
    return Date.now();
  }

  dhakaDateString(): string {
    return DHAKA_FORMATTER.format(new Date());
  }
}
