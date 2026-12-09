import { Injectable } from '@nestjs/common';
import { SchedulePreview } from './ops-004.types.js';

interface CronFieldMatcher {
  matches(value: number): boolean;
  min: number;
  max: number;
}

@Injectable()
export class Ops004CronService {
  /**
   * Validates if a timezone is a valid IANA timezone string.
   */
  isValidTimezone(timezone: string): boolean {
    if (
      !timezone ||
      typeof timezone !== 'string' ||
      timezone.trim().length === 0
    ) {
      return false;
    }
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Validates a 5-field minute cron expression.
   */
  isValidCronExpression(cron: string): boolean {
    if (
      !cron ||
      typeof cron !== 'string' ||
      cron.trim().length === 0 ||
      cron.length > 100
    ) {
      return false;
    }
    const fields = cron.trim().split(/\s+/);
    if (fields.length !== 5) {
      return false;
    }

    const [minStr, hourStr, domStr, monStr, dowStr] = fields;
    return (
      this.parseField(minStr, 0, 59) !== null &&
      this.parseField(hourStr, 0, 23) !== null &&
      this.parseField(domStr, 1, 31) !== null &&
      this.parseField(monStr, 1, 12) !== null &&
      this.parseField(dowStr, 0, 6) !== null
    );
  }

  /**
   * Parses a single cron field and returns a matcher, or null if invalid.
   */
  private parseField(
    field: string,
    min: number,
    max: number,
  ): CronFieldMatcher | null {
    if (!field || field.trim() === '') return null;

    // Handle comma-separated values
    const parts = field.split(',');
    const matchers: ((val: number) => boolean)[] = [];

    for (const part of parts) {
      if (part === '*') {
        matchers.push(() => true);
        continue;
      }

      // Step values: */step or range/step
      if (part.includes('/')) {
        const [rangePart, stepPart] = part.split('/');
        const step = parseInt(stepPart, 10);
        if (isNaN(step) || step <= 0) return null;

        let start = min;
        let end = max;

        if (rangePart !== '*') {
          if (rangePart.includes('-')) {
            const [rStart, rEnd] = rangePart
              .split('-')
              .map((v) => parseInt(v, 10));
            if (
              isNaN(rStart) ||
              isNaN(rEnd) ||
              rStart > rEnd ||
              rStart < min ||
              rEnd > max
            ) {
              return null;
            }
            start = rStart;
            end = rEnd;
          } else {
            const single = parseInt(rangePart, 10);
            if (isNaN(single) || single < min || single > max) return null;
            start = single;
          }
        }

        matchers.push(
          (val: number) =>
            val >= start && val <= end && (val - start) % step === 0,
        );
        continue;
      }

      // Range: start-end
      if (part.includes('-')) {
        const [rStart, rEnd] = part.split('-').map((v) => parseInt(v, 10));
        if (
          isNaN(rStart) ||
          isNaN(rEnd) ||
          rStart > rEnd ||
          rStart < min ||
          rEnd > max
        ) {
          return null;
        }
        matchers.push((val: number) => val >= rStart && val <= rEnd);
        continue;
      }

      // Single exact number
      const num = parseInt(part, 10);
      if (isNaN(num) || num < min || num > max) {
        return null;
      }
      matchers.push((val: number) => val === num);
    }

    return {
      min,
      max,
      matches: (val: number) => matchers.some((fn) => fn(val)),
    };
  }

  /**
   * Generates next N occurrences from a given date in an IANA timezone.
   */
  getNextOccurrences(
    cron: string,
    timezone: string,
    count: number = 5,
    fromDate: Date = new Date(),
  ): { utcInstants: string[]; localStrings: string[] } {
    if (!this.isValidCronExpression(cron)) {
      throw new Error(`Invalid 5-field cron expression: "${cron}".`);
    }
    if (!this.isValidTimezone(timezone)) {
      throw new Error(`Invalid IANA timezone: "${timezone}".`);
    }

    const fields = cron.trim().split(/\s+/);
    const minMatcher = this.parseField(fields[0], 0, 59)!;
    const hourMatcher = this.parseField(fields[1], 0, 23)!;
    const domMatcher = this.parseField(fields[2], 1, 31)!;
    const monMatcher = this.parseField(fields[3], 1, 12)!;
    const dowMatcher = this.parseField(fields[4], 0, 6)!;
    const domIsRestricted = fields[2] !== '*';
    const dowIsRestricted = fields[4] !== '*';

    const utcInstants: string[] = [];
    const localStrings: string[] = [];

    // Formatter to read local year, month, day, hour, minute in target timezone
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
      weekday: 'short',
    });

    // Start scanning from the next whole minute
    const startMs = Math.floor(fromDate.getTime() / 60000) * 60000 + 60000;
    let currMs = startMs;
    const maxLookaheadMinutes = 60 * 24 * 366; // 1 year limit
    let scannedMinutes = 0;

    const weekdayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };

    while (utcInstants.length < count && scannedMinutes < maxLookaheadMinutes) {
      const d = new Date(currMs);
      const parts = dtf.formatToParts(d);
      let year = 0;
      let month = 0;
      let day = 0;
      let hour = 0;
      let minute = 0;
      let dow = 0;

      for (const p of parts) {
        if (p.type === 'year') year = parseInt(p.value, 10);
        else if (p.type === 'month') month = parseInt(p.value, 10);
        else if (p.type === 'day') day = parseInt(p.value, 10);
        else if (p.type === 'hour') {
          hour = parseInt(p.value, 10);
          if (hour === 24) hour = 0; // standard 24h wrap
        } else if (p.type === 'minute') minute = parseInt(p.value, 10);
        else if (p.type === 'weekday') dow = weekdayMap[p.value] ?? 0;
      }

      // Check month
      if (!monMatcher.matches(month)) {
        // Fast forward 1 day
        currMs += 24 * 60 * 60000;
        scannedMinutes += 24 * 60;
        continue;
      }

      // Check day of month and day of week
      let dayMatches = false;
      if (domIsRestricted && dowIsRestricted) {
        dayMatches = domMatcher.matches(day) || dowMatcher.matches(dow);
      } else if (domIsRestricted) {
        dayMatches = domMatcher.matches(day);
      } else if (dowIsRestricted) {
        dayMatches = dowMatcher.matches(dow);
      } else {
        dayMatches = true;
      }

      if (!dayMatches) {
        // Fast forward 1 day
        currMs += 24 * 60 * 60000;
        scannedMinutes += 24 * 60;
        continue;
      }

      // Check hour
      if (!hourMatcher.matches(hour)) {
        // Fast forward 1 hour
        currMs += 60 * 60000;
        scannedMinutes += 60;
        continue;
      }

      // Check minute
      if (minMatcher.matches(minute)) {
        utcInstants.push(d.toISOString());
        const pad = (n: number) => String(n).padStart(2, '0');
        localStrings.push(
          `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:00 ${timezone}`,
        );
      }

      currMs += 60000;
      scannedMinutes++;
    }

    return { utcInstants, localStrings };
  }

  /**
   * Generates a schedule preview, checking validity, next 5 occurrences,
   * and warnings against the configured maintenance window.
   */
  generatePreview(
    cron: string,
    timezone: string,
    maintenanceWindow: { startHour: number; endHour: number; timezone: string },
    fromDate: Date = new Date(),
  ): SchedulePreview {
    const warnings: string[] = [];
    const validCron = this.isValidCronExpression(cron);
    const validTz = this.isValidTimezone(timezone);

    if (!validCron) {
      warnings.push(`Invalid 5-field cron expression: "${cron}".`);
    }
    if (!validTz) {
      warnings.push(`Invalid IANA timezone: "${timezone}".`);
    }

    if (!validCron || !validTz) {
      return {
        valid: false,
        nextOccurrences: [],
        localOccurrences: [],
        warnings,
        estimatedDependencyState: {
          windowOverlap: false,
          heavySlotAvailable: true,
        },
      };
    }

    const { utcInstants, localStrings } = this.getNextOccurrences(
      cron,
      timezone,
      5,
      fromDate,
    );

    // Check if scheduled hours intersect or fall outside maintenance window
    const fields = cron.trim().split(/\s+/);
    const hourMatcher = this.parseField(fields[1], 0, 23)!;
    const outsideHours: number[] = [];

    for (let h = 0; h < 24; h++) {
      if (hourMatcher.matches(h)) {
        // Window check: startHour <= h < endHour
        if (h < maintenanceWindow.startHour || h >= maintenanceWindow.endHour) {
          outsideHours.push(h);
        }
      }
    }

    if (outsideHours.length > 0) {
      warnings.push(
        `Job schedule contains hours (${outsideHours.join(
          ', ',
        )}) outside the configured maintenance window ${maintenanceWindow.startHour}:00-${
          maintenanceWindow.endHour
        }:00 ${maintenanceWindow.timezone}. Window override required or execution will be deferred.`,
      );
    }

    return {
      valid: true,
      nextOccurrences: utcInstants,
      localOccurrences: localStrings,
      warnings,
      estimatedDependencyState: {
        windowOverlap: outsideHours.length === 0,
        heavySlotAvailable: true,
        hoursOutsideWindow: outsideHours,
      },
    };
  }
}
