import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../platform/database/database.service.js';

export interface AcquireSlotResult {
  acquired: boolean;
  fencingToken?: string;
  leaseUntil?: Date;
}

@Injectable()
export class WorkerLeaseService {
  private readonly logger = new Logger(WorkerLeaseService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  /**
   * Atomically acquires or re-claims a concurrency group slot (e.g. group_key='heavy', slot_number=1).
   * Monotonically increments fencing_token on new ownership.
   */
  async acquireSlot(
    groupKey: string,
    slotNumber: number,
    workerId: string,
    durationSeconds = 30,
  ): Promise<AcquireSlotResult> {
    const client = await this.databaseService.getClient();

    try {
      await client.query('BEGIN;');

      // 1. Ensure the slot row exists
      await client.query(
        `INSERT INTO worker_leases (group_key, slot_number, owner_key, lease_until, fencing_token, updated_at)
         VALUES ($1, $2, NULL, NULL, 0, NOW())
         ON CONFLICT (group_key, slot_number) DO NOTHING;`,
        [groupKey, slotNumber],
      );

      // 2. Lock the slot row
      const selectRes = await client.query<{
        id: string;
        owner_key: string | null;
        lease_until: Date | null;
        fencing_token: string | number;
      }>(
        `SELECT id, owner_key, lease_until, fencing_token
         FROM worker_leases
         WHERE group_key = $1 AND slot_number = $2
         FOR UPDATE;`,
        [groupKey, slotNumber],
      );

      const slot = selectRes.rows[0];
      if (!slot) {
        await client.query('ROLLBACK;');
        return { acquired: false };
      }

      const now = Date.now();
      const leaseUntilTime = slot.lease_until
        ? new Date(slot.lease_until).getTime()
        : 0;
      const isOccupiedByOther =
        slot.owner_key !== null &&
        slot.owner_key !== workerId &&
        leaseUntilTime > now;

      if (isOccupiedByOther) {
        await client.query('COMMIT;');
        return { acquired: false };
      }

      // 3. Acquire slot with incremented fencing token
      const updateRes = await client.query<{
        fencing_token: string | number;
        lease_until: Date;
      }>(
        `UPDATE worker_leases
         SET owner_key = $1,
             lease_until = NOW() + ($2 || ' seconds')::interval,
             fencing_token = fencing_token + 1,
             updated_at = NOW()
         WHERE group_key = $3 AND slot_number = $4
         RETURNING fencing_token, lease_until;`,
        [workerId, durationSeconds, groupKey, slotNumber],
      );

      await client.query('COMMIT;');

      const updated = updateRes.rows[0];
      if (!updated) {
        return { acquired: false };
      }

      return {
        acquired: true,
        fencingToken: String(updated.fencing_token),
        leaseUntil: updated.lease_until,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK;');
      } catch {
        // Suppress rollback error
      }
      this.logger.error(
        `Failed to acquire worker lease slot (${groupKey}, ${slotNumber}): ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Heartbeats/renews an actively held slot lease under the same fencing token.
   */
  async renewSlot(
    groupKey: string,
    slotNumber: number,
    workerId: string,
    durationSeconds: number,
    fencingToken: string,
  ): Promise<boolean> {
    const client = await this.databaseService.getClient();
    try {
      const result = await client.query(
        `UPDATE worker_leases
         SET lease_until = NOW() + ($1 || ' seconds')::interval,
             updated_at = NOW()
         WHERE group_key = $2
           AND slot_number = $3
           AND owner_key = $4
           AND fencing_token = $5
         RETURNING id;`,
        [durationSeconds, groupKey, slotNumber, workerId, fencingToken],
      );
      return (result.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  /**
   * Releases an actively held slot lease.
   */
  async releaseSlot(
    groupKey: string,
    slotNumber: number,
    workerId: string,
  ): Promise<void> {
    const client = await this.databaseService.getClient();
    try {
      await client.query(
        `UPDATE worker_leases
         SET owner_key = NULL,
             lease_until = NULL,
             updated_at = NOW()
         WHERE group_key = $1
           AND slot_number = $2
           AND owner_key = $3;`,
        [groupKey, slotNumber, workerId],
      );
    } finally {
      client.release();
    }
  }
}
