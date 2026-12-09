export type OutboxStatus =
  'pending' | 'processing' | 'retry_wait' | 'completed' | 'failed';

export interface OutboxRecord {
  id: string;
  eventKey: string;
  topic: string;
  aggregateType: string;
  aggregateIdentity: string;
  payloadVersion: number;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attemptCount: number;
  availableAt: Date;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  fencingToken: string;
  completedAt: Date | null;
  sanitizedError: string | null;
  createdAt: Date;
}

export interface OutboxHandler {
  handle(event: OutboxRecord): Promise<void>;
}

export interface DispatchBatchResult {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

export interface OutboxDispatchConfig {
  /** Maximum batch size claimed per tick (1..50, default 20) */
  batchSize: number;
  /** Bounded lease duration in seconds (default 30) */
  leaseDurationSeconds: number;
  /** Base backoff duration in seconds for exponential backoff (default 5) */
  baseBackoffSeconds: number;
  /** Maximum backoff duration in seconds (default 300 / 5 minutes) */
  maxBackoffSeconds: number;
  /** Maximum retry attempts before transitioning to failed (default 5) */
  maxAttempts: number;
  /** Internal polling interval in seconds (5..60, default 15) */
  dispatcherIntervalSeconds: number;
  /** Watchdog recovery interval in seconds (30..300, default 60) */
  watchdogIntervalSeconds: number;
}

export const DEFAULT_OUTBOX_CONFIG: OutboxDispatchConfig = {
  batchSize: 20,
  leaseDurationSeconds: 30,
  baseBackoffSeconds: 5,
  maxBackoffSeconds: 300,
  maxAttempts: 5,
  dispatcherIntervalSeconds: 15,
  watchdogIntervalSeconds: 60,
};
