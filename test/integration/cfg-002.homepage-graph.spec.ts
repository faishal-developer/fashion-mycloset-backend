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
import { HomepageGraphService } from '../../src/modules/experience/configuration/homepage-graph.service.js';
import {
  MAX_HOMEPAGE_GRAPH_BYTES,
  MAX_HOMEPAGE_SECTIONS,
  MAX_HOMEPAGE_TARGETS,
} from '../../src/modules/experience/configuration/configuration-registry.js';
import type { HomepageSectionView } from '../../src/modules/experience/configuration/configuration.types.js';

describe('CFG-002: Homepage Graph Preview, Publish & Restore Integration Tests', () => {
  let app: NestFastifyApplication;
  let homepageGraphService: HomepageGraphService;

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

  const staffContent: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['content.view', 'content.edit', 'content.publish']),
    hasPermission: (code: string) =>
      ['content.view', 'content.edit', 'content.publish'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['content.view', 'content.edit', 'content.publish'].includes(c),
      ),
  };

  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000004',
    userId: '00000000-0000-4000-8000-000000000014',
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
      if (staffId === staffContent.staffId) return staffContent;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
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

    homepageGraphService = moduleRef.get(HomepageGraphService);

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

  describe('1. Access Control & Permission Enforcement', () => {
    it('denies view-only staff from creating a homepage draft with 403 PERMISSION_DENIED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/drafts',
        headers: {
          'x-staff-id': staffViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('denies unauthenticated request with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage',
      });

      expect(res.statusCode).toBe(401);
    });

    it('allows content staff to view homepage configuration', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.key).toBe('homepage');
      expect(res.headers.etag).toBeDefined();
    });
  });

  describe('2. Strict Invariants, Validation Caps & Security Boundaries', () => {
    let draftId: string;
    let draftETag: string;
    let csrfToken: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/drafts',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      draftId = body.data.id;
      draftETag = res.headers.etag as string;
    });

    it('rejects draft update exceeding 50 homepage sections with 422 VALIDATION_FAILED', async () => {
      const sections = Array.from({ length: 51 }, (_, i) => ({
        sectionKey: `sec_${i}`,
        type: 'hero',
        enabled: true,
        sortOrder: i,
        title: { en: `Hero ${i}` },
      }));

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: sections,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        'Maximum of 50 homepage sections exceeded',
      );
    });

    it('rejects draft update exceeding 2000 total targets with 422 VALIDATION_FAILED', async () => {
      const targets = Array.from({ length: 2001 }, (_, i) => ({
        kind: 'product',
        targetId: '00000000-0000-4000-8000-000000000001',
        sortOrder: i,
      }));

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'huge_section',
              type: 'trending',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Trending' },
              targets,
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        'exceeds maximum allowable limit of 2000',
      );
    });

    it('rejects duplicate sectionKey within version with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'duplicate_key',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Hero 1' },
            },
            {
              sectionKey: 'duplicate_key',
              type: 'trending',
              enabled: true,
              sortOrder: 2,
              title: { en: 'Hero 2' },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        "Duplicate sectionKey 'duplicate_key'",
      );
    });

    it('rejects invalid section type with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'invalid_type_sec',
              type: 'non_existent_section_type',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Invalid' },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain('Invalid section type');
    });

    it('rejects unknown presentation fields with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'bad_pres',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Hero' },
              presentation: {
                columns: 2,
                arbitraryCss: 'background: red;',
              },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        "Unknown presentation attribute 'arbitraryCss'",
      );
    });

    it('rejects presentation columns outside 1..4 with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'five_cols',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Hero' },
              presentation: { columns: 5 },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        'columns must be an integer between 1 and 4',
      );
    });

    it('rejects presentation cardLimit outside 1..8 with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'bad_card_limit',
              type: 'trending',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Trending' },
              presentation: { cardLimit: 12 },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        'cardLimit must be an integer between 1 and 8',
      );
    });

    it('rejects target with non-UUID targetId with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'bad_target_uuid',
              type: 'trending',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Trending' },
              targets: [
                {
                  kind: 'product',
                  targetId: 'not-a-valid-uuid',
                  sortOrder: 1,
                },
              ],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain('must have a valid UUID targetId');
    });

    it('rejects script tags and executable markup with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'xss_sec',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { en: '<script>alert(1)</script>' },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain(
        'Unsafe executable markup or script detected',
      );
    });
  });

  describe('3. Valid Draft Update, Ordering & Graph Querying', () => {
    let draftId: string;
    let draftETag: string;
    let csrfToken: string;

    const prod1Id = '00000000-0000-4000-8000-000000000101';
    const prod2Id = '00000000-0000-4000-8000-000000000102';
    const cat1Id = '00000000-0000-4000-8000-000000000201';
    const rev1Id = '00000000-0000-4000-8000-000000000301';

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/drafts',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      draftId = body.data.id;
      draftETag = res.headers.etag as string;
    });

    it('successfully updates draft with rich ordered homepage sections and targets', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: {
            headerBanner: true,
            heroLayout: 'standard',
            accentColor: '#1E40AF',
          },
          homepageSections: [
            {
              sectionKey: 'hero_main',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { bn: 'প্রধান ব্যানার', en: 'Hero Banner' },
              presentation: { alignment: 'center' },
              targets: [],
            },
            {
              sectionKey: 'featured_categories',
              type: 'primary_categories',
              enabled: true,
              sortOrder: 2,
              title: { bn: 'ক্যাটাগরি', en: 'Categories' },
              presentation: { columns: 4 },
              targets: [{ kind: 'category', targetId: cat1Id, sortOrder: 1 }],
            },
            {
              sectionKey: 'trending_items',
              type: 'trending',
              enabled: true,
              sortOrder: 3,
              title: { bn: 'জনপ্রিয় পণ্য', en: 'Trending Items' },
              presentation: { columns: 3, cardLimit: 6 },
              targets: [
                { kind: 'product', targetId: prod1Id, sortOrder: 1 },
                { kind: 'product', targetId: prod2Id, sortOrder: 2 },
              ],
            },
            {
              sectionKey: 'testimonials_block',
              type: 'testimonials',
              enabled: true,
              sortOrder: 4,
              title: { bn: 'গ্রাহকদের মতামত', en: 'Testimonials' },
              presentation: { columns: 2 },
              targets: [{ kind: 'review', targetId: rev1Id, sortOrder: 1 }],
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.id).toBe(draftId);
      expect(body.data.homepageSections).toBeDefined();
      expect(body.data.homepageSections.length).toBe(4);

      const sec0 = body.data.homepageSections[0];
      expect(sec0.sectionKey).toBe('hero_main');
      expect(sec0.type).toBe('hero');
      expect(sec0.presentation.alignment).toBe('center');

      const sec2 = body.data.homepageSections[2];
      expect(sec2.sectionKey).toBe('trending_items');
      expect(sec2.targets.length).toBe(2);
      expect(sec2.targets[0].targetId).toBe(prod1Id);
      expect(sec2.targets[1].targetId).toBe(prod2Id);

      draftETag = res.headers.etag as string;
    });

    it('retrieves updated draft graph in version list with sections and targets', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage/versions',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const found = body.data.find((v: any) => v.id === draftId);
      expect(found).toBeDefined();
      expect(found.homepageSections).toBeDefined();
      expect(found.homepageSections.length).toBe(4);
    });
  });

  describe('4. Private Preview Projections & Warnings', () => {
    let draftId: string;
    let csrfToken: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/drafts',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      draftId = body.data.id;

      await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': res.headers.etag as string,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true },
          homepageSections: [
            {
              sectionKey: 'hero_preview',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { bn: 'স্বাগতম', en: 'Welcome' },
              targets: [
                {
                  kind: 'product',
                  targetId: '00000000-0000-4000-8000-000000000999',
                  sortOrder: 1,
                },
              ],
            },
          ],
        },
      });
    });

    it('returns preview with Cache-Control: private, no-store', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/homepage/versions/${draftId}/preview`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          locale: 'en',
          viewport: 'desktop',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');

      const body = JSON.parse(res.body);
      expect(body.data.key).toBe('homepage');
      expect(body.data.versionId).toBe(draftId);
      expect(body.data.sanitizedRenderData).toBeDefined();
      expect(Array.isArray(body.data.eligibilityWarnings)).toBe(true);
    });

    it('unit test: resolvePreviewGraph generates eligibility warnings for archived/unpublished entities', async () => {
      const mockDb: any = {
        query: async (text: string, params: any[]) => {
          if (text.includes('FROM products')) {
            return {
              rows: [
                {
                  id: '00000000-0000-4000-8000-000000000101',
                  name: 'Archived Kurti',
                  status: 'archived',
                  is_archived: true,
                },
              ],
            };
          }
          if (text.includes('FROM reviews')) {
            return {
              rows: [
                {
                  id: '00000000-0000-4000-8000-000000000201',
                  status: 'pending',
                  consent_withdrawn_at: '2026-10-25T10:00:00Z',
                },
              ],
            };
          }
          if (text.includes('FROM categories')) {
            return {
              rows: [
                {
                  id: '00000000-0000-4000-8000-000000000301',
                  name: 'Draft Cat',
                  status: 'draft',
                },
              ],
            };
          }
          return { rows: [] };
        },
      };

      const sections: HomepageSectionView[] = [
        {
          id: 'sec-1',
          configurationVersionId: 'ver-1',
          sectionKey: 'sec_test',
          type: 'trending',
          title: { bn: 'জনপ্রিয়', en: 'Trending' },
          enabled: true,
          sortOrder: 1,
          campaignId: null,
          bannerAssetId: null,
          presentation: {},
          targets: [
            {
              id: 't-1',
              sectionId: 'sec-1',
              kind: 'product',
              targetId: '00000000-0000-4000-8000-000000000101',
              sortOrder: 1,
            },
            {
              id: 't-2',
              sectionId: 'sec-1',
              kind: 'review',
              targetId: '00000000-0000-4000-8000-000000000201',
              sortOrder: 2,
            },
            {
              id: 't-3',
              sectionId: 'sec-1',
              kind: 'category',
              targetId: '00000000-0000-4000-8000-000000000301',
              sortOrder: 3,
            },
          ],
        },
      ];

      const res = await homepageGraphService.resolvePreviewGraph(
        mockDb,
        sections,
        'en',
      );

      expect(res.eligibilityWarnings.length).toBe(3);
      expect(res.eligibilityWarnings[0]).toContain(
        "Product '00000000-0000-4000-8000-000000000101' (Archived Kurti) is archived or not published",
      );
      expect(res.eligibilityWarnings[1]).toContain(
        "Review '00000000-0000-4000-8000-000000000201' is not approved or customer consent was withdrawn",
      );
      expect(res.eligibilityWarnings[2]).toContain(
        "Category '00000000-0000-4000-8000-000000000301' (Draft Cat) is not active",
      );
    });
  });

  describe('5. Atomic Publication & Set Revision Bump', () => {
    let setETag: string;
    let draftId: string;
    let csrfToken: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();

      const setRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage',
        headers: { 'x-staff-id': staffContent.staffId },
      });
      setETag = setRes.headers.etag as string;

      const draftRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/drafts',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });
      draftId = JSON.parse(draftRes.body).data.id;

      await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftRes.headers.etag as string,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: true, accentColor: '#0F766E' },
          homepageSections: [
            {
              sectionKey: 'sec_pub',
              type: 'hero',
              enabled: true,
              sortOrder: 1,
              title: { en: 'Hero' },
              targets: [],
            },
          ],
        },
      });
    });

    it('rejects publication without If-Match header with 428 PRECONDITION_REQUIRED', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/homepage/versions/${draftId}/publish`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('rejects publication with stale If-Match header with 412 EDIT_CONFLICT', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/homepage/versions/${draftId}/publish`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': '"stale-etag-value"',
          origin: 'http://localhost:3000',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('successfully publishes homepage draft and increments set revision', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/homepage/versions/${draftId}/publish`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': setETag,
          origin: 'http://localhost:3000',
        },
        payload: { reason: 'Launching summer campaign homepage' },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.versionId).toBe(draftId);
      expect(body.data.propagationStatus).toBe('propagating');
      expect(body.data.publishedRevision).toBeGreaterThan(1);
    });

    it('denies editing of an already published version with 409 INVALID_TRANSITION', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${draftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: false },
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('INVALID_TRANSITION');
    });
  });

  describe('6. Full Homepage Graph Restoration & Concurrency Safety', () => {
    let sourceVersionId: string;
    let activeVersionId: string;
    let latestSetETag: string;
    let csrfToken: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();

      // 1. Get current set state
      const setRes1 = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage',
        headers: { 'x-staff-id': staffContent.staffId },
      });
      const setBody1 = JSON.parse(setRes1.body);
      sourceVersionId = setBody1.data.publishedVersion.id;
      const setETag1 = setRes1.headers.etag as string;

      // 2. Create another draft and publish it, superseding sourceVersionId
      const draftRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/drafts',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {},
      });
      const newDraftId = JSON.parse(draftRes.body).data.id;

      await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${newDraftId}`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': draftRes.headers.etag as string,
          origin: 'http://localhost:3000',
        },
        payload: {
          schemaVersion: 1,
          payload: { headerBanner: false, heroLayout: 'compact' },
          homepageSections: [
            {
              sectionKey: 'new_sec',
              type: 'new_arrivals',
              enabled: true,
              sortOrder: 1,
              title: { en: 'New Arrivals' },
              targets: [],
            },
          ],
        },
      });

      const pubRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/homepage/versions/${newDraftId}/publish`,
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': setETag1,
          origin: 'http://localhost:3000',
        },
        payload: { reason: 'Superseding old version' },
      });
      expect(pubRes.statusCode).toBe(200);
      activeVersionId = newDraftId;

      const setRes2 = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage',
        headers: { 'x-staff-id': staffContent.staffId },
      });
      latestSetETag = setRes2.headers.etag as string;
    });

    it('successfully restores superseded version, deep-cloning graph to new IDs', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/restore',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': latestSetETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          sourceVersionId,
          reason: 'Emergency rollback to previous approved homepage layout',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.data.versionId).toBeDefined();
      expect(body.data.versionId).not.toBe(sourceVersionId);
      expect(body.data.versionId).not.toBe(activeVersionId);

      const restoredVersionId = body.data.versionId;

      // Verify restored version state and cloned graph
      const versionsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/homepage/versions',
        headers: { 'x-staff-id': staffContent.staffId },
      });
      const versionsBody = JSON.parse(versionsRes.body);
      const restored = versionsBody.data.find(
        (v: any) => v.id === restoredVersionId,
      );
      const source = versionsBody.data.find(
        (v: any) => v.id === sourceVersionId,
      );

      expect(restored).toBeDefined();
      expect(restored.state).toBe('published');
      expect(restored.restoredFromId).toBe(sourceVersionId);

      // Verify historical source version is untouched
      expect(source.state).toBe('superseded');
    });

    it('rejects concurrent second restore with the same ETag with 412 EDIT_CONFLICT', async () => {
      // Re-using the same latestSetETag which was already consumed above
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/homepage/restore',
        headers: {
          'x-staff-id': staffContent.staffId,
          'x-csrf-token': csrfToken,
          'if-match': latestSetETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          sourceVersionId,
          reason: 'Concurrent restore attempt',
        },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });
  });

  describe('7. Cloning Invariants & Caps Unit Assertions', () => {
    it('cloneInMemorySections throws VALIDATION_FAILED when exceeding 50 sections', () => {
      const hugeSections = Array.from({ length: 51 }, (_, i) => ({
        id: randomUUID(),
        configurationVersionId: 'v1',
        sectionKey: `sec_${i}`,
        type: 'hero' as const,
        title: { en: 'Hero' },
        enabled: true,
        sortOrder: i,
        campaignId: null,
        bannerAssetId: null,
        presentation: {},
        targets: [],
      }));

      expect(() => {
        homepageGraphService.cloneInMemorySections(hugeSections, 'v2');
      }).toThrow('Maximum of 50 homepage sections exceeded');
    });

    it('cloneInMemorySections throws VALIDATION_FAILED when exceeding 2000 targets', () => {
      const targets = Array.from({ length: 2001 }, (_, i) => ({
        id: randomUUID(),
        sectionId: 'sec-1',
        kind: 'product' as const,
        targetId: randomUUID(),
        sortOrder: i,
      }));

      const sections = [
        {
          id: 'sec-1',
          configurationVersionId: 'v1',
          sectionKey: 'sec_many_targets',
          type: 'trending' as const,
          title: { en: 'Trending' },
          enabled: true,
          sortOrder: 1,
          campaignId: null,
          bannerAssetId: null,
          presentation: {},
          targets,
        },
      ];

      expect(() => {
        homepageGraphService.cloneInMemorySections(sections, 'v2');
      }).toThrow('exceeds maximum allowable limit of 2000');
    });
  });
});
