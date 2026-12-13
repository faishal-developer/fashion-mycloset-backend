import { DATABASE_CONSTANTS } from './database.constants.js';

export interface DatabaseConfig {
  readonly connectionString: string;
  readonly max: number;
  readonly connectionTimeoutMillis: number;
  readonly idleTimeoutMillis: number;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly ssl?: boolean | { rejectUnauthorized: boolean };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

/**
 * Validates whether a database URL is safe for test execution.
 * Refuses production or remote unapproved DSNs during tests (FND-004 § 14).
 */
export function validateTestDatabaseUrl(urlStr: string): void {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('Invalid test database URL format.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const dbName = parsed.pathname.replace(/^\//, '').toLowerCase();

  // Explicitly disallow known production host or database name indicators
  if (
    hostname.includes('prod') ||
    hostname.includes('production') ||
    hostname.includes('live') ||
    dbName.includes('prod') ||
    dbName.includes('production') ||
    dbName.includes('live')
  ) {
    throw new Error(
      `Security violation: Refusing production DSN. FND-004 Safety Invariant Violation: Target database is NOT safe for testing (host: ${hostname}, db: ${dbName}). Refusing production DSN in tests.`,
    );
  }

  // Must either be loopback or have explicit test database name
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  const isTestDb =
    dbName.endsWith('_test') ||
    dbName.startsWith('test_') ||
    dbName === 'test' ||
    dbName.includes('_test_');

  if (!isLoopback && !isTestDb) {
    throw new Error(
      `Security violation: Test database URL must point to loopback (${Array.from(
        LOOPBACK_HOSTS,
      ).join(
        ', ',
      )}) or a database named with a test prefix/suffix (e.g. *_test). Target database: "${dbName}" at "${hostname}".`,
    );
  }
}

/**
 * Loads and validates database configuration.
 */
export function loadDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';

  if (nodeEnv === 'test') {
    if (!env.TEST_DATABASE_URL || !env.TEST_DATABASE_URL.trim()) {
      throw new Error(
        'Database configuration error: TEST_DATABASE_URL is required when NODE_ENV=test. Running tests against DATABASE_URL is strictly forbidden to prevent accidental mutation of production or development data.',
      );
    }
  }

  const rawUrl = nodeEnv === 'test' ? env.TEST_DATABASE_URL : env.DATABASE_URL;

  if (!rawUrl || !rawUrl.trim()) {
    throw new Error('Database configuration error: DATABASE_URL is required.');
  }

  const connectionString = rawUrl.trim();

  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('Database configuration error: invalid URL format.');
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(
      'Database configuration error: protocol must be postgresql: or postgres:',
    );
  }

  if (nodeEnv === 'test') {
    validateTestDatabaseUrl(connectionString);
  }

  const sslMode = parsed.searchParams.get('sslmode');
  const needsSsl =
    sslMode !== 'disable' &&
    (sslMode === 'require' ||
      sslMode === 'verify-ca' ||
      sslMode === 'verify-full' ||
      nodeEnv === 'production');

  const rejectUnauthorized =
    env.DB_SSL_REJECT_UNAUTHORIZED !== undefined
      ? env.DB_SSL_REJECT_UNAUTHORIZED !== 'false'
      : true;

  return Object.freeze({
    connectionString,
    max: DATABASE_CONSTANTS.MAX_CONNECTIONS,
    connectionTimeoutMillis: DATABASE_CONSTANTS.CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: DATABASE_CONSTANTS.IDLE_TIMEOUT_MS,
    statementTimeoutMs: DATABASE_CONSTANTS.DEFAULT_STATEMENT_TIMEOUT_MS,
    lockTimeoutMs: DATABASE_CONSTANTS.DEFAULT_LOCK_TIMEOUT_MS,
    ...(needsSsl ? { ssl: { rejectUnauthorized } } : {}),
  });
}

/**
 * Attempts to load database configuration, returning null if unconfigured.
 */
export function tryLoadDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseConfig | null {
  try {
    return loadDatabaseConfig(env);
  } catch {
    return null;
  }
}
