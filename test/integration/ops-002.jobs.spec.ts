import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  isDatabaseReachable,
  requireTestDatabase,
  closeSharedTestDatabase,
} from '../database/db-test-harness.js';
import { JobClaimService } from '../../src/modules/operations/jobs/job-claim.service.js';
import { WorkerLeaseService } from '../../src/modules/operations/jobs/worker-lease.service.js';
import { JobRunnerService } from '../../src/modules/operations/jobs/job-runner.service.js';
import { JobRecoveryService } from '../../src/modules/operations/jobs/job-recovery.service.js';
import { JobHandlerRegistry } from '../../src/modules/operations/jobs/job-handler.registry.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import type { JobHandler } from '../../src/modules/operations/jobs/job.types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

describe('OPS-002: Durable Job Claims, Snapshots and Heavy-Work Fencing Integration', () => {
  let dbAvailable = false;
  let db: DatabaseService | null = null;

  const operationsMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0003_operations_domain.sql',
  );

  beforeAll(async () => {
    dbAvailable = await isDatabaseReachable();
    if (dbAvailable) {
      db = await requireTestDatabase();
    }
  });

  afterAll(async () => {
    await closeSharedTestDatabase();
  });

  describe('Static Schema & Architectural Invariant Verification', () => {
    it('verifies operations migration declares scheduled_jobs, job_runs, job_attempts, and worker_leases', () => {
      expect(existsSync(operationsMigrationPath)).toBe(true);
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain('CREATE TABLE IF NOT EXISTS scheduled_jobs');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS job_runs');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS job_attempts');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS worker_leases');
    });

    it('verifies job_runs schema invariants: occurrence uniqueness, counters, and snapshot checks', () => {
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain(
        'CONSTRAINT job_runs_scheduled_job_occurrence_unique UNIQUE (scheduled_job_id, occurrence_key)',
      );
      expect(sql).toContain(
        "CONSTRAINT job_runs_status_check CHECK (status IN ('queued', 'running', 'retry_wait', 'succeeded', 'failed', 'cancelled'))",
      );
      expect(sql).toContain(
        "CONSTRAINT job_runs_config_snapshot_size_check CHECK (jsonb_typeof(execution_config_snapshot) = 'object' AND octet_length(execution_config_snapshot::text) <= 4096)",
      );
      expect(sql).toContain(
        "CONSTRAINT job_runs_config_snapshot_version_check CHECK ((execution_config_snapshot->>'schema_version') IS NOT NULL AND execution_config_snapshot->>'schema_version' = '1')",
      );
      expect(sql).toContain(
        "CONSTRAINT job_runs_config_snapshot_revision_match_check CHECK (execution_config_snapshot->>'config_revision' = config_revision::text)",
      );
      expect(sql).toContain(
        "CONSTRAINT job_runs_config_snapshot_keys_check CHECK (execution_config_snapshot ?& ARRAY['schema_version', 'config_revision', 'job_key', 'handler_key', 'cron_expression', 'timezone', 'priority', 'concurrency_group', 'timeout_seconds', 'max_attempts', 'batch_size', 'catchup_policy', 'parameters', 'retry_policy', 'run_window'])",
      );
    });

    it('verifies worker_leases enforces slot uniqueness and non-negative fencing tokens', () => {
      const sql = readFileSync(operationsMigrationPath, 'utf8');

      expect(sql).toContain(
        'CONSTRAINT worker_leases_group_slot_unique UNIQUE (group_key, slot_number)',
      );
      expect(sql).toContain(
        'CONSTRAINT worker_leases_slot_fencing_check CHECK (slot_number > 0 AND fencing_token >= 0)',
      );
    });
  });

  describe('PostgreSQL Integration Tests', () => {
    async function createTestStaffProfile(
      database: DatabaseService,
    ): Promise<{ staffId: string; userId: string }> {
      const userId = randomUUID();
      const roleId = randomUUID();

      await database.query(
        `INSERT INTO users (id, phone, status, failed_login_count, updated_at)
         VALUES ($1, $2, 'active', 0, NOW());`,
        [userId, `+8801700${Math.floor(100000 + Math.random() * 900000)}`],
      );

      await database.query(
        `INSERT INTO roles (id, role_key, name, description, priority, updated_at)
         VALUES ($1, $2, 'Admin Role', 'Test', 10, NOW());`,
        [roleId, `role_${randomUUID().slice(0, 8)}`],
      );

      const staffRes = await database.query<{ id: string }>(
        `INSERT INTO staff_profiles (user_id, role_id, display_name, status, updated_at)
         VALUES ($1, $2, 'Staff Tester', 'active', NOW())
         RETURNING id;`,
        [userId, roleId],
      );

      return { staffId: staffRes.rows[0]?.id as string, userId };
    }

    it('enqueueOccurrence locks job, captures config revision, and prevents active run overlap', async () => {
      if (!dbAvailable || !db) return;

      const { staffId } = await createTestStaffProfile(db);
      const jobId = randomUUID();
      const jobKey = `job_test_${randomUUID().slice(0, 8)}`;

      // Insert scheduled job record
      await db.query(
        `INSERT INTO scheduled_jobs (
           id, job_key, handler_key, cron_expression, timezone, enabled, config_revision,
           priority, concurrency_group, timeout_seconds, max_attempts, batch_size,
           catchup_policy, parameters, updated_by_staff_id, updated_at
         ) VALUES (
           $1, $2, 'test_handler', '0 3 * * *', 'Asia/Dhaka', TRUE, 1,
           50, 'maintenance', 300, 3, 200,
           'latest', '{"test": true}'::jsonb, $3, NOW()
         );`,
        [jobId, jobKey, staffId],
      );

      try {
        const claimService = new JobClaimService(db);
        const occurrenceKey1 = '2026-10-25T03:00:00Z';

        // 1. First enqueue succeeds
        const res1 = await claimService.enqueueOccurrence({
          scheduledJobId: jobId,
          occurrenceKey: occurrenceKey1,
          triggerType: 'schedule',
          scheduledFor: new Date('2026-10-25T03:00:00Z'),
        });

        expect(res1.enqueued).toBe(true);
        expect(res1.runId).toBeDefined();

        // 2. Overlap Exclusion: Attempting to enqueue while run is active is rejected
        const resOverlap = await claimService.enqueueOccurrence({
          scheduledJobId: jobId,
          occurrenceKey: '2026-10-25T04:00:00Z',
          triggerType: 'manual',
          scheduledFor: new Date('2026-10-25T04:00:00Z'),
          requestedByStaffId: staffId,
        });

        expect(resOverlap.enqueued).toBe(false);
        expect(resOverlap.reason).toBe('OVERLAP_EXCLUDED');
        expect(resOverlap.activeRunId).toBe(res1.runId);

        // Verify database row adheres to constraints
        const runRes = await db.query<{
          id: string;
          config_revision: string;
          execution_config_snapshot: Record<string, unknown>;
        }>(
          `SELECT id, config_revision, execution_config_snapshot FROM job_runs WHERE id = $1`,
          [res1.runId],
        );

        expect(runRes.rows).toHaveLength(1);
        expect(runRes.rows[0]?.config_revision).toBe('1');
        expect(
          runRes.rows[0]?.execution_config_snapshot['schema_version'],
        ).toBe('1');
        expect(
          runRes.rows[0]?.execution_config_snapshot['config_revision'],
        ).toBe('1');
        expect(runRes.rows[0]?.execution_config_snapshot['job_key']).toBe(
          jobKey,
        );
      } finally {
        await db.query(`DELETE FROM job_runs WHERE scheduled_job_id = $1`, [
          jobId,
        ]);
        await db.query(`DELETE FROM scheduled_jobs WHERE id = $1`, [jobId]);
      }
    });

    it('dual worker claim race with SKIP LOCKED: workers claim disjoint runs with zero overlap', async () => {
      if (!dbAvailable || !db) return;

      const { staffId } = await createTestStaffProfile(db);
      const job1Id = randomUUID();
      const job2Id = randomUUID();
      const job1Key = `race_job1_${randomUUID().slice(0, 8)}`;
      const job2Key = `race_job2_${randomUUID().slice(0, 8)}`;

      // Insert two jobs
      await db.query(
        `INSERT INTO scheduled_jobs (
           id, job_key, handler_key, cron_expression, enabled, config_revision,
           priority, concurrency_group, timeout_seconds, max_attempts, batch_size,
           catchup_policy, parameters, updated_by_staff_id, updated_at
         ) VALUES 
           ($1, $2, 'handler_1', '0 3 * * *', TRUE, 1, 80, 'maintenance', 300, 3, 100, 'skip', '{}'::jsonb, $5, NOW()),
           ($3, $4, 'handler_2', '0 3 * * *', TRUE, 1, 70, 'maintenance', 300, 3, 100, 'skip', '{}'::jsonb, $5, NOW());`,
        [job1Id, job1Key, job2Id, job2Key, staffId],
      );

      try {
        const claimService = new JobClaimService(db);

        // Enqueue one occurrence for each job
        const e1 = await claimService.enqueueOccurrence({
          scheduledJobId: job1Id,
          occurrenceKey: '2026-10-25T03:00:00Z',
          triggerType: 'schedule',
          scheduledFor: new Date(),
        });
        const e2 = await claimService.enqueueOccurrence({
          scheduledJobId: job2Id,
          occurrenceKey: '2026-10-25T03:00:00Z',
          triggerType: 'schedule',
          scheduledFor: new Date(),
        });

        expect(e1.enqueued).toBe(true);
        expect(e2.enqueued).toBe(true);

        // Two concurrent workers claim
        const workerAId = `worker-A-${randomUUID().slice(0, 6)}`;
        const workerBId = `worker-B-${randomUUID().slice(0, 6)}`;

        const [claimA, claimB] = await Promise.all([
          claimService.claimNextDueRun(workerAId),
          claimService.claimNextDueRun(workerBId),
        ]);

        expect(claimA).not.toBeNull();
        expect(claimB).not.toBeNull();
        expect(claimA?.id).not.toBe(claimB?.id);

        // Check attempts recorded
        const attemptsRes = await db.query<{
          run_id: string;
          worker_identity: string;
          outcome: string;
          fencing_token: string;
        }>(
          `SELECT run_id, worker_identity, outcome, fencing_token 
           FROM job_attempts 
           WHERE run_id IN ($1, $2);`,
          [claimA?.id, claimB?.id],
        );

        expect(attemptsRes.rows).toHaveLength(2);
        expect(attemptsRes.rows.every((r) => r.outcome === 'running')).toBe(
          true,
        );
        expect(attemptsRes.rows.every((r) => r.fencing_token === '1')).toBe(
          true,
        );
      } finally {
        await db.query(
          `DELETE FROM job_attempts WHERE run_id IN (SELECT id FROM job_runs WHERE scheduled_job_id IN ($1, $2))`,
          [job1Id, job2Id],
        );
        await db.query(
          `DELETE FROM job_runs WHERE scheduled_job_id IN ($1, $2)`,
          [job1Id, job2Id],
        );
        await db.query(`DELETE FROM scheduled_jobs WHERE id IN ($1, $2)`, [
          job1Id,
          job2Id,
        ]);
      }
    });

    it('heavy slot mutual exclusion: only one worker can hold heavy slot 1 at any time', async () => {
      if (!dbAvailable || !db) return;

      const leaseService = new WorkerLeaseService(db);
      const worker1 = `worker-1-${randomUUID().slice(0, 6)}`;
      const worker2 = `worker-2-${randomUUID().slice(0, 6)}`;

      try {
        // Worker 1 acquires heavy slot 1 for 30s
        const res1 = await leaseService.acquireSlot('heavy', 1, worker1, 30);
        expect(res1.acquired).toBe(true);
        expect(res1.fencingToken).toBeDefined();

        // Worker 2 attempts to acquire heavy slot 1: must yield
        const res2 = await leaseService.acquireSlot('heavy', 1, worker2, 30);
        expect(res2.acquired).toBe(false);

        // Worker 1 releases slot
        await leaseService.releaseSlot('heavy', 1, worker1);

        // Worker 2 can now acquire slot
        const res3 = await leaseService.acquireSlot('heavy', 1, worker2, 30);
        expect(res3.acquired).toBe(true);
        // Monotonic fencing token
        expect(BigInt(res3.fencingToken!)).toBeGreaterThan(
          BigInt(res1.fencingToken!),
        );

        await leaseService.releaseSlot('heavy', 1, worker2);
      } finally {
        await db.query(
          `DELETE FROM worker_leases WHERE group_key = 'heavy' AND slot_number = 1`,
        );
      }
    });

    it('crash recovery and checkpoint resume: worker resumes from last committed checkpoint', async () => {
      if (!dbAvailable || !db) return;

      const { staffId } = await createTestStaffProfile(db);
      const jobId = randomUUID();
      const jobKey = `resume_job_${randomUUID().slice(0, 8)}`;

      await db.query(
        `INSERT INTO scheduled_jobs (
           id, job_key, handler_key, cron_expression, enabled, config_revision,
           priority, concurrency_group, timeout_seconds, max_attempts, batch_size,
           catchup_policy, parameters, updated_by_staff_id, updated_at
         ) VALUES (
           $1, $2, 'chunk_resume_handler', '0 3 * * *', TRUE, 1,
           85, 'light', 300, 3, 100,
           'skip', '{}'::jsonb, $3, NOW()
         );`,
        [jobId, jobKey, staffId],
      );

      const claimService = new JobClaimService(db);
      const registry = new JobHandlerRegistry();
      const leaseService = new WorkerLeaseService(db);
      const runner = new JobRunnerService(db, registry, leaseService);
      const recoveryService = new JobRecoveryService(db);

      try {
        await claimService.enqueueOccurrence({
          scheduledJobId: jobId,
          occurrenceKey: '2026-10-25T03:00:00Z',
          triggerType: 'schedule',
          scheduledFor: new Date(),
        });

        // Claim run as crashed worker
        const claimedRun =
          await claimService.claimNextDueRun('crashed-worker-A');
        expect(claimedRun).not.toBeNull();
        if (!claimedRun) return;

        // Simulate crash: worker committed checkpoint at offset 100, but lease expired
        await db.query(
          `UPDATE job_runs
           SET checkpoint = '{"offset": 100}'::jsonb,
               processed_count = 100,
               lease_until = NOW() - INTERVAL '5 seconds'
           WHERE id = $1;`,
          [claimedRun.id],
        );

        // Watchdog recovery reclaims the expired lease
        const recoverySummary = await recoveryService.recoverExpiredLeases();
        expect(recoverySummary.recoveredRuns).toBeGreaterThanOrEqual(1);

        // Verify status is retry_wait, fencing_token bumped to 2
        const checkRes = await db.query<{
          status: string;
          fencing_token: string;
          checkpoint: any;
        }>(
          `SELECT status, fencing_token, checkpoint FROM job_runs WHERE id = $1;`,
          [claimedRun.id],
        );
        expect(checkRes.rows[0]?.status).toBe('retry_wait');
        expect(checkRes.rows[0]?.fencing_token).toBe('2');
        expect(checkRes.rows[0]?.checkpoint).toEqual({ offset: 100 });

        // Register handler that finishes remaining 200 items
        const chunkHandler: JobHandler<{ offset: number }> = {
          handlerKey: 'chunk_resume_handler',
          executeChunk: vi.fn().mockImplementation(async (ctx) => {
            expect(ctx.checkpoint.offset).toBe(100); // Successfully resumed from offset 100!
            return {
              processedCount: 200,
              skippedCount: 0,
              checkpoint: { offset: 300 },
              isFinished: true,
            };
          }),
        };
        registry.register(chunkHandler);

        // New worker claims and executes
        const nextClaim = await claimService.claimNextDueRun('worker-B');
        expect(nextClaim).not.toBeNull();
        if (!nextClaim) return;

        const execResult = await runner.executeRun(nextClaim, 'worker-B');
        expect(execResult.outcome).toBe('succeeded');
        expect(chunkHandler.executeChunk).toHaveBeenCalledTimes(1);

        // Verify final DB state
        const finalRun = await db.query<{
          status: string;
          processed_count: string;
          checkpoint: any;
        }>(
          `SELECT status, processed_count, checkpoint FROM job_runs WHERE id = $1;`,
          [claimedRun.id],
        );
        expect(finalRun.rows[0]?.status).toBe('succeeded');
        expect(finalRun.rows[0]?.processed_count).toBe('300'); // 100 prior + 200 chunk = 300 total!
      } finally {
        await db.query(
          `DELETE FROM job_attempts WHERE run_id IN (SELECT id FROM job_runs WHERE scheduled_job_id = $1)`,
          [jobId],
        );
        await db.query(`DELETE FROM job_runs WHERE scheduled_job_id = $1`, [
          jobId,
        ]);
        await db.query(`DELETE FROM scheduled_jobs WHERE id = $1`, [jobId]);
      }
    });

    it('snapshot immutability: parent job config edit does not drift frozen enqueued run snapshot', async () => {
      if (!dbAvailable || !db) return;

      const { staffId } = await createTestStaffProfile(db);
      const jobId = randomUUID();
      const jobKey = `immutable_job_${randomUUID().slice(0, 8)}`;

      // Create job at revision 1 with timeout 300
      await db.query(
        `INSERT INTO scheduled_jobs (
           id, job_key, handler_key, cron_expression, enabled, config_revision,
           priority, concurrency_group, timeout_seconds, max_attempts, batch_size,
           catchup_policy, parameters, updated_by_staff_id, updated_at
         ) VALUES (
           $1, $2, 'immutable_handler', '0 3 * * *', TRUE, 1,
           50, 'maintenance', 300, 3, 100,
           'skip', '{"original": true}'::jsonb, $3, NOW()
         );`,
        [jobId, jobKey, staffId],
      );

      const claimService = new JobClaimService(db);

      try {
        const enq = await claimService.enqueueOccurrence({
          scheduledJobId: jobId,
          occurrenceKey: '2026-10-25T03:00:00Z',
          triggerType: 'schedule',
          scheduledFor: new Date(),
        });

        expect(enq.enqueued).toBe(true);

        // Now mutate parent scheduled_job to revision 2 with timeout 900 and new parameters
        await db.query(
          `UPDATE scheduled_jobs
           SET config_revision = 2,
               timeout_seconds = 900,
               parameters = '{"original": false, "updated": true}'::jsonb,
               updated_at = NOW()
           WHERE id = $1;`,
          [jobId],
        );

        // Enqueued run must remain on revision 1 with timeout 300 and original parameters
        const runRes = await db.query<{
          config_revision: string;
          execution_config_snapshot: any;
        }>(
          `SELECT config_revision, execution_config_snapshot FROM job_runs WHERE id = $1;`,
          [enq.runId],
        );

        expect(runRes.rows[0]?.config_revision).toBe('1');
        const snapshot = runRes.rows[0]?.execution_config_snapshot;
        expect(snapshot.config_revision).toBe('1');
        expect(snapshot.timeout_seconds).toBe(300);
        expect(snapshot.parameters).toEqual({ original: true });
      } finally {
        await db.query(`DELETE FROM job_runs WHERE scheduled_job_id = $1`, [
          jobId,
        ]);
        await db.query(`DELETE FROM scheduled_jobs WHERE id = $1`, [jobId]);
      }
    });
  });
});
