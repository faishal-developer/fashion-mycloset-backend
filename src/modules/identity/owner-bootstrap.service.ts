import { Injectable, Logger } from '@nestjs/common';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { IdentitySeedService } from './identity-seed.service.js';
import type {
  BootstrapOwnerInput,
  BootstrapOwnerResult,
} from './identity.types.js';

export function hashBootstrapPassword(password: string): string {
  if (password.length < 12 || password.length > 128) {
    throw new Error('Password must be between 12 and 128 characters');
  }
  const salt = randomBytes(16).toString('hex');
  const derivedKey = scryptSync(password, salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return `$scrypt$N=16384,r=8,p=1$${salt}$${derivedKey.toString('hex')}`;
}

@Injectable()
export class OwnerBootstrapService {
  private readonly logger = new Logger(OwnerBootstrapService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly seedService: IdentitySeedService,
  ) {}

  /**
   * Idempotently bootstraps the initial system owner as Super Admin.
   *
   * If an active Super Admin already exists, halts safely without altering data.
   * If none exists, creates user, staff profile, seeds roles/permissions,
   * and records an immutable audit event in audit_events.
   */
  async bootstrapOwner(
    input: BootstrapOwnerInput,
  ): Promise<BootstrapOwnerResult> {
    const emailNormalized = input.email.trim().toLowerCase();
    const phoneE164 = input.phone.trim();
    const displayName = input.displayName.trim();
    const correlationId = input.correlationId ?? randomUUID();

    if (!emailNormalized || !phoneE164) {
      throw new Error('Owner email and phone are required for bootstrapping');
    }

    const passwordHash = hashBootstrapPassword(input.password);

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');
      // 1. Ensure roles and permissions exist
      await this.seedService.seedRolesAndPermissions(client);

      // 2. Serialized check for existing active Super Admin under row lock
      const existingOwnerRes = await client.query<{
        id: string;
        email_normalized: string;
      }>(
        `SELECT sp.id, u.email_normalized
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         JOIN users u ON sp.user_id = u.id
         WHERE sr.code = 'super_admin' AND sp.status = 'active'
         LIMIT 1
         FOR UPDATE OF sp;`,
      );

      if (existingOwnerRes.rowCount && existingOwnerRes.rowCount > 0) {
        const existing = existingOwnerRes.rows[0];
        this.logger.warn(
          `Owner bootstrap skipped: active Super Admin already exists (staffId: ${existing.id}, email: ${existing.email_normalized})`,
        );
        return {
          bootstrapped: false,
          reason: 'ALREADY_EXISTS',
          staffId: existing.id,
          email: existing.email_normalized,
        };
      }

      // 3. Resolve super_admin role ID
      const roleRes = await client.query<{ id: string }>(
        `SELECT id FROM staff_roles WHERE code = 'super_admin';`,
      );
      if (!roleRes.rows[0]?.id) {
        throw new Error('super_admin staff role is missing');
      }
      const superAdminRoleId = roleRes.rows[0].id;

      // 4. Create or activate root users record
      const existingUserRes = await client.query<{ id: string }>(
        `SELECT id FROM users
         WHERE email_normalized = $1 OR phone_e164 = $2
         LIMIT 1
         FOR UPDATE;`,
        [emailNormalized, phoneE164],
      );

      let userId: string;
      if (existingUserRes.rowCount && existingUserRes.rowCount > 0) {
        userId = existingUserRes.rows[0].id;
        await client.query(
          `UPDATE users
           SET status = 'active',
               password_hash = $1,
               email_verified_at = COALESCE(email_verified_at, NOW()),
               phone_verified_at = COALESCE(phone_verified_at, NOW()),
               auth_revision = auth_revision + 1,
               updated_at = NOW()
           WHERE id = $2;`,
          [passwordHash, userId],
        );
      } else {
        const newUserRes = await client.query<{ id: string }>(
          `INSERT INTO users (
             email_normalized, phone_e164, password_hash,
             email_verified_at, phone_verified_at,
             status, auth_revision, updated_at
           )
           VALUES ($1, $2, $3, NOW(), NOW(), 'active', 1, NOW())
           RETURNING id;`,
          [emailNormalized, phoneE164, passwordHash],
        );
        userId = newUserRes.rows[0].id;
      }

      // 5. Create or activate staff_profile
      const existingStaffRes = await client.query<{ id: string }>(
        `SELECT id FROM staff_profiles WHERE user_id = $1 LIMIT 1 FOR UPDATE;`,
        [userId],
      );

      let staffId: string;
      if (existingStaffRes.rowCount && existingStaffRes.rowCount > 0) {
        staffId = existingStaffRes.rows[0].id;
        await client.query(
          `UPDATE staff_profiles
           SET role_id = $1,
               display_name = $2,
               status = 'active',
               permission_revision = permission_revision + 1,
               updated_at = NOW()
           WHERE id = $3;`,
          [superAdminRoleId, displayName, staffId],
        );
      } else {
        const newStaffRes = await client.query<{ id: string }>(
          `INSERT INTO staff_profiles (
             user_id, role_id, display_name, status,
             permission_revision, updated_at
           )
           VALUES ($1, $2, $3, 'active', 1, NOW())
           RETURNING id;`,
          [userId, superAdminRoleId, displayName],
        );
        staffId = newStaffRes.rows[0].id;
      }

      // 6. Record immutable audit entry
      await client.query(
        `INSERT INTO audit_events (
           actor_user_id, actor_snapshot, action,
           resource_type, resource_identity,
           correlation_id, occurred_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, NOW());`,
        [
          userId,
          JSON.stringify({
            role: 'super_admin',
            email: emailNormalized,
            isBootstrap: true,
            displayName,
          }),
          'identity.owner_bootstrapped',
          'staff_profiles',
          staffId,
          correlationId,
        ],
      );

      this.logger.log(
        `Initial owner bootstrapped successfully (staffId: ${staffId}, userId: ${userId}, email: ${emailNormalized})`,
      );

      await client.query('COMMIT;');

      return {
        bootstrapped: true,
        reason: 'SUCCESS',
        staffId,
        userId,
        email: emailNormalized,
      };
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }
}
