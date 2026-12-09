import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { ProductService } from '../../src/modules/catalog/product.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('REL-002: Security, Dependency and Sensitive-Data Attack Surface (Integration)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;

  const allowedOrigin = 'http://localhost:3000';
  const disallowedOrigin = 'http://malicious.attacker.example.com';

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
      'catalog.create',
      'catalog.edit',
      'orders.view',
      'orders.manage',
      'settings.view',
    ]),
    hasPermission: (_code: string) => true,
    hasAllPermissions: (..._codes: string[]) => true,
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffAdmin.staffId) return staffAdmin;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = allowedOrigin;
    process.env.CORS_ALLOWED_ORIGINS = allowedOrigin;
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

    tokenService = app.get(TokenService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function getCsrfToken(audience = 'staff', staffId?: string) {
    const headers: Record<string, string> = { origin: allowedOrigin };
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

  describe('1. Transport Security & Defense Headers', () => {
    it('sets HSTS, CSP, X-Frame-Options, X-Content-Type-Options, and Referrer-Policy on responses', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
      });

      expect(res.statusCode).toBe(200);

      // Strict security headers
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['strict-transport-security']).toBe(
        'max-age=31536000; includeSubDomains',
      );
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'",
      );
      expect(res.headers['referrer-policy']).toBe(
        'strict-origin-when-cross-origin',
      );
    });

    it('sets Cache-Control: private, no-store by default for private endpoints', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/session/csrf?audience=customer',
        headers: { origin: allowedOrigin },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });
  });

  describe('2. CORS Exact-Origin Verification', () => {
    it('allows requests and returns CORS headers for authorized origins', async () => {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/health/live',
        headers: {
          origin: allowedOrigin,
          'access-control-request-method': 'GET',
        },
      });

      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(allowedOrigin);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('rejects or omits Access-Control-Allow-Origin for unauthorized origins', async () => {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/health/live',
        headers: {
          origin: disallowedOrigin,
          'access-control-request-method': 'GET',
        },
      });

      // Disallowed origin must not receive Access-Control-Allow-Origin
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('3. CSRF & Mutation Protection', () => {
    it('blocks mutating POST requests missing X-CSRF-Token with 403 CSRF_INVALID', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/logout',
        headers: {
          origin: allowedOrigin,
          'content-type': 'application/json',
        },
        payload: {},
      });

      expect(res.statusCode).toBe(403);
      const body = res.json();
      expect(body.error.code).toBe('CSRF_INVALID');
    });

    it('allows mutating requests with valid CSRF token and cookie', async () => {
      const csrf = await getCsrfToken('customer');

      const cookieHeader = csrf.cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/customer/logout',
        headers: {
          origin: allowedOrigin,
          'content-type': 'application/json',
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
        payload: {},
      });

      // Valid CSRF proceeds past the gate (200 / 204)
      expect(res.statusCode).toBeLessThan(400);
    });
  });

  describe('4. Token Audience Isolation & Confusion Resistance', () => {
    it('blocks unauthenticated access to staff endpoints with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders',
        headers: { origin: allowedOrigin },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects customer-audience token on staff-protected endpoints', async () => {
      // Issue a customer-audience access token
      const tokenPair = tokenService.issueTokenPair({
        userId: randomUUID(),
        audience: 'customer',
        authRevision: 1,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/orders',
        headers: {
          origin: allowedOrigin,
          authorization: `Bearer ${tokenPair.accessToken}`,
        },
      });

      // Token audience mismatch is rejected
      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('blocks unauthenticated access to customer private endpoints with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders',
        headers: { origin: allowedOrigin },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff-audience token on customer private endpoints', async () => {
      // Issue a staff-audience access token
      const tokenPair = tokenService.issueTokenPair({
        userId: randomUUID(),
        staffId: randomUUID(),
        audience: 'staff',
        authRevision: 1,
        permissionRevision: 1,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/me/orders',
        headers: {
          origin: allowedOrigin,
          authorization: `Bearer ${tokenPair.accessToken}`,
        },
      });

      // Audience mismatch on customer guard throws AUTH_REQUIRED / 401
      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });
  });

  describe('5. IDOR & Resource Isolation', () => {
    it('returns 404 NOT_FOUND on unknown/unowned order to prevent ID probing', async () => {
      const randomOrderId = randomUUID();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/orders/${randomOrderId}`,
        headers: {
          origin: allowedOrigin,
          'x-staff-id': staffAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(404);
      const body = res.json();
      expect(body.error.code).toBe('NOT_FOUND');
    });

    it('returns 401 AUTH_REQUIRED when accessing customer orders without credentials', async () => {
      const randomOrderId = randomUUID();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/me/orders/${randomOrderId}`,
        headers: { origin: allowedOrigin },
      });

      expect(res.statusCode).toBe(401);
      const body = res.json();
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });
  });

  describe('6. Payload Bombs & Body Size Ceilings', () => {
    it('rejects payloads exceeding the 256 KiB limit with 413 PAYLOAD_TOO_LARGE', async () => {
      const csrf = await getCsrfToken('staff', staffAdmin.staffId);
      const cookieHeader = csrf.cookies
        .map((c: any) => `${c.name}=${c.value}`)
        .join('; ');

      // Generate a payload exceeding 256 KiB (e.g. 300 KiB)
      const hugeString = 'X'.repeat(300 * 1024);
      const hugePayload = JSON.stringify({
        name: 'Huge Brand',
        description: hugeString,
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/brands',
        headers: {
          origin: allowedOrigin,
          'content-type': 'application/json',
          'x-staff-id': staffAdmin.staffId,
          'x-csrf-token': csrf.token,
          cookie: cookieHeader,
        },
        payload: hugePayload,
      });

      expect(res.statusCode).toBe(413);
      const body = res.json();
      expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });

  describe('7. Machine Route Isolation', () => {
    it('rejects calls to internal machine routes without machine credentials', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/dispatcher/tick',
        headers: {
          origin: allowedOrigin,
          'content-type': 'application/json',
        },
        payload: {},
      });

      // Machine guard returns 401 or 403
      expect([401, 403]).toContain(res.statusCode);
      const body = res.json();
      expect(['AUTH_REQUIRED', 'PERMISSION_DENIED']).toContain(body.error.code);
    });
  });

  describe('8. Internal Error Sanitization & Zero Leaks', () => {
    it('sanitizes internal errors and never exposes stack traces or SQL details', async () => {
      // Cause an internal error with sensitive stack / SQL / connection details
      const productService = app.get(ProductService);
      vi.spyOn(productService, 'getPublicProductDetailBySlug').mockRejectedValueOnce(
        new Error('Fatal pool connection error: postgresql://admin:secret@127.0.0.1:5432/clothmart SELECT * FROM products'),
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/products/non-existent-product-id-12345',
      });

      // Handled cleanly by exception filter
      expect(res.statusCode).toBe(500);
      const body = res.json();
      expect(body).toHaveProperty('error');
      expect(body.error).toHaveProperty('code');
      expect(body.error.code).toBe('INTERNAL_ERROR');
      expect(body.error).toHaveProperty('message');
      expect(body.error.message).toBe(
        'An unexpected internal server error occurred.',
      );
      expect(body.error).toHaveProperty('requestId');

      // Verify no stack trace or SQL leakage
      expect(body.error).not.toHaveProperty('stack');
      expect(JSON.stringify(body)).not.toContain('node_modules');
      expect(JSON.stringify(body)).not.toContain('postgresql');
      expect(JSON.stringify(body)).not.toContain('SELECT ');
    });
  });
});
