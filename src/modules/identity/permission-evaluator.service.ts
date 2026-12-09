import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import type {
  EffectiveStaffAuthority,
  StaffRoleCode,
} from './identity.types.js';

interface CachedAuthority {
  revision: number;
  authority: EffectiveStaffAuthority;
}

@Injectable()
export class PermissionEvaluatorService {
  private readonly logger = new Logger(PermissionEvaluatorService.name);

  // In-memory bounded cache keyed by staffId:revision
  private readonly cache = new Map<string, CachedAuthority>();
  private readonly maxCacheEntries = 1000;

  constructor(private readonly db: DatabaseService) {}

  /**
   * Evaluates the current effective role and permission authority for a staff member.
   *
   * Strictly complies with TECHNICAL SPECIFICATION.md § 8.2:
   * 1. Reads current staff status, user status, role code, and permission_revision from PostgreSQL.
   * 2. Checks active status on each protected action; non-active staff or user is rejected immediately.
   * 3. Revision-gated cache: Cached permission sets are usable only if the PostgreSQL revision matches.
   * 4. Evaluates role defaults and per-staff overrides:
   *    - super_admin: unrestricted business and governance access; cannot be restricted by overrides.
   *    - admin: standard business defaults minus 'deny' overrides; no governance access.
   *    - maker_agent: zero defaults plus non-governance 'allow' overrides; no governance access.
   */
  async evaluateAuthority(staffId: string): Promise<EffectiveStaffAuthority> {
    if (typeof this.db.isConfigured === 'function' && !this.db.isConfigured()) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Staff identity cannot be verified (database unavailable)',
      });
    }

    // 1. Mandatory live status and revision check from PostgreSQL
    const statusRes = await this.db.query<{
      staff_id: string;
      user_id: string;
      staff_status: string;
      user_status: string;
      permission_revision: string;
      role_code: StaffRoleCode;
    }>(
      `SELECT sp.id AS staff_id,
              sp.user_id,
              sp.status AS staff_status,
              sp.permission_revision,
              u.status AS user_status,
              sr.code AS role_code
       FROM staff_profiles sp
       JOIN users u ON sp.user_id = u.id
       JOIN staff_roles sr ON sp.role_id = sr.id
       WHERE sp.id = $1;`,
      [staffId],
    );

    if (statusRes.rowCount === 0 || !statusRes.rows[0]) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Staff identity not found',
      });
    }

    const row = statusRes.rows[0];
    const revision = Number(row.permission_revision);

    if (row.staff_status !== 'active') {
      throw new DomainException('PERMISSION_DENIED', {
        message: 'Staff profile is disabled',
      });
    }

    if (row.user_status !== 'active') {
      throw new DomainException('PERMISSION_DENIED', {
        message: 'User account is not active',
      });
    }

    // 2. Check revision-gated cache
    const cacheKey = `${staffId}:${revision}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.revision === revision) {
      return cached.authority;
    }

    // 3. Compute effective permissions from database
    const effectivePermissions = await this.computePermissionsFromDb(
      staffId,
      row.role_code,
    );

    const isSuperAdmin = row.role_code === 'super_admin';
    const isGovernance = isSuperAdmin;

    const authority: EffectiveStaffAuthority = {
      staffId: row.staff_id,
      userId: row.user_id,
      roleCode: row.role_code,
      staffStatus: 'active',
      userStatus: 'active',
      permissionRevision: revision,
      isSuperAdmin,
      isGovernance,
      permissions: effectivePermissions,
      hasPermission(code: string): boolean {
        if (isSuperAdmin) return true;
        return effectivePermissions.has(code);
      },
      hasAllPermissions(...codes: string[]): boolean {
        if (isSuperAdmin) return true;
        return codes.every((code) => effectivePermissions.has(code));
      },
    };

    // Store in bounded LRU-like cache
    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(cacheKey, { revision, authority });

    return authority;
  }

  private async computePermissionsFromDb(
    staffId: string,
    roleCode: StaffRoleCode,
  ): Promise<ReadonlySet<string>> {
    // Super admin has all permissions; no database permission joins needed
    if (roleCode === 'super_admin') {
      const allPermsRes = await this.db.query<{ code: string }>(
        `SELECT code FROM permissions;`,
      );
      return new Set(allPermsRes.rows.map((p) => p.code));
    }

    const permissions = new Set<string>();

    if (roleCode === 'admin') {
      // 1. Load Admin default business permissions
      const defaultsRes = await this.db.query<{ code: string }>(
        `SELECT p.code
         FROM role_permissions rp
         JOIN permissions p ON rp.permission_id = p.id
         JOIN staff_roles sr ON rp.role_id = sr.id
         WHERE sr.code = 'admin' AND p.governance_only = FALSE;`,
      );
      for (const row of defaultsRes.rows) {
        permissions.add(row.code);
      }

      // 2. Apply staff overrides: subtract explicit 'deny'
      const overridesRes = await this.db.query<{
        code: string;
        effect: string;
      }>(
        `SELECT p.code, spo.effect
         FROM staff_permission_overrides spo
         JOIN permissions p ON spo.permission_id = p.id
         WHERE spo.staff_id = $1;`,
        [staffId],
      );

      for (const row of overridesRes.rows) {
        if (row.effect === 'deny') {
          permissions.delete(row.code);
        }
      }
    } else if (roleCode === 'maker_agent') {
      // Maker Agent starts with zero permissions; only explicit non-governance 'allow' overrides apply
      const overridesRes = await this.db.query<{
        code: string;
        effect: string;
      }>(
        `SELECT p.code, spo.effect
         FROM staff_permission_overrides spo
         JOIN permissions p ON spo.permission_id = p.id
         WHERE spo.staff_id = $1 AND p.governance_only = FALSE;`,
        [staffId],
      );

      for (const row of overridesRes.rows) {
        if (row.effect === 'allow') {
          permissions.add(row.code);
        }
      }
    }

    return permissions;
  }

  /**
   * Manually clears cached authorities. Useful in testing or after administrative updates.
   */
  clearCache(): void {
    this.cache.clear();
  }
}
