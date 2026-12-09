import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { CampaignService } from '../../src/modules/marketing/campaign.service.js';

describe('MKT-001: Finite Campaigns, Targets & Budget Permissions Integration Tests', () => {
  let app: NestFastifyApplication;
  let campaignService: CampaignService;

  const staffSuperAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000011',
    roleCode: 'super_admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set(['*']),
    hasPermission: () => true,
    hasAllPermissions: () => true,
  };

  // Has marketing permissions, but NO finance permissions
  const staffMarketingOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'campaigns.view',
      'campaigns.create',
      'campaigns.edit',
      'campaigns.delete',
    ]),
    hasPermission: (code: string) =>
      [
        'campaigns.view',
        'campaigns.create',
        'campaigns.edit',
        'campaigns.delete',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'campaigns.view',
          'campaigns.create',
          'campaigns.edit',
          'campaigns.delete',
        ].includes(c),
      ),
  };

  // Has both marketing and finance permissions
  const staffMarketingAndFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'campaigns.view',
      'campaigns.create',
      'campaigns.edit',
      'campaigns.delete',
      'finance.view',
      'finance.manage',
    ]),
    hasPermission: (code: string) =>
      [
        'campaigns.view',
        'campaigns.create',
        'campaigns.edit',
        'campaigns.delete',
        'finance.view',
        'finance.manage',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'campaigns.view',
          'campaigns.create',
          'campaigns.edit',
          'campaigns.delete',
          'finance.view',
          'finance.manage',
        ].includes(c),
      ),
  };

  // View-only marketing staff
  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000004',
    userId: '00000000-0000-4000-8000-000000000014',
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['campaigns.view']),
    hasPermission: (code: string) => code === 'campaigns.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'campaigns.view'),
  };

  // Completely unauthorized staff
  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000005',
    userId: '00000000-0000-4000-8000-000000000015',
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['content.view']),
    hasPermission: (code: string) => code === 'content.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'content.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffSuperAdmin.staffId) return staffSuperAdmin;
      if (staffId === staffMarketingOnly.staffId) return staffMarketingOnly;
      if (staffId === staffMarketingAndFinance.staffId)
        return staffMarketingAndFinance;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
      if (staffId === staffUnauthorized.staffId) return staffUnauthorized;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    campaignService = moduleRef.get(CampaignService);

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function getStaffCsrfToken(): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  }

  describe('1. Access Control, Authentication & CSRF Invariants', () => {
    it('rejects unauthenticated GET /admin/campaigns with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/campaigns',
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects POST /admin/campaigns without CSRF token with 403 CSRF_INVALID', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: 'summer_eid_2026',
          name: 'Summer Eid Sale',
          source: 'facebook',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('CSRF_INVALID');
    });

    it('denies staff without campaigns.view permission with 403 PERMISSION_DENIED on GET', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('denies view-only staff with 403 PERMISSION_DENIED on POST', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: 'summer_eid_2026',
          name: 'Summer Eid Sale',
          source: 'facebook',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });
  });

  describe('2. Campaign Creation (POST /admin/campaigns) & Defaults', () => {
    it('creates campaign with server defaults (status: draft, budgetMinor: 0, currency: BDT, landingPath: /campaigns/{publicCode})', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `eid_fest_${Date.now()}`;
      const startsAt = new Date().toISOString();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Eid Fashion Festival',
          source: 'instagram',
          medium: 'story',
          startsAt,
        },
      });

      expect(res.statusCode).toBe(201);
      const etag = res.headers['etag'];
      expect(etag).toBeDefined();
      expect(typeof etag).toBe('string');
      expect(etag!.startsWith('"')).toBe(true);

      const body = JSON.parse(res.body);
      const campaign = body.data ?? body;
      expect(campaign.id).toBeDefined();
      expect(campaign.publicCode).toBe(code);
      expect(campaign.name).toBe('Eid Fashion Festival');
      expect(campaign.status).toBe('draft');
      expect(campaign.currency).toBe('BDT');
      expect(campaign.landingPath).toBe(`/campaigns/${code}`);
      expect(campaign.presentation).toEqual({ layout: 'standard' });
      expect(campaign.revision).toBe(1);
      // budgetMinor is omitted for staff without finance permission
      expect(campaign.budgetMinor).toBeUndefined();
    });

    it('rejects duplicate publicCode with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `dup_code_${Date.now()}`;

      // 1. Create first campaign
      const firstRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Unique Campaign 1',
          source: 'email',
          medium: 'newsletter',
          startsAt: new Date().toISOString(),
        },
      });
      expect(firstRes.statusCode).toBe(201);

      // 2. Attempt creating second campaign with identical publicCode
      const secondRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Unique Campaign 2',
          source: 'sms',
          medium: 'broadcast',
          startsAt: new Date().toISOString(),
        },
      });

      expect(secondRes.statusCode).toBe(422);
      const body = JSON.parse(secondRes.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects unknown fields in payload with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `valid_code_${Date.now()}`,
          name: 'Valid Name',
          source: 'web',
          medium: 'banner',
          startsAt: new Date().toISOString(),
          unapprovedKey: 'malicious-data',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects invalid publicCode format (spaces or special symbols) with 422', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: 'invalid code with spaces!',
          name: 'Invalid Code Campaign',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects non-local landingPath (e.g. external URL or javascript: protocol) with 422', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `local_path_${Date.now()}`,
          name: 'Test Landing Path',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
          landingPath: 'https://attacker.example/phishing',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects presentation with unknown fields or invalid hex colors with 422', async () => {
      const csrf = await getStaffCsrfToken();
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `pres_unknown_${Date.now()}`,
          name: 'Test Presentation',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
          presentation: { layout: 'standard', injectedHtml: '<script>' },
        },
      });
      expect(res1.statusCode).toBe(422);

      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `pres_hex_${Date.now()}`,
          name: 'Test Presentation Hex',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
          presentation: { layout: 'focused', accentColor: 'red' }, // not #RRGGBB
        },
      });
      expect(res2.statusCode).toBe(422);
    });

    it('rejects invalid schedule (endsAt <= startsAt) with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const now = Date.now();
      const startsAt = new Date(now).toISOString();
      const endsAt = new Date(now - 3600000).toISOString(); // 1 hour earlier

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `schedule_err_${now}`,
          name: 'Test Schedule',
          source: 'web',
          medium: 'cpc',
          startsAt,
          endsAt,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('3. Manual Budget Permissions & Budget Field Visibility Gate', () => {
    it('denies non-finance staff from setting initial non-zero budget with 403 PERMISSION_DENIED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `budget_denied_${Date.now()}`,
          name: 'Budget Denied Test',
          source: 'meta',
          medium: 'ads',
          startsAt: new Date().toISOString(),
          budgetMinor: '1000000', // 10,000 BDT
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('allows finance staff (finance.manage) to set initial non-zero budget', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `budget_allowed_${Date.now()}`;
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Budget Allowed Test',
          source: 'meta',
          medium: 'ads',
          startsAt: new Date().toISOString(),
          budgetMinor: '500000', // 5,000 BDT
          presentation: { layout: 'focused', accentColor: '#FF5733' },
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      const campaign = body.data ?? body;
      expect(campaign.budgetMinor).toBe('500000');
      expect(campaign.presentation).toEqual({
        layout: 'focused',
        accentColor: '#FF5733',
      });
    });

    it('hides budgetMinor from staff lacking finance.manage / finance.view on GET', async () => {
      // 1. Create a campaign with budget by finance staff
      const csrf = await getStaffCsrfToken();
      const code = `budget_hide_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Budget Visibility Test',
          source: 'google',
          medium: 'search',
          startsAt: new Date().toISOString(),
          budgetMinor: '750000',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const createdCampaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      // 2. Fetch campaign by marketing-only staff (NO finance permission)
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/campaigns/${createdCampaign.id}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
        },
      });
      expect(getRes.statusCode).toBe(200);
      const retrieved = JSON.parse(getRes.body).data ?? JSON.parse(getRes.body);
      expect(retrieved.id).toBe(createdCampaign.id);
      expect(retrieved.budgetMinor).toBeUndefined();

      // 3. Fetch by finance staff -> budgetMinor IS visible
      const getFinanceRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/campaigns/${createdCampaign.id}`,
        headers: {
          'x-staff-id': staffMarketingAndFinance.staffId,
        },
      });
      expect(getFinanceRes.statusCode).toBe(200);
      const retrievedFinance =
        JSON.parse(getFinanceRes.body).data ?? JSON.parse(getFinanceRes.body);
      expect(retrievedFinance.budgetMinor).toBe('750000');
    });
  });

  describe('4. Concurrency Control (If-Match) & Mutation (PATCH /admin/campaigns/:id)', () => {
    it('requires If-Match header and rejects missing with 428 PRECONDITION_REQUIRED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `if_match_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'If-Match Precondition Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campaigns/${campaign.id}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Updated Name Without If-Match',
        },
      });

      expect(patchRes.statusCode).toBe(428);
      const body = JSON.parse(patchRes.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('rejects stale If-Match header with 412 EDIT_CONFLICT', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `stale_etag_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Stale ETag Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campaigns/${campaign.id}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': '"stale-etag-value-12345"',
        },
        payload: {
          name: 'Updated Name With Stale ETag',
        },
      });

      expect(patchRes.statusCode).toBe(412);
      const body = JSON.parse(patchRes.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('rejects empty PATCH body with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `empty_patch_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Empty Patch Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const etag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campaigns/${campaign.id}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {},
      });

      expect(patchRes.statusCode).toBe(422);
      const body = JSON.parse(patchRes.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('applies valid patch with matching If-Match, increments revision, and returns updated ETag', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `valid_patch_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Original Campaign Name',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const originalEtag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);
      expect(campaign.revision).toBe(1);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campaigns/${campaign.id}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': originalEtag,
        },
        payload: {
          name: 'Updated Campaign Name',
          status: 'active',
        },
      });

      expect(patchRes.statusCode).toBe(200);
      const newEtag = patchRes.headers['etag'] as string;
      expect(newEtag).toBeDefined();
      expect(newEtag).not.toBe(originalEtag);

      const updated =
        JSON.parse(patchRes.body).data ?? JSON.parse(patchRes.body);
      expect(updated.name).toBe('Updated Campaign Name');
      expect(updated.status).toBe('active');
      expect(updated.revision).toBe(2);
    });

    it('denies marketing-only staff from modifying budgetMinor via PATCH', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `patch_budget_gate_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Budget Gate Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
          budgetMinor: '100000',
        },
      });
      const etag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      // Attempt patch of budgetMinor by marketing-only staff
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campaigns/${campaign.id}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {
          budgetMinor: '200000',
        },
      });

      expect(patchRes.statusCode).toBe(403);
      const body = JSON.parse(patchRes.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('allows finance staff to modify budgetMinor via PATCH', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `patch_budget_ok_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Budget Gate Success Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
          budgetMinor: '100000',
        },
      });
      const etag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campaigns/${campaign.id}`,
        headers: {
          'x-staff-id': staffMarketingAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {
          budgetMinor: '350000',
        },
      });

      expect(patchRes.statusCode).toBe(200);
      const updated =
        JSON.parse(patchRes.body).data ?? JSON.parse(patchRes.body);
      expect(updated.budgetMinor).toBe('350000');
    });
  });

  describe('5. Target Replacement (PUT /admin/campaigns/:id/targets) & Bounds', () => {
    it('requires If-Match header and rejects missing with 428 PRECONDITION_REQUIRED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `targets_pre_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Targets Precondition Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/campaigns/${campaign.id}/targets`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          targets: [
            {
              kind: 'product',
              targetId: randomUUID(),
              priority: 10,
            },
          ],
        },
      });

      expect(putRes.statusCode).toBe(428);
      const body = JSON.parse(putRes.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('rejects target lists exceeding 100 items with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `targets_101_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Target Overload Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const etag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const tooManyTargets = Array.from({ length: 101 }, (_, i) => ({
        kind: 'product' as const,
        targetId: randomUUID(),
        priority: i,
      }));

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/campaigns/${campaign.id}/targets`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {
          targets: tooManyTargets,
        },
      });

      expect(putRes.statusCode).toBe(422);
      const body = JSON.parse(putRes.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects duplicate target entries in payload with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `targets_dup_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Target Dup Test',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const etag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const targetId = randomUUID();
      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/campaigns/${campaign.id}/targets`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {
          targets: [
            { kind: 'product', targetId, priority: 10 },
            { kind: 'product', targetId, priority: 20 },
          ],
        },
      });

      expect(putRes.statusCode).toBe(422);
      const body = JSON.parse(putRes.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects invalid priority or invalid kind with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `targets_inv_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Target Invalid Priority',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const etag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      // Priority > 1000
      const putRes1 = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/campaigns/${campaign.id}/targets`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {
          targets: [
            { kind: 'product', targetId: randomUUID(), priority: 1001 },
          ],
        },
      });
      expect(putRes1.statusCode).toBe(422);

      // Unknown target kind
      const putRes2 = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/campaigns/${campaign.id}/targets`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
        },
        payload: {
          targets: [
            { kind: 'unapproved_entity', targetId: randomUUID(), priority: 10 },
          ],
        },
      });
      expect(putRes2.statusCode).toBe(422);
    });

    it('atomically replaces campaign targets and increments revision', async () => {
      const csrf = await getStaffCsrfToken();
      const code = `targets_ok_${Date.now()}`;
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: code,
          name: 'Target Atomic Replace',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date().toISOString(),
        },
      });
      const originalEtag = createRes.headers['etag'] as string;
      const campaign =
        JSON.parse(createRes.body).data ?? JSON.parse(createRes.body);

      const prodId = randomUUID();
      const collId = randomUUID();
      const catId = randomUUID();

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/campaigns/${campaign.id}/targets`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': originalEtag,
        },
        payload: {
          targets: [
            { kind: 'product', targetId: prodId, priority: 100 },
            { kind: 'collection', targetId: collId, priority: 50 },
            { kind: 'category', targetId: catId, priority: 10 },
          ],
        },
      });

      expect(putRes.statusCode).toBe(200);
      const newEtag = putRes.headers['etag'] as string;
      expect(newEtag).not.toBe(originalEtag);

      const updated = JSON.parse(putRes.body).data ?? JSON.parse(putRes.body);
      expect(updated.revision).toBe(2);
      expect(updated.targets).toBeDefined();
      expect(updated.targets.length).toBe(3);

      // Verify sorted by priority ascending
      expect(updated.targets[0].kind).toBe('category');
      expect(updated.targets[0].priority).toBe(10);
      expect(updated.targets[1].kind).toBe('collection');
      expect(updated.targets[1].priority).toBe(50);
      expect(updated.targets[2].kind).toBe('product');
      expect(updated.targets[2].priority).toBe(100);
    });
  });

  describe('6. Search, Status Filtering & Cursor Pagination', () => {
    it('filters campaigns by status and supports text search with q', async () => {
      const csrf = await getStaffCsrfToken();
      const prefix = `search_${Date.now()}`;

      // Create draft campaign
      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `${prefix}_draft`,
          name: `Winter Coats Sale ${prefix}`,
          source: 'google',
          medium: 'search',
          startsAt: new Date().toISOString(),
          status: 'draft',
        },
      });

      // Create active campaign
      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaigns',
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          publicCode: `${prefix}_active`,
          name: `Summer Hats Sale ${prefix}`,
          source: 'facebook',
          medium: 'feed',
          startsAt: new Date().toISOString(),
          status: 'active',
        },
      });

      // Filter by status=active and q
      const resActive = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/campaigns?status=active&q=${prefix}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
        },
      });
      expect(resActive.statusCode).toBe(200);
      const activeData = JSON.parse(resActive.body).data;
      expect(activeData.length).toBe(1);
      expect(activeData[0].publicCode).toBe(`${prefix}_active`);
      expect(activeData[0].status).toBe('active');

      // Search by text matching 'Winter'
      const resWinter = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/campaigns?q=Winter%20Coats%20Sale%20${prefix}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
        },
      });
      expect(resWinter.statusCode).toBe(200);
      const winterData = JSON.parse(resWinter.body).data;
      expect(winterData.length).toBe(1);
      expect(winterData[0].publicCode).toBe(`${prefix}_draft`);
    });

    it('paginates campaign results deterministically with cursor metadata', async () => {
      const csrf = await getStaffCsrfToken();
      const prefix = `page_${Date.now()}`;

      for (let i = 1; i <= 5; i++) {
        await app.inject({
          method: 'POST',
          url: '/api/v1/admin/campaigns',
          headers: {
            'x-staff-id': staffMarketingOnly.staffId,
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: {
            publicCode: `${prefix}_${i}`,
            name: `Page Test Campaign ${i} ${prefix}`,
            source: 'test',
            medium: 'test',
            startsAt: new Date().toISOString(),
          },
        });
      }

      // Page 1: limit 2
      const page1Res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/campaigns?limit=2&q=${prefix}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
        },
      });
      expect(page1Res.statusCode).toBe(200);
      const page1 = JSON.parse(page1Res.body);
      expect(page1.data.length).toBe(2);
      expect(page1.meta.pagination.hasMore).toBe(true);
      expect(page1.meta.pagination.nextCursor).toBeDefined();

      // Page 2: with cursor
      const nextCursor = encodeURIComponent(page1.meta.pagination.nextCursor);
      const page2Res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/campaigns?limit=2&cursor=${nextCursor}&q=${prefix}`,
        headers: {
          'x-staff-id': staffMarketingOnly.staffId,
        },
      });
      expect(page2Res.statusCode).toBe(200);
      const page2 = JSON.parse(page2Res.body);
      expect(page2.data.length).toBe(2);
      expect(page2.meta.pagination.hasMore).toBe(true);

      // Verify page 1 and page 2 don't overlap
      const page1Ids = page1.data.map((c: any) => c.id);
      const page2Ids = page2.data.map((c: any) => c.id);
      for (const id of page2Ids) {
        expect(page1Ids).not.toContain(id);
      }
    });
  });
});
