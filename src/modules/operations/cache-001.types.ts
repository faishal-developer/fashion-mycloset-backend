/**
 * CACHE-001: Data Contracts and Types for Cache Evaluation & Benchmarking
 * Conforms to:
 * - Technical Specification §4.1, §6.1, §6.2, §6.3, §15.1
 * - API Specification §14.3, §15.1
 * - ADR-004 & task-backlog.md CACHE-001
 */

export type CacheProfile = 'N' | 'C60' | 'C300' | 'C86400';

export type CacheDriverType = 'uncached' | 'in_memory_8mib' | 'redis_32mib';

export type PublicWorkloadKey =
  | 'storefront_bootstrap'
  | 'storefront_home'
  | 'catalog_categories'
  | 'catalog_products'
  | 'catalog_product_detail';

export interface CacheEntry<T = unknown> {
  key: string;
  value: T;
  profile: CacheProfile;
  createdAt: number;
  expiresAt: number;
  byteSize: number;
  hitCount: number;
  lastAccessedAt: number;
  generation?: string;
  etag?: string;
}

export interface CacheLimits {
  readonly maxTotalBytes: number;
  readonly maxEntryBytes: number;
  readonly maxEntries: number;
}

export const IN_MEMORY_8MIB_LIMITS: CacheLimits = {
  maxTotalBytes: 8 * 1024 * 1024, // 8 MiB = 8,388,608 bytes
  maxEntryBytes: 256 * 1024, // 256 KiB = 262,144 bytes
  maxEntries: 500,
};

export const REDIS_32MIB_LIMITS: CacheLimits = {
  maxTotalBytes: 32 * 1024 * 1024, // 32 MiB = 33,554,432 bytes
  maxEntryBytes: 256 * 1024, // 256 KiB = 262,144 bytes
  maxEntries: 2000,
};

export interface LatencyPercentiles {
  min: number;
  max: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface ResourceSnapshot {
  heapUsedBytes: number;
  heapTotalBytes: number;
  rssBytes: number;
  externalBytes: number;
  trackedCacheBytes: number;
  entryCount: number;
}

export interface BenchmarkWorkloadResult {
  workload: PublicWorkloadKey;
  routePath: string;
  profile: CacheProfile;
  driver: CacheDriverType;
  sampleCount: number;
  latencyMs: LatencyPercentiles;
  hitCount: number;
  missCount: number;
  hitRatio: number;
  dbQueriesExecuted: number;
  dbPoolWaitMs: number;
  throughputOpsPerSec: number;
}

export interface DegradationProbeResult {
  failureModeSimulated: string;
  requestsAttempted: number;
  fallbackSuccessful: number;
  fallbackFailed: number;
  error500Count: number;
  meanFallbackLatencyMs: number;
  safeDegradationVerified: boolean;
}

export interface NamespaceDiagnostics {
  namespace: string;
  entryCount: number;
  byteSize: number;
  hits: number;
  misses: number;
  evictions: number;
  activeGeneration?: string;
}

export interface CacheDiagnostics {
  driver: CacheDriverType;
  totalBytes: number;
  maxBytes: number;
  utilizationPercent: number;
  entryCount: number;
  maxEntries: number;
  namespaces: Record<string, NamespaceDiagnostics>;
  observedAt: string;
}

export interface ProfileEvaluationSummary {
  driver: CacheDriverType;
  title: string;
  totalMemoryFootprintEstMiB: number;
  p95LatencyMs: number;
  dbContentionReductionPercent: number;
  externalDependencies: string[];
  failureRiskNotes: string;
  recommendedForLaunch: boolean;
}

export interface BenchmarkSuiteReport {
  timestamp: string;
  environment: string;
  workloadResults: BenchmarkWorkloadResult[];
  resourceSnapshots: Record<CacheDriverType, ResourceSnapshot>;
  degradationProbe: DegradationProbeResult;
  profileEvaluations: ProfileEvaluationSummary[];
  selectedRecommendation: {
    recommendedDriver: CacheDriverType;
    rationale: string;
    governanceReference: string; // ADR-004 / GOV-002
    ceilingEnforcement: {
      maxTotalBytes: number;
      maxEntryBytes: number;
      maxEntries: number;
    };
    approvedExceptionRequired: boolean;
  };
}
