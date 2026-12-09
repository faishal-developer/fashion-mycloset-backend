import type pg from 'pg';
import type { IsolationLevel } from '../database/transaction.manager.js';

export const RECEIPT_BYTE_LIMIT = 512;

export type ActorType = 'customer' | 'staff' | 'system' | 'guest';

export interface ActorScope {
  readonly actorType: ActorType;
  /**
   * Stable persistent identifier (user UUID for customer/staff/system, or guest subject UUID).
   * MUST NEVER be a JWT token ID (jti), session ID, or request ID.
   */
  readonly actorId: string;
}

/**
 * Compact command receipt (maximum 512 bytes serialized) conforming to:
 * - API SPECIFICATION.md § 2.5
 * - Performance Budget: Job frozen snapshot / replay receipt <= 512B
 */
export interface RequestReceipt {
  readonly operation: string;
  readonly requestHash: string;
  readonly resourceId: string;
  readonly actorScopeHash: string;
  readonly capabilityKeyVersion?: string;
  readonly payloadVersion: 1;
}

/**
 * Mandatory audit event input matching `audit_events` schema (DB-002 / 0003_operations_domain.sql).
 */
export interface AuditEventInput {
  readonly actorUserId?: string | null;
  readonly actorSnapshot: Record<string, unknown>;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceIdentity: string;
  readonly beforeRedacted?: Record<string, unknown> | null;
  readonly afterRedacted?: Record<string, unknown> | null;
  readonly reason?: string | null;
  readonly correlationId: string;
  readonly occurredAt?: Date;
}

/**
 * Transactional outbox event input matching `outbox_events` schema.
 */
export interface OutboxEventInput {
  readonly eventKey: string;
  readonly topic: string;
  readonly aggregateType: string;
  readonly aggregateIdentity: string;
  readonly payloadVersion?: number;
  readonly payload: Record<string, unknown>;
  readonly receipt?: RequestReceipt;
  readonly availableAt?: Date;
}

/**
 * Unit of Work transactional execution context.
 * Exposes explicit pg.PoolClient propagation and atomic event buffering.
 */
export interface UnitOfWorkContext {
  readonly client: pg.PoolClient;
  readonly correlationId: string;
  readonly actor?: ActorScope;
  recordAudit(event: AuditEventInput): void;
  recordOutbox(event: OutboxEventInput): void;
}

export interface UnitOfWorkOptions {
  readonly correlationId?: string;
  readonly actor?: ActorScope;
  readonly isolationLevel?: IsolationLevel;
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly readOnly?: boolean;
}

export interface CommandOptions<TPayload = unknown> {
  readonly idempotencyKey?: string;
  readonly operation: string;
  readonly resourceId: string;
  readonly payload: TPayload;
  readonly actor: ActorScope;
  readonly correlationId?: string;
  readonly capabilityKeyVersion?: string;
  readonly topic?: string;
  readonly aggregateType?: string;
  readonly isolationLevel?: IsolationLevel;
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
}

export interface CommandResult<T> {
  readonly result: T;
  readonly isReplay: boolean;
  readonly eventKey?: string;
  readonly receipt?: RequestReceipt;
}
