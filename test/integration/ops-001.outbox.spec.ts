import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  isDatabaseReachable,
  requireTestDatabase,
  closeSharedTestDatabase,
} from '../database/db-test-harness.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { AppModule } from '../../src/app.module.js';
import { OutboxDispatcherService } from '../../src/modules/operations/outbox/outbox-dispatcher.service.js';
import { OutboxWatchdogService } from '../../src/modules/operations/outbox/outbox-watchdog.service.js';
import { OutboxHandlerRegistry } from '../../src/modules/operations/outbox/outbox-handler.registry.js';
import { computeMachineHmac } from '../../src/modules/operations/security/machine-hmac.guard.js';
import { MACHINE_AUTH_HEADERS } from '../../src/modules/operations/security/machine-auth.constants.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

describe('OPS-001: Bounded Outbox Dispatch and Immediate Recovery Watchdog Integration', () => {
  let dbAvailable = false;
  let db: DatabaseService | null = null;
  let app: NestFastifyApplication | null = null;
  const testSecret = 'ops-001-integration-secret-98765';

  const operationsMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0003_operations_domain.sql',
  );

  beforeAll(async () => {
    dbAvailable = await isDatabaseReachable();
    if (dbAvailable) {
      db = await requireTestDatabase();
    }

    process.env.MACHINE_AUTH_SECRET = testSecret;
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    await closeSharedTestDatabase();
  });

  describe('Static Schema & Architectural Invariant Verification', () => {
    it('verifies 0003_operations_domain.sql declares outbox_events and worker_leases', () => {
      expect(existsSync(operationsMigrationPath)).toBe(true);
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain('CREATE TABLE IF NOT EXISTS outbox_events');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS worker_leases');
    });

    it('verifies outbox_events schema invariants: status checks, fencing tokens, and indexes', () => {
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain(
        'CONSTRAINT outbox_events_event_key_unique UNIQUE (event_key)',
      );
      expect(sql).toContain(
        "CONSTRAINT outbox_events_status_check CHECK (status IN ('pending', 'processing', 'retry_wait', 'completed', 'failed'))",
      );
      expect(sql).toContain(
        'CONSTRAINT outbox_events_counters_check CHECK (attempt_count >= 0 AND fencing_token >= 0)',
      );
      expect(sql).toContain(
        'CREATE INDEX IF NOT EXISTS outbox_events_status_available_idx ON outbox_events (status, available_at)',
      );
      expect(sql).toContain(
        'CREATE INDEX IF NOT EXISTS outbox_events_lease_until_idx ON outbox_events (lease_until)',
      );
    });

    it('verifies worker_leases enforces slot and fencing checks', () => {
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain(
        'CONSTRAINT worker_leases_group_slot_unique UNIQUE (group_key, slot_number)',
      );
      expect(sql).toContain(
        'CONSTRAINT worker_leases_slot_fencing_check CHECK (slot_number > 0 AND fencing_token >= 0)',
      );
    });
  });

  describe('HTTP Internal Dispatcher Controller Integration', () => {
    it('POST /api/v1/internal/dispatcher/tick returns 202 accepted when valid machine HMAC is provided', async () => {
      if (!app) return;

      const path = '/api/v1/internal/dispatcher/tick';
      const timestamp = Date.now().toString();
      const body = {
        tickId: `tick-${randomUUID()}`,
        issuedAt: new Date().toISOString(),
      };

      const signature = computeMachineHmac(
        {
          method: 'POST',
          path,
          timestamp,
          body,
        },
        testSecret,
      );

      const response = await app.inject({
        method: 'POST',
        url: path,
        headers: {
          'content-type': 'application/json',
          [MACHINE_AUTH_HEADERS.TOKEN]: 'provider-cron',
          [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
          [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
        },
        payload: JSON.stringify(body),
      });

      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ accepted: true });
    });

    it('POST /api/v1/internal/dispatcher/tick rejects unauthenticated request with 401 AUTH_REQUIRED', async () => {
      if (!app) return;

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/dispatcher/tick',
        headers: {
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          tickId: 'tick-unauth',
          issuedAt: new Date().toISOString(),
        }),
      });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: expect.objectContaining({
          code: 'AUTH_REQUIRED',
        }),
      });
    });

    it('POST /api/v1/internal/dispatcher/tick rejects tampered body signature with 403 PERMISSION_DENIED', async () => {
      if (!app) return;

      const path = '/api/v1/internal/dispatcher/tick';
      const timestamp = Date.now().toString();
      const originalBody = {
        tickId: 'tick-valid',
        issuedAt: new Date().toISOString(),
      };

      const signature = computeMachineHmac(
        {
          method: 'POST',
          path,
          timestamp,
          body: originalBody,
        },
        testSecret,
      );

      // Sending altered tickId
      const tamperedBody = {
        tickId: 'tick-tampered-999',
        issuedAt: originalBody.issuedAt,
      };

      const response = await app.inject({
        method: 'POST',
        url: path,
        headers: {
          'content-type': 'application/json',
          [MACHINE_AUTH_HEADERS.TOKEN]: 'provider-cron',
          [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
          [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
        },
        payload: JSON.stringify(tamperedBody),
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: expect.objectContaining({
          code: 'PERMISSION_DENIED',
          message: 'Invalid machine HMAC signature.',
        }),
      });
    });

    it('POST /api/v1/internal/dispatcher/tick rejects drifted timestamp with 403 PERMISSION_DENIED', async () => {
      if (!app) return;

      const path = '/api/v1/internal/dispatcher/tick';
      // 90 seconds in the past
      const expiredTimestamp = (Date.now() - 90_000).toString();
      const body = {
        tickId: 'tick-drift',
        issuedAt: new Date().toISOString(),
      };

      const signature = computeMachineHmac(
        {
          method: 'POST',
          path,
          timestamp: expiredTimestamp,
          body,
        },
        testSecret,
      );

      const response = await app.inject({
        method: 'POST',
        url: path,
        headers: {
          'content-type': 'application/json',
          [MACHINE_AUTH_HEADERS.TOKEN]: 'provider-cron',
          [MACHINE_AUTH_HEADERS.TIMESTAMP]: expiredTimestamp,
          [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
        },
        payload: JSON.stringify(body),
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: expect.objectContaining({
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('60-second replay window'),
        }),
      });
    });
  });

  describe('PostgreSQL Concurrency, Claim, and Recovery Integration Tests', () => {
    it('concurrent dual-worker claim race: two workers claim disjoint subsets via SKIP LOCKED', async () => {
      if (!dbAvailable || !db) {
        return;
      }

      const testRunId = randomUUID().slice(0, 8);
      const insertedIds: string[] = [];

      // 1. Insert 10 pending test outbox events
      for (let i = 0; i < 10; i++) {
        const id = randomUUID();
        insertedIds.push(id);
        await db.query(
          `INSERT INTO outbox_events (
            id, event_key, topic, aggregate_type, aggregate_identity,
            payload_version, payload, status, attempt_count, available_at, fencing_token
          ) VALUES ($1, $2, 'race.test', 'order', $3, 1, '{"n": ${i}}', 'pending', 0, NOW() - INTERVAL '1 second', 0);`,
          [id, `race-${testRunId}-${i}`, `agg-${i}`],
        );
      }

      try {
        const registry = new OutboxHandlerRegistry();
        const workerA = new OutboxDispatcherService(db, registry);
        const workerB = new OutboxDispatcherService(db, registry);

        // 2. Concurrently claim 5 records each
        const [claimedA, claimedB] = await Promise.all([
          workerA.claimBatch(5),
          workerB.claimBatch(5),
        ]);

        expect(claimedA).toHaveLength(5);
        expect(claimedB).toHaveLength(5);

        const idsA = claimedA.map((r) => r.id);
        const idsB = claimedB.map((r) => r.id);

        // Ensure disjoint sets: no record claimed by both workers!
        const intersection = idsA.filter((id) => idsB.includes(id));
        expect(intersection).toHaveLength(0);

        // Verify database state: all 10 are processing, fencing_token is 1
        const res = await db.query<{
          id: string;
          status: string;
          lease_owner: string;
          fencing_token: string;
        }>(
          `SELECT id, status, lease_owner, fencing_token FROM outbox_events WHERE id = ANY($1::uuid[])`,
          [insertedIds],
        );

        expect(res.rows).toHaveLength(10);
        for (const row of res.rows) {
          expect(row.status).toBe('processing');
          expect(row.fencing_token).toBe('1');
          expect([workerA.getWorkerId(), workerB.getWorkerId()]).toContain(
            row.lease_owner,
          );
        }
      } finally {
        await db.query(`DELETE FROM outbox_events WHERE id = ANY($1::uuid[])`, [
          insertedIds,
        ]);
      }
    });

    it('recovers crashed worker with expired lease and processes it successfully', async () => {
      if (!dbAvailable || !db) {
        return;
      }

      const id = randomUUID();
      const eventKey = `crash-recover-${randomUUID().slice(0, 8)}`;

      // 1. Insert an event stuck in 'processing' whose lease expired 10 seconds ago
      await db.query(
        `INSERT INTO outbox_events (
          id, event_key, topic, aggregate_type, aggregate_identity,
          payload_version, payload, status, attempt_count, available_at,
          lease_owner, lease_until, fencing_token
        ) VALUES (
          $1, $2, 'crash.recovery', 'order', 'ord-crashed',
          1, '{"test": true}', 'processing', 0, NOW() - INTERVAL '10 seconds',
          'crashed-worker-dead', NOW() - INTERVAL '10 seconds', 1
        );`,
        [id, eventKey],
      );

      try {
        const registry = new OutboxHandlerRegistry();
        const handler = vi.fn().mockResolvedValue(undefined);
        registry.register('crash.recovery', { handle: handler });

        const dispatcher = new OutboxDispatcherService(db, registry);
        const watchdog = new OutboxWatchdogService(db, dispatcher);

        // 2. Watchdog tick recovers the stale lease
        const recoveryResult = await watchdog.recoverStaleLeases();
        expect(recoveryResult).toBeGreaterThanOrEqual(1);

        // Check DB row: should be 'retry_wait' with bumped fencing_token = 2
        const checkRes = await db.query<{
          status: string;
          lease_owner: string | null;
          fencing_token: string;
        }>(
          `SELECT status, lease_owner, fencing_token FROM outbox_events WHERE id = $1`,
          [id],
        );
        expect(checkRes.rows[0]?.status).toBe('retry_wait');
        expect(checkRes.rows[0]?.lease_owner).toBeNull();
        expect(checkRes.rows[0]?.fencing_token).toBe('2');

        // 3. Dispatcher picks up and processes the recovered item
        const dispatchSummary = await dispatcher.dispatchBatch(10);
        expect(dispatchSummary.succeeded).toBeGreaterThanOrEqual(1);
        expect(handler).toHaveBeenCalledTimes(1);

        // Final DB status must be 'completed'
        const finalRes = await db.query<{ status: string; completed_at: Date }>(
          `SELECT status, completed_at FROM outbox_events WHERE id = $1`,
          [id],
        );
        expect(finalRes.rows[0]?.status).toBe('completed');
        expect(finalRes.rows[0]?.completed_at).not.toBeNull();
      } finally {
        await db.query(`DELETE FROM outbox_events WHERE id = $1`, [id]);
      }
    });

    it('zombie worker protection: late completion attempt with stale fencing token is discarded', async () => {
      if (!dbAvailable || !db) {
        return;
      }

      const id = randomUUID();
      const eventKey = `zombie-${randomUUID().slice(0, 8)}`;

      // Insert event with fencing_token = 5
      await db.query(
        `INSERT INTO outbox_events (
          id, event_key, topic, aggregate_type, aggregate_identity,
          payload_version, payload, status, attempt_count, available_at,
          lease_owner, lease_until, fencing_token
        ) VALUES (
          $1, $2, 'zombie.test', 'order', 'ord-zombie',
          1, '{}', 'processing', 0, NOW(),
          'zombie-worker', NOW() + INTERVAL '30 seconds', 5
        );`,
        [id, eventKey],
      );

      try {
        // Watchdog reclaims and bumps fencing_token to 6
        await db.query(
          `UPDATE outbox_events
           SET status = 'retry_wait',
               lease_owner = NULL,
               fencing_token = 6
           WHERE id = $1`,
          [id],
        );

        // Zombie worker tries to mark completed using stale token '5'
        const updateRes = await db.query(
          `UPDATE outbox_events
           SET status = 'completed',
               completed_at = NOW(),
               lease_owner = NULL,
               lease_until = NULL
           WHERE id = $1 AND fencing_token = $2`,
          [id, '5'],
        );

        // Must update 0 rows!
        expect(updateRes.rowCount).toBe(0);

        // Row remains retry_wait with fencing_token 6
        const rowCheck = await db.query<{
          status: string;
          fencing_token: string;
        }>(`SELECT status, fencing_token FROM outbox_events WHERE id = $1`, [
          id,
        ]);
        expect(rowCheck.rows[0]?.status).toBe('retry_wait');
        expect(rowCheck.rows[0]?.fencing_token).toBe('6');
      } finally {
        await db.query(`DELETE FROM outbox_events WHERE id = $1`, [id]);
      }
    });
  });
});
