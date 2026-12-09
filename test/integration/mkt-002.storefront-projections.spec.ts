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
import { StorefrontService } from '../../src/modules/experience/storefront/storefront.service.js';
import { CampaignService } from '../../src/modules/marketing/campaign.service.js';
import { ConfigurationService } from '../../src/modules/experience/configuration/configuration.service.js';
import { ProductService } from '../../src/modules/catalog/product.service.js';
import { CategoryService } from '../../src/modules/catalog/category.service.js';

describe('MKT-002: Storefront Bootstrap, Home & Campaign Projections Integration Tests', () => {
  let app: NestFastifyApplication;
  let storefrontService: StorefrontService;
  let campaignService: CampaignService;
  let configService: ConfigurationService;
  let productService: ProductService;
  let categoryService: CategoryService;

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

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffSuperAdmin.staffId) return staffSuperAdmin;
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

    storefrontService = moduleRef.get(StorefrontService);
    campaignService = moduleRef.get(CampaignService);
    configService = moduleRef.get(ConfigurationService);
    productService = moduleRef.get(ProductService);
    categoryService = moduleRef.get(CategoryService);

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

  describe('1. Storefront Bootstrap (GET /api/v1/storefront/bootstrap)', () => {
    it('returns 200 with PublicBootstrap in English by default (Cache C300, <= 64 KiB)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        'public, max-age=300, s-maxage=300',
      );

      const body = JSON.parse(res.body);
      const data = body.data ?? body;

      expect(data.locale).toBe('en');
      expect(data.contentRevision).toBeDefined();

      // Theme
      expect(data.theme).toBeDefined();
      expect(data.theme.colors.primary).toBeDefined();
      expect(data.theme.fontFamily).toBeDefined();

      // Business Identity
      expect(data.businessIdentity).toBeDefined();
      expect(data.businessIdentity.name).toBeDefined();
      expect(data.businessIdentity.contact.email).toBeDefined();

      // Navigation
      expect(data.navigation).toBeDefined();
      expect(Array.isArray(data.navigation.entries)).toBe(true);

      // Support Availability
      expect(data.supportAvailability).toBeDefined();
      expect(data.supportAvailability.timezone).toBe('Asia/Dhaka');
      expect(typeof data.supportAvailability.isCurrentlyOpen).toBe('boolean');

      // Public Copy
      expect(data.publicCopy).toBeDefined();
      expect(typeof data.publicCopy).toBe('object');

      // Policy Versions
      expect(Array.isArray(data.policyVersions)).toBe(true);

      // Verify payload size <= 64 KiB
      const byteSize = Buffer.byteLength(res.body, 'utf8');
      expect(byteSize).toBeLessThanOrEqual(64 * 1024);
    });

    it('returns localized content when locale=bn', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=bn',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const data = body.data ?? body;
      expect(data.locale).toBe('bn');
      expect(data.businessIdentity.tagline).toBe('সেরা পোশাকের অনলাইন ঠিকানা');
    });

    it('rejects unknown query parameters with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?unapproved=123',
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects unsupported locale with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap?locale=de',
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('2. Storefront Home Standard Projection (GET /api/v1/storefront/home)', () => {
    it('returns standard home without campaign (campaign: null, Cache C60, <= 256 KiB)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        'public, max-age=60, s-maxage=60',
      );

      const body = JSON.parse(res.body);
      const data = body.data ?? body;

      expect(data.campaign).toBeNull();
      expect(Array.isArray(data.sections)).toBe(true);
      expect(data.sections.length).toBeLessThanOrEqual(8);

      // Payload size ceiling
      const byteSize = Buffer.byteLength(res.body, 'utf8');
      expect(byteSize).toBeLessThanOrEqual(256 * 1024);
    });

    it('normalizes invalid or unknown campaignCode to standard home (campaign: null, no 404)', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home?campaignCode=non_existent_code_xyz',
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const data = body.data ?? body;
      expect(data.campaign).toBeNull();
    });

    it('normalizes expired campaignCode to standard home (campaign: null)', async () => {
      const expiredCode = `exp_home_${Date.now()}`;
      const now = Date.now();
      const startsAt = new Date(now - 7200000).toISOString();
      const endsAt = new Date(now - 3600000).toISOString();

      await campaignService.createCampaign(
        {
          publicCode: expiredCode,
          name: 'Expired Campaign',
          source: 'web',
          medium: 'cpc',
          startsAt,
          endsAt,
          status: 'active',
        },
        staffSuperAdmin,
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/storefront/home?campaignCode=${expiredCode}`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const data = body.data ?? body;
      expect(data.campaign).toBeNull();
    });

    it('projects active campaign when campaignCode matches valid active campaign', async () => {
      const activeCode = `active_home_${Date.now()}`;
      const now = Date.now();
      const startsAt = new Date(now - 3600000).toISOString();
      const endsAt = new Date(now + 3600000).toISOString();

      await campaignService.createCampaign(
        {
          publicCode: activeCode,
          name: 'Active Summer Eid Campaign',
          source: 'facebook',
          medium: 'social',
          startsAt,
          endsAt,
          status: 'active',
          presentation: { layout: 'focused', accentColor: '#00AA88' },
        },
        staffSuperAdmin,
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/storefront/home?campaignCode=${activeCode}`,
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const data = body.data ?? body;

      expect(data.campaign).toBeDefined();
      expect(data.campaign.code).toBe(activeCode);
      expect(data.campaign.name).toBe('Active Summer Eid Campaign');
      expect(data.campaign.presentation).toEqual({
        layout: 'focused',
        accentColor: '#00AA88',
      });
      // Ensure budget is never leaked
      expect(data.campaign.budgetMinor).toBeUndefined();
    });

    it('rejects unknown query parameters with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home?malicious=true',
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('3. Campaign Landing Detail (GET /api/v1/content/campaigns/:code)', () => {
    it('returns 200 with CampaignLanding for an active valid campaign (Cache C60)', async () => {
      const code = `landing_ok_${Date.now()}`;
      const now = Date.now();
      const startsAt = new Date(now - 3600000).toISOString();
      const endsAt = new Date(now + 86400000).toISOString();

      await campaignService.createCampaign(
        {
          publicCode: code,
          name: 'Flash Midnight Sale',
          source: 'sms',
          medium: 'broadcast',
          startsAt,
          endsAt,
          status: 'active',
          presentation: { layout: 'standard' },
        },
        staffSuperAdmin,
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/content/campaigns/${code}`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        'public, max-age=60, s-maxage=60',
      );

      const body = JSON.parse(res.body);
      const data = body.data ?? body;

      expect(data.code).toBe(code);
      expect(data.name).toBe('Flash Midnight Sale');
      expect(data.source).toBe('sms');
      expect(data.medium).toBe('broadcast');
      expect(data.landingPath).toBe(`/campaigns/${code}`);
      expect(Array.isArray(data.prioritizedTargets)).toBe(true);
      expect(data.homeRevision).toBeDefined();

      // Ensure budget/costs are never leaked
      expect(data.budgetMinor).toBeUndefined();
      expect(data.spendMinor).toBeUndefined();
    });

    it('returns 404 NOT_FOUND for non-existent campaign code', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/content/campaigns/non_existent_code_9999',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('returns 404 NOT_FOUND for draft campaign', async () => {
      const draftCode = `draft_land_${Date.now()}`;
      await campaignService.createCampaign(
        {
          publicCode: draftCode,
          name: 'Draft Campaign',
          source: 'email',
          medium: 'newsletter',
          startsAt: new Date().toISOString(),
          status: 'draft',
        },
        staffSuperAdmin,
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/content/campaigns/${draftCode}`,
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('returns 404 NOT_FOUND for expired campaign', async () => {
      const expiredCode = `expired_land_${Date.now()}`;
      const now = Date.now();
      await campaignService.createCampaign(
        {
          publicCode: expiredCode,
          name: 'Expired Landing Campaign',
          source: 'web',
          medium: 'cpc',
          startsAt: new Date(now - 7200000).toISOString(),
          endsAt: new Date(now - 3600000).toISOString(),
          status: 'active',
        },
        staffSuperAdmin,
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/content/campaigns/${expiredCode}`,
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('4. Cookie Isolation & Cache Policy Verification', () => {
    it('does not emit Set-Cookie and preserves identical public caching with cookies present', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/bootstrap',
        headers: {
          cookie:
            'staff_session=fake-session-cookie; customer_session=fake-customer',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['cache-control']).toBe(
        'public, max-age=300, s-maxage=300',
      );
    });

    it('home endpoint does not emit Set-Cookie with cookies present', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/storefront/home',
        headers: {
          cookie: 'customer_session=fake-customer-value',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['cache-control']).toBe(
        'public, max-age=60, s-maxage=60',
      );
    });
  });
});
