import {
  Injectable,
  Logger,
  OnModuleInit,
  OnApplicationShutdown,
} from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';
import { OutboxDispatcherService } from './outbox-dispatcher.service.js';

@Injectable()
export class OutboxWatchdogService
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(OutboxWatchdogService.name);
  private dispatcherTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly dispatcherService: OutboxDispatcherService,
  ) {}

  onModuleInit(): void {
    // Only auto-start background timers in non-test environments to prevent test leaks
    if (process.env.NODE_ENV !== 'test') {
      this.startTimers();
    }
  }

  onApplicationShutdown(): void {
    this.stopTimers();
  }

  /**
   * Starts background recurring timers for bounded dispatch (15s) and watchdog recovery (60s).
   */
  startTimers(): void {
    this.stopTimers();
    const config = this.dispatcherService.getConfig();

    this.logger.log(
      `Starting Outbox Dispatcher timer (interval: ${config.dispatcherIntervalSeconds}s) and Watchdog recovery timer (interval: ${config.watchdogIntervalSeconds}s).`,
    );

    this.dispatcherTimer = setInterval(() => {
      this.dispatcherService.dispatchBatch().catch((err) => {
        this.logger.error(
          `Periodic dispatcher interval tick failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, config.dispatcherIntervalSeconds * 1000);

    this.watchdogTimer = setInterval(() => {
      this.watchdogTick().catch((err) => {
        this.logger.error(
          `Periodic watchdog recovery interval tick failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, config.watchdogIntervalSeconds * 1000);
  }

  /**
   * Stops active background timers cleanly.
   */
  stopTimers(): void {
    if (this.dispatcherTimer) {
      clearInterval(this.dispatcherTimer);
      this.dispatcherTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * Explicitly runs a watchdog recovery cycle:
   * 1. Reclaims expired leases (`status = 'processing' AND lease_until < NOW()`).
   * 2. Bumps fencing tokens and resets them to 'retry_wait' with available_at = NOW().
   * 3. Wakes up the dispatcher to immediately process recovered or overdue records.
   */
  async watchdogTick(): Promise<{ recoveredLeases: number }> {
    const recovered = await this.recoverStaleLeases();
    if (recovered > 0) {
      this.logger.warn(
        `Watchdog recovered ${recovered} stale outbox worker leases. Triggering immediate dispatch.`,
      );
      this.dispatcherService.wakeUp();
    }
    return { recoveredLeases: recovered };
  }

  /**
   * Reclaims all expired worker leases.
   */
  async recoverStaleLeases(): Promise<number> {
    const client = await this.databaseService.getClient();
    try {
      const sql = `
        UPDATE outbox_events
        SET status = 'retry_wait',
            lease_owner = NULL,
            lease_until = NULL,
            fencing_token = fencing_token + 1,
            available_at = NOW(),
            sanitized_error = COALESCE(sanitized_error || ' | ', '') || 'Watchdog recovered expired worker lease'
        WHERE status = 'processing'
          AND lease_until < NOW()
        RETURNING id;
      `;
      const result = await client.query(sql);
      return result.rowCount ?? 0;
    } catch (err) {
      this.logger.error(
        `Failed to recover stale leases: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      client.release();
    }
  }
}
