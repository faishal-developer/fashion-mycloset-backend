import { describe, it, expect } from 'vitest';
import {
  buildExecutionConfigSnapshot,
  validateExecutionConfigSnapshot,
  REQUIRED_SNAPSHOT_KEYS,
  MAX_SNAPSHOT_BYTE_SIZE,
} from '../../src/modules/operations/jobs/snapshot-builder.js';
import type { ScheduledJobRecord } from '../../src/modules/operations/jobs/job.types.js';

describe('OPS-002 — Execution Config Snapshot Unit Tests', () => {
  const dummyJob: ScheduledJobRecord = {
    id: 'b6f5cfd9-2222-4777-9000-000000000001',
    jobKey: 'cod_review',
    handlerKey: 'cod_review_handler',
    cronExpression: '0 3 * * *',
    timezone: 'Asia/Dhaka',
    enabled: true,
    configRevision: '3',
    nextRunAt: new Date(),
    priority: 80,
    concurrencyGroup: 'heavy',
    timeoutSeconds: 600,
    maxAttempts: 5,
    batchSize: 200,
    catchupPolicy: 'latest',
    parameters: { reconcileThreshold: 100 },
    updatedByStaffId: 'staff-uuid-001',
    updatedAt: new Date(),
    createdAt: new Date(),
  };

  it('builds canonical execution snapshot with exactly the 15 required keys', () => {
    const { snapshot, serialized } = buildExecutionConfigSnapshot(dummyJob);

    expect(snapshot.schema_version).toBe('1');
    expect(snapshot.config_revision).toBe('3');
    expect(snapshot.job_key).toBe('cod_review');
    expect(snapshot.handler_key).toBe('cod_review_handler');
    expect(snapshot.cron_expression).toBe('0 3 * * *');
    expect(snapshot.timezone).toBe('Asia/Dhaka');
    expect(snapshot.priority).toBe(80);
    expect(snapshot.concurrency_group).toBe('heavy');
    expect(snapshot.timeout_seconds).toBe(600);
    expect(snapshot.max_attempts).toBe(5);
    expect(snapshot.batch_size).toBe(200);
    expect(snapshot.catchup_policy).toBe('latest');
    expect(snapshot.parameters).toEqual({ reconcileThreshold: 100 });
    expect(snapshot.retry_policy).toEqual({
      base_backoff_seconds: 5,
      max_backoff_seconds: 300,
      max_attempts: 5,
    });
    expect(snapshot.run_window).toEqual({
      timezone: 'Asia/Dhaka',
      start_hour: 3,
      end_hour: 7,
    });

    // Check all 15 required keys
    for (const key of REQUIRED_SNAPSHOT_KEYS) {
      expect(key in snapshot).toBe(true);
    }
    expect(REQUIRED_SNAPSHOT_KEYS).toHaveLength(15);

    // Byte size check (<= 4KiB)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      MAX_SNAPSHOT_BYTE_SIZE,
    );
  });

  it('supports overriding parameters and batchSize at enqueue time', () => {
    const { snapshot } = buildExecutionConfigSnapshot(dummyJob, {
      parameters: { manualRun: true },
      batchSize: 50,
    });

    expect(snapshot.parameters).toEqual({ manualRun: true });
    expect(snapshot.batch_size).toBe(50);
  });

  it('throws error when serialized snapshot exceeds 4096 bytes', () => {
    const hugeParameters: Record<string, string> = {};
    for (let i = 0; i < 200; i++) {
      hugeParameters[`huge_key_${i}`] = 'x'.repeat(50);
    }

    expect(() =>
      buildExecutionConfigSnapshot(dummyJob, {
        parameters: hugeParameters,
      }),
    ).toThrow(/exceeds maximum allowed size of 4096 bytes/);
  });

  it('validates a valid snapshot object successfully', () => {
    const { snapshot } = buildExecutionConfigSnapshot(dummyJob);
    const validated = validateExecutionConfigSnapshot(snapshot);
    expect(validated.schema_version).toBe('1');
    expect(validated.config_revision).toBe('3');
  });

  it('rejects snapshot with missing required keys', () => {
    const incomplete = {
      schema_version: '1',
      config_revision: '1',
      job_key: 'test',
    };

    expect(() => validateExecutionConfigSnapshot(incomplete)).toThrow(
      /missing required key/,
    );
  });

  it('rejects snapshot with unsupported schema_version', () => {
    const { snapshot } = buildExecutionConfigSnapshot(dummyJob);
    const altered = { ...snapshot, schema_version: '2' };

    expect(() => validateExecutionConfigSnapshot(altered)).toThrow(
      /Unsupported execution config snapshot schema_version: "2"/,
    );
  });

  it('snapshot remains immutable when original job definition is mutated', () => {
    const jobCopy = { ...dummyJob };
    const { snapshot } = buildExecutionConfigSnapshot(jobCopy);

    // Mutate job definition
    jobCopy.configRevision = '4';
    jobCopy.timeoutSeconds = 999;
    jobCopy.parameters = { mutated: true };

    // Snapshot is untouched
    expect(snapshot.config_revision).toBe('3');
    expect(snapshot.timeout_seconds).toBe(600);
    expect(snapshot.parameters).toEqual({ reconcileThreshold: 100 });
  });
});
