import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import type { EffectiveStaffAuthority } from './identity.types.js';

@Injectable()
export class LastOwnerService {
  private readonly logger = new Logger(LastOwnerService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Asserts that deactivating or demoting the specified staff profile does not leave the system
   * without an active Super Admin.
   *
   * Serializes active Super Admin checks under `FOR UPDATE` row locks to prevent
   * concurrent race conditions between simultaneous deactivation requests.
   */
  async assertCanDeactivateStaff(
    targetStaffId: string,
    client?: PoolClient,
  ): Promise<void> {
    const runner = async (c: PoolClient) => {
      // 1. Lock and count all currently active Super Admins
      const activeSuperAdminsRes = await c.query<{
        id: string;
        status: string;
      }>(
        `SELECT sp.id, sp.status
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sr.code = 'super_admin' AND sp.status = 'active'
         FOR UPDATE OF sp;`,
      );

      const activeSuperAdmins = activeSuperAdminsRes.rows;
      const isTargetActiveSuperAdmin = activeSuperAdmins.some(
        (row) => row.id === targetStaffId,
      );

      // If the target is an active Super Admin and is the last one remaining, reject
      if (isTargetActiveSuperAdmin && activeSuperAdmins.length <= 1) {
        this.logger.warn(
          `Prevented disabling last active Super Admin (staffId: ${targetStaffId})`,
        );
        throw new DomainException('RESOURCE_IN_USE', {
          message: 'Cannot disable or delete the last active Super Admin',
        });
      }
    };

    if (client) {
      await runner(client);
    } else {
      const c = await this.db.getClient();
      try {
        await c.query('BEGIN;');
        await runner(c);
        await c.query('COMMIT;');
      } catch (err) {
        await c.query('ROLLBACK;');
        throw err;
      } finally {
        c.release();
      }
    }
  }

  /**
   * Asserts that disabling a customer user account does not bypass staff governance
   * or disable the last active Super Admin.
   *
   * If the user also holds a staff profile:
   * 1. Requires Super Admin governance authority ('O').
   * 2. If the user is an active Super Admin, checks that they are not the last active owner.
   */
  async assertCanDeactivateUser(
    targetUserId: string,
    actorAuthority: EffectiveStaffAuthority,
    client?: PoolClient,
  ): Promise<void> {
    const runner = async (c: PoolClient) => {
      // Check if user has an associated staff profile
      const staffRes = await c.query<{
        id: string;
        status: string;
        role_code: string;
      }>(
        `SELECT sp.id, sp.status, sr.code AS role_code
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sp.user_id = $1
         FOR UPDATE OF sp;`,
        [targetUserId],
      );

      if (staffRes.rowCount === 0 || !staffRes.rows[0]) {
        // Plain customer user, safe to deactivate
        return;
      }

      const staff = staffRes.rows[0];

      // Deactivating a staff member via customer route strictly requires Super Admin authority
      if (!actorAuthority.isSuperAdmin) {
        throw new DomainException('PERMISSION_DENIED', {
          message:
            'Customer management cannot disable an account with an associated staff profile; Super Admin governance required',
        });
      }

      // If the staff profile is an active Super Admin, enforce the last owner check
      if (staff.role_code === 'super_admin' && staff.status === 'active') {
        await this.assertCanDeactivateStaff(staff.id, c);
      }
    };

    if (client) {
      await runner(client);
    } else {
      const c = await this.db.getClient();
      try {
        await c.query('BEGIN;');
        await runner(c);
        await c.query('COMMIT;');
      } catch (err) {
        await c.query('ROLLBACK;');
        throw err;
      } finally {
        c.release();
      }
    }
  }
}
