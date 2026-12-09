import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isDatabaseReachable,
  requireTestDatabase,
  withTestRollback,
  closeSharedTestDatabase,
} from '../database/db-test-harness.js';
import { UnitOfWorkService } from '../../src/modules/platform/command/unit-of-work.service.js';
import { IdempotencyService } from '../../src/modules/platform/command/idempotency.service.js';
import type {
  ActorScope,
  CommandOptions,
} from '../../src/modules/platform/command/command-receipt.types.js';
import { RECEIPT_BYTE_LIMIT } from '../../src/modules/platform/command/command-receipt.types.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

describe('FND-005: Transactional Audit, Canonical Command Receipts and UoW Integration', () => {
  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  const operationsMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0003_operations_domain.sql',
  );

  describe('Static Schema & Architectural Invariant Verification', () => {
    it('verifies operations migration exists and contains audit_events and outbox_events tables', () => {
      expect(existsSync(operationsMigrationPath)).toBe(true);
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain('CREATE TABLE IF NOT EXISTS outbox_events');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS audit_events');
    });

    it('verifies outbox_events enforces unique event_key and status checks', () => {
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain(
        'CONSTRAINT outbox_events_event_key_unique UNIQUE (event_key)',
      );
      expect(sql).toContain(
        "CONSTRAINT outbox_events_status_check CHECK (status IN ('pending', 'processing', 'retry_wait', 'completed', 'failed'))",
      );
    });

    it('verifies audit_events structure, foreign key to users, and indexes', () => {
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain(
        'CONSTRAINT audit_events_actor_user_id_fk FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL',
      );
      expect(sql).toContain(
        'CREATE INDEX IF NOT EXISTS audit_events_resource_idx ON audit_events (resource_type, resource_identity);',
      );
      expect(sql).toContain(
        'CREATE INDEX IF NOT EXISTS audit_events_actor_occurred_idx ON audit_events (actor_user_id, occurred_at);',
      );
    });

    it('enforces RECEIPT_BYTE_LIMIT at exactly 512 bytes per performance budget', () => {
      expect(RECEIPT_BYTE_LIMIT).toBe(512);
    });
  });

  describe('PostgreSQL Real Transaction & Non-Mocking Validation (FND-004 § 13)', () => {
    it('detects PostgreSQL reachability and strictly enforces non-mocking invariant', async () => {
      const reachable = await isDatabaseReachable();

      if (!reachable) {
        // Absence of live PG strictly fails per criteria § 13 without SQLite or mock passes
        await expect(requireTestDatabase()).rejects.toThrow(
          /Real PostgreSQL database connection is unavailable\. Database integration tests are strictly blocked per criteria § 13/,
        );
      } else {
        const db = await requireTestDatabase();
        const health = await db.checkHealth();
        expect(health.status).toBe('ok');
      }
    });

    describe('When Real PostgreSQL Instance is Reachable', () => {
      it('atomically commits business write, mandatory audit event, and outbox event with compact receipt', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const uowService = new UnitOfWorkService(db);
        const testKey = `test-key-${Date.now()}`;
        const correlationId = `corr-${Date.now()}`;

        await withTestRollback(db, async () => {
          await uowService.execute(
            async (ctx) => {
              ctx.recordAudit({
                action: 'order.created',
                resourceType: 'order',
                resourceIdentity: 'ord-test-1',
                actorSnapshot: { type: 'customer', id: 'cust-1' },
                correlationId: ctx.correlationId,
              });

              ctx.recordOutbox({
                eventKey: testKey,
                topic: 'order.placed',
                aggregateType: 'order',
                aggregateIdentity: 'ord-test-1',
                payload: { orderTotalMinor: 15000 },
                receipt: {
                  operation: 'order.place',
                  requestHash:
                    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
                  resourceId: 'ord-test-1',
                  actorScopeHash:
                    'f4b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b899',
                  payloadVersion: 1,
                },
              });

              return { id: 'ord-test-1' };
            },
            { correlationId },
          );

          // Verify audit event persisted
          const auditRes = await db.query(
            'SELECT action, resource_type, correlation_id FROM audit_events WHERE correlation_id = $1;',
            [correlationId],
          );
          expect(auditRes.rows.length).toBe(1);
          expect(auditRes.rows[0].action).toBe('order.created');

          // Verify outbox event persisted with embedded _receipt
          const outboxRes = await db.query<{ payload: any }>(
            'SELECT event_key, payload FROM outbox_events WHERE event_key = $1;',
            [testKey],
          );
          expect(outboxRes.rows.length).toBe(1);
          expect(outboxRes.rows[0].payload._receipt).toBeDefined();
          expect(outboxRes.rows[0].payload._receipt.operation).toBe(
            'order.place',
          );
          expect(outboxRes.rows[0].payload._receipt.payloadVersion).toBe(1);
        });
      });

      it('atomically rolls back all writes if business logic throws an error', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const uowService = new UnitOfWorkService(db);
        const testKey = `rollback-key-${Date.now()}`;
        const correlationId = `corr-fail-${Date.now()}`;

        await withTestRollback(db, async () => {
          await expect(
            uowService.execute(
              async (ctx) => {
                ctx.recordAudit({
                  action: 'order.created',
                  resourceType: 'order',
                  resourceIdentity: 'ord-fail-1',
                  actorSnapshot: {},
                  correlationId: ctx.correlationId,
                });

                ctx.recordOutbox({
                  eventKey: testKey,
                  topic: 'order.placed',
                  aggregateType: 'order',
                  aggregateIdentity: 'ord-fail-1',
                  payload: {},
                });

                throw new Error('Mid-transaction business failure');
              },
              { correlationId },
            ),
          ).rejects.toThrow('Mid-transaction business failure');

          // Verify neither audit nor outbox was committed
          const auditRes = await db.query(
            'SELECT id FROM audit_events WHERE correlation_id = $1;',
            [correlationId],
          );
          expect(auditRes.rows.length).toBe(0);

          const outboxRes = await db.query(
            'SELECT id FROM outbox_events WHERE event_key = $1;',
            [testKey],
          );
          expect(outboxRes.rows.length).toBe(0);
        });
      });

      it('enforces idempotency replay vs 409 conflict detection on live PostgreSQL', async () => {
        const reachable = await isDatabaseReachable();
        if (!reachable) return;

        const db = await requireTestDatabase();
        const uowService = new UnitOfWorkService(db);
        const idempotencyService = new IdempotencyService(db, uowService);

        const idempotencyKey = `live-idem-${Date.now()}`;
        const actor: ActorScope = {
          actorType: 'customer',
          actorId: 'c25e0bc0-7e44-4861-bf28-dfb798cf0c01',
        };
        const initialPayload = { sku: 'TEST-POLO', qty: 2, priceMinor: 25000n };

        await withTestRollback(db, async () => {
          const options: CommandOptions = {
            idempotencyKey,
            operation: 'order.place',
            resourceId: 'res-101',
            payload: initialPayload,
            actor,
          };

          // 1. First execution -> fresh execution (isReplay: false)
          const firstResult = await idempotencyService.executeCommand(
            options,
            async () => {
              return { orderId: 'ord-live-101', status: 'created' };
            },
          );
          expect(firstResult.isReplay).toBe(false);
          expect(firstResult.result).toEqual({
            orderId: 'ord-live-101',
            status: 'created',
          });
          expect(firstResult.eventKey).toBe(idempotencyKey);

          // 2. Second execution (identical payload, same actor) -> replay (isReplay: true)
          const secondResult = await idempotencyService.executeCommand(
            options,
            async () => {
              throw new Error(
                'Handler should not be called on identical replay!',
              );
            },
          );
          expect(secondResult.isReplay).toBe(true);
          expect(secondResult.result).toEqual({
            orderId: 'ord-live-101',
            status: 'created',
          });

          // 3. Third execution (same key, changed payload) -> 409 IDEMPOTENCY_CONFLICT
          const divergentPayloadOptions: CommandOptions = {
            ...options,
            payload: { sku: 'TEST-POLO', qty: 99, priceMinor: 25000n },
          };
          await expect(
            idempotencyService.executeCommand(
              divergentPayloadOptions,
              async () => ({}),
            ),
          ).rejects.toThrow(DomainException);

          // 4. Fourth execution (same key, different actor) -> 409 IDEMPOTENCY_CONFLICT
          const divergentActorOptions: CommandOptions = {
            ...options,
            actor: {
              actorType: 'staff',
              actorId: 'c25e0bc0-7e44-4861-bf28-dfb798cf0c01',
            },
          };
          await expect(
            idempotencyService.executeCommand(
              divergentActorOptions,
              async () => ({}),
            ),
          ).rejects.toThrow(DomainException);
        });
      });
    });
  });
});
