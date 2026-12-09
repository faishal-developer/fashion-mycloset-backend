import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import {
  PERMISSIONS_CATALOG,
  STANDARD_BUSINESS_PERMISSION_CODES,
} from './permissions.catalog.js';

export interface SeedResult {
  rolesSeeded: number;
  permissionsSeeded: number;
  rolePermissionsSeeded: number;
}

@Injectable()
export class IdentitySeedService {
  private readonly logger = new Logger(IdentitySeedService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Idempotently seeds the 3 fixed staff roles, the full permissions catalog,
   * and role_permissions defaults in a single atomic transaction.
   */
  async seedRolesAndPermissions(clientOrDb?: PoolClient): Promise<SeedResult> {
    if (clientOrDb) {
      return this.executeSeed(clientOrDb);
    }
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN;');
      const res = await this.executeSeed(client);
      await client.query('COMMIT;');
      return res;
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  private async executeSeed(client: PoolClient): Promise<SeedResult> {
    // 1. Seed 3 fixed roles
    const roles = [
      { code: 'super_admin', name: 'Super Admin', defaultBusinessAccess: true },
      { code: 'admin', name: 'Admin', defaultBusinessAccess: true },
      {
        code: 'maker_agent',
        name: 'Maker Agent',
        defaultBusinessAccess: false,
      },
    ];

    let rolesCount = 0;
    for (const r of roles) {
      await client.query(
        `INSERT INTO staff_roles (code, name, default_business_access, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (code) DO UPDATE
         SET name = EXCLUDED.name,
             default_business_access = EXCLUDED.default_business_access,
             updated_at = NOW();`,
        [r.code, r.name, r.defaultBusinessAccess],
      );
      rolesCount++;
    }

    // Query role IDs for role_permissions mapping
    const rolesRes = await client.query<{ id: string; code: string }>(
      `SELECT id, code FROM staff_roles WHERE code IN ('super_admin', 'admin', 'maker_agent');`,
    );
    const roleIdMap = new Map<string, string>();
    for (const row of rolesRes.rows) {
      roleIdMap.set(row.code, row.id);
    }

    const superAdminRoleId = roleIdMap.get('super_admin');
    const adminRoleId = roleIdMap.get('admin');

    if (!superAdminRoleId || !adminRoleId) {
      throw new Error('Failed to resolve seeded staff role IDs');
    }

    // 2. Seed permissions catalog
    let permissionsCount = 0;
    for (const p of PERMISSIONS_CATALOG) {
      await client.query(
        `INSERT INTO permissions (code, module, action, governance_only)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (code) DO UPDATE
         SET module = EXCLUDED.module,
             action = EXCLUDED.action,
             governance_only = EXCLUDED.governance_only;`,
        [p.code, p.module, p.action, p.governanceOnly],
      );
      permissionsCount++;
    }

    // Query permission IDs
    const permsRes = await client.query<{
      id: string;
      code: string;
      governance_only: boolean;
    }>(`SELECT id, code, governance_only FROM permissions;`);

    // 3. Seed role_permissions defaults
    // - super_admin receives all permissions
    // - admin receives all standard business permissions (governance_only = false)
    // - maker_agent receives zero default permissions
    let rolePermsCount = 0;

    for (const perm of permsRes.rows) {
      // Super admin gets all permissions
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_id)
         VALUES ($1, $2)
         ON CONFLICT (role_id, permission_id) DO NOTHING;`,
        [superAdminRoleId, perm.id],
      );
      rolePermsCount++;

      // Admin gets standard business permissions only
      if (
        !perm.governance_only &&
        STANDARD_BUSINESS_PERMISSION_CODES.has(perm.code)
      ) {
        await client.query(
          `INSERT INTO role_permissions (role_id, permission_id)
           VALUES ($1, $2)
           ON CONFLICT (role_id, permission_id) DO NOTHING;`,
          [adminRoleId, perm.id],
        );
        rolePermsCount++;
      }
    }

    this.logger.log(
      `Seeded ${rolesCount} roles, ${permissionsCount} permissions, ${rolePermsCount} role defaults`,
    );

    return {
      rolesSeeded: rolesCount,
      permissionsSeeded: permissionsCount,
      rolePermissionsSeeded: rolePermsCount,
    };
  }
}
