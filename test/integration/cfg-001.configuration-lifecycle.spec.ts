import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('CFG-001: Configuration Draft & Publication Lifecycle Integration Tests', () => {
  let app: NestFastifyApplication;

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

  const staffEngagement: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'content.view',
      'content.edit',
      'content.publish',
      'engagement.manage',
    ]),
    hasPermission: (code: string) =>
      [
        'content.view',
        'content.edit',
        'content.publish',
        'engagement.manage',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'content.view',
          'content.edit',
          'content.publish',
          'engagement.manage',
        ].includes(c),
      ),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffSuperAdmin.staffId) return staffSuperAdmin;
      if (staffId === staffContent.staffId) return staffContent;
      if (staffId === staffEngagement.staffId) return staffEngagement;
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
      headers: {
        origin: 'http://localhost:3000',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  }

  describe('1. Access Control & Key Permission Isolation', () => {
    it('allows content staff to list accessible sets while hiding sensitive keys', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      const keys = body.data.map((item: any) => item.key);

      expect(keys).toContain('policies');
      expect(keys).toContain('theme');
      expect(keys).toContain('public_copy');
      // notification_templates requires engagement.manage -> should NOT be visible to content-only staff
      expect(keys).not.toContain('notification_templates');
      // diagnostics.logging requires diagnostics.view -> should NOT be visible
      expect(keys).not.toContain('diagnostics.logging');
    });

    it('denies content staff direct access to notification_templates with 403 PERMISSION_DENIED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/notification_templates',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
      expect(body.error.message).toContain('Insufficient permissions');
    });

    it('grants engagement staff access to notification_templates', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/notification_templates',
        headers: {
          'x-staff-id': staffEngagement.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.key).toBe('notification_templates');
      expect(res.headers.etag).toBeDefined();
    });

    it('returns 404 NOT_FOUND for an unknown configuration key', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/non_existent_key',
        headers: {
          'x-staff-id': staffSuperAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('2. Draft Creation, Editing & ETag Verification', () => {
    let csrfToken: string;
    let initialSetETag: string;
    let createdDraftId: string;
    let createdDraftETag: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();
      const setRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/policies',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });
      initialSetETag = setRes.headers.etag as string;
    });

    it('creates a new draft version for policies (201 Created)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/policies/drafts',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': initialSetETag,
          'content-type': 'application/json',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.data.state).toBe('draft');
      expect(body.data.version).toBeGreaterThan(1);
      expect(res.headers.etag).toBeDefined();

      createdDraftId = body.data.id;
      createdDraftETag = res.headers.etag as string;
    });

    it('updates draft payload with valid content and matching If-Match header (200 OK)', async () => {
      const updatedPolicies = {
        delivery: {
          title: { bn: 'আপডেটেড ডেলিভারি', en: 'Updated Delivery' },
          body: {
            bn: 'সারা দেশে ক্যাশ অন ডেলিভারিতে দ্রুত পৌঁছে দেওয়া হয়।',
            en: 'Express delivery nationwide with Cash on Delivery.',
          },
        },
        return: {
          title: { bn: 'রিটার্ন', en: 'Return' },
          body: { bn: '৭ দিন সময়।', en: '7 days return.' },
        },
      };

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/policies/drafts/${createdDraftId}`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': createdDraftETag,
          'content-type': 'application/json',
        },
        payload: {
          schemaVersion: 1,
          payload: updatedPolicies,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.payload.delivery.title.en).toBe('Updated Delivery');
      expect(res.headers.etag).toBeDefined();

      createdDraftETag = res.headers.etag as string;
    });

    it('rejects draft update with stale/mismatched If-Match with 412 EDIT_CONFLICT', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/policies/drafts/${createdDraftId}`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': '"stale-etag-value"',
          'content-type': 'application/json',
        },
        payload: {
          schemaVersion: 1,
          payload: {},
        },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('rejects draft update containing script injection with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/policies/drafts/${createdDraftId}`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': createdDraftETag,
          'content-type': 'application/json',
        },
        payload: {
          schemaVersion: 1,
          payload: {
            delivery: {
              title: { bn: 'Delivery', en: 'Delivery' },
              body: { bn: '<script>alert(1)</script>', en: 'Safe' },
            },
          },
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('3. Preview & Atomic Publication Lifecycle', () => {
    let csrfToken: string;
    let targetDraftId: string;
    let setETag: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();

      const setRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/theme',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });
      setETag = setRes.headers.etag as string;

      // Create a draft for theme
      const draftRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/theme/drafts',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': setETag,
          'content-type': 'application/json',
        },
        payload: {},
      });
      targetDraftId = JSON.parse(draftRes.body).data.id;
    });

    it('generates a safe preview with private no-store headers (200 OK)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/theme/versions/${targetDraftId}/preview`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'content-type': 'application/json',
        },
        payload: {
          locale: 'en',
          viewport: 'desktop',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const body = JSON.parse(res.body);
      expect(body.data.key).toBe('theme');
      expect(body.data.versionId).toBe(targetDraftId);
      expect(body.data.sanitizedRenderData).toBeDefined();
    });

    it('rejects publication without If-Match header with 428 PRECONDITION_REQUIRED', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/theme/versions/${targetDraftId}/publish`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Initial theme rollout',
        },
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('atomically publishes the draft version with valid If-Match set ETag', async () => {
      // Re-fetch current set ETag
      const setRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/theme',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });
      setETag = setRes.headers.etag as string;

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/configuration/theme/versions/${targetDraftId}/publish`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': setETag,
          'content-type': 'application/json',
        },
        payload: {
          reason: 'Production theme release',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.versionId).toBe(targetDraftId);
      expect(body.data.propagationStatus).toBe('propagating');
      expect(body.data.publishedRevision).toBeGreaterThan(1);
    });

    it('rejects editing a published version with 409 INVALID_TRANSITION', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/theme/drafts/${targetDraftId}`,
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'content-type': 'application/json',
        },
        payload: {
          schemaVersion: 1,
          payload: {},
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('INVALID_TRANSITION');
    });
  });

  describe('4. Historical Restoration', () => {
    let csrfToken: string;
    let initialVersionId: string;
    let currentSetETag: string;

    beforeAll(async () => {
      csrfToken = await getStaffCsrfToken();

      const versionsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/theme/versions',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });
      const versions = JSON.parse(versionsRes.body).data;
      // Pick version 1 as historical version to restore from
      const v1 = versions.find((v: any) => v.version === 1);
      initialVersionId = v1.id;

      const setRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/theme',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });
      currentSetETag = setRes.headers.etag as string;
    });

    it('restores historical version by creating a NEW published version (201 Created)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/theme/restore',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': currentSetETag,
          'content-type': 'application/json',
        },
        payload: {
          sourceVersionId: initialVersionId,
          reason: 'Rollback to baseline theme settings',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.data.publishedRevision).toBeDefined();

      // Verify source version 1 was NOT mutated
      const checkVersionsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/configuration/theme/versions',
        headers: {
          'x-staff-id': staffContent.staffId,
        },
      });
      const allVersions = JSON.parse(checkVersionsRes.body).data;
      const originalV1 = allVersions.find(
        (v: any) => v.id === initialVersionId,
      );
      expect(originalV1.version).toBe(1);
      expect(originalV1.state).toBe('superseded');
    });

    it('rejects a second restore under the same stale ETag with 412 EDIT_CONFLICT', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/configuration/theme/restore',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfToken,
          'x-staff-id': staffContent.staffId,
          'if-match': currentSetETag, // now stale!
          'content-type': 'application/json',
        },
        payload: {
          sourceVersionId: initialVersionId,
          reason: 'Duplicate restore attempt',
        },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });
  });

  describe('5. Public Storefront Policy Delivery', () => {
    it('returns 200 with structured text and Cache-Control: public, max-age=300 for delivery policy', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/content/pages/delivery?locale=en',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(res.headers.etag).toBeDefined();

      const body = JSON.parse(res.body);
      expect(body.data.key).toBe('delivery');
      expect(body.data.title).toBeDefined();
      expect(body.data.body).toBeDefined();
      expect(body.data.revision).toBeGreaterThanOrEqual(1);
    });

    it('returns 304 Not Modified when client If-None-Match matches current ETag', async () => {
      const firstRes = await app.inject({
        method: 'GET',
        url: '/api/v1/content/pages/return?locale=bn',
      });
      expect(firstRes.statusCode).toBe(200);
      const etag = firstRes.headers.etag as string;

      const secondRes = await app.inject({
        method: 'GET',
        url: '/api/v1/content/pages/return?locale=bn',
        headers: {
          'if-none-match': etag,
        },
      });
      expect(secondRes.statusCode).toBe(304);
    });

    it('returns 404 NOT_FOUND for an unknown policy page key', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/content/pages/unregistered_page',
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });
});
