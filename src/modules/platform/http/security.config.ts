export interface SecurityConfig {
  readonly corsAllowedOrigins: readonly string[];
  readonly csrfSecret: string;
  readonly cookieSecure: boolean;
}

/**
 * Loads CORS, CSRF, and Cookie security configuration from environment variables.
 *
 * Defaults:
 * - CORS allowed origins: ['http://localhost:3000', 'http://localhost:3001']
 * - CSRF secret: CSRF_SECRET or MACHINE_AUTH_SECRET or default development secret
 * - Cookie secure flag: true in production, or when COOKIE_SECURE is 'true'
 */
export function loadSecurityConfig(
  env: NodeJS.ProcessEnv = process.env,
): SecurityConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const rawOrigins = env.CORS_ALLOWED_ORIGINS?.trim();
  const origins = rawOrigins
    ? rawOrigins
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : [
        'http://localhost:3000',
        'http://localhost:3001',
        'http://localhost:3002',
        'http://localhost:3003',
        'http://127.0.0.1:3000',
        'http://127.0.0.1:3001',
        'http://127.0.0.1:3002',
        'http://127.0.0.1:3003',
      ];

  const csrfSecret =
    env.CSRF_SECRET?.trim() ||
    env.MACHINE_AUTH_SECRET?.trim() ||
    'dev-csrf-secret-minimum-32-chars-long-12345';

  const cookieSecure = env.COOKIE_SECURE === 'true' || nodeEnv === 'production';

  return Object.freeze({
    corsAllowedOrigins: Object.freeze(origins),
    csrfSecret,
    cookieSecure,
  });
}
