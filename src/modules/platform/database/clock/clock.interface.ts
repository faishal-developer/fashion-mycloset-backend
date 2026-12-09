export interface Clock {
  /**
   * Returns current Date instance.
   */
  now(): Date;

  /**
   * Returns current epoch milliseconds.
   */
  nowMillis(): number;

  /**
   * Returns calendar date string formatted as YYYY-MM-DD in Asia/Dhaka timezone.
   */
  dhakaDateString(): string;
}
