import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { PERMISSIONS_CATALOG } from '../../src/modules/identity/permissions.catalog.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string | null;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
  status: string;
  auth_revision: number;
  updated_at: Date;
  created_at: Date;
}

interface StaffRoleRow {
  id: string;
  code: string;
  name: string;
  default_business_access: boolean;
  updated_at: Date;
  created_at: Date;
}

interface StaffProfileRow {
  id: string;
  user_id: string;
  role_id: string;
  display_name: string;
  status: string;
  permission_revision: number;
  updated_at: Date;
  created_at: Date;
}

interface PermissionRow {
  id: string;
  code: string;
  module: string;
  action: string;
  governance_only: boolean;
  created_at: Date;
}

interface StaffPermissionOverrideRow {
  id: string;
  staff_id: string;
  permission_id: string;
  effect: 'allow' | 'deny';
  changed_by_staff_id: string;
  updated_at: Date;
  created_at: Date;
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  refresh_token_hash: string;
  audience: string;
  auth_revision: number;
  expires_at: Date;
  revoked_at: Date | null;
  last_seen_at: Date | null;
  created_at: Date;
}

describe('IAM-011: Staff Governance, Roles and Permission Overrides (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const staffRoles = new Map<string, StaffRoleRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const permissions = new Map<string, PermissionRow>();
  const staffPermissionOverrides = new Map<
    string,
    StaffPermissionOverrideRow
  >();
  const authSessions = new Map<string, AuthSessionRow>();
  const auditEvents: Array<Record<string, unknown>> = [];

  let superAdmin1: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  let ordinaryAdmin: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  let makerAgent: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  let unassignedUser: {
    userId: string;
  };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim();

    if (
      normalizedSql.startsWith('BEGIN') ||
      normalizedSql.startsWith('COMMIT') ||
      normalizedSql.startsWith('ROLLBACK') ||
      normalizedSql.startsWith('SET LOCAL')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 1. AuthSessionService queries
    if (
      normalizedSql.includes('FROM auth_sessions') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const sessionId = params[0];
      const s = authSessions.get(sessionId);
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    if (
      normalizedSql.includes('FROM users') &&
      normalizedSql.includes('WHERE id = $1')
    ) {
      const userId = params[0];
      const u = users.get(userId);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }

    if (
      normalizedSql.includes('FROM staff_profiles') &&
      normalizedSql.includes('WHERE user_id = $1')
    ) {
      const userId = params[0];
      const sp = Array.from(staffProfiles.values()).find(
        (p) => p.user_id === userId,
      );
      return { rows: sp ? [{ ...sp }] : [], rowCount: sp ? 1 : 0 };
    }

    // 2. PermissionEvaluator queries
    if (
      normalizedSql.includes('FROM staff_profiles sp') &&
      normalizedSql.includes('JOIN users u ON sp.user_id = u.id') &&
      normalizedSql.includes('JOIN staff_roles sr ON sp.role_id = sr.id') &&
      normalizedSql.includes('WHERE sp.id = $1')
    ) {
      const staffId = params[0];
      const sp = staffProfiles.get(staffId);
      if (!sp) return { rows: [], rowCount: 0 };
      const u = users.get(sp.user_id);
      const sr = staffRoles.get(sp.role_id);
      if (!u || !sr) return { rows: [], rowCount: 0 };

      return {
        rows: [
          {
            staff_id: sp.id,
            user_id: sp.user_id,
            staff_status: sp.status,
            user_status: u.status,
            permission_revision: sp.permission_revision.toString(),
            role_code: sr.code,
          },
        ],
        rowCount: 1,
      };
    }

    if (
      normalizedSql.includes('FROM staff_permission_overrides spo') &&
      normalizedSql.includes(
        'JOIN permissions p ON spo.permission_id = p.id',
      ) &&
      normalizedSql.includes('WHERE spo.staff_id = $1')
    ) {
      const staffId = params[0];
      const overrides = Array.from(staffPermissionOverrides.values())
        .filter((o) => o.staff_id === staffId)
        .map((o) => {
          const p = permissions.get(o.permission_id);
          return {
            staff_id: o.staff_id,
            permission_code: p?.code ?? '',
            code: p?.code ?? '',
            effect: o.effect,
            changed_by_staff_id: o.changed_by_staff_id,
            updated_at: o.updated_at,
          };
        });
      return { rows: overrides, rowCount: overrides.length };
    }

    if (
      normalizedSql.includes('FROM staff_permission_overrides spo') &&
      normalizedSql.includes(
        'JOIN permissions p ON spo.permission_id = p.id',
      ) &&
      normalizedSql.includes('WHERE spo.staff_id = ANY($1)')
    ) {
      const staffIds: string[] = params[0] ?? [];
      const overrides = Array.from(staffPermissionOverrides.values())
        .filter((o) => staffIds.includes(o.staff_id))
        .map((o) => {
          const p = permissions.get(o.permission_id);
          return {
            staff_id: o.staff_id,
            permission_code: p?.code ?? '',
            code: p?.code ?? '',
            effect: o.effect,
            changed_by_staff_id: o.changed_by_staff_id,
            updated_at: o.updated_at,
          };
        });
      return { rows: overrides, rowCount: overrides.length };
    }

    // 3. staff_roles queries
    if (normalizedSql.includes('FROM staff_roles ORDER BY')) {
      const roles = Array.from(staffRoles.values());
      return {
        rows: roles.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          default_business_access: r.default_business_access,
        })),
        rowCount: roles.length,
      };
    }

    if (
      normalizedSql.includes('FROM staff_roles') &&
      normalizedSql.includes('WHERE code = $1')
    ) {
      const code = params[0];
      const r = Array.from(staffRoles.values()).find((x) => x.code === code);
      return { rows: r ? [{ id: r.id }] : [], rowCount: r ? 1 : 0 };
    }

    // 4. permissions queries
    if (
      normalizedSql.includes(
        'SELECT code, module, action, governance_only FROM permissions',
      )
    ) {
      let list = Array.from(permissions.values());
      if (params.length > 0 && params[0]) {
        list = list.filter(
          (p) => p.module.toLowerCase() === params[0].toLowerCase(),
        );
      }
      return {
        rows: list.map((p) => ({
          code: p.code,
          module: p.module,
          action: p.action,
          governance_only: p.governance_only,
        })),
        rowCount: list.length,
      };
    }

    if (normalizedSql.includes('SELECT code FROM permissions')) {
      const list = Array.from(permissions.values());
      return {
        rows: list.map((p) => ({ code: p.code })),
        rowCount: list.length,
      };
    }

    if (
      normalizedSql.includes(
        'SELECT id, code, governance_only FROM permissions',
      ) &&
      normalizedSql.includes('WHERE code = ANY($1)')
    ) {
      const codes: string[] = params[0] ?? [];
      const list = Array.from(permissions.values()).filter((p) =>
        codes.includes(p.code),
      );
      return {
        rows: list.map((p) => ({
          id: p.id,
          code: p.code,
          governance_only: p.governance_only,
        })),
        rowCount: list.length,
      };
    }

    // 5. LastOwnerService active super_admin check
    if (
      normalizedSql.includes('SELECT sp.id, sp.status') &&
      normalizedSql.includes(
        "WHERE sr.code = 'super_admin' AND sp.status = 'active'",
      )
    ) {
      const saRole = Array.from(staffRoles.values()).find(
        (r) => r.code === 'super_admin',
      );
      if (!saRole) return { rows: [], rowCount: 0 };
      const activeSAs = Array.from(staffProfiles.values()).filter(
        (sp) => sp.role_id === saRole.id && sp.status === 'active',
      );
      return {
        rows: activeSAs.map((sp) => ({ id: sp.id, status: sp.status })),
        rowCount: activeSAs.length,
      };
    }

    // 6. AdminStaffService queries
    if (
      normalizedSql.includes('FROM staff_profiles sp') &&
      normalizedSql.includes('JOIN staff_roles sr ON sp.role_id = sr.id') &&
      normalizedSql.includes('LIMIT $')
    ) {
      let list = Array.from(staffProfiles.values());
      if (normalizedSql.includes('sp.status = $1')) {
        const filterStatus = params[0];
        list = list.filter((sp) => sp.status === filterStatus);
      }
      list.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

      const limit = params[params.length - 1];
      const page = list.slice(0, limit);

      const rows = page.map((sp) => {
        const sr = staffRoles.get(sp.role_id)!;
        return {
          id: sp.id,
          user_id: sp.user_id,
          display_name: sp.display_name,
          role: sr.code,
          status: sp.status,
          permission_revision: sp.permission_revision,
          created_at: sp.created_at,
          updated_at: sp.updated_at,
        };
      });

      return { rows, rowCount: rows.length };
    }

    // SELECT single staff profile
    if (
      normalizedSql.includes('FROM staff_profiles sp') &&
      normalizedSql.includes('JOIN staff_roles sr ON sp.role_id = sr.id') &&
      normalizedSql.includes('WHERE sp.id = $1')
    ) {
      const staffId = params[0];
      const sp = staffProfiles.get(staffId);
      if (!sp) return { rows: [], rowCount: 0 };
      const sr = staffRoles.get(sp.role_id);
      if (!sr) return { rows: [], rowCount: 0 };

      return {
        rows: [
          {
            id: sp.id,
            user_id: sp.user_id,
            role_id: sp.role_id,
            display_name: sp.display_name,
            role: sr.code,
            role_code: sr.code,
            status: sp.status,
            permission_revision: sp.permission_revision,
            created_at: sp.created_at,
            updated_at: sp.updated_at,
          },
        ],
        rowCount: 1,
      };
    }

    if (
      normalizedSql.includes(
        'SELECT sp.id, sp.user_id, sp.display_name FROM staff_profiles sp WHERE sp.id = $1',
      )
    ) {
      const staffId = params[0];
      const sp = staffProfiles.get(staffId);
      return {
        rows: sp
          ? [{ id: sp.id, user_id: sp.user_id, display_name: sp.display_name }]
          : [],
        rowCount: sp ? 1 : 0,
      };
    }

    // INSERT into staff_profiles
    if (normalizedSql.includes('INSERT INTO staff_profiles')) {
      const row: StaffProfileRow = {
        id: params[0],
        user_id: params[1],
        role_id: params[2],
        display_name: params[3],
        status: 'active',
        permission_revision: 1,
        updated_at: new Date(),
        created_at: new Date(),
      };
      staffProfiles.set(row.id, row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // UPDATE staff_profiles
    if (
      normalizedSql.includes('UPDATE staff_profiles') &&
      normalizedSql.includes(
        'SET display_name = $1, role_id = $2, status = $3, permission_revision = $4',
      )
    ) {
      const staffId = params[4];
      const sp = staffProfiles.get(staffId);
      if (sp) {
        sp.display_name = params[0];
        sp.role_id = params[1];
        sp.status = params[2];
        sp.permission_revision = params[3];
        sp.updated_at = new Date();
      }
      return { rows: [], rowCount: 1 };
    }

    // UPDATE staff_profiles permission_revision
    if (
      normalizedSql.includes('UPDATE staff_profiles') &&
      normalizedSql.includes('SET permission_revision = $1')
    ) {
      const revision = params[0];
      const staffId = params[1];
      const sp = staffProfiles.get(staffId);
      if (sp) {
        sp.permission_revision = revision;
        sp.updated_at = new Date();
      }
      return { rows: [], rowCount: 1 };
    }

    // DELETE from staff_permission_overrides
    if (
      normalizedSql.includes(
        'DELETE FROM staff_permission_overrides WHERE staff_id = $1',
      )
    ) {
      const staffId = params[0];
      for (const [id, ov] of staffPermissionOverrides.entries()) {
        if (ov.staff_id === staffId) {
          staffPermissionOverrides.delete(id);
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // INSERT into staff_permission_overrides
    if (normalizedSql.includes('INSERT INTO staff_permission_overrides')) {
      const row: StaffPermissionOverrideRow = {
        id: params[0],
        staff_id: params[1],
        permission_id: params[2],
        effect: params[3],
        changed_by_staff_id: params[4],
        updated_at: new Date(),
        created_at: new Date(),
      };
      staffPermissionOverrides.set(row.id, row);
      return { rows: [row], rowCount: 1 };
    }

    // UPDATE auth_sessions (revocation)
    if (
      normalizedSql.includes('UPDATE auth_sessions') &&
      normalizedSql.includes('SET revoked_at = NOW()')
    ) {
      const userId = params[0];
      for (const [id, s] of authSessions.entries()) {
        if (
          s.user_id === userId &&
          s.audience === 'staff' &&
          s.revoked_at === null
        ) {
          authSessions.set(id, { ...s, revoked_at: new Date() });
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // UPDATE users (auth_revision bump)
    if (
      normalizedSql.includes('UPDATE users') &&
      normalizedSql.includes('SET auth_revision = auth_revision + 1')
    ) {
      const userId = params[0];
      const u = users.get(userId);
      if (u) {
        u.auth_revision += 1;
        u.updated_at = new Date();
      }
      return { rows: [], rowCount: 1 };
    }

    // INSERT INTO audit_events
    if (normalizedSql.includes('INSERT INTO audit_events')) {
      let eventType = 'unknown';
      if (normalizedSql.includes("'staff.created'"))
        eventType = 'staff.created';
      else if (normalizedSql.includes("'staff.updated'"))
        eventType = 'staff.updated';
      else if (normalizedSql.includes("'staff.overrides_updated'"))
        eventType = 'staff.overrides_updated';
      else if (normalizedSql.includes("'staff.sessions_revoked'"))
        eventType = 'staff.sessions_revoked';

      auditEvents.push({
        id: params[0],
        aggregate_type: 'staff_profile',
        aggregate_id: params[1],
        event_type: eventType,
        actor_type: 'staff',
        actor_id: params[2],
        reason: params[3],
        payload: params[4],
      });
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const getCsrfToken = async (
    audience: 'customer' | 'staff' = 'staff',
  ): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin: 'http://localhost:3000' },
    });
    const parsed = JSON.parse(res.body);
    return parsed.csrfToken;
  };

  beforeAll(async () => {
    const mockDbService = {
      isConfigured: () => true,
      getPool: () => ({
        query: handleQuery,
        connect: async () => ({ query: handleQuery, release: () => {} }),
        on: () => {},
      }),
      checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
      query: vi
        .fn()
        .mockImplementation((sql, params) => handleQuery(sql, params)),
      getClient: vi.fn().mockImplementation(async () => ({
        query: vi
          .fn()
          .mockImplementation((sql, params) => handleQuery(sql, params)),
        release: vi.fn(),
      })),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDbService)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );

    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    tokenService = app.get(TokenService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(async () => {
    users.clear();
    staffRoles.clear();
    staffProfiles.clear();
    permissions.clear();
    staffPermissionOverrides.clear();
    authSessions.clear();
    auditEvents.length = 0;

    // Seed Roles
    const saRole: StaffRoleRow = {
      id: 'role-sa-id',
      code: 'super_admin',
      name: 'Super Admin',
      default_business_access: true,
      updated_at: new Date(),
      created_at: new Date(),
    };
    const adminRole: StaffRoleRow = {
      id: 'role-admin-id',
      code: 'admin',
      name: 'Admin',
      default_business_access: true,
      updated_at: new Date(),
      created_at: new Date(),
    };
    const makerRole: StaffRoleRow = {
      id: 'role-maker-id',
      code: 'maker_agent',
      name: 'Maker Agent',
      default_business_access: false,
      updated_at: new Date(),
      created_at: new Date(),
    };
    staffRoles.set(saRole.id, saRole);
    staffRoles.set(adminRole.id, adminRole);
    staffRoles.set(makerRole.id, makerRole);

    // Seed Permissions
    for (const p of PERMISSIONS_CATALOG) {
      const pRow: PermissionRow = {
        id: randomUUID(),
        code: p.code,
        module: p.module,
        action: p.action,
        governance_only: p.governanceOnly,
        created_at: new Date(),
      };
      permissions.set(pRow.id, pRow);
    }

    // 1. Super Admin 1
    const saUserId = randomUUID();
    const saStaffId = randomUUID();
    const saSessionId = randomUUID();

    const saUser: UserRow = {
      id: saUserId,
      email_normalized: 'owner@b2cclothmart.com',
      phone_e164: '+8801700000001',
      password_hash: 'scrypt$hash',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: new Date('2026-10-26T10:00:00Z'),
      status: 'active',
      auth_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    users.set(saUser.id, saUser);

    const saProfile: StaffProfileRow = {
      id: saStaffId,
      user_id: saUser.id,
      role_id: saRole.id,
      display_name: 'Store Owner',
      status: 'active',
      permission_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    staffProfiles.set(saProfile.id, saProfile);

    const saSession: AuthSessionRow = {
      id: saSessionId,
      user_id: saUser.id,
      refresh_token_hash: 'hash-sa-1',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(saSession.id, saSession);

    const { accessToken: saAccessToken } = tokenService.issueTokenPair({
      userId: saUser.id,
      sessionId: saSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: saProfile.id,
      permissionRevision: 1,
    });

    superAdmin1 = {
      userId: saUser.id,
      staffId: saProfile.id,
      accessToken: saAccessToken,
    };

    // 2. Ordinary Admin
    const adminUserId = randomUUID();
    const adminStaffId = randomUUID();
    const adminSessionId = randomUUID();

    const adminUser: UserRow = {
      id: adminUserId,
      email_normalized: 'manager@b2cclothmart.com',
      phone_e164: '+8801700000002',
      password_hash: 'scrypt$hash',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: null,
      status: 'active',
      auth_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    users.set(adminUser.id, adminUser);

    const adminProfile: StaffProfileRow = {
      id: adminStaffId,
      user_id: adminUser.id,
      role_id: adminRole.id,
      display_name: 'Operations Manager',
      status: 'active',
      permission_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    staffProfiles.set(adminProfile.id, adminProfile);

    const adminSession: AuthSessionRow = {
      id: adminSessionId,
      user_id: adminUser.id,
      refresh_token_hash: 'hash-admin-1',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(adminSession.id, adminSession);

    const { accessToken: adminAccessToken } = tokenService.issueTokenPair({
      userId: adminUser.id,
      sessionId: adminSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: adminProfile.id,
      permissionRevision: 1,
    });

    ordinaryAdmin = {
      userId: adminUser.id,
      staffId: adminProfile.id,
      accessToken: adminAccessToken,
    };

    // 3. Maker Agent
    const makerUserId = randomUUID();
    const makerStaffId = randomUUID();
    const makerSessionId = randomUUID();

    const makerUser: UserRow = {
      id: makerUserId,
      email_normalized: 'agent@b2cclothmart.com',
      phone_e164: '+8801700000003',
      password_hash: 'scrypt$hash',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: null,
      status: 'active',
      auth_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    users.set(makerUser.id, makerUser);

    const makerProfile: StaffProfileRow = {
      id: makerStaffId,
      user_id: makerUser.id,
      role_id: makerRole.id,
      display_name: 'Catalog Entry Agent',
      status: 'active',
      permission_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    staffProfiles.set(makerProfile.id, makerProfile);

    const makerSession: AuthSessionRow = {
      id: makerSessionId,
      user_id: makerUser.id,
      refresh_token_hash: 'hash-maker-1',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    authSessions.set(makerSession.id, makerSession);

    const { accessToken: makerAccessToken } = tokenService.issueTokenPair({
      userId: makerUser.id,
      sessionId: makerSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: makerProfile.id,
      permissionRevision: 1,
    });

    makerAgent = {
      userId: makerUser.id,
      staffId: makerProfile.id,
      accessToken: makerAccessToken,
    };

    // 4. Candidate user for new staff creation
    const candidateUser: UserRow = {
      id: randomUUID(),
      email_normalized: 'newstaff@b2cclothmart.com',
      phone_e164: '+8801700000099',
      password_hash: 'scrypt$hash',
      email_verified_at: new Date('2026-10-26T10:00:00Z'),
      phone_verified_at: null,
      status: 'active',
      auth_revision: 1,
      updated_at: new Date(),
      created_at: new Date(),
    };
    users.set(candidateUser.id, candidateUser);
    unassignedUser = { userId: candidateUser.id };
  });

  describe('1. Access Control & Authorization Boundaries', () => {
    it('GET /api/v1/admin/access/roles rejects unauthenticated request with 401', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/access/roles',
      });
      expect(res.statusCode).toBe(401);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('AUTH_REQUIRED');
    });

    it('GET /api/v1/admin/access/roles rejects Ordinary Admin with 403 PERMISSION_DENIED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/access/roles',
        headers: {
          authorization: `Bearer ${ordinaryAdmin.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('PERMISSION_DENIED');
      expect(parsed.error.message).toContain('governance');
    });

    it('GET /api/v1/admin/staff rejects Maker Agent with 403 PERMISSION_DENIED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/staff',
        headers: {
          authorization: `Bearer ${makerAgent.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(403);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('PERMISSION_DENIED');
    });

    it('GET /api/v1/admin/access/roles succeeds for Super Admin with 200 and three fixed roles', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/access/roles',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(200);
      const roles = JSON.parse(res.body);
      expect(roles).toHaveLength(3);
      expect(roles.map((r: any) => r.code)).toEqual([
        'super_admin',
        'admin',
        'maker_agent',
      ]);
    });

    it('GET /api/v1/admin/access/permissions supports module filtering', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/access/permissions?module=catalog',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(200);
      const perms = JSON.parse(res.body);
      expect(perms.length).toBeGreaterThan(0);
      expect(perms.every((p: any) => p.module === 'catalog')).toBe(true);
    });
  });

  describe('2. Staff Account Lifecycle & Assignment Guards', () => {
    it('POST /api/v1/admin/staff rejects non-existent user with 404', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/staff',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          userId: randomUUID(),
          displayName: 'Ghost Admin',
          role: 'admin',
          reason: 'Attempting to assign non-existent user',
        },
      });
      expect(res.statusCode).toBe(404);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('NOT_FOUND');
    });

    it('POST /api/v1/admin/staff rejects unverified user with 422', async () => {
      const unverifiedUser: UserRow = {
        id: randomUUID(),
        email_normalized: 'unverified@example.com',
        phone_e164: null,
        password_hash: 'hash',
        email_verified_at: null,
        phone_verified_at: null,
        status: 'active',
        auth_revision: 1,
        updated_at: new Date(),
        created_at: new Date(),
      };
      users.set(unverifiedUser.id, unverifiedUser);

      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/staff',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          userId: unverifiedUser.id,
          displayName: 'Unverified Staff',
          role: 'maker_agent',
          reason: 'Testing unverified user assignment rejection',
        },
      });
      expect(res.statusCode).toBe(422);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
      expect(parsed.error.message).toContain('verified');
    });

    it('POST /api/v1/admin/staff rejects user that already holds a staff profile with 409', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/staff',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          userId: ordinaryAdmin.userId,
          displayName: 'Duplicate Staff',
          role: 'maker_agent',
          reason: 'Attempting duplicate staff profile attachment',
        },
      });
      expect(res.statusCode).toBe(409);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('RESOURCE_IN_USE');
    });

    it('POST /api/v1/admin/staff succeeds for active verified user and records audit log', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/staff',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          userId: unassignedUser.userId,
          displayName: 'New Fulfillment Agent',
          role: 'maker_agent',
          reason: 'Assigned to warehouse packing and dispatch operations',
        },
      });

      expect(res.statusCode).toBe(201);
      const staff = JSON.parse(res.body);
      expect(staff.userId).toBe(unassignedUser.userId);
      expect(staff.displayName).toBe('New Fulfillment Agent');
      expect(staff.role).toBe('maker_agent');
      expect(staff.status).toBe('active');
      expect(staff.permissionRevision).toBe(1);
      expect(res.headers.etag).toBeDefined();

      // Verify audit event
      const audit = auditEvents.find((e) => e.event_type === 'staff.created');
      expect(audit).toBeDefined();
      expect(audit?.actor_id).toBe(superAdmin1.staffId);
    });
  });

  describe('3. Staff Retrieval & Keyset Cursor Pagination', () => {
    it('GET /api/v1/admin/staff returns paginated staff list with effective permissions', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/staff?limit=2',
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const page = JSON.parse(res.body);
      expect(page.data).toBeDefined();
      expect(page.data.length).toBeLessThanOrEqual(2);
      expect(page.meta.pagination.limit).toBe(2);

      const saItem = page.data.find((i: any) => i.role === 'super_admin');
      if (saItem) {
        expect(saItem.effectivePermissions.length).toBeGreaterThan(10);
      }
    });

    it('GET /api/v1/admin/staff/:staffId returns 200 with ETag and 304 on If-None-Match', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
        },
      });

      expect(res.statusCode).toBe(200);
      const etag = res.headers.etag as string;
      expect(etag).toBeDefined();

      const notModifiedRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'if-none-match': etag,
        },
      });

      expect(notModifiedRes.statusCode).toBe(304);
    });
  });

  describe('4. Staff Updates & Last Owner Protection', () => {
    it('PATCH /api/v1/admin/staff/:staffId rejects disabling the last active Super Admin with 409', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/staff/${superAdmin1.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          status: 'disabled',
          reason: 'Attempting to deactivate the only active owner',
        },
      });

      expect(res.statusCode).toBe(409);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('RESOURCE_IN_USE');
      expect(parsed.error.message).toContain('last active Super Admin');
    });

    it('PATCH /api/v1/admin/staff/:staffId rejects demoting the last active Super Admin with 409', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/staff/${superAdmin1.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          role: 'admin',
          reason: 'Attempting to demote the only active owner to admin',
        },
      });

      expect(res.statusCode).toBe(409);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('RESOURCE_IN_USE');
      expect(parsed.error.message).toContain('last active Super Admin');
    });

    it('PATCH /api/v1/admin/staff/:staffId rejects update on stale ETag with 412 EDIT_CONFLICT', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'if-match': '"stale-etag-token-12345"',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Conflict Test',
          reason: 'Testing optimistic locking',
        },
      });

      expect(res.statusCode).toBe(412);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('EDIT_CONFLICT');
    });

    it('PATCH /api/v1/admin/staff/:staffId successfully updates profile when valid', async () => {
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
        },
      });
      const currentEtag = getRes.headers.etag as string;

      const csrf = await getCsrfToken('staff');
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'if-match': currentEtag,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          displayName: 'Head of Operations',
          reason: 'Promotion to Head of Operations',
        },
      });

      expect(patchRes.statusCode).toBe(200);
      const updated = JSON.parse(patchRes.body);
      expect(updated.displayName).toBe('Head of Operations');
    });
  });

  describe('5. Permission Overrides & Precedence Boundaries', () => {
    it('PUT /api/v1/admin/staff/:staffId/permission-overrides rejects overriding Super Admin', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/staff/${superAdmin1.staffId}/permission-overrides`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          overrides: [{ permissionCode: 'orders.create', effect: 'deny' }],
          reason: 'Attempting to restrict Super Admin',
        },
      });

      expect(res.statusCode).toBe(422);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
      expect(parsed.error.message).toContain('Super Admin');
    });

    it('PUT /api/v1/admin/staff/:staffId/permission-overrides rejects granting governance_only to Ordinary Admin', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}/permission-overrides`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          overrides: [{ permissionCode: 'audit.view', effect: 'allow' }],
          reason: 'Privilege escalation attack',
        },
      });

      expect(res.statusCode).toBe(422);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('VALIDATION_FAILED');
      expect(parsed.error.message).toContain('Governance-only');
    });

    it('PUT /api/v1/admin/staff/:staffId/permission-overrides successfully applies overrides and bumps revision', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}/permission-overrides`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          overrides: [
            { permissionCode: 'catalog.delete', effect: 'deny' },
            { permissionCode: 'promotions.delete', effect: 'deny' },
          ],
          reason: 'Revoking deletion capabilities for safety',
        },
      });

      expect(res.statusCode).toBe(200);
      const updated = JSON.parse(res.body);
      expect(updated.permissionRevision).toBe(2);
      expect(updated.overrides).toHaveLength(2);
      expect(updated.effectivePermissions).not.toContain('catalog.delete');
      expect(updated.effectivePermissions).not.toContain('promotions.delete');
      expect(updated.effectivePermissions).toContain('catalog.view');
    });

    it('PUT /api/v1/admin/staff/:staffId/permission-overrides grants specific allow to Maker Agent', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/staff/${makerAgent.staffId}/permission-overrides`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          overrides: [
            { permissionCode: 'catalog.create', effect: 'allow' },
            { permissionCode: 'catalog.view', effect: 'allow' },
          ],
          reason: 'Permitting product creation and viewing',
        },
      });

      expect(res.statusCode).toBe(200);
      const updated = JSON.parse(res.body);
      expect(updated.permissionRevision).toBe(2);
      expect(updated.overrides).toHaveLength(2);
      expect(updated.effectivePermissions).toEqual([
        'catalog.create',
        'catalog.view',
      ]);
    });
  });

  describe('6. Durable Session Revocation', () => {
    it('POST /api/v1/admin/staff/:staffId/revoke-sessions revokes staff sessions immediately', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/staff/${ordinaryAdmin.staffId}/revoke-sessions`,
        headers: {
          authorization: `Bearer ${superAdmin1.accessToken}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          reason: 'Suspicious device login detected, security lockout',
        },
      });

      expect(res.statusCode).toBe(204);

      // Verify audit event
      const audit = auditEvents.find(
        (e) => e.event_type === 'staff.sessions_revoked',
      );
      expect(audit).toBeDefined();

      // Subsequent attempt to make staff requests with the old access token must fail
      const authAttempt = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/access/roles',
        headers: {
          authorization: `Bearer ${ordinaryAdmin.accessToken}`,
        },
      });
      // The session has been revoked and auth_revision bumped, so access token is invalidated
      expect(authAttempt.statusCode).toBe(401);
    });
  });
});
