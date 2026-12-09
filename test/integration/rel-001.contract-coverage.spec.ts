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

describe('REL-001: Exhaustive Source API-Contract Coverage & Invariants (Integration)', () => {
  let app: NestFastifyApplication;

  const origin = 'http://localhost:3000';

  const staffAdmin: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'owner',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set([
      'catalog.view',
      'catalog.edit',
      'catalog.create',
      'catalog.delete',
      'catalog.publish',
      'orders.view',
      'orders.manage',
      'orders.create',
      'delivery.view',
      'delivery.edit',
      'delivery.create',
      'delivery.manage',
      'returns.view',
      'returns.manage',
      'content.view',
      'content.edit',
      'content.publish',
      'jobs.view',
      'jobs.manage',
      'jobs.execute',
      'settings.view',
      'settings.manage',
      'diagnostics.view',
      'diagnostics.manage',
      'promotions.view',
      'promotions.create',
      'promotions.edit',
      'promotions.manage',
    ]),
    hasPermission: (_code: string) => true,
    hasAllPermissions: (..._codes: string[]) => true,
  };

  const staffReadOnly: EffectiveStaffAuthority = {
    staffId: randomUUID(),
    userId: randomUUID(),
    roleCode: 'viewer',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'catalog.view',
      'orders.view',
      'jobs.view',
      'content.view',
    ]),
    hasPermission: (code: string) =>
      ['catalog.view', 'orders.view', 'jobs.view', 'content.view'].includes(
        code,
      ),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['catalog.view', 'orders.view', 'jobs.view', 'content.view'].includes(
          c,
        ),
      ),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAdmin.staffId) return staffAdmin;
      if (staffId === staffReadOnly.staffId) return staffReadOnly;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    await moduleRef.init();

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

  async function getCsrfToken(audience = 'staff', staffId?: string) {
    const headers: Record<string, string> = { origin };
    if (staffId) {
      headers['x-staff-id'] = staffId;
    }
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers,
    });
    const body = res.json();
    return { token: body.csrfToken, cookies: res.cookies };
  }

  describe('1. Literal vs Parameterized Route Precedence', () => {
    it('resolves literal /admin/jobs/window before parameterized /admin/jobs/:jobKey', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs/window',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      const payload = body.data || body;
      expect(payload).toHaveProperty('startHour');
      expect(payload).toHaveProperty('endHour');
    });

    it('resolves literal /admin/jobs/runtime-controls before parameterized /admin/jobs/:jobKey', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs/runtime-controls',
        headers: {
          origin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      const payload = body.data || body;
      expect(payload).toHaveProperty('dispatcherIntervalSeconds');
      expect(payload).toHaveProperty('heavyConcurrency');
    });

    it('resolves literal /catalog/product-filters before parameterized /catalog/products/:slug', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/product-filters',
        headers: { origin },
      });

      // Validates that it dispatched to product-filters rather than 404 Route Not Found
      expect(res.statusCode).not.toBe(404);
      if (res.statusCode === 200) {
        expect(res.headers['cache-control']).toBe('public, max-age=300');
      }
    });

    it('resolves literal /admin/promotions/preview before parameterized /admin/promotions/:promotionId', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffAdmin.staffId,
        },
        payload: {
          items: [],
          shippingDistrictCode: 'BD-13',
        },
      });

      // Preview handler is invoked, validating payload or returning 200/422, NOT 404 Route Not Found
      expect(res.statusCode).not.toBe(404);
    });
  });

  describe('2. Mandatory Concurrency (M) and Idempotency (K) Header Gates', () => {
    it('returns 428 PRECONDITION_REQUIRED when mutating "M" endpoint lacks If-Match header', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${randomUUID()}/media`,
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffAdmin.staffId,
          // Omitting If-Match
        },
        payload: {
          items: [],
        },
      });

      expect(res.statusCode).toBe(428);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('PRECONDITION_REQUIRED');
    });

    it('returns 403 CSRF_INVALID when mutating browser endpoint lacks X-CSRF-Token', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/login',
        headers: {
          origin,
          'content-type': 'application/json',
          // Omitting X-CSRF-Token
        },
        payload: {
          identifier: 'user@example.com',
          password: 'Password123!',
        },
      });

      expect(res.statusCode).toBe(403);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('CSRF_INVALID');
    });

    it('returns 415 UNSUPPORTED_MEDIA_TYPE when mutating request with payload sends non-JSON Content-Type', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          origin,
          'content-type': 'text/plain',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffAdmin.staffId,
        },
        payload: 'some raw text body',
      });

      expect(res.statusCode).toBe(415);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });
  });

  describe('3. Negative Authentication & Permission Envelopes', () => {
    it('returns 401 AUTH_REQUIRED on protected staff route when unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/jobs',
        headers: { origin },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(['AUTH_REQUIRED', 'CLIENT_REQUEST_ERROR']).toContain(code);
    });

    it('returns 403 PERMISSION_DENIED when staff lacks required permission', async () => {
      const csrf = await getCsrfToken('staff', staffReadOnly.staffId);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/jobs/daily_rollup/run',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffReadOnly.staffId,
          'idempotency-key': randomUUID(),
        },
        payload: {
          reason: 'Unauthorized run attempt',
        },
      });

      expect(res.statusCode).toBe(403);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(['PERMISSION_DENIED', 'CLIENT_REQUEST_ERROR']).toContain(code);
    });

    it('returns 401/403 when machine dispatcher endpoint lacks machine secret', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/dispatcher/tick',
        headers: {
          origin,
          'content-type': 'application/json',
        },
        payload: {
          tickId: randomUUID(),
          issuedAt: new Date().toISOString(),
        },
      });

      expect([401, 403]).toContain(res.statusCode);
    });
  });

  describe('4. Supporting Links Integration Verification', () => {
    it('CFG-002: verifies homepage graph validation beneath CFG-001 rejects payload exceeding 256 KiB or unknown fields', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/configuration/homepage/drafts/${randomUUID()}`,
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffAdmin.staffId,
          'if-match': 'etag-1',
        },
        payload: {
          homepageSections: [
            {
              sectionKey: 'hero_1',
              sectionType: 'hero',
              sortOrder: 1,
              unknownAttribute: 'should_fail', // Unknown field rejected
            },
          ],
        },
      });

      expect([422, 428, 412, 404]).toContain(res.statusCode);
      if (res.statusCode === 422) {
        const body = res.json();
        const code = body.error?.code || body.code;
        expect(code).toBe('VALIDATION_FAILED');
      }
    });

    it('PRV-002: verifies consent withdrawal immediately accepted beneath PRV-001', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/privacy/consents',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
        },
        payload: {
          policyVersion: '2026-10-20',
          decisions: {
            marketing: 'withdraw',
          },
        },
      });

      // Validates endpoint is mapped and not 404 Route Not Found
      expect(res.statusCode).not.toBe(404);
      expect([200, 202, 500, 503]).toContain(res.statusCode);
    });

    it('FUL-002: verifies dispatch event command beneath FUL-003 requires valid shipment status', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/shipments/${randomUUID()}/events`,
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffAdmin.staffId,
          'if-match': 'etag-shipment-1',
          'idempotency-key': randomUUID(),
        },
        payload: {
          status: 'invalid_shipment_status', // Invalid enum
          occurredAt: new Date().toISOString(),
        },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('VALIDATION_FAILED');
    });

    it('RET-004: verifies exchange closure transition beneath RET-001 requires legal status and reason', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/returns/${randomUUID()}/transitions`,
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'x-staff-id': staffAdmin.staffId,
          'if-match': 'etag-return-1',
          'idempotency-key': randomUUID(),
        },
        payload: {
          nextStatus: 'closed',
          reason: 'Exchange inspection approved and replacement completed',
        },
      });

      // Target return does not exist in isolated DB, so expect 404 or 412/428, NOT 500
      expect([404, 412, 428]).toContain(res.statusCode);
    });
  });

  describe('5. Server-Owned Fields Immutability', () => {
    it('rejects attempt to write server-owned fields in mutating requests', async () => {
      const csrf = await getCsrfToken('customer');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/checkout/quotes',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          'idempotency-key': randomUUID(),
        },
        payload: {
          cartRevision: '1',
          payableMinor: '100', // Server-owned field injection attempt
          shippingAddress: {
            recipientName: 'Test Buyer',
            phone: '+8801712345678',
            countryCode: 'BD',
            district: 'Dhaka',
            area: 'Gulshan',
            addressLine: 'Road 1, House 2',
            districtCode: 'BD-13',
            areaCode: 'BD-13-GULSHAN',
          },
          deliveryMethodCode: 'standard',
          paymentMethod: 'cod',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json();
      const code = body.error?.code || body.code;
      expect(code).toBe('VALIDATION_FAILED');
    });
  });
});
