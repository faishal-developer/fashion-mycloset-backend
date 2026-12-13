import 'dotenv/config';

export type CacheDriverConfig = 'uncached' | 'in_memory_8mib' | 'redis_32mib';

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly databaseUrl?: string;
  readonly redisSocketPath?: string;
  readonly redisUrl?: string;
  readonly cacheDriver: CacheDriverConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error(
      'Invalid application configuration: NODE_ENV is unsupported.',
    );
  }

  const rawPort = env.PORT ?? '3000';
  const port = Number(rawPort);
  if (
    !/^\d+$/.test(rawPort) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(
      'Invalid application configuration: PORT must be between 1 and 65535.',
    );
  }

  const rawDatabaseUrl = env.DATABASE_URL?.trim();
  if (nodeEnv === 'production' && !rawDatabaseUrl) {
    throw new Error(
      'Invalid application configuration: DATABASE_URL is required.',
    );
  }

  let databaseUrl: string | undefined;
  if (rawDatabaseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawDatabaseUrl);
    } catch {
      throw new Error(
        'Invalid application configuration: DATABASE_URL is invalid.',
      );
    }

    if (
      !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      !parsed.hostname ||
      !parsed.username ||
      !parsed.password
    ) {
      throw new Error(
        'Invalid application configuration: DATABASE_URL is invalid.',
      );
    }

    if (
      nodeEnv === 'production' &&
      !['require', 'verify-ca', 'verify-full', 'disable'].includes(
        parsed.searchParams.get('sslmode') ?? '',
      )
    ) {
      throw new Error(
        'Invalid application configuration: production DATABASE_URL must require TLS.',
      );
    }
    databaseUrl = rawDatabaseUrl;
  }

  const redisSocketPath = env.REDIS_SOCKET_PATH?.trim() || undefined;
  const rawRedisUrl = env.REDIS_URL?.trim() || undefined;
  let redisUrl: string | undefined;

  if (rawRedisUrl) {
    let parsedRedis: URL;
    try {
      parsedRedis = new URL(rawRedisUrl);
    } catch {
      throw new Error(
        'Invalid application configuration: REDIS_URL is invalid.',
      );
    }
    if (!['redis:', 'rediss:'].includes(parsedRedis.protocol)) {
      throw new Error(
        'Invalid application configuration: REDIS_URL must use redis: or rediss: protocol.',
      );
    }
    redisUrl = rawRedisUrl;
  }

  const rawCacheDriver = env.CACHE_DRIVER?.trim();
  const allowedDrivers: CacheDriverConfig[] = [
    'uncached',
    'in_memory_8mib',
    'redis_32mib',
  ];
  if (
    rawCacheDriver &&
    !allowedDrivers.includes(rawCacheDriver as CacheDriverConfig)
  ) {
    throw new Error(
      'Invalid application configuration: CACHE_DRIVER is unsupported.',
    );
  }

  const hasRedis = Boolean(redisSocketPath || redisUrl);
  const cacheDriver: CacheDriverConfig =
    (rawCacheDriver as CacheDriverConfig | undefined) ??
    (nodeEnv === 'production' && hasRedis ? 'redis_32mib' : 'in_memory_8mib');

  return Object.freeze({
    nodeEnv: nodeEnv as AppConfig['nodeEnv'],
    port,
    ...(databaseUrl ? { databaseUrl } : {}),
    ...(redisSocketPath ? { redisSocketPath } : {}),
    ...(redisUrl ? { redisUrl } : {}),
    cacheDriver,
  });
}
