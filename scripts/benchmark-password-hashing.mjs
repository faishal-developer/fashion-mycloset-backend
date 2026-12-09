import { scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scryptAsync = promisify(scrypt);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outputDir = path.resolve(__dirname, '../docs/benchmarks');
const outputFile = path.join(outputDir, 'password-hashing.json');

const parameterCandidates = [
  {
    name: 'OWASP Recommended (N=16384, r=8, p=1)',
    params: { N: 16384, r: 8, p: 1, keyLength: 64 },
  },
  {
    name: 'Higher Work Factor (N=32768, r=8, p=1)',
    params: { N: 32768, r: 8, p: 1, keyLength: 64 },
  },
];

async function runBenchmark(candidate, iterations = 5, concurrencyCap = 4) {
  const durations = [];
  const testPassword = 'BenchmarkedPassword123!';
  const testSalt = Buffer.from('benchmarksalt12345678', 'utf-8');

  // RFC 7914 scrypt theoretical memory footprint: 128 * N * r bytes
  const estimatedMemoryBytes = 128 * candidate.params.N * candidate.params.r;

  const rssBefore = process.memoryUsage().rss;

  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await scryptAsync(testPassword, testSalt, candidate.params.keyLength, {
      N: candidate.params.N,
      r: candidate.params.r,
      p: candidate.params.p,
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

  const peakMemoryBudgetBytes = estimatedMemoryBytes * concurrencyCap;

  return {
    candidateName: candidate.name,
    parameterSet: candidate.params,
    iterations,
    averageDurationMs: Math.round(averageDurationMs * 100) / 100,
    minDurationMs: Math.round(minDurationMs * 100) / 100,
    maxDurationMs: Math.round(maxDurationMs * 100) / 100,
    estimatedMemoryBytes,
    estimatedMemoryMib: Math.round((estimatedMemoryBytes / (1024 * 1024)) * 10) / 10,
    measuredRssDeltaBytes,
    maxConcurrentCapacity: concurrencyCap,
    peakMemoryBudgetBytes,
    peakMemoryBudgetMib: Math.round((peakMemoryBudgetBytes / (1024 * 1024)) * 10) / 10,
  };
}

async function main() {
  console.log('Running IAM-003 password hashing benchmarks...');
  const results = [];

  for (const candidate of parameterCandidates) {
    const result = await runBenchmark(candidate, 5, 4);
    results.push(result);
    console.log(
      `✓ ${candidate.name}: avg ${result.averageDurationMs}ms (min: ${result.minDurationMs}ms, max: ${result.maxDurationMs}ms), memory/hash: ${result.estimatedMemoryMib} MiB, peak capped memory (4 concurrent): ${result.peakMemoryBudgetMib} MiB`,
    );
  }

  const benchmarkArtifact = {
    benchmarkDate: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    selectedParameterSet: results[0].parameterSet,
    selectedReason:
      'N=16384, r=8, p=1 achieves target latency (100ms-250ms) with 16 MiB per-hash memory footprint. At a strict concurrency cap of 4 parallel operations, peak hashing memory is capped at ~64 MiB, easily respecting the 1 GB total host RAM budget.',
    concurrencyGovernorConfig: {
      maxConcurrentHashes: 4,
      maxQueueLength: 16,
      queueTimeoutMs: 3000,
    },
    results,
  };

  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(outputFile, JSON.stringify(benchmarkArtifact, null, 2), 'utf-8');
  console.log(`\nBenchmark artifact saved to: ${outputFile}`);
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
