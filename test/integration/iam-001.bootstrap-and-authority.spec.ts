import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  isDatabaseReachable,
  requireTestDatabase,
  closeSharedTestDatabase,
} from '../database/db-test-harness.js';
import { IdentitySeedService } from '../../src/modules/identity/identity-seed.service.js';
import {
  OwnerBootstrapService,
  hashBootstrapPassword,
} from '../../src/modules/identity/owner-bootstrap.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { LastOwnerService } from '../../src/modules/identity/last-owner.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const backendRoot = resolve(__dirname, '../..');

describe('IAM-001: Bootstrap Owner and Evaluate Current Role/Permission Authority Integration', () => {
  let dbAvailable = false;
  let db: DatabaseService | null = null;

  const identityMigrationPath = resolve(
    backendRoot,
    'src/modules/platform/database/migrator/migrations/0002_identity_domain.sql',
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

  describe('Static Schema & Invariant Checks', () => {
    it('verifies identity migration declares staff_roles, permissions, role_permissions, staff_profiles, overrides, and users', () => {
      expect(existsSync(identityMigrationPath)).toBe(true);
      const sql = readFileSync(identityMigrationPath, 'utf8');

      expect(sql).toContain('CREATE TABLE IF NOT EXISTS users');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS staff_roles');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS staff_profiles');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS permissions');
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS role_permissions');
      expect(sql).toContain(
        'CREATE TABLE IF NOT EXISTS staff_permission_overrides',
      );

      // Check role code constraints
      expect(sql).toContain("code IN ('super_admin', 'admin', 'maker_agent')");
      // Check permission action constraint
      expect(sql).toContain(
        "action IN ('view', 'create', 'edit', 'delete', 'export', 'manage', 'publish', 'refund', 'execute')",
      );
      // Check permission override effect constraint
      expect(sql).toContain("effect IN ('allow', 'deny')");
    });

    it('verifies hashBootstrapPassword rejects passwords shorter than 12 or longer than 128 chars', () => {
      expect(() => hashBootstrapPassword('short')).toThrow(
        'Password must be between 12 and 128 characters',
      );
      expect(() => hashBootstrapPassword('a'.repeat(129))).toThrow(
        'Password must be between 12 and 128 characters',
      );

      const validHash = hashBootstrapPassword('SecureP@ssw0rd123!');
      expect(validHash).toMatch(
        /^\$scrypt\$N=16384,r=8,p=1\$[0-9a-f]{32}\$[0-9a-f]{128}$/,
      );
    });
  });

  describe('Live PostgreSQL Seeding & Bootstrapping', () => {
    it('seeds 3 fixed roles and permissions catalog idempotently', async () => {
      if (!dbAvailable || !db) return;

      const seedService = new IdentitySeedService(db);
      const res1 = await seedService.seedRolesAndPermissions();

      expect(res1.rolesSeeded).toBe(3);
      expect(res1.permissionsSeeded).toBeGreaterThanOrEqual(50);
      expect(res1.rolePermissionsSeeded).toBeGreaterThan(0);

      // Running a second time should not fail or duplicate
      const res2 = await seedService.seedRolesAndPermissions();
      expect(res2.rolesSeeded).toBe(3);

      const rolesCount = await db.query<{ count: string }>(
        `SELECT COUNT(*) FROM staff_roles WHERE code IN ('super_admin', 'admin', 'maker_agent');`,
      );
      expect(Number(rolesCount.rows[0].count)).toBe(3);
    });

    it('bootstraps the initial owner atomically and records audit event in audit_events', async () => {
      if (!dbAvailable || !db) return;

      const seedService = new IdentitySeedService(db);
      const bootstrapService = new OwnerBootstrapService(db, seedService);

      const email = `owner-${randomUUID().slice(0, 8)}@example.com`;
      const phone = `+88017${Math.floor(10000000 + Math.random() * 90000000)}`;

      const res = await bootstrapService.bootstrapOwner({
        email,
        phone,
        password: 'SuperSecureOwnerPassword123!',
        displayName: 'Root Store Owner',
      });

      expect(res.bootstrapped).toBe(true);
      expect(res.reason).toBe('SUCCESS');
      expect(res.staffId).toBeDefined();
      expect(res.userId).toBeDefined();

      // Verify users table state
      const userRes = await db.query<{
        status: string;
        email_verified_at: Date;
        phone_verified_at: Date;
      }>(
        `SELECT status, email_verified_at, phone_verified_at FROM users WHERE id = $1;`,
        [res.userId],
      );
      expect(userRes.rows[0].status).toBe('active');
      expect(userRes.rows[0].email_verified_at).not.toBeNull();
      expect(userRes.rows[0].phone_verified_at).not.toBeNull();

      // Verify staff_profiles table state
      const staffRes = await db.query<{
        status: string;
        role_code: string;
      }>(
        `SELECT sp.status, sr.code AS role_code
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sp.id = $1;`,
        [res.staffId],
      );
      expect(staffRes.rows[0].status).toBe('active');
      expect(staffRes.rows[0].role_code).toBe('super_admin');

      // Verify audit_events record
      const auditRes = await db.query<{
        action: string;
        resource_type: string;
        resource_identity: string;
      }>(
        `SELECT action, resource_type, resource_identity
         FROM audit_events
         WHERE resource_identity = $1 AND action = 'identity.owner_bootstrapped';`,
        [res.staffId],
      );
      expect(auditRes.rowCount).toBeGreaterThan(0);
      expect(auditRes.rows[0].action).toBe('identity.owner_bootstrapped');
      expect(auditRes.rows[0].resource_type).toBe('staff_profiles');
    });

    it('rejects duplicate owner bootstrap attempts safely and idempotently', async () => {
      if (!dbAvailable || !db) return;

      const seedService = new IdentitySeedService(db);
      const bootstrapService = new OwnerBootstrapService(db, seedService);

      // Attempt to bootstrap another owner while an active Super Admin exists
      const duplicateRes = await bootstrapService.bootstrapOwner({
        email: `intruder-${randomUUID().slice(0, 8)}@example.com`,
        phone: `+88018${Math.floor(10000000 + Math.random() * 90000000)}`,
        password: 'IntruderPassword123!',
        displayName: 'Second Owner Intruder',
      });

      expect(duplicateRes.bootstrapped).toBe(false);
      expect(duplicateRes.reason).toBe('ALREADY_EXISTS');
      expect(duplicateRes.staffId).toBeDefined();
    });

    it('evaluates authority under live PostgreSQL with revision-gated cache and override updates', async () => {
      if (!dbAvailable || !db) return;

      const evaluator = new PermissionEvaluatorService(db);

      // 1. Create a test Admin user and staff profile
      const userRes = await db.query<{ id: string }>(
        `INSERT INTO users (email_normalized, phone_e164, status, auth_revision, updated_at)
         VALUES ($1, $2, 'active', 1, NOW())
         RETURNING id;`,
        [
          `admin-${randomUUID().slice(0, 8)}@example.com`,
          `+88019${Math.floor(10000000 + Math.random() * 90000000)}`,
        ],
      );
      const userId = userRes.rows[0].id;

      const adminRoleRes = await db.query<{ id: string }>(
        `SELECT id FROM staff_roles WHERE code = 'admin';`,
      );
      const adminRoleId = adminRoleRes.rows[0].id;

      const staffRes = await db.query<{ id: string }>(
        `INSERT INTO staff_profiles (user_id, role_id, display_name, status, permission_revision, updated_at)
         VALUES ($1, $2, 'Test Admin', 'active', 1, NOW())
         RETURNING id;`,
        [userId, adminRoleId],
      );
      const staffId = staffRes.rows[0].id;

      // 2. Initial evaluation: Admin should have catalog.view and catalog.delete by default
      const auth1 = await evaluator.evaluateAuthority(staffId);
      expect(auth1.isSuperAdmin).toBe(false);
      expect(auth1.isGovernance).toBe(false);
      expect(auth1.hasPermission('catalog.view')).toBe(true);
      expect(auth1.hasPermission('catalog.delete')).toBe(true);
      expect(auth1.hasPermission('audit.view')).toBe(false); // governance permission excluded

      // 3. Add explicit 'deny' override for 'catalog.delete' and bump permission_revision
      const permRes = await db.query<{ id: string }>(
        `SELECT id FROM permissions WHERE code = 'catalog.delete';`,
      );
      const permId = permRes.rows[0].id;

      await db.query(
        `INSERT INTO staff_permission_overrides (staff_id, permission_id, effect, changed_by_staff_id, updated_at)
         VALUES ($1, $2, 'deny', $1, NOW());`,
        [staffId, permId],
      );

      // Bump revision to force next-request re-evaluation
      await db.query(
        `UPDATE staff_profiles
         SET permission_revision = permission_revision + 1, updated_at = NOW()
         WHERE id = $1;`,
        [staffId],
      );

      // 4. Next request immediately evaluates the updated permissions
      const auth2 = await evaluator.evaluateAuthority(staffId);
      expect(auth2.permissionRevision).toBe(2);
      expect(auth2.hasPermission('catalog.view')).toBe(true);
      expect(auth2.hasPermission('catalog.delete')).toBe(false); // denied!
    });

    it('prevents disabling the last active Super Admin under concurrent deactivation race', async () => {
      if (!dbAvailable || !db) return;

      const lastOwnerService = new LastOwnerService(db);

      // Resolve existing active super admins
      const superAdminsRes = await db.query<{ id: string }>(
        `SELECT sp.id
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sr.code = 'super_admin' AND sp.status = 'active';`,
      );

      const superAdminRoleRes = await db.query<{ id: string }>(
        `SELECT id FROM staff_roles WHERE code = 'super_admin';`,
      );
      const superAdminRoleId = superAdminRoleRes.rows[0].id;

      let ownerA = superAdminsRes.rows[0]?.id;
      let ownerB: string;

      // If we don't have a second Super Admin, create one for the dual-deactivation race test
      if (superAdminsRes.rows.length < 2) {
        const userB = await db.query<{ id: string }>(
          `INSERT INTO users (email_normalized, phone_e164, status, auth_revision, updated_at)
           VALUES ($1, $2, 'active', 1, NOW())
           RETURNING id;`,
          [
            `owner-b-${randomUUID().slice(0, 8)}@example.com`,
            `+88013${Math.floor(10000000 + Math.random() * 90000000)}`,
          ],
        );
        const staffB = await db.query<{ id: string }>(
          `INSERT INTO staff_profiles (user_id, role_id, display_name, status, permission_revision, updated_at)
           VALUES ($1, $2, 'Owner B', 'active', 1, NOW())
           RETURNING id;`,
          [userB.rows[0].id, superAdminRoleId],
        );
        ownerB = staffB.rows[0].id;
      } else {
        ownerB = superAdminsRes.rows[1].id;
      }

      // Concurrently attempt to deactivate both Super Admins in separate transactions
      const deactivate = async (staffId: string) => {
        const client = await db!.getClient();
        try {
          await client.query('BEGIN;');
          await lastOwnerService.assertCanDeactivateStaff(staffId, client);
          await client.query(
            `UPDATE staff_profiles SET status = 'disabled', updated_at = NOW() WHERE id = $1;`,
            [staffId],
          );
          await client.query('COMMIT;');
        } catch (err) {
          await client.query('ROLLBACK;');
          throw err;
        } finally {
          client.release();
        }
      };

      const results = await Promise.allSettled([
        deactivate(ownerA),
        deactivate(ownerB),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      // Exactly one must succeed and one must be rejected by the last-owner serialized lock
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);

      // Verify in DB that at least one active Super Admin remains
      const remainingCount = await db.query<{ count: string }>(
        `SELECT COUNT(*) FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sr.code = 'super_admin' AND sp.status = 'active';`,
      );
      expect(Number(remainingCount.rows[0].count)).toBeGreaterThanOrEqual(1);

      // Reset ownerA back to active to preserve test environment state
      await db.query(
        `UPDATE staff_profiles SET status = 'active', updated_at = NOW() WHERE id = $1;`,
        [ownerA],
      );
    });

    it('enforces multi-profile bypass protection when attempting to deactivate user via customer management', async () => {
      if (!dbAvailable || !db) return;

      const lastOwnerService = new LastOwnerService(db);

      // Get an active Super Admin user
      const ownerRes = await db.query<{ user_id: string }>(
        `SELECT sp.user_id
         FROM staff_profiles sp
         JOIN staff_roles sr ON sp.role_id = sr.id
         WHERE sr.code = 'super_admin' AND sp.status = 'active'
         LIMIT 1;`,
      );
      const ownerUserId = ownerRes.rows[0].user_id;

      // 1. Non-superadmin actor attempting to deactivate owner via customer route is rejected
      const regularAdminActor = {
        isSuperAdmin: false,
        isGovernance: false,
      } as any;

      await expect(
        lastOwnerService.assertCanDeactivateUser(
          ownerUserId,
          regularAdminActor,
        ),
      ).rejects.toThrow(DomainException);

      // 2. Superadmin actor attempting to deactivate the sole remaining owner user is also rejected
      const superAdminActor = {
        isSuperAdmin: true,
        isGovernance: true,
      } as any;

      // Temporarily disable any extra super admins so ownerUserId is the sole active owner
      await db.query(
        `UPDATE staff_profiles
         SET status = 'disabled'
         WHERE role_id = (SELECT id FROM staff_roles WHERE code = 'super_admin')
           AND user_id != $1;`,
        [ownerUserId],
      );

      await expect(
        lastOwnerService.assertCanDeactivateUser(ownerUserId, superAdminActor),
      ).rejects.toThrow(DomainException);
    });
  });
});
