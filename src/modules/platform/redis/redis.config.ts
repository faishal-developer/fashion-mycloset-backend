export type RedisConnectionMode = 'unix_socket' | 'tcp' | 'disabled';

export interface RedisConfig {
  readonly enabled: boolean;
  readonly mode: RedisConnectionMode;
  readonly socketPath?: string;
  readonly url?: string;
  readonly keyPrefix: string;
}

/**
 * Loads Redis connection configuration from environment variables.
 * Prefers Unix socket (`REDIS_SOCKET_PATH`, e.g. `/tmp/redis.sock`) over TCP (`REDIS_URL`).
 * Returns `enabled: false` when unconfigured so the app runs cleanly without Redis.
 */
export function loadRedisConfig(
  env: NodeJS.ProcessEnv = process.env,
): RedisConfig {
  if (env.REDIS_ENABLED === 'false') {
    return Object.freeze({
      enabled: false,
      mode: 'disabled',
      keyPrefix: env.REDIS_KEY_PREFIX?.trim() || 'cm:',
    });
  }

  const socketPath = env.REDIS_SOCKET_PATH?.trim();
  const url = env.REDIS_URL?.trim();
  const keyPrefix = env.REDIS_KEY_PREFIX?.trim() || 'cm:';

  if (socketPath) {
    return Object.freeze({
      enabled: true,
      mode: 'unix_socket',
      socketPath,
      keyPrefix,
    });
  }

  if (url) {
    return Object.freeze({
      enabled: true,
      mode: 'tcp',
      url,
      keyPrefix,
    });
  }

  return Object.freeze({
    enabled: false,
    mode: 'disabled',
    keyPrefix,
  });
}
