import dotenv from 'dotenv';
import pg from 'pg';
import crypto from 'node:crypto';
import { PasswordHasherService } from '../dist/modules/identity/password/password-hasher.service.js';
import { PermissionEvaluatorService } from '../dist/modules/identity/permission-evaluator.service.js';
import { DatabaseService } from '../dist/modules/platform/database/database.service.js';
import { loadDatabaseConfig } from '../dist/modules/platform/database/database.config.js';

dotenv.config();

async function main() {
  console.log('--- Setting Up Staff Credentials (superadmin, admin, maker) ---');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const hasher = new PasswordHasherService();
  const client = await pool.connect();

  try {
    await client.query('BEGIN;');

    // 1. Fetch Staff Roles
    const rolesRes = await client.query('SELECT id, code FROM staff_roles');
    const roleMap = new Map();
    for (const r of rolesRes.rows) {
      roleMap.set(r.code, r.id);
    }

    const superAdminRoleId = roleMap.get('super_admin');
    const adminRoleId = roleMap.get('admin');
    const makerRoleId = roleMap.get('maker_agent');

    if (!superAdminRoleId || !adminRoleId || !makerRoleId) {
      throw new Error('Staff roles not found in DB! Ensure roles are seeded.');
    }

    // 2. Hash passwords (minimum 12 chars required by validation)
    const superAdminPassword = 'SuperAdmin123!';
    const adminPassword = 'AdminPassword123!';
    const makerPassword = 'MakerPassword123!';

    const superAdminHash = await hasher.hashPassword(superAdminPassword);
    const adminHash = await hasher.hashPassword(adminPassword);
    const makerHash = await hasher.hashPassword(makerPassword);

    // 3. Upsert Superadmin User
    const superAdminUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, auth_revision, updated_at
      ) VALUES (
        'superadmin@clothmart.com', '+8801853837980', $1, NOW(), NOW(), 'active', 1, NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash,
          phone_e164 = COALESCE(users.phone_e164, EXCLUDED.phone_e164),
          status = 'active',
          updated_at = NOW()
      RETURNING id;
    `, [superAdminHash]);
    const superAdminUserId = superAdminUserRes.rows[0].id;

    // Superadmin Profile
    const superAdminProfileRes = await client.query(`
      INSERT INTO staff_profiles (
        user_id, role_id, display_name, status, permission_revision, updated_at
      ) VALUES (
        $1, $2, 'ClothMart Super Admin', 'active', 1, NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET role_id = EXCLUDED.role_id,
          status = 'active',
          updated_at = NOW()
      RETURNING id;
    `, [superAdminUserId, superAdminRoleId]);
    const superAdminProfileId = superAdminProfileRes.rows[0].id;

    // 4. Upsert Admin User (admin@clothmart.com)
    const adminUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, auth_revision, updated_at
      ) VALUES (
        'admin@clothmart.com', '+8801853837981', $1, NOW(), NOW(), 'active', 1, NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash,
          phone_e164 = COALESCE(users.phone_e164, EXCLUDED.phone_e164),
          status = 'active',
          updated_at = NOW()
      RETURNING id;
    `, [adminHash]);
    const adminUserId = adminUserRes.rows[0].id;

    // Admin Profile
    const adminProfileRes = await client.query(`
      INSERT INTO staff_profiles (
        user_id, role_id, display_name, status, permission_revision, updated_at
      ) VALUES (
        $1, $2, 'ClothMart Admin', 'active', 1, NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET role_id = EXCLUDED.role_id,
          status = 'active',
          updated_at = NOW()
      RETURNING id;
    `, [adminUserId, adminRoleId]);
    const adminProfileId = adminProfileRes.rows[0].id;

    // 5. Upsert Maker User (maker@clothmart.com)
    const makerUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, auth_revision, updated_at
      ) VALUES (
        'maker@clothmart.com', '+8801853837982', $1, NOW(), NOW(), 'active', 1, NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash,
          phone_e164 = COALESCE(users.phone_e164, EXCLUDED.phone_e164),
          status = 'active',
          updated_at = NOW()
      RETURNING id;
    `, [makerHash]);
    const makerUserId = makerUserRes.rows[0].id;

    // Maker Profile
    const makerProfileRes = await client.query(`
      INSERT INTO staff_profiles (
        user_id, role_id, display_name, status, permission_revision, updated_at
      ) VALUES (
        $1, $2, 'ClothMart Maker Agent', 'active', 1, NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET role_id = EXCLUDED.role_id,
          status = 'active',
          updated_at = NOW()
      RETURNING id;
    `, [makerUserId, makerRoleId]);
    const makerProfileId = makerProfileRes.rows[0].id;

    // 6. Grant operational maker permissions to makerProfileId
    // Catalog, media, inventory, orders, content, delivery, customers, reports
    const makerPermissionCodes = [
      'catalog.view', 'catalog.create', 'catalog.edit', 'catalog.publish',
      'media.view', 'media.create', 'media.edit',
      'inventory.view', 'inventory.manage',
      'orders.view', 'orders.create', 'orders.edit',
      'content.view', 'content.edit',
      'delivery.view',
      'customers.view',
      'reports.view',
    ];

    const permsRes = await client.query(
      `SELECT id, code FROM permissions WHERE code = ANY($1::text[]) AND governance_only = FALSE;`,
      [makerPermissionCodes],
    );

    for (const p of permsRes.rows) {
      await client.query(`
        INSERT INTO staff_permission_overrides (
          staff_id, permission_id, effect, changed_by_staff_id, updated_at
        ) VALUES (
          $1, $2, 'allow', $3, NOW()
        ) ON CONFLICT (staff_id, permission_id) DO UPDATE
        SET effect = EXCLUDED.effect,
            changed_by_staff_id = EXCLUDED.changed_by_staff_id,
            updated_at = NOW();
      `, [makerProfileId, p.id, superAdminProfileId]);
    }

    // 7. Clear security throttles to prevent any lockouts
    await client.query(`DELETE FROM security_throttles WHERE scope LIKE 'auth.login%';`);

    await client.query('COMMIT;');
    console.log('Transaction committed successfully.');

    // 8. Verify authorities using permEvaluator
    const permEvaluator = new PermissionEvaluatorService({
      query: (text, params) => client.query(text, params),
    });
    permEvaluator.clearCache();
    const superAdminAuth = await permEvaluator.evaluateAuthority(superAdminProfileId);
    const adminAuth = await permEvaluator.evaluateAuthority(adminProfileId);
    const makerAuth = await permEvaluator.evaluateAuthority(makerProfileId);

    console.log('\n--- Authority Evaluation Check ---');
    console.log('Super Admin:', {
      role: superAdminAuth.roleCode,
      permissionsCount: superAdminAuth.permissions.size,
      hasGovernance: superAdminAuth.permissions.has('settings.manage'),
    });
    console.log('Admin:', {
      role: adminAuth.roleCode,
      permissionsCount: adminAuth.permissions.size,
      hasCatalogManage: adminAuth.permissions.has('catalog.manage'),
      hasGovernance: adminAuth.permissions.has('settings.manage'),
    });
    console.log('Maker:', {
      role: makerAuth.roleCode,
      permissionsCount: makerAuth.permissions.size,
      permissions: Array.from(makerAuth.permissions),
    });

    console.log('\n--- Generated Credentials Summary ---');
    console.log('Super Admin: superadmin@clothmart.com / SuperAdmin123!');
    console.log('Admin:       admin@clothmart.com / AdminPassword123!');
    console.log('Maker:       maker@clothmart.com / MakerPassword123!');
  } catch (err) {
    await client.query('ROLLBACK;').catch(() => {});
    console.error('Failed to set up credentials:', err);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(console.error);
