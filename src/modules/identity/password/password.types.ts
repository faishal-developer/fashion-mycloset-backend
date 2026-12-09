export interface ScryptParameters {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keyLength: number;
}

export interface PasswordHasherConfig {
  readonly minPasswordLength: number;
  readonly maxPasswordLength: number;
  readonly maxConcurrentHashes: number;
  readonly maxQueueLength: number;
  readonly queueTimeoutMs: number;
  readonly scryptParams: ScryptParameters;
}

export interface PasswordBenchmarkResult {
  readonly parameterSet: ScryptParameters;
  readonly iterations: number;
  readonly averageDurationMs: number;
  readonly minDurationMs: number;
  readonly maxDurationMs: number;
  readonly estimatedMemoryBytes: number;
  readonly measuredRssDeltaBytes: number;
  readonly maxConcurrentCapacity: number;
  readonly peakMemoryBudgetBytes: number;
}

export const DEFAULT_SCRYPT_PARAMS: ScryptParameters = {
  N: 16384, // 2^14
  r: 8,
  p: 1,
  keyLength: 64,
} as const;

export const DEFAULT_PASSWORD_HASHER_CONFIG: PasswordHasherConfig = {
  minPasswordLength: 12,
  maxPasswordLength: 128,
  maxConcurrentHashes: 4,
  maxQueueLength: 16,
  queueTimeoutMs: 3000,
  scryptParams: DEFAULT_SCRYPT_PARAMS,
} as const;
