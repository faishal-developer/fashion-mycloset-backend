import {
  Injectable,
  Logger,
  OnModuleInit,
  OnApplicationShutdown,
  Optional,
  Inject,
} from '@nestjs/common';
import { createClient, type RedisClientType } from 'redis';
import {
  loadRedisConfig,
  type RedisConfig,
  type RedisConnectionMode,
} from './redis.config.js';

export interface RedisHealthResult {
  readonly status: 'ok' | 'disabled' | 'unavailable';
  readonly connected: boolean;
  readonly mode: RedisConnectionMode;
  readonly latencyMs?: number;
  readonly message: string;
  readonly checkedAt: string;
}

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private readonly config: RedisConfig;
  private client: RedisClientType | null = null;
  private ready = false;
  private lastError: string | null = null;

  constructor(
    @Optional() @Inject('REDIS_CONFIG') config?: RedisConfig,
  ) {
    this.config = config ?? loadRedisConfig();
  }

  async onModuleInit(): Promise<void> {
    if (!this.config.enabled) {
      this.logger.log(
        'Redis is not configured (no REDIS_SOCKET_PATH or REDIS_URL). Running with in-memory fallback.',
      );
      return;
    }

    await this.connectSafely();
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this.client) {
      return;
    }

    try {
      if (this.isReady()) {
        await this.client.quit();
      } else if (this.client.isOpen) {
        await this.client.disconnect();
      }
    } catch (err) {
      this.logger.warn(
        `Error closing Redis client: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.ready = false;
      this.client = null;
    }
  }

  isConfigured(): boolean {
    return this.config.enabled;
  }

  isReady(): boolean {
    return this.ready && Boolean(this.client?.isReady);
  }

  getMode(): RedisConnectionMode {
    return this.config.mode;
  }

  private buildKey(key: string): string {
    return `${this.config.keyPrefix}${key}`;
  }

  private async connectSafely(): Promise<void> {
    try {
      const reconnectStrategy = (retries: number): number => {
        if (retries > 10) {
          return 30_000;
        }
        return Math.min(retries * 500, 5_000);
      };

      const client: RedisClientType =
        this.config.mode === 'unix_socket' && this.config.socketPath
          ? createClient({
              socket: {
                path: this.config.socketPath,
                reconnectStrategy,
              },
            })
          : createClient({
              url: this.config.url,
              socket: {
                reconnectStrategy,
              },
            });

      client.on('ready', () => {
        this.ready = true;
        this.lastError = null;
        const target =
          this.config.mode === 'unix_socket'
            ? `unix:${this.config.socketPath}`
            : 'tcp';
        this.logger.log(`Redis connected and ready (${target}).`);
      });

      client.on('end', () => {
        this.ready = false;
      });

      client.on('reconnecting', () => {
        this.ready = false;
      });

      client.on('error', (err: Error) => {
        this.ready = false;
        const message = err?.message || String(err);
        if (this.lastError !== message) {
          this.lastError = message;
          this.logger.warn(
            `Redis connection error (falling back cleanly): ${message}`,
          );
        }
      });

      this.client = client;
      // Do not block application startup if Redis is temporarily unreachable
      void client.connect().catch((err) => {
        this.ready = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Redis unavailable at startup (continuing without Redis): ${this.lastError}`,
        );
      });
    } catch (err) {
      this.ready = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Redis unavailable at startup (continuing without Redis): ${this.lastError}`,
      );
    }
  }

  async get(key: string): Promise<string | null> {
    if (!this.isReady() || !this.client) {
      return null;
    }

    try {
      return await this.client.get(this.buildKey(key));
    } catch (err) {
      this.logger.warn(
        `Redis GET failed for [${key}]: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (!this.isReady() || !this.client) {
      return false;
    }

    try {
      await this.client.set(this.buildKey(key), value, {
        EX: Math.max(1, Math.floor(ttlSeconds)),
      });
      return true;
    } catch (err) {
      this.logger.warn(
        `Redis SET failed for [${key}]: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async del(key: string | string[]): Promise<boolean> {
    if (!this.isReady() || !this.client) {
      return false;
    }

    const keys = (Array.isArray(key) ? key : [key]).map((k) =>
      this.buildKey(k),
    );
    if (keys.length === 0) {
      return true;
    }

    try {
      await this.client.del(keys);
      return true;
    } catch (err) {
      this.logger.warn(
        `Redis DEL failed for [${keys.join(',')}]: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async ping(): Promise<boolean> {
    if (!this.isReady() || !this.client) {
      return false;
    }

    try {
      const pong = await this.client.ping();
      return pong === 'PONG';
    } catch {
      return false;
    }
  }

  async incr(key: string): Promise<number | null> {
    if (!this.isReady() || !this.client) {
      return null;
    }

    try {
      return await this.client.incr(this.buildKey(key));
    } catch (err) {
      this.logger.warn(
        `Redis INCR failed for [${key}]: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async checkHealth(): Promise<RedisHealthResult> {
    const checkedAt = new Date().toISOString();

    if (!this.config.enabled) {
      const message =
        'Redis is not configured (running in in-memory fallback mode).';
      this.logger.warn(`[REDIS_CHECK] ${message}`);
      return {
        status: 'disabled',
        connected: false,
        mode: 'disabled',
        message,
        checkedAt,
      };
    }

    if (!this.isReady() || !this.client) {
      const message = `Redis is unavailable (${this.lastError ?? 'client not ready'}).`;
      this.logger.warn(`[REDIS_CHECK] ${message}`);
      return {
        status: 'unavailable',
        connected: false,
        mode: this.config.mode,
        message,
        checkedAt,
      };
    }

    const start = Date.now();
    try {
      const pong = await this.client.ping();
      const latencyMs = Date.now() - start;
      if (pong === 'PONG') {
        const message = `Redis is working fine (${this.config.mode}, ${latencyMs}ms).`;
        this.logger.log(`[REDIS_CHECK] ${message}`);
        return {
          status: 'ok',
          connected: true,
          mode: this.config.mode,
          latencyMs,
          message,
          checkedAt,
        };
      }

      const message = `Redis PING returned unexpected response: ${String(pong)}`;
      this.logger.warn(`[REDIS_CHECK] ${message}`);
      return {
        status: 'unavailable',
        connected: false,
        mode: this.config.mode,
        latencyMs,
        message,
        checkedAt,
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const errMsg = err instanceof Error ? err.message : String(err);
      const message = `Redis PING failed: ${errMsg}`;
      this.logger.warn(`[REDIS_CHECK] ${message}`);
      return {
        status: 'unavailable',
        connected: false,
        mode: this.config.mode,
        latencyMs,
        message,
        checkedAt,
      };
    }
  }
}
