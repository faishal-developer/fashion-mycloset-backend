import type { FastifyReply } from 'fastify';

export interface CookieSerializeOptions {
  readonly path?: string;
  readonly maxAge?: number;
  readonly expires?: Date;
  readonly domain?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: 'Lax' | 'Strict' | 'None';
}

export const AUTH_COOKIE_NAMES = {
  customer: {
    secureAccess: '__Secure-cm_customer_access',
    secureRefresh: '__Secure-cm_customer_refresh',
    insecureAccess: 'cm_customer_access',
    insecureRefresh: 'cm_customer_refresh',
  },
  staff: {
    secureAccess: '__Secure-cm_staff_access',
    secureRefresh: '__Secure-cm_staff_refresh',
    insecureAccess: 'cm_staff_access',
    insecureRefresh: 'cm_staff_refresh',
  },
} as const;

export const AUTH_COOKIE_PATHS = {
  access: '/api/v1',
  customerRefresh: '/api/v1/auth/customer/refresh',
  staffRefresh: '/api/v1/auth/staff/refresh',
} as const;

export const AUTH_COOKIE_LIFETIMES = {
  accessSeconds: 600, // 10 minutes
  staffRefreshSeconds: 43200, // 12 hours
  customerRefreshSeconds: 604800, // 7 days
} as const;

/**
 * Parses raw Cookie header string into key-value map.
 */
export function parseCookies(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};
  const cookies: Record<string, string> = {};
  for (const item of cookieHeader.split(';')) {
    const idx = item.indexOf('=');
    if (idx !== -1) {
      const key = item.slice(0, idx).trim();
      const val = item.slice(idx + 1).trim();
      if (key) {
        try {
          cookies[key] = decodeURIComponent(val);
        } catch {
          cookies[key] = val;
        }
      }
    }
  }
  return cookies;
}

/**
 * Formats a Set-Cookie header string strictly per RFC 6265bis.
 */
export function serializeCookie(
  name: string,
  value: string,
  options: CookieSerializeOptions = {},
): string {
  let cookie = `${name}=${encodeURIComponent(value)}`;

  if (typeof options.maxAge === 'number') {
    cookie += `; Max-Age=${Math.floor(options.maxAge)}`;
  }
  if (options.expires) {
    cookie += `; Expires=${options.expires.toUTCString()}`;
  }
  if (options.domain) {
    cookie += `; Domain=${options.domain}`;
  }
  if (options.path) {
    cookie += `; Path=${options.path}`;
  }
  if (options.secure) {
    cookie += `; Secure`;
  }
  if (options.httpOnly) {
    cookie += `; HttpOnly`;
  }
  if (options.sameSite) {
    cookie += `; SameSite=${options.sameSite}`;
  }

  return cookie;
}

/**
 * Appends Set-Cookie header to FastifyReply safely without overriding existing Set-Cookie entries.
 */
export function appendSetCookieHeader(
  reply: FastifyReply,
  cookieStr: string,
): void {
  const existing = reply.getHeader('Set-Cookie');
  if (!existing) {
    reply.header('Set-Cookie', cookieStr);
  } else if (Array.isArray(existing)) {
    reply.header('Set-Cookie', [...existing, cookieStr]);
  } else {
    reply.header('Set-Cookie', [String(existing), cookieStr]);
  }
}

/**
 * Resolves the cookie name for an audience and type according to whether Secure cookies are enabled.
 */
export function resolveCookieName(
  audience: 'customer' | 'staff',
  type: 'access' | 'refresh',
  secure: boolean,
): string {
  const names = AUTH_COOKIE_NAMES[audience];
  if (type === 'access') {
    return secure ? names.secureAccess : names.insecureAccess;
  }
  return secure ? names.secureRefresh : names.insecureRefresh;
}

/**
 * Sets scoped browser credentials for customer or staff.
 */
export function setAuthCookies(
  reply: FastifyReply,
  audience: 'customer' | 'staff',
  tokens: { accessToken: string; refreshToken?: string },
  secure = true,
): void {
  const accessCookieName = resolveCookieName(audience, 'access', secure);
  appendSetCookieHeader(
    reply,
    serializeCookie(accessCookieName, tokens.accessToken, {
      path: AUTH_COOKIE_PATHS.access,
      maxAge: AUTH_COOKIE_LIFETIMES.accessSeconds,
      httpOnly: true,
      secure,
      sameSite: 'Lax',
    }),
  );

  if (tokens.refreshToken) {
    const refreshCookieName = resolveCookieName(audience, 'refresh', secure);
    const refreshPath =
      audience === 'customer'
        ? AUTH_COOKIE_PATHS.customerRefresh
        : AUTH_COOKIE_PATHS.staffRefresh;
    const maxAge =
      audience === 'customer'
        ? AUTH_COOKIE_LIFETIMES.customerRefreshSeconds
        : AUTH_COOKIE_LIFETIMES.staffRefreshSeconds;

    appendSetCookieHeader(
      reply,
      serializeCookie(refreshCookieName, tokens.refreshToken, {
        path: refreshPath,
        maxAge,
        httpOnly: true,
        secure,
        sameSite: 'Lax',
      }),
    );
  }
}

/**
 * Clears scoped browser credentials for a specific audience.
 * Strictly leaves cookies for the other audience intact.
 */
export function clearAuthCookies(
  reply: FastifyReply,
  audience: 'customer' | 'staff',
  secure = true,
): void {
  const accessCookieName = resolveCookieName(audience, 'access', secure);
  appendSetCookieHeader(
    reply,
    serializeCookie(accessCookieName, '', {
      path: AUTH_COOKIE_PATHS.access,
      maxAge: 0,
      expires: new Date(0),
      httpOnly: true,
      secure,
      sameSite: 'Lax',
    }),
  );

  const refreshCookieName = resolveCookieName(audience, 'refresh', secure);
  const refreshPath =
    audience === 'customer'
      ? AUTH_COOKIE_PATHS.customerRefresh
      : AUTH_COOKIE_PATHS.staffRefresh;

  appendSetCookieHeader(
    reply,
    serializeCookie(refreshCookieName, '', {
      path: refreshPath,
      maxAge: 0,
      expires: new Date(0),
      httpOnly: true,
      secure,
      sameSite: 'Lax',
    }),
  );
}

/**
 * Extracts access or refresh token for customer or staff from parsed cookies,
 * checking both secure and dev cookie names.
 */
export function getAuthTokenFromCookies(
  cookies: Record<string, string>,
  audience: 'customer' | 'staff',
  type: 'access' | 'refresh',
): string | undefined {
  const names = AUTH_COOKIE_NAMES[audience];
  if (type === 'access') {
    return cookies[names.secureAccess] || cookies[names.insecureAccess];
  }
  return cookies[names.secureRefresh] || cookies[names.insecureRefresh];
}
