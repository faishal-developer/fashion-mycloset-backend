import { describe, expect, it } from 'vitest';
import { CsrfService } from '../../src/modules/identity/csrf/csrf.service.js';
import {
  parseCookies,
  serializeCookie,
  setAuthCookies,
  clearAuthCookies,
  getAuthTokenFromCookies,
  AUTH_COOKIE_NAMES,
  AUTH_COOKIE_PATHS,
  AUTH_COOKIE_LIFETIMES,
} from '../../src/modules/platform/http/cookie.util.js';
import { loadSecurityConfig } from '../../src/modules/platform/http/security.config.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('IAM-002: CsrfService Unit Tests', () => {
  const service = new CsrfService();

  it('generates a valid signed CSRF context with expiry <= 2 hours', () => {
    const context = service.generateToken('customer');

    expect(context.csrfToken).toBeDefined();
    expect(context.audience).toBe('customer');
    expect(context.expiresAt).toBeDefined();

    const expiresAtMs = new Date(context.expiresAt).getTime();
    const nowMs = Date.now();
    const diffSeconds = (expiresAtMs - nowMs) / 1000;

    // Should be approximately 7200 seconds (<= 2h)
    expect(diffSeconds).toBeGreaterThan(7150);
    expect(diffSeconds).toBeLessThanOrEqual(7200);
  });

  it('verifies a valid CSRF token successfully', () => {
    const context = service.generateToken('staff');
    const payload = service.verifyToken(context.csrfToken, 'staff');

    expect(payload.aud).toBe('staff');
    expect(payload.sid).toBeDefined();
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });

  it('rejects tampered CSRF signature with 403 CSRF_INVALID', () => {
    const context = service.generateToken('customer');
    const parts = context.csrfToken.split('.');
    // Tamper with the signature
    const tamperedSig = (parts[1][0] === 'a' ? 'b' : 'a') + parts[1].slice(1);
    const tamperedToken = `${parts[0]}.${tamperedSig}`;

    expect(() => service.verifyToken(tamperedToken, 'customer')).toThrow(
      DomainException,
    );
  });

  it('rejects tampered CSRF payload with 403 CSRF_INVALID', () => {
    const context = service.generateToken('customer');
    const parts = context.csrfToken.split('.');
    // Tamper with the base64url payload
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        aud: 'customer',
        sid: 'tampered',
        iat: 100,
        exp: 9999999999,
      }),
      'utf-8',
    ).toString('base64url');
    const tamperedToken = `${tamperedPayload}.${parts[1]}`;

    expect(() => service.verifyToken(tamperedToken, 'customer')).toThrow(
      DomainException,
    );
  });

  it('rejects expired CSRF token with 403 CSRF_INVALID', () => {
    // Generate token with 0 TTL (already expired or immediate expiry)
    const context = service.generateToken('customer', 1);

    // Mock Date.now to simulate token expiry after 2 seconds
    const originalNow = Date.now;
    try {
      Date.now = () => originalNow() + 5000;
      expect(() => service.verifyToken(context.csrfToken, 'customer')).toThrow(
        DomainException,
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('rejects CSRF token audience mismatch with 403 CSRF_INVALID', () => {
    const context = service.generateToken('customer');

    // Attempting to verify customer token against staff context
    expect(() => service.verifyToken(context.csrfToken, 'staff')).toThrow(
      DomainException,
    );
  });

  it('rejects missing or malformed CSRF token strings', () => {
    expect(() => service.verifyToken('')).toThrow(DomainException);
    expect(() => service.verifyToken('no-dot-token')).toThrow(DomainException);
    expect(() => service.verifyToken('.only-dot')).toThrow(DomainException);
  });
});

describe('IAM-002: Cookie Utility Unit Tests', () => {
  it('parses raw cookie headers correctly', () => {
    const header =
      '__Secure-cm_customer_access=token123; path=%2Fapi%2Fv1; other=hello%20world';
    const parsed = parseCookies(header);

    expect(parsed['__Secure-cm_customer_access']).toBe('token123');
    expect(parsed['path']).toBe('/api/v1');
    expect(parsed['other']).toBe('hello world');
  });

  it('handles empty or undefined cookie headers safely', () => {
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('')).toEqual({});
  });

  it('serializes cookies with RFC 6265bis attributes', () => {
    const serialized = serializeCookie('my_cookie', 'my_val', {
      path: '/api/v1',
      maxAge: 600,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });

    expect(serialized).toContain('my_cookie=my_val');
    expect(serialized).toContain('Path=/api/v1');
    expect(serialized).toContain('Max-Age=600');
    expect(serialized).toContain('HttpOnly');
    expect(serialized).toContain('Secure');
    expect(serialized).toContain('SameSite=Lax');
    expect(serialized).not.toContain('Domain='); // host-only
  });

  it('sets scoped customer cookies with exact paths and lifetimes', () => {
    const headers: Record<string, any> = {};
    const replyMock: any = {
      header: (name: string, val: any) => {
        headers[name] = val;
      },
      getHeader: (name: string) => headers[name],
    };

    setAuthCookies(
      replyMock,
      'customer',
      { accessToken: 'cust-access-jwt', refreshToken: 'cust-refresh-jwt' },
      true,
    );

    const setCookies = headers['Set-Cookie'];
    expect(Array.isArray(setCookies)).toBe(true);
    expect(setCookies.length).toBe(2);

    // Access cookie check
    const accessStr = setCookies[0];
    expect(accessStr).toContain(AUTH_COOKIE_NAMES.customer.secureAccess);
    expect(accessStr).toContain(`Path=${AUTH_COOKIE_PATHS.access}`);
    expect(accessStr).toContain(
      `Max-Age=${AUTH_COOKIE_LIFETIMES.accessSeconds}`,
    );
    expect(accessStr).toContain('HttpOnly');
    expect(accessStr).toContain('SameSite=Lax');

    // Refresh cookie check
    const refreshStr = setCookies[1];
    expect(refreshStr).toContain(AUTH_COOKIE_NAMES.customer.secureRefresh);
    expect(refreshStr).toContain(`Path=${AUTH_COOKIE_PATHS.customerRefresh}`);
    expect(refreshStr).toContain(
      `Max-Age=${AUTH_COOKIE_LIFETIMES.customerRefreshSeconds}`,
    );
  });

  it('sets scoped staff cookies with 12h refresh lifetime and staff refresh path', () => {
    const headers: Record<string, any> = {};
    const replyMock: any = {
      header: (name: string, val: any) => {
        headers[name] = val;
      },
      getHeader: (name: string) => headers[name],
    };

    setAuthCookies(
      replyMock,
      'staff',
      { accessToken: 'staff-access-jwt', refreshToken: 'staff-refresh-jwt' },
      true,
    );

    const setCookies = headers['Set-Cookie'];
    expect(setCookies.length).toBe(2);

    const refreshStr = setCookies[1];
    expect(refreshStr).toContain(AUTH_COOKIE_NAMES.staff.secureRefresh);
    expect(refreshStr).toContain(`Path=${AUTH_COOKIE_PATHS.staffRefresh}`);
    expect(refreshStr).toContain(
      `Max-Age=${AUTH_COOKIE_LIFETIMES.staffRefreshSeconds}`,
    );
  });

  it('clears customer cookies without touching staff cookies', () => {
    const headers: Record<string, any> = {};
    const replyMock: any = {
      header: (name: string, val: any) => {
        headers[name] = val;
      },
      getHeader: (name: string) => headers[name],
    };

    clearAuthCookies(replyMock, 'customer', true);

    const setCookies = headers['Set-Cookie'];
    expect(setCookies.length).toBe(2);

    for (const cookieStr of setCookies) {
      expect(cookieStr).toContain('Max-Age=0');
      expect(cookieStr).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
      expect(cookieStr).toContain('customer');
      expect(cookieStr).not.toContain('staff');
    }
  });

  it('extracts tokens checking secure and insecure variants', () => {
    const cookiesSecure = {
      [AUTH_COOKIE_NAMES.customer.secureAccess]: 'token-sec',
    };
    expect(getAuthTokenFromCookies(cookiesSecure, 'customer', 'access')).toBe(
      'token-sec',
    );

    const cookiesInsecure = {
      [AUTH_COOKIE_NAMES.customer.insecureAccess]: 'token-insec',
    };
    expect(getAuthTokenFromCookies(cookiesInsecure, 'customer', 'access')).toBe(
      'token-insec',
    );
  });
});

describe('IAM-002: Security Configuration Unit Tests', () => {
  it('loads default security configuration cleanly', () => {
    const config = loadSecurityConfig({});
    expect(config.corsAllowedOrigins).toContain('http://localhost:3000');
    expect(config.corsAllowedOrigins).toContain('http://localhost:3001');
    expect(config.csrfSecret).toBeDefined();
    expect(config.cookieSecure).toBe(false);
  });

  it('respects CORS_ALLOWED_ORIGINS and production TLS enforcement', () => {
    const config = loadSecurityConfig({
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS:
        'https://store.b2cclothmart.com, https://admin.b2cclothmart.com',
      CSRF_SECRET: 'my-custom-prod-csrf-secret-123456789012345',
    });

    expect(config.corsAllowedOrigins).toEqual([
      'https://store.b2cclothmart.com',
      'https://admin.b2cclothmart.com',
    ]);
    expect(config.cookieSecure).toBe(true);
    expect(config.csrfSecret).toBe(
      'my-custom-prod-csrf-secret-123456789012345',
    );
  });
});
