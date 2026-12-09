/**
 * ANL-003: Verified Rollup Generations, Watermarks and Correction Rebuilds
 * Types conforming to ERD metric_definitions, aggregation_batches, and metric_summaries.
 */

export type Granularity = 'hour' | 'day' | 'week' | 'month';

export type AggregationBatchStatus =
  'building' | 'published' | 'verified' | 'failed' | 'superseded';

export type CoverageStatus = 'complete' | 'partial' | 'sampled' | 'unavailable';

export type AggregationKind =
  'sum' | 'ratio' | 'distinct' | 'histogram' | 'snapshot';

export type SourceClass =
  | 'behavioral.events'
  | 'behavioral.sessions'
  | 'order.placed'
  | 'financial.expenses';

export interface MetricDefinitionConfig {
  sourceClass: SourceClass | string;
  permittedDimensions: string[];
  defaultGranularity: Granularity;
  latenessHorizonHours?: number;
  samplingFraction?: number;
  description?: string;
}

export interface MetricDefinitionRecord {
  id: string;
  metric_key: string;
  version: number;
  unit: string;
  aggregation_kind: AggregationKind;
  definition: MetricDefinitionConfig;
  active: boolean;
  created_at: Date;
}

export interface AggregationBatchRecord {
  id: string;
  job_run_id: string | null;
  source_class: string;
  window_start: Date;
  window_end: Date;
  received_watermark: Date;
  definition_version: number;
  generation: number;
  status: AggregationBatchStatus;
  source_count: number;
  source_control_totals: Record<string, unknown>;
  output_checksum: string | null;
  verified_at: Date | null;
  checkpoint: Record<string, unknown>;
  created_at: Date;
}

export interface MetricSummaryRecord {
  id: string;
  metric_definition_id: string;
  batch_id: string;
  granularity: Granularity;
  bucket_start: Date;
  bucket_end: Date;
  dimension_key: string;
  dimensions: Record<string, unknown>;
  value_sum: number;
  sample_count: number;
  numerator: number | null;
  denominator: number | null;
  distribution: Record<string, unknown> | null;
  distinct_sketch: Buffer | null;
  exact_distinct_count: number | null;
  sampling_fraction: number;
  coverage_status: CoverageStatus;
  revision: number;
  updated_at: Date;
  created_at: Date;
}

export interface RollupExecutionParams {
  sourceClass: SourceClass | string;
  windowStart: Date | string;
  windowEnd: Date | string;
  asOfDate?: Date | string;
  jobRunId?: string | null;
  definitionVersion?: number;
  granularity?: Granularity;
  forceRebuild?: boolean;
}

export interface RollupExecutionResult {
  batch: AggregationBatchRecord;
  summaries: MetricSummaryRecord[];
  summariesCreated: number;
  summariesUpdated: number;
  outputChecksum: string;
  sourceCount: number;
  controlTotals: Record<string, unknown>;
  coverageStatus: CoverageStatus;
}

export interface WatermarkInspectionView {
  sourceClass: string;
  windowStart: Date;
  windowEnd: Date;
  asOfDate: Date;
  isEligibleToFinalize: boolean;
  finalizationThreshold: Date;
  receivedWatermark: Date | null;
  currentGeneration: number;
  activeBatchId: string | null;
  batchStatus: AggregationBatchStatus | null;
}

export interface BoundedAggregationBucket {
  metricKey: string;
  granularity: Granularity;
  bucketStart: Date;
  bucketEnd: Date;
  dimensionKey: string;
  dimensions: Record<string, unknown>;
  valueSum: number;
  sampleCount: number;
  numerator?: number | null;
  denominator?: number | null;
  distribution?: Record<string, unknown> | null;
  exactDistinctCount?: number | null;
  samplingFraction?: number;
}
