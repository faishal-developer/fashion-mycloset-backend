import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { ETagService } from '../../platform/concurrency/etag.service.js';
import { CursorService } from '../../platform/pagination/cursor.service.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import { PAGE_LIMIT_POLICIES } from '../../platform/pagination/pagination.constants.js';
import { LastOwnerService } from '../last-owner.service.js';
import {
  PERMISSIONS_CATALOG,
  STANDARD_BUSINESS_PERMISSION_CODES,
} from '../permissions.catalog.js';
import type {
  PermissionOverridesInput,
  PermissionQueryInput,
  PermissionView,
  RevokeSessionsInput,
  RoleView,
  StaffCreateInput,
  StaffOverrideItem,
  StaffPatchInput,
  StaffQueryInput,
  StaffRoleCode,
  StaffStatusCode,
  StaffView,
} from './admin-staff.dto.js';

interface RawStaffRow {
  id: string;
  user_id: string;
  display_name: string;
  role: StaffRoleCode;
  status: StaffStatusCode;
  permission_revision: number | string;
  created_at: Date;
  updated_at: Date;
}

interface RawOverrideRow {
  staff_id: string;
  permission_code: string;
  effect: 'allow' | 'deny';
  changed_by_staff_id: string;
  updated_at: Date;
}

@Injectable()
export class AdminStaffService {
  private readonly logger = new Logger(AdminStaffService.name);

  // Cached full list of permission codes for super_admin
  private cachedAllPermissionCodes: string[] | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly cursorService: CursorService,
    private readonly etagService: ETagService,
    private readonly lastOwnerService: LastOwnerService,
  ) {}

  /**
   * GET /api/v1/admin/access/roles
   * Lists the three seeded fixed roles.
   */
  async listRoles(): Promise<RoleView[]> {
    const res = await this.db.query<{
      id: string;
      code: StaffRoleCode;
      name: string;
      default_business_access: boolean;
    }>(
      `SELECT id, code, name, default_business_access
       FROM staff_roles
       ORDER BY CASE code
         WHEN 'super_admin' THEN 1
         WHEN 'admin' THEN 2
         WHEN 'maker_agent' THEN 3
         ELSE 4
       END;`,
    );

    return res.rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      defaultBusinessAccess: row.default_business_access,
    }));
  }

  /**
   * GET /api/v1/admin/access/permissions
   * Lists permissions catalog, optionally filtered by module.
   */
  async listPermissions(
    query: PermissionQueryInput,
  ): Promise<PermissionView[]> {
    const params: unknown[] = [];
    let sql = `SELECT code, module, action, governance_only FROM permissions`;

    if (query.module) {
      params.push(query.module);
      sql += ` WHERE LOWER(module) = $1`;
    }

    sql += ` ORDER BY module ASC, action ASC;`;

    const res = await this.db.query<{
      code: string;
      module: string;
      action: string;
      governance_only: boolean;
    }>(sql, params);

    return res.rows.map((row) => ({
      code: row.code,
      module: row.module,
      action: row.action,
      governanceOnly: row.governance_only,
    }));
  }

  /**
   * GET /api/v1/admin/staff
   * Lists staff profiles with keyset cursor pagination and optional status filter.
   */
  async listStaff(
    query: StaffQueryInput,
    actorScope?: string,
  ): Promise<Page<StaffView>> {
    const limit = this.cursorService.resolvePageLimit(
      query.limit,
      PAGE_LIMIT_POLICIES.ADMIN_LISTS,
    );

    const filterState: Record<string, unknown> = {};
    if (query.status) filterState.status = query.status;

    let cursorPayload:
      ReturnType<typeof this.cursorService.decodeAndValidateCursor> | undefined;
    if (query.cursor) {
      cursorPayload = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters: filterState,
        scope: actorScope ?? 'super_admin',
      });
    }

    const params: unknown[] = [];
    const conditions: string[] = [];

    if (query.status) {
      params.push(query.status);
      conditions.push(`sp.status = $${params.length}`);
    }

    if (cursorPayload) {
      params.push(new Date(cursorPayload.lastValue as string));
      const valIdx = params.length;
      params.push(cursorPayload.lastId);
      const idIdx = params.length;

      conditions.push(
        `(sp.created_at < $${valIdx} OR (sp.created_at = $${valIdx} AND sp.id < $${idIdx}))`,
      );
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    params.push(limit + 1);
    const limitIdx = params.length;

    const listSql = `
      SELECT sp.id,
             sp.user_id,
             sp.display_name,
             sr.code AS role,
             sp.status,
             sp.permission_revision,
             sp.created_at,
             sp.updated_at
      FROM staff_profiles sp
      JOIN staff_roles sr ON sp.role_id = sr.id
      ${whereClause}
      ORDER BY sp.created_at DESC, sp.id DESC
      LIMIT $${limitIdx};
    `;

    const res = await this.db.query<RawStaffRow>(listSql, params);
    const hasMore = res.rows.length > limit;
    const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;

    const staffIds = pageRows.map((r) => r.id);
    const overridesByStaff = new Map<string, StaffOverrideItem[]>();

    if (staffIds.length > 0) {
      const overridesRes = await this.db.query<RawOverrideRow>(
        `SELECT spo.staff_id,
                p.code AS permission_code,
                spo.effect,
                spo.changed_by_staff_id,
                spo.updated_at
         FROM staff_permission_overrides spo
         JOIN permissions p ON spo.permission_id = p.id
         WHERE spo.staff_id = ANY($1)
         ORDER BY p.code ASC;`,
        [staffIds],
      );

      for (const ov of overridesRes.rows) {
        const list = overridesByStaff.get(ov.staff_id) ?? [];
        list.push({
          permissionCode: ov.permission_code,
          effect: ov.effect,
          changedByStaffId: ov.changed_by_staff_id,
          updatedAt: ov.updated_at.toISOString(),
        });
        overridesByStaff.set(ov.staff_id, list);
      }
    }

    const allPermissionCodes = await this.getAllPermissionCodes();

    const items: StaffView[] = pageRows.map((row) => {
      const staffOverrides = overridesByStaff.get(row.id) ?? [];
      const effectivePermissions = this.calculateEffectivePermissions(
        row.role,
        staffOverrides,
        allPermissionCodes,
      );

      return {
        id: row.id,
        userId: row.user_id,
        displayName: row.display_name,
        role: row.role,
        status: row.status,
        permissionRevision: Number(row.permission_revision),
        effectivePermissions,
        overrides: staffOverrides,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      };
    });

    return this.cursorService.buildPage(items, limit, (lastItem) => ({
      sort: 'created_at:desc,id:desc',
      lastValue: lastItem.createdAt,
      lastId: lastItem.id,
      filters: filterState,
      scope: actorScope ?? 'super_admin',
    }));
  }

  /**
   * GET /api/v1/admin/staff/:staffId
   * Retrieves single staff profile with effective permissions, overrides, and ETag.
   */
  async getStaff(staffId: string): Promise<{ staff: StaffView; etag: string }> {
    const res = await this.db.query<RawStaffRow>(
      `SELECT sp.id,
              sp.user_id,
              sp.display_name,
              sr.code AS role,
              sp.status,
              sp.permission_revision,
              sp.created_at,
              sp.updated_at
       FROM staff_profiles sp
       JOIN staff_roles sr ON sp.role_id = sr.id
       WHERE sp.id = $1;`,
      [staffId],
    );

    if (res.rowCount === 0 || !res.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Staff profile not found',
      });
    }

    const row = res.rows[0];
    const overridesRes = await this.db.query<RawOverrideRow>(
      `SELECT spo.staff_id,
              p.code AS permission_code,
              spo.effect,
              spo.changed_by_staff_id,
              spo.updated_at
       FROM staff_permission_overrides spo
       JOIN permissions p ON spo.permission_id = p.id
       WHERE spo.staff_id = $1
       ORDER BY p.code ASC;`,
      [staffId],
    );

    const overrides: StaffOverrideItem[] = overridesRes.rows.map((ov) => ({
      permissionCode: ov.permission_code,
      effect: ov.effect,
      changedByStaffId: ov.changed_by_staff_id,
      updatedAt: ov.updated_at.toISOString(),
    }));

    const allPermissionCodes = await this.getAllPermissionCodes();
    const effectivePermissions = this.calculateEffectivePermissions(
      row.role,
      overrides,
      allPermissionCodes,
    );

    const revision = Number(row.permission_revision);
    const etag = this.etagService.computeRevisionETag(
      'staff_profiles',
      staffId,
      revision,
    );

    const staff: StaffView = {
      id: row.id,
      userId: row.user_id,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      permissionRevision: revision,
      effectivePermissions,
      overrides,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };

    return { staff, etag };
  }

  /**
   * POST /api/v1/admin/staff
   * Creates/attaches a staff profile to an existing active, verified user.
   */
  async createStaff(
    input: StaffCreateInput,
    actorStaffId: string,
  ): Promise<{ staff: StaffView; etag: string }> {
    // 1. Verify user exists and check verification status
    const userRes = await this.db.query<{
      id: string;
      status: string;
      email_verified_at: Date | null;
      phone_verified_at: Date | null;
    }>(
      `SELECT id, status, email_verified_at, phone_verified_at
       FROM users
       WHERE id = $1;`,
      [input.userId],
    );

    if (userRes.rowCount === 0 || !userRes.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Target user account not found',
      });
    }

    const user = userRes.rows[0];

    // Must be active user
    if (user.status !== 'active') {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Staff account can only be assigned to an active user account',
      });
    }

    // Must be verified (email or phone)
    if (!user.email_verified_at && !user.phone_verified_at) {
      throw new DomainException('VALIDATION_FAILED', {
        message:
          'Staff account can only be assigned to a verified user with verified email or phone',
      });
    }

    // 2. Check if user already has a staff profile
    const existingStaffRes = await this.db.query<{ id: string }>(
      `SELECT id FROM staff_profiles WHERE user_id = $1;`,
      [input.userId],
    );
    if (existingStaffRes.rowCount && existingStaffRes.rowCount > 0) {
      throw new DomainException('RESOURCE_IN_USE', {
        message: 'User already has an associated staff profile',
      });
    }

    // 3. Resolve role ID
    const roleRes = await this.db.query<{ id: string }>(
      `SELECT id FROM staff_roles WHERE code = $1;`,
      [input.role],
    );
    if (roleRes.rowCount === 0 || !roleRes.rows[0]) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Role '${input.role}' does not exist`,
      });
    }
    const roleId = roleRes.rows[0].id;

    // 4. Create in atomic transaction
    const newStaffId = randomUUID();
    const client = await this.db.getClient();

    try {
      await client.query('BEGIN;');

      await client.query(
        `INSERT INTO staff_profiles (
          id,
          user_id,
          role_id,
          display_name,
          status,
          permission_revision,
          updated_at,
          created_at
        ) VALUES ($1, $2, $3, $4, 'active', 1, NOW(), NOW());`,
        [newStaffId, input.userId, roleId, input.displayName],
      );

      // Record immutable audit event
      await client.query(
        `INSERT INTO audit_events (
          id,
          aggregate_type,
          aggregate_id,
          event_type,
          actor_type,
          actor_id,
          reason,
          payload,
          created_at
        ) VALUES ($1, 'staff_profile', $2, 'staff.created', 'staff', $3, $4, $5, NOW());`,
        [
          randomUUID(),
          newStaffId,
          actorStaffId,
          input.reason,
          JSON.stringify({
            userId: input.userId,
            displayName: input.displayName,
            role: input.role,
            status: 'active',
          }),
        ],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }

    return await this.getStaff(newStaffId);
  }

  /**
   * PATCH /api/v1/admin/staff/:staffId
   * Updates staff display name, role, or status with last-owner protection.
   */
  async patchStaff(
    staffId: string,
    input: StaffPatchInput,
    actorStaffId: string,
    ifMatchHeader?: string,
  ): Promise<{ staff: StaffView; etag: string }> {
    const client = await this.db.getClient();

    try {
      await client.query('BEGIN;');

      // 1. Lock target staff profile
      const staffRes = await client.query<{
        id: string;
        user_id: string;
        role_id: string;
        display_name: string;
        status: StaffStatusCode;
        permission_revision: number | string;
        role_code: StaffRoleCode;
      }>(
        `SELECT sp.id,
                sp.user_id,
                sp.role_id,
                sp.display_name,
                sp.status,
                sp.permission_revision,
                sr.code AS role_code
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sp.id = $1
         FOR UPDATE OF sp;`,
        [staffId],
      );

      if (staffRes.rowCount === 0 || !staffRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: 'Staff profile not found',
        });
      }

      const current = staffRes.rows[0];
      const currentRevision = Number(current.permission_revision);

      // Validate If-Match ETag if supplied
      if (ifMatchHeader) {
        const expectedETag = this.etagService.computeRevisionETag(
          'staff_profiles',
          staffId,
          currentRevision,
        );
        const cleanIfMatch = ifMatchHeader.replace(/^W\//, '').trim();
        const cleanExpected = expectedETag.replace(/^W\//, '').trim();

        if (cleanIfMatch !== cleanExpected && cleanIfMatch !== '*') {
          throw new DomainException('EDIT_CONFLICT', {
            message: 'ETag precondition failed for staff update',
          });
        }
      }

      // Check last-owner invariant if demoting from super_admin or disabling
      const isDemotingSuperAdmin =
        current.role_code === 'super_admin' &&
        input.role !== undefined &&
        input.role !== 'super_admin';

      const isDisabling =
        input.status !== undefined &&
        input.status === 'disabled' &&
        current.status === 'active';

      if (
        isDemotingSuperAdmin ||
        (isDisabling && current.role_code === 'super_admin')
      ) {
        await this.lastOwnerService.assertCanDeactivateStaff(staffId, client);
      }

      // Resolve role ID if role is changing
      let newRoleId = current.role_id;
      let newRoleCode = current.role_code;
      if (input.role && input.role !== current.role_code) {
        const roleRes = await client.query<{ id: string }>(
          `SELECT id FROM staff_roles WHERE code = $1;`,
          [input.role],
        );
        if (roleRes.rowCount === 0 || !roleRes.rows[0]) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Role '${input.role}' does not exist`,
          });
        }
        newRoleId = roleRes.rows[0].id;
        newRoleCode = input.role;
      }

      const newDisplayName = input.displayName ?? current.display_name;
      const newStatus = input.status ?? current.status;

      // Bump permission revision if role or status changed
      const roleChanged = newRoleCode !== current.role_code;
      const statusChanged = newStatus !== current.status;
      const newRevision =
        roleChanged || statusChanged ? currentRevision + 1 : currentRevision;

      await client.query(
        `UPDATE staff_profiles
         SET display_name = $1,
             role_id = $2,
             status = $3,
             permission_revision = $4,
             updated_at = NOW()
         WHERE id = $5;`,
        [newDisplayName, newRoleId, newStatus, newRevision, staffId],
      );

      // If disabling staff, revoke all staff audience refresh sessions and bump user auth_revision
      if (statusChanged && newStatus === 'disabled') {
        await client.query(
          `UPDATE auth_sessions
           SET revoked_at = NOW()
           WHERE user_id = $1 AND audience = 'staff' AND revoked_at IS NULL;`,
          [current.user_id],
        );

        await client.query(
          `UPDATE users
           SET auth_revision = auth_revision + 1, updated_at = NOW()
           WHERE id = $1;`,
          [current.user_id],
        );
      }

      // Record immutable audit event
      await client.query(
        `INSERT INTO audit_events (
          id,
          aggregate_type,
          aggregate_id,
          event_type,
          actor_type,
          actor_id,
          reason,
          payload,
          created_at
        ) VALUES ($1, 'staff_profile', $2, 'staff.updated', 'staff', $3, $4, $5, NOW());`,
        [
          randomUUID(),
          staffId,
          actorStaffId,
          input.reason,
          JSON.stringify({
            before: {
              displayName: current.display_name,
              role: current.role_code,
              status: current.status,
              permissionRevision: currentRevision,
            },
            after: {
              displayName: newDisplayName,
              role: newRoleCode,
              status: newStatus,
              permissionRevision: newRevision,
            },
          }),
        ],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }

    return await this.getStaff(staffId);
  }

  /**
   * PUT /api/v1/admin/staff/:staffId/permission-overrides
   * Replaces bounded desired override set for target staff.
   */
  async updatePermissionOverrides(
    staffId: string,
    input: PermissionOverridesInput,
    actorStaffId: string,
    ifMatchHeader?: string,
  ): Promise<{ staff: StaffView; etag: string }> {
    const client = await this.db.getClient();

    try {
      await client.query('BEGIN;');

      // 1. Lock target staff profile
      const staffRes = await client.query<{
        id: string;
        user_id: string;
        status: StaffStatusCode;
        permission_revision: number | string;
        role_code: StaffRoleCode;
      }>(
        `SELECT sp.id,
                sp.user_id,
                sp.status,
                sp.permission_revision,
                sr.code AS role_code
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sp.id = $1
         FOR UPDATE OF sp;`,
        [staffId],
      );

      if (staffRes.rowCount === 0 || !staffRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: 'Staff profile not found',
        });
      }

      const current = staffRes.rows[0];

      // Super Admin cannot be restricted or modified by permission overrides
      if (current.role_code === 'super_admin') {
        throw new DomainException('VALIDATION_FAILED', {
          message:
            'Cannot assign permission overrides to a Super Admin account; Super Admin authority is unrestricted',
        });
      }

      const currentRevision = Number(current.permission_revision);

      // Validate If-Match ETag if provided
      if (ifMatchHeader) {
        const expectedETag = this.etagService.computeRevisionETag(
          'staff_profiles',
          staffId,
          currentRevision,
        );
        const cleanIfMatch = ifMatchHeader.replace(/^W\//, '').trim();
        const cleanExpected = expectedETag.replace(/^W\//, '').trim();

        if (cleanIfMatch !== cleanExpected && cleanIfMatch !== '*') {
          throw new DomainException('EDIT_CONFLICT', {
            message: 'ETag precondition failed for permission overrides update',
          });
        }
      }

      // 2. Resolve permission codes and validate governance_only boundaries
      const permissionCodes = input.overrides.map((o) => o.permissionCode);
      const permMap = new Map<
        string,
        { id: string; governanceOnly: boolean }
      >();

      if (permissionCodes.length > 0) {
        const permsRes = await client.query<{
          id: string;
          code: string;
          governance_only: boolean;
        }>(
          `SELECT id, code, governance_only
           FROM permissions
           WHERE code = ANY($1);`,
          [permissionCodes],
        );

        for (const p of permsRes.rows) {
          permMap.set(p.code, { id: p.id, governanceOnly: p.governance_only });
        }

        for (const code of permissionCodes) {
          if (!permMap.has(code)) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Permission code '${code}' does not exist in the permissions catalog`,
            });
          }
        }

        // Governance-only permissions cannot be granted to ordinary admin or maker_agent
        for (const override of input.overrides) {
          const perm = permMap.get(override.permissionCode);
          if (perm?.governanceOnly && override.effect === 'allow') {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Governance-only permission '${override.permissionCode}' cannot be granted to role '${current.role_code}'`,
            });
          }
        }
      }

      // 3. Atomically replace existing overrides
      await client.query(
        `DELETE FROM staff_permission_overrides WHERE staff_id = $1;`,
        [staffId],
      );

      for (const override of input.overrides) {
        const perm = permMap.get(override.permissionCode)!;
        await client.query(
          `INSERT INTO staff_permission_overrides (
            id,
            staff_id,
            permission_id,
            effect,
            changed_by_staff_id,
            updated_at,
            created_at
          ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW());`,
          [randomUUID(), staffId, perm.id, override.effect, actorStaffId],
        );
      }

      // 4. Increment permission revision
      const newRevision = currentRevision + 1;
      await client.query(
        `UPDATE staff_profiles
         SET permission_revision = $1,
             updated_at = NOW()
         WHERE id = $2;`,
        [newRevision, staffId],
      );

      // 5. Record immutable audit event
      await client.query(
        `INSERT INTO audit_events (
          id,
          aggregate_type,
          aggregate_id,
          event_type,
          actor_type,
          actor_id,
          reason,
          payload,
          created_at
        ) VALUES ($1, 'staff_profile', $2, 'staff.overrides_updated', 'staff', $3, $4, $5, NOW());`,
        [
          randomUUID(),
          staffId,
          actorStaffId,
          input.reason,
          JSON.stringify({
            previousRevision: currentRevision,
            newRevision,
            overrideCount: input.overrides.length,
            overrides: input.overrides,
          }),
        ],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }

    return await this.getStaff(staffId);
  }

  /**
   * POST /api/v1/admin/staff/:staffId/revoke-sessions
   * Durably revokes all active staff audience refresh sessions and bumps user auth revision.
   */
  async revokeStaffSessions(
    staffId: string,
    input: RevokeSessionsInput,
    actorStaffId: string,
  ): Promise<void> {
    const client = await this.db.getClient();

    try {
      await client.query('BEGIN;');

      const staffRes = await client.query<{
        id: string;
        user_id: string;
        display_name: string;
      }>(
        `SELECT sp.id, sp.user_id, sp.display_name
         FROM staff_profiles sp
         WHERE sp.id = $1
         FOR UPDATE OF sp;`,
        [staffId],
      );

      if (staffRes.rowCount === 0 || !staffRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: 'Staff profile not found',
        });
      }

      const staff = staffRes.rows[0];

      // Mark all active staff sessions as revoked
      await client.query(
        `UPDATE auth_sessions
         SET revoked_at = NOW()
         WHERE user_id = $1 AND audience = 'staff' AND revoked_at IS NULL;`,
        [staff.user_id],
      );

      // Increment users.auth_revision to invalidate any active access JWTs
      await client.query(
        `UPDATE users
         SET auth_revision = auth_revision + 1, updated_at = NOW()
         WHERE id = $1;`,
        [staff.user_id],
      );

      // Increment staff_profiles.permission_revision
      await client.query(
        `UPDATE staff_profiles
         SET permission_revision = permission_revision + 1, updated_at = NOW()
         WHERE id = $1;`,
        [staffId],
      );

      // Record immutable audit event
      await client.query(
        `INSERT INTO audit_events (
          id,
          aggregate_type,
          aggregate_id,
          event_type,
          actor_type,
          actor_id,
          reason,
          payload,
          created_at
        ) VALUES ($1, 'staff_profile', $2, 'staff.sessions_revoked', 'staff', $3, $4, $5, NOW());`,
        [
          randomUUID(),
          staffId,
          actorStaffId,
          input.reason,
          JSON.stringify({
            userId: staff.user_id,
            displayName: staff.display_name,
          }),
        ],
      );

      await client.query('COMMIT;');
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Helper: Calculates effective permissions for a role with overrides.
   */
  private calculateEffectivePermissions(
    role: StaffRoleCode,
    overrides: StaffOverrideItem[],
    allPermissionCodes: string[],
  ): string[] {
    if (role === 'super_admin') {
      return [...allPermissionCodes].sort();
    }

    if (role === 'admin') {
      const perms = new Set<string>(STANDARD_BUSINESS_PERMISSION_CODES);
      for (const ov of overrides) {
        if (ov.effect === 'deny') {
          perms.delete(ov.permissionCode);
        }
      }
      return Array.from(perms).sort();
    }

    if (role === 'maker_agent') {
      const perms = new Set<string>();
      for (const ov of overrides) {
        if (ov.effect === 'allow') {
          perms.add(ov.permissionCode);
        }
      }
      return Array.from(perms).sort();
    }

    return [];
  }

  /**
   * Helper: Fetches and caches all permission codes.
   */
  private async getAllPermissionCodes(): Promise<string[]> {
    if (this.cachedAllPermissionCodes) {
      return this.cachedAllPermissionCodes;
    }
    const res = await this.db.query<{ code: string }>(
      `SELECT code FROM permissions ORDER BY code ASC;`,
    );
    this.cachedAllPermissionCodes = res.rows.map((r) => r.code);
    return this.cachedAllPermissionCodes;
  }
}
