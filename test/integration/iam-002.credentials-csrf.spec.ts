import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { Controller, Post } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { CsrfService } from '../../src/modules/identity/csrf/csrf.service.js';
import {
  AUTH_COOKIE_NAMES,
  AUTH_COOKIE_PATHS,
  AUTH_COOKIE_LIFETIMES,
  setAuthCookies,
  clearAuthCookies,
} from '../../src/modules/platform/http/cookie.util.js';

@Controller('test-browser-mutation')
class TestBrowserMutationController {
  @Post()
  mutate(): { success: boolean } {
    return { success: true };
  }
}

describe('IAM-002: Scoped Browser Credentials, CSRF, and Origin Policy Integration', () => {
  let app: NestFastifyApplication;
  let csrfService: CsrfService;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [TestBrowserMutationController],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    csrfService = app.get(CsrfService);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('GET /api/v1/session/csrf (Stateless CSRF Context)', () => {
    it('returns 200 with valid signed customer CSRF token and private no-store cache headers', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/session/csrf',
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');

      const body = JSON.parse(response.payload);
      expect(body.audience).toBe('customer');
      expect(body.csrfToken).toBeDefined();
      expect(body.expiresAt).toBeDefined();

      // Verify token cryptographic signature
      const verified = csrfService.verifyToken(body.csrfToken, 'customer');
      expect(verified.aud).toBe('customer');
    });

    it('returns staff CSRF context when requested via query parameter', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/session/csrf?audience=staff',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.audience).toBe('staff');

      const verified = csrfService.verifyToken(body.csrfToken, 'staff');
      expect(verified.aud).toBe('staff');
    });
  });

  describe('CORS and Preflight (OPTIONS) Policy', () => {
    it('allows preflight OPTIONS from approved origin with exact reflection and credentials', async () => {
      const response = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/session/csrf',
        headers: {
          origin: 'http://localhost:3000',
          'access-control-request-method': 'GET',
        },
      });

      expect(response.statusCode).toBe(204);
      expect(response.headers['access-control-allow-origin']).toBe(
        'http://localhost:3000',
      );
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['vary']).toBe('Origin');
      expect(response.headers['access-control-allow-methods']).toContain('GET');
      expect(response.headers['access-control-allow-headers']).toContain(
        'X-CSRF-Token',
      );
      expect(response.headers['access-control-max-age']).toBe('86400');
    });

    it('rejects preflight OPTIONS from untrusted origin with 403 PERMISSION_DENIED', async () => {
      const response = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/session/csrf',
        headers: {
          origin: 'http://attacker.example.com',
          'access-control-request-method': 'POST',
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      const body = JSON.parse(response.payload);
      const err = body.error ?? body;
      expect(err.code).toBe('PERMISSION_DENIED');
    });

    it('reflects exact origin on normal GET request from approved origin', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
        headers: {
          origin: 'http://localhost:3001',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe(
        'http://localhost:3001',
      );
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['vary']).toBe('Origin');
    });
  });

  describe('CSRF & Origin Enforcement on Mutations', () => {
    it('rejects mutating request when X-CSRF-Token is missing with 403 CSRF_INVALID', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-browser-mutation',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {},
      });

      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.payload);
      const err = body.error ?? body;
      expect(err.code).toBe('CSRF_INVALID');
      expect(err.message).toContain('CSRF token is missing');
    });

    it('rejects mutating request when origin is untrusted even with valid CSRF token', async () => {
      const csrf = csrfService.generateToken('customer');

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-browser-mutation',
        headers: {
          origin: 'http://forged-origin.com',
          'x-csrf-token': csrf.csrfToken,
          'content-type': 'application/json',
        },
        payload: {},
      });

      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.payload);
      const err = body.error ?? body;
      expect(err.code).toBe('CSRF_INVALID');
      expect(err.message).toContain('Untrusted cross-origin');
    });

    it('rejects mutating request with tampered CSRF token', async () => {
      const csrf = csrfService.generateToken('customer');
      const parts = csrf.csrfToken.split('.');
      const tamperedSig = (parts[1][0] === 'a' ? 'b' : 'a') + parts[1].slice(1);
      const tamperedToken = `${parts[0]}.${tamperedSig}`;

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-browser-mutation',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': tamperedToken,
          'content-type': 'application/json',
        },
        payload: {},
      });

      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.payload);
      const err = body.error ?? body;
      expect(err.code).toBe('CSRF_INVALID');
    });

    it('allows mutating request with valid CSRF token and approved origin through CSRF layer', async () => {
      const csrf = csrfService.generateToken('customer');

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/test-browser-mutation',
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': csrf.csrfToken,
          'content-type': 'application/json',
        },
        payload: {},
      });

      // Passed CSRF layer; successfully executes mutation
      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.payload);
      expect(body.success).toBe(true);
    });

    it('allows machine HMAC webhook through CSRF layer without browser CSRF token', async () => {
      // Provide machine token headers with valid timestamp but invalid signature
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/dispatcher/tick',
        headers: {
          'x-machine-token': 'internal-scheduler',
          'x-machine-timestamp': String(Date.now()),
          'x-machine-signature':
            '0000000000000000000000000000000000000000000000000000000000000000',
          'content-type': 'application/json',
        },
        payload: {},
      });

      // Exempt from CSRF; downstream MachineHmacGuard rejects signature with 403 PERMISSION_DENIED
      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.payload);
      const err = body.error ?? body;
      expect(err.code).toBe('PERMISSION_DENIED');
      expect(err.message).toContain('Invalid machine HMAC signature');
    });

    it('allows safe GET requests to pass through without CSRF token', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/health/live',
      });

      expect(response.statusCode).toBe(200);
    });
  });

  describe('Scoped Cookie Header Integration', () => {
    it('serializes customer access and refresh cookies with appropriate path scoping', () => {
      const headers: Record<string, any> = {};
      const mockReply: any = {
        header: (name: string, val: any) => {
          headers[name] = val;
        },
        getHeader: (name: string) => headers[name],
      };

      setAuthCookies(
        mockReply,
        'customer',
        { accessToken: 'mock-access', refreshToken: 'mock-refresh' },
        true,
      );

      const setCookies = headers['Set-Cookie'];
      expect(setCookies.length).toBe(2);

      // Access cookie
      expect(setCookies[0]).toContain(AUTH_COOKIE_NAMES.customer.secureAccess);
      expect(setCookies[0]).toContain(`Path=${AUTH_COOKIE_PATHS.access}`);
      expect(setCookies[0]).toContain(
        `Max-Age=${AUTH_COOKIE_LIFETIMES.accessSeconds}`,
      );
      expect(setCookies[0]).toContain('SameSite=Lax');

      // Refresh cookie
      expect(setCookies[1]).toContain(AUTH_COOKIE_NAMES.customer.secureRefresh);
      expect(setCookies[1]).toContain(
        `Path=${AUTH_COOKIE_PATHS.customerRefresh}`,
      );
      expect(setCookies[1]).toContain(
        `Max-Age=${AUTH_COOKIE_LIFETIMES.customerRefreshSeconds}`,
      );
    });

    it('clears audience credentials on logout without cross-audience leakage', () => {
      const headers: Record<string, any> = {};
      const mockReply: any = {
        header: (name: string, val: any) => {
          headers[name] = val;
        },
        getHeader: (name: string) => headers[name],
      };

      clearAuthCookies(mockReply, 'staff', true);

      const setCookies = headers['Set-Cookie'];
      expect(setCookies.length).toBe(2);

      for (const cookieStr of setCookies) {
        expect(cookieStr).toContain('Max-Age=0');
        expect(cookieStr).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
        expect(cookieStr).toContain('staff');
        expect(cookieStr).not.toContain('customer');
      }
    });
  });
});
