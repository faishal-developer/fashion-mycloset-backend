import { describe, it, expect, vi } from 'vitest';
import { RedisService } from './redis.service.js';
import { loadRedisConfig } from './redis.config.js';
import { loadConfig } from '../../../config/env.js';
import { HealthService } from '../health/health.service.js';
import { DurableThrottlerService } from '../../identity/throttling/durable-throttler.service.js';
import { OpsCache001Service } from '../../operations/cache-001.service.js';
import {
  OpsCache002Service,
  CacheInvalidationOutboxHandler,
} from '../../operations/cache-002.service.js';

describe('RedisService (non-throwing fallback)', () => {
  it('stays disabled and never throws when Redis is not configured', async () => {
    const redis = new RedisService({
      enabled: false,
      mode: 'disabled',
      keyPrefix: 'cm:',
    });

    await expect(redis.onModuleInit()).resolves.toBeUndefined();
    expect(redis.isConfigured()).toBe(false);
    expect(redis.isReady()).toBe(false);
    expect(await redis.get('missing')).toBeNull();
    expect(await redis.set('k', 'v', 60)).toBe(false);
    expect(await redis.del('k')).toBe(false);
    expect(await redis.del(['k1', 'k2'])).toBe(false);
    expect(await redis.incr('c')).toBeNull();
    expect(await redis.ping()).toBe(false);

    const health = await redis.checkHealth();
    expect(health.status).toBe('disabled');
    expect(health.connected).toBe(false);
    expect(health.mode).toBe('disabled');

    const healthService = new HealthService(undefined, redis);
    const apiResult = await healthService.getRedisHealth();
    expect(apiResult.status).toBe('disabled');
    expect(apiResult.connected).toBe(false);

    await expect(redis.onApplicationShutdown()).resolves.toBeUndefined();
  });

  it('never throws when Unix socket path does not exist', async () => {
    const redis = new RedisService({
      enabled: true,
      mode: 'unix_socket',
      socketPath: '/nonexistent/path/redis.sock',
      keyPrefix: 'cm:',
    });

    await expect(redis.onModuleInit()).resolves.toBeUndefined();
    expect(redis.isReady()).toBe(false);
    expect(await redis.get('missing')).toBeNull();
    expect(await redis.set('k', 'v', 60)).toBe(false);

    const health = await redis.checkHealth();
    expect(health.status).toBe('unavailable');
    expect(health.connected).toBe(false);
    expect(health.mode).toBe('unix_socket');

    await expect(redis.onApplicationShutdown()).resolves.toBeUndefined();
  });
});

describe('Redis & App Environment Configuration', () => {
  it('prefers REDIS_SOCKET_PATH over REDIS_URL in loadRedisConfig', () => {
    const cfg = loadRedisConfig({
      REDIS_SOCKET_PATH: '/tmp/redis.sock',
      REDIS_URL: 'redis://127.0.0.1:6379',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.mode).toBe('unix_socket');
    expect(cfg.socketPath).toBe('/tmp/redis.sock');
  });

  it('defaults cacheDriver to redis_32mib in production when Redis is configured', () => {
    const prodCfg = loadConfig({
      NODE_ENV: 'production',
      PORT: '3001',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db?sslmode=require',
      REDIS_SOCKET_PATH: '/tmp/redis.sock',
    });
    expect(prodCfg.redisSocketPath).toBe('/tmp/redis.sock');
    expect(prodCfg.cacheDriver).toBe('redis_32mib');

    const devCfg = loadConfig({
      NODE_ENV: 'development',
      PORT: '3001',
    });
    expect(devCfg.cacheDriver).toBe('in_memory_8mib');
  });

  it('rejects invalid CACHE_DRIVER or REDIS_URL in loadConfig', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'development', CACHE_DRIVER: 'invalid_driver' }),
    ).toThrow(/CACHE_DRIVER/);

    expect(() =>
      loadConfig({ NODE_ENV: 'development', REDIS_URL: 'http://localhost:6379' }),
    ).toThrow(/REDIS_URL/);
  });
});

describe('OpsCache001Service & OpsCache002Service with RedisService', () => {
  function createMockReadyRedis() {
    const store = new Map<string, { value: string; ttl: number }>();
    const mock = {
      isConfigured: () => true,
      isReady: () => true,
      get: vi.fn(async (key: string) => store.get(key)?.value ?? null),
      set: vi.fn(async (key: string, value: string, ttl: number) => {
        store.set(key, { value, ttl });
        return true;
      }),
    } as unknown as RedisService;
    return { mock, store };
  }

  it('stores C60 entries in Redis with 60s TTL and serves hits without calling loader again', async () => {
    const { mock, store } = createMockReadyRedis();
    const cache = new OpsCache001Service(mock);
    cache.setActiveDriver('redis_32mib');

    const loader = vi.fn(async () => ({ ok: true }));
    const first = await cache.getOrSet('catalog:test:1', 'C60', loader);
    expect(first.hit).toBe(false);
    expect(first.value).toEqual({ ok: true });
    expect(store.get('cache:catalog:test:1')?.ttl).toBe(60);

    const second = await cache.getOrSet('catalog:test:1', 'C60', loader);
    expect(second.hit).toBe(true);
    expect(second.value).toEqual({ ok: true });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('never writes Profile N entries to Redis', async () => {
    const { mock, store } = createMockReadyRedis();
    const cache = new OpsCache001Service(mock);
    cache.setActiveDriver('redis_32mib');

    const res = await cache.getOrSet('private:secret', 'N', async () => ({
      secret: 'abc',
    }));
    expect(res.hit).toBe(false);
    expect(store.size).toBe(0);
  });

  it('persists OpsCache002Service generation counters and outbox invalidations to Redis', async () => {
    const { mock, store } = createMockReadyRedis();
    const cache001 = new OpsCache001Service(mock);
    const cache002 = new OpsCache002Service(
      cache001,
      {} as never,
      {} as never,
      mock,
    );

    const gen = cache002.advanceGeneration('catalog', 'prod-1');
    expect(gen).toBe('gen_2');
    expect(store.get('gen:catalog:prod-1')?.value).toBe('2');

    const handler = new CacheInvalidationOutboxHandler(cache001, mock);
    await handler.handle({
      id: 'evt-1',
      topic: 'cache.invalidated',
      payload: {
        scope: 'catalog',
        resourceId: 'prod-2',
        newGeneration: 'gen_5',
      },
    } as never);
    expect(store.get('gen:catalog:prod-2')?.value).toBe('5');
  });

  it('surfaces Redis as degraded in HealthService.getReadiness without marking DB-ready app unavailable', async () => {
    const dbReadyMock = {
      checkHealth: vi.fn(async () => ({
        status: 'ok' as const,
        latencyMs: 5,
        poolSize: 1,
        idleCount: 1,
        waitingCount: 0,
      })),
    };
    const redisDisabled = new RedisService({
      enabled: false,
      mode: 'disabled',
      keyPrefix: 'cm:',
    });
    const healthService = new HealthService(dbReadyMock as never, redisDisabled);
    const readiness = await healthService.getReadiness();

    expect(readiness.isReady).toBe(true);
    expect(readiness.view.status).toBe('ready');
    expect(readiness.view.dependencies.database.status).toBe('ready');
    expect(readiness.view.dependencies.redis?.status).toBe('degraded');
  });

  it('uses Redis block fast-path in DurableThrottlerService without querying DB', async () => {
    const { mock, store } = createMockReadyRedis();
    const dbMock = {
      isConfigured: () => true,
      query: vi.fn(async () => ({ rowCount: 0, rows: [] })),
    };

    const throttler = new DurableThrottlerService(dbMock as never, mock);
    const future = new Date(Date.now() + 60_000).toISOString();

    // Pre-populate any matching block key by spying on redis.get
    (mock.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      JSON.stringify({ blockedUntil: future, attempts: 6 }),
    );

    const res = await throttler.incrementAndCheck('login', '1.2.3.4');
    expect(res.allowed).toBe(false);
    expect(res.currentAttempts).toBe(6);
    expect(dbMock.query).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });
});
