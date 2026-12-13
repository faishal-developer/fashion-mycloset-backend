# Redis Implementation Plan (Unix Socket + NestJS)

## 1. Goal & Current State

- **Hosting Requirement:** Production cPanel hosting exposes Redis via a Unix domain socket (`/tmp/redis.sock`, port `0` / no TCP) rather than `host:port`.
- **Implemented State:**
  - `redis` is installed in `package.json`.
  - `RedisModule` / `RedisService` (`src/modules/platform/redis/`) connects via `REDIS_SOCKET_PATH` (Unix socket) or `REDIS_URL` (TCP), never blocks startup, and never throws when Redis is unavailable.
  - `GET /api/v1/health/redis` (`HealthController`) logs `[REDIS_CHECK]` and returns `{ status, connected, mode, latencyMs?, message, checkedAt }`.
  - `OpsCache001Service` (`src/modules/operations/cache-001.service.ts`) uses `RedisService` for `redis_32mib` with automatic fallback to in-memory storage.
  - `OpsCache002Service` (`src/modules/operations/cache-002.service.ts`) persists generation counters (`gen:<namespace>:<resourceId>`) to Redis when connected.
  - Public read endpoints (`StorefrontService.getBootstrap`, `StorefrontService.getHome`, and `ProductService.getPublicProducts` for non-search queries) read/write through `RedisService` with TTLs (`C300` / `C60`) and fall back directly to PostgreSQL when Redis is unavailable.

---

## 2. Phase 1 — Dependencies & Environment Configuration

1. **Install official Node Redis client:**
   - Run `npm install redis` in `backend/`.
2. **Environment variables (`src/config/env.ts` & `.env.example`):**
   - `REDIS_SOCKET_PATH` — e.g. `/tmp/redis.sock` (used in production cPanel).
   - `REDIS_URL` — e.g. `redis://127.0.0.1:6379` (optional TCP fallback for local Windows/Docker development).
   - `CACHE_DRIVER` — `'uncached' | 'in_memory_8mib' | 'redis_32mib'` (default `'in_memory_8mib'` locally, `'redis_32mib'` in production when Redis is configured).
   - Precedence: if `REDIS_SOCKET_PATH` is set, connect via Unix socket `{ socket: { path: REDIS_SOCKET_PATH } }`; else if `REDIS_URL` is set, connect via URL; else run in degraded/in-memory mode without crashing.

---

## 3. Phase 2 — Platform `RedisModule` & `RedisService`

Create `src/modules/platform/redis/`:
- `redis.module.ts` (`@Global()`)
- `redis.service.ts`

Key behaviors for `RedisService`:
1. **Unix Socket & TCP Support:**
   ```ts
   createClient(
     socketPath
       ? { socket: { path: socketPath, reconnectStrategy: ... } }
       : { url: redisUrl, socket: { reconnectStrategy: ... } },
   )
   ```
2. **Resilient Connection & Error Handling:**
   - Attach `client.on('error', ...)` and `client.on('reconnecting', ...)` so socket/permission errors never become `uncaughtException`.
   - Use bounded reconnect backoff with a cap so a down socket doesn't spam logs.
   - Connect during `onModuleInit()` (non-blocking or with short timeout so app startup doesn't hang if `/tmp/redis.sock` is temporarily unavailable).
   - Gracefully close via `await client.quit()` in `onApplicationShutdown()`.
3. **Safe Operations API:**
   - `isReady(): boolean`
   - `get(key: string): Promise<string | null>`
   - `set(key: string, value: string, ttlSeconds: number): Promise<void>`
   - `del(key: string | string[]): Promise<void>`
   - `incr(key: string): Promise<number>`
   - `ping(): Promise<boolean>`

---

## 4. Phase 3 — Back `OpsCache001Service` & `OpsCache002Service` with Real Redis

1. **Update `OpsCache001Service` (`src/modules/operations/cache-001.service.ts`):**
   - Inject `RedisService` (`@Optional()` so lightweight unit tests still work).
   - In `readFromStore` / `writeToStore` when `driver === 'redis_32mib'`:
     - Serialize/deserialize `CacheEntry<T>` JSON in Redis with key prefix `cm:cache:` and native Redis `EX` TTL matching the profile (`C60` → `60s`, `C300` → `300s`, `C86400` → `86400s`).
     - Enforce `REDIS_32MIB_LIMITS.maxEntryBytes` (256 KiB) before writing to Redis.
     - Keep `Profile 'N'` strictly uncached (`never` written to Redis).
     - Keep `inflightRebuilds` map for stampede protection.
     - Preserve `simulateRedisFailure` for existing degradation tests; on real Redis errors, log a warning and fall back to the DB `loader()` seamlessly.
2. **Update `OpsCache002Service` (`src/modules/operations/cache-002.service.ts`):**
   - Store/increment namespace generation counters (`cm:gen:${namespace}:${resourceId || '*'}`) in Redis when `RedisService.isReady()`, keeping the in-memory `Map` as fallback.
   - Ensure `cache.invalidated` outbox handler bumps the Redis generation counter so stale keys are immediately bypassed across requests.

---

## 5. Phase 4 — Wire Caching into Public Read Endpoints

Start with the highest-impact public endpoints (already defined in `PublicWorkloadKey` in `cache-001.types.ts`):

| Endpoint | Service Method | Profile / TTL | Cache Key Pattern |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/storefront/bootstrap` | `StorefrontService.getBootstrap(locale)` | `C300` (5 min) | `storefront:bootstrap:${locale}:${gen}` |
| `GET /api/v1/storefront/home` | `StorefrontService.getHome(locale, campaignCode)` | `C60` (1 min) | `storefront:home:${locale}:${campaignCode ?? 'default'}:${gen}` |
| `GET /api/v1/catalog/products` *(non-search, `!query.q`)* | `ProductService.getPublicProducts(query)` | `C60` (1 min) | `catalog:products:${hash(query)}:${gen}` |
| `GET /api/v1/catalog/products/:slug` | `ProductService.getProductBySlug(slug, locale)` | `C60` (1 min) | `catalog:product:${slug}:${locale}:${gen}` |
| `GET /api/v1/catalog/categories` | `CategoryService` public tree/list | `C300` (5 min) | `catalog:categories:${locale}:${gen}` |

**Invalidation Rules:**
- Search queries (`query.q` present) remain uncached or short-lived (`no-store` header preserved).
- Admin mutations on products, categories, storefront theme/config, or campaigns call `OpsCache002Service.advanceGeneration(...)` (or emit `cache.invalidated` outbox event) so updates are reflected immediately.

---

## 6. Phase 5 — Throttling & Diagnostics (Optional / Follow-up)

- **`DurableThrottlerService` (`src/modules/identity/throttling/durable-throttler.service.ts`):**
  - Keep PostgreSQL `security_throttles` as the authoritative durable floor (invariant #4: Redis loss cannot reset limits).
  - Optionally add a Redis fast-path check for already-blocked subjects to reduce DB writes under burst traffic.
- **`HealthService` (`src/modules/platform/health/health.service.ts`):**
  - Surface Redis status (`connected` / `disconnected` / `disabled`) in `GET /api/v1/health/ready` diagnostics without marking the whole app `503` if Redis is optional/degraded.

---

## 7. Phase 6 — Verification & cPanel Deployment Checklist

1. **Local Verification:**
   - Run unit & e2e tests (`npm test`, `npm run build`) with Redis disabled/mocked and with local Redis enabled.
2. **cPanel Server Check:**
   - Verify socket access from the Node.js user account:
     ```bash
     ls -l /tmp/redis.sock
     node -e "const { createClient } = require('redis'); const c = createClient({ socket: { path: '/tmp/redis.sock' } }); c.connect().then(() => c.ping()).then(console.log).finally(() => c.quit());"
     ```
   - Set in cPanel `.env`:
     ```env
     REDIS_SOCKET_PATH=/tmp/redis.sock
     CACHE_DRIVER=redis_32mib
     ```
   - Restart the Node.js app in cPanel and check `stderr.log` for clean Redis connection logs (no `EACCES` or `ENOENT`).
3. **Production Latency Benchmark:**
   - Re-test `/api/v1/storefront/bootstrap`, `/api/v1/storefront/home`, and `/api/v1/catalog/products` on `https://api.arfcity.com` and verify warm cache-hit latency drops from ~850–1,190 ms toward ~70–150 ms.
