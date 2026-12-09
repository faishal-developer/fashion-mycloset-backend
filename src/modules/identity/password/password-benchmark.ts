import { scrypt, type BinaryLike, type ScryptOptions } from 'node:crypto';
import type {
  ScryptParameters,
  PasswordBenchmarkResult,
} from './password.types.js';

function runScrypt(
  password: BinaryLike,
  salt: BinaryLike,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        return reject(err);
      }
      resolve(derivedKey);
    });
  });
}

export async function benchmarkScryptParameters(
  params: ScryptParameters,
  iterations = 5,
  maxConcurrentCapacity = 4,
): Promise<PasswordBenchmarkResult> {
  const durations: number[] = [];
  const testPassword = 'BenchmarkedPassword123!';
  const testSalt = Buffer.from('benchmarksalt12345678', 'utf-8');

  // Memory calculation: 128 * N * r bytes per RFC 7914
  const estimatedMemoryBytes = 128 * params.N * params.r;

  const rssBefore = process.memoryUsage().rss;

  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await runScrypt(testPassword, testSalt, params.keyLength, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: 64 * 1024 * 1024,
    });
    durations.push(performance.now() - start);
  }

  const rssAfter = process.memoryUsage().rss;
  const measuredRssDeltaBytes = Math.max(0, rssAfter - rssBefore);

  const averageDurationMs =
    durations.reduce((sum, d) => sum + d, 0) / durations.length;
  const minDurationMs = Math.min(...durations);
  const maxDurationMs = Math.max(...durations);

  const peakMemoryBudgetBytes = estimatedMemoryBytes * maxConcurrentCapacity;

  return {
    parameterSet: params,
    iterations,
    averageDurationMs: Math.round(averageDurationMs * 100) / 100,
    minDurationMs: Math.round(minDurationMs * 100) / 100,
    maxDurationMs: Math.round(maxDurationMs * 100) / 100,
    estimatedMemoryBytes,
    measuredRssDeltaBytes,
    maxConcurrentCapacity,
    peakMemoryBudgetBytes,
  };
}
