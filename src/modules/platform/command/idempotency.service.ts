import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { UnitOfWorkService } from './unit-of-work.service.js';
import type {
  CommandOptions,
  CommandResult,
  RequestReceipt,
  UnitOfWorkContext,
} from './command-receipt.types.js';
import {
  computeActorScopeHash,
  computeRequestHash,
  serializeReceipt,
} from './canonical-digest.util.js';
import { DomainException } from '../errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../errors/error-catalog.js';

interface OutboxRow {
  readonly id: string;
  readonly event_key: string;
  readonly payload: Record<string, unknown>;
  readonly status: string;
}

@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly unitOfWorkService: UnitOfWorkService,
  ) {}

  /**
   * Executes a command with durable idempotency evaluation according to API SPECIFICATION.md § 2.5:
   *
   * 1. If no idempotencyKey is provided, executes directly inside a Unit of Work.
   * 2. If idempotencyKey is provided:
   *    - Computes canonical requestHash (SHA-256) and durable actorScopeHash.
   *    - Constructs compact RequestReceipt (<= 512 bytes).
   *    - Checks for existing record with same key in outbox_events:
   *      - Identical requestHash + actorScopeHash -> Replay saved result (isReplay: true).
   *      - Divergent requestHash or divergent actorScopeHash -> Throws 409 IDEMPOTENCY_CONFLICT.
   *    - If not found, executes handler inside Unit of Work and atomically persists
   *      domain writes, audit events, and outbox record with embedded receipt.
   */
  async executeCommand<TResult, TPayload = unknown>(
    options: CommandOptions<TPayload>,
    handler: (ctx: UnitOfWorkContext) => Promise<TResult>,
  ): Promise<CommandResult<TResult>> {
    if (!options.idempotencyKey) {
      const result = await this.unitOfWorkService.execute(
        (ctx) => handler(ctx),
        {
          correlationId: options.correlationId,
          actor: options.actor,
          isolationLevel: options.isolationLevel,
          statementTimeoutMs: options.statementTimeoutMs,
          lockTimeoutMs: options.lockTimeoutMs,
        },
      );
      return { result, isReplay: false };
    }

    const requestHash = computeRequestHash(options.payload);
    const actorScopeHash = computeActorScopeHash(options.actor);

    const receipt: RequestReceipt = {
      operation: options.operation,
      requestHash,
      resourceId: options.resourceId,
      actorScopeHash,
      ...(options.capabilityKeyVersion
        ? { capabilityKeyVersion: options.capabilityKeyVersion }
        : {}),
      payloadVersion: 1,
    };

    // Strict validation: receipt must fit within 512 bytes serialized
    serializeReceipt(receipt);

    // Check existing outbox record for this key
    const existing = await this.findOutboxRecord(options.idempotencyKey);

    if (existing) {
      return this.evaluateExistingRecord<TResult>(existing, receipt);
    }

    try {
      const result = await this.unitOfWorkService.execute(
        async (ctx) => {
          const handlerResult = await handler(ctx);

          ctx.recordOutbox({
            eventKey: options.idempotencyKey!,
            topic: options.topic ?? `command.${options.operation}`,
            aggregateType:
              options.aggregateType ??
              options.operation.split('.')[0] ??
              'command',
            aggregateIdentity: options.resourceId,
            payloadVersion: 1,
            payload: {
              savedResult: handlerResult,
              _receipt: receipt,
            },
            receipt,
          });

          return handlerResult;
        },
        {
          correlationId: options.correlationId,
          actor: options.actor,
          isolationLevel: options.isolationLevel,
          statementTimeoutMs: options.statementTimeoutMs,
          lockTimeoutMs: options.lockTimeoutMs,
        },
      );

      return {
        result,
        isReplay: false,
        eventKey: options.idempotencyKey,
        receipt,
      };
    } catch (err: unknown) {
      // Handle race condition: concurrent request inserted same key
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === '23505'
      ) {
        const raced = await this.findOutboxRecord(options.idempotencyKey);
        if (raced) {
          return this.evaluateExistingRecord<TResult>(raced, receipt);
        }
      }
      throw err;
    }
  }

  /**
   * Evaluates an existing outbox record against the current incoming receipt.
   */
  private evaluateExistingRecord<TResult>(
    row: OutboxRow,
    receipt: RequestReceipt,
  ): CommandResult<TResult> {
    const storedReceipt = row.payload?._receipt as RequestReceipt | undefined;

    if (!storedReceipt) {
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message:
          'Idempotency conflict: key already used but missing valid command receipt',
      });
    }

    const matchesRequest = storedReceipt.requestHash === receipt.requestHash;
    const matchesActor =
      storedReceipt.actorScopeHash === receipt.actorScopeHash;

    if (matchesRequest && matchesActor) {
      return {
        result: row.payload.savedResult as TResult,
        isReplay: true,
        eventKey: row.event_key,
        receipt: storedReceipt,
      };
    }

    // Divergent input or actor mismatch
    throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
      message: !matchesRequest
        ? 'Idempotency conflict: key already used with differing command payload'
        : 'Idempotency conflict: key already used with differing actor scope',
    });
  }

  /**
   * Looks up an outbox record by event_key.
   */
  private async findOutboxRecord(eventKey: string): Promise<OutboxRow | null> {
    if (!this.databaseService.isConfigured()) {
      return null;
    }

    const result = await this.databaseService.query<OutboxRow>(
      'SELECT id, event_key, payload, status FROM outbox_events WHERE event_key = $1 LIMIT 1;',
      [eventKey],
    );

    return result.rows[0] ?? null;
  }

  /**
   * Prunes transient data from an outbox payload while retaining the compact
   * RequestReceipt for durable retry verification (API SPECIFICATION.md § 2.5).
   */
  pruneOutboxPayload(
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    const receipt = payload._receipt as RequestReceipt | undefined;
    return {
      _receipt: receipt ?? null,
      _prunedAt: new Date().toISOString(),
      savedResult: null,
    };
  }
}
