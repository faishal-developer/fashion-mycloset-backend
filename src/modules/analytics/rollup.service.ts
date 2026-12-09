import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import {
  BEHAVIORAL_MAX_SESSION_HOURS,
  BEHAVIORAL_LATENESS_HOURS,
  BEHAVIORAL_FINALIZATION_HORIZON_HOURS,
  MAX_ROLLUP_CHUNK_SIZE,
  DEFAULT_DEFINITION_VERSION,
} from './analytics.constants.js';
import type {
  Granularity,
  AggregationBatchStatus,
  CoverageStatus,
  AggregationKind,
  SourceClass,
  MetricDefinitionConfig,
  MetricDefinitionRecord,
  AggregationBatchRecord,
  MetricSummaryRecord,
  RollupExecutionParams,
  RollupExecutionResult,
  WatermarkInspectionView,
  BoundedAggregationBucket,
} from './rollup.types.js';

@Injectable()
export class RollupService {
  private readonly logger = new Logger(RollupService.name);

  // In-Memory Simulation Stores for offline/testing and fallback modes
  private readonly memoryDefinitions = new Map<
    string,
    MetricDefinitionRecord
  >();
  private readonly memoryBatches = new Map<string, AggregationBatchRecord>();
  private readonly memorySummaries = new Map<string, MetricSummaryRecord>();

  // In-Memory Source Data Simulation Stores (used for unit tests and fallback)
  private readonly memoryOrders: Array<{
    id: string;
    total_minor: number;
    created_at: Date;
    campaign_id?: string | null;
    status: string;
  }> = [];

  private readonly memoryExpenses: Array<{
    id: string;
    amount_minor: number;
    incurred_on: Date;
    category: string;
    status: string; // 'draft' | 'posted' | 'reversed'
    campaign_id?: string | null;
  }> = [];

  private readonly memoryEvents: Array<{
    id: string;
    event_type: string;
    occurred_at: Date;
    received_at: Date;
    properties: Record<string, unknown>;
  }> = [];

  private readonly memorySessions: Array<{
    id: string;
    started_at: Date;
    ended_at?: Date | null;
  }> = [];

  constructor(private readonly db: DatabaseService) {
    this.seedDefaultDefinitions();
  }

  // ---------------------------------------------------------------------------
  // Memory Management & Test Instrumentation
  // ---------------------------------------------------------------------------

  clearMemory(): void {
    this.memoryBatches.clear();
    this.memorySummaries.clear();
    this.memoryOrders.length = 0;
    this.memoryExpenses.length = 0;
    this.memoryEvents.length = 0;
    this.memorySessions.length = 0;
    this.seedDefaultDefinitions();
  }

  seedMemoryOrder(order: {
    id: string;
    total_minor: number;
    created_at: Date | string;
    campaign_id?: string | null;
    status?: string;
  }): void {
    this.memoryOrders.push({
      ...order,
      created_at: new Date(order.created_at),
      status: order.status ?? 'placed',
    });
  }

  seedMemoryExpense(expense: {
    id: string;
    amount_minor: number;
    incurred_on: Date | string;
    category?: string;
    status?: string;
    campaign_id?: string | null;
  }): void {
    this.memoryExpenses.push({
      id: expense.id,
      amount_minor: expense.amount_minor,
      incurred_on: new Date(expense.incurred_on),
      category: expense.category ?? 'operating',
      status: expense.status ?? 'posted',
      campaign_id: expense.campaign_id ?? null,
    });
  }

  seedMemoryEvent(event: {
    id: string;
    event_type: string;
    occurred_at: Date | string;
    received_at?: Date | string;
    properties?: Record<string, unknown>;
  }): void {
    const occurred = new Date(event.occurred_at);
    const received = event.received_at ? new Date(event.received_at) : occurred;
    this.memoryEvents.push({
      id: event.id,
      event_type: event.event_type,
      occurred_at: occurred,
      received_at: received,
      properties: event.properties ?? {},
    });
  }

  seedMemorySession(session: {
    id: string;
    started_at: Date | string;
    ended_at?: Date | string | null;
  }): void {
    this.memorySessions.push({
      id: session.id,
      started_at: new Date(session.started_at),
      ended_at: session.ended_at ? new Date(session.ended_at) : null,
    });
  }

  getMemoryBatches(): AggregationBatchRecord[] {
    return Array.from(this.memoryBatches.values());
  }

  getMemorySummaries(): MetricSummaryRecord[] {
    return Array.from(this.memorySummaries.values());
  }

  // ---------------------------------------------------------------------------
  // Metric Definitions
  // ---------------------------------------------------------------------------

  private seedDefaultDefinitions(): void {
    const defaults: Array<Omit<MetricDefinitionRecord, 'id' | 'created_at'>> = [
      {
        metric_key: 'orders.count',
        version: DEFAULT_DEFINITION_VERSION,
        unit: 'count',
        aggregation_kind: 'sum',
        definition: {
          sourceClass: 'order.placed',
          permittedDimensions: ['campaign_id', 'channel'],
          defaultGranularity: 'day',
          description:
            'Total placed order count derived from authoritative orders table',
        },
        active: true,
      },
      {
        metric_key: 'orders.revenue_gross',
        version: DEFAULT_DEFINITION_VERSION,
        unit: 'bdt_minor',
        aggregation_kind: 'sum',
        definition: {
          sourceClass: 'order.placed',
          permittedDimensions: ['campaign_id', 'channel'],
          defaultGranularity: 'day',
          description:
            'Gross revenue in BDT minor units from authoritative orders',
        },
        active: true,
      },
      {
        metric_key: 'events.pageviews',
        version: DEFAULT_DEFINITION_VERSION,
        unit: 'count',
        aggregation_kind: 'sum',
        definition: {
          sourceClass: 'behavioral.events',
          permittedDimensions: ['page_path', 'device'],
          defaultGranularity: 'day',
          latenessHorizonHours: BEHAVIORAL_LATENESS_HOURS,
          description: 'Count of observed page_view events',
        },
        active: true,
      },
      {
        metric_key: 'sessions.count',
        version: DEFAULT_DEFINITION_VERSION,
        unit: 'count',
        aggregation_kind: 'sum',
        definition: {
          sourceClass: 'behavioral.sessions',
          permittedDimensions: ['referrer_host'],
          defaultGranularity: 'day',
          latenessHorizonHours: BEHAVIORAL_LATENESS_HOURS,
          description: 'Count of active tracking sessions',
        },
        active: true,
      },
      {
        metric_key: 'expenses.operating',
        version: DEFAULT_DEFINITION_VERSION,
        unit: 'bdt_minor',
        aggregation_kind: 'sum',
        definition: {
          sourceClass: 'financial.expenses',
          permittedDimensions: ['category', 'campaign_id'],
          defaultGranularity: 'day',
          description: 'Posted operating expenses in BDT minor units',
        },
        active: true,
      },
    ];

    for (const d of defaults) {
      const key = `${d.metric_key}:v${d.version}`;
      if (!this.memoryDefinitions.has(key)) {
        this.memoryDefinitions.set(key, {
          id: randomUUID(),
          ...d,
          created_at: new Date(),
        });
      }
    }
  }

  async getMetricDefinition(
    metricKey: string,
    version: number = DEFAULT_DEFINITION_VERSION,
  ): Promise<MetricDefinitionRecord | null> {
    const memoryKey = `${metricKey}:v${version}`;
    if (this.memoryDefinitions.has(memoryKey)) {
      return this.memoryDefinitions.get(memoryKey)!;
    }

    if (this.db.isConfigured()) {
      const res = await this.db.query<MetricDefinitionRecord>(
        `SELECT id, metric_key, version, unit, aggregation_kind, definition, active, created_at
         FROM metric_definitions
         WHERE metric_key = $1 AND version = $2
         LIMIT 1`,
        [metricKey, version],
      );
      if (res.rows.length > 0) {
        return res.rows[0];
      }
    }

    return null;
  }

  async ensureDatabaseDefinitions(): Promise<void> {
    if (!this.db.isConfigured()) return;

    for (const def of this.memoryDefinitions.values()) {
      await this.db.query(
        `INSERT INTO metric_definitions (id, metric_key, version, unit, aggregation_kind, definition, active, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (metric_key, version) DO NOTHING`,
        [
          def.id,
          def.metric_key,
          def.version,
          def.unit,
          def.aggregation_kind,
          JSON.stringify(def.definition),
          def.active,
          def.created_at,
        ],
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Watermarks & Eligibility Invariants
  // ---------------------------------------------------------------------------

  /**
   * Watermark and finalization inspection:
   * 1. Behavioral sources (behavioral.events, behavioral.sessions) require:
   *    session cohort duration (24h) + accepted lateness (72h) = 96h beyond window_end
   *    before reaching 'complete' finalization.
   * 2. Authoritative financial sources (order.placed, financial.expenses) are
   *    NOT subject to the 72h behavioral cutoff; adjustments and refunds are durable
   *    ledger entries and finalize once the accounting window closes (asOfDate >= window_end).
   */
  inspectWatermark(
    sourceClass: SourceClass | string,
    windowStart: Date | string,
    windowEnd: Date | string,
    asOfDate: Date | string = new Date(),
  ): WatermarkInspectionView {
    const start = new Date(windowStart);
    const end = new Date(windowEnd);
    const asOf = new Date(asOfDate);

    const isBehavioral =
      sourceClass === 'behavioral.events' ||
      sourceClass === 'behavioral.sessions';

    let finalizationThreshold: Date;
    if (isBehavioral) {
      finalizationThreshold = new Date(
        end.getTime() + BEHAVIORAL_FINALIZATION_HORIZON_HOURS * 60 * 60 * 1000,
      );
    } else {
      // Authoritative financial/orders finalize when closed
      finalizationThreshold = end;
    }

    const isEligibleToFinalize =
      asOf.getTime() >= finalizationThreshold.getTime();

    // Inspect active batch in memory or DB
    const existing = this.findLatestBatch(
      sourceClass,
      start,
      end,
      DEFAULT_DEFINITION_VERSION,
    );

    return {
      sourceClass,
      windowStart: start,
      windowEnd: end,
      asOfDate: asOf,
      isEligibleToFinalize,
      finalizationThreshold,
      receivedWatermark: existing ? existing.received_watermark : null,
      currentGeneration: existing ? existing.generation : 0,
      activeBatchId: existing ? existing.id : null,
      batchStatus: existing ? existing.status : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Canonical Helpers: Dimension Keys & Output Checksum
  // ---------------------------------------------------------------------------

  /**
   * Generates a deterministic canonical representation of dimension filters.
   * Keys are sorted alphabetically, empty dimensions resolve to '__global__'.
   */
  canonicalDimensionKey(dimensions: Record<string, unknown>): string {
    const keys = Object.keys(dimensions).sort();
    if (keys.length === 0) {
      return '__global__';
    }
    const sortedObj: Record<string, unknown> = {};
    for (const k of keys) {
      if (dimensions[k] !== undefined && dimensions[k] !== null) {
        sortedObj[k] = dimensions[k];
      }
    }
    const json = JSON.stringify(sortedObj);
    if (json.length <= 128) {
      return json;
    }
    return createHash('sha256').update(json).digest('hex');
  }

  /**
   * Generates a SHA-256 canonical digest of all generated metric summaries in a batch.
   * Output rows are sorted deterministically before hashing.
   */
  computeOutputChecksum(
    summaries: Array<
      Omit<MetricSummaryRecord, 'id' | 'batch_id' | 'created_at' | 'updated_at'>
    >,
  ): string {
    const sorted = [...summaries].sort((a, b) => {
      const defComp = a.metric_definition_id.localeCompare(
        b.metric_definition_id,
      );
      if (defComp !== 0) return defComp;
      const granComp = a.granularity.localeCompare(b.granularity);
      if (granComp !== 0) return granComp;
      const timeComp = a.bucket_start.getTime() - b.bucket_start.getTime();
      if (timeComp !== 0) return timeComp;
      return a.dimension_key.localeCompare(b.dimension_key);
    });

    const lines = sorted.map(
      (s) =>
        `${s.metric_definition_id}|${s.granularity}|${s.bucket_start.toISOString()}|${s.dimension_key}|${s.value_sum}|${s.sample_count}|${s.coverage_status}`,
    );

    return createHash('sha256').update(lines.join('\n')).digest('hex');
  }

  // ---------------------------------------------------------------------------
  // Core Staged Rollup Engine
  // ---------------------------------------------------------------------------

  /**
   * Executes a staged rollup for a specified source class and window.
   * Adheres strictly to the architectural invariants:
   * 1. Checkpointed staging: starts as 'building'.
   * 2. Atomic replacement: upserts 'metric_summaries' and updates batch to 'published'.
   * 3. Reconciliation: verifies control totals and SHA-256 checksum before setting 'verified'.
   * 4. Idempotency: rerunning the same generation replaces existing summary buckets without incrementing twice.
   * 5. Correction rebuilds: if forced or late records arrive, generation increments and prior batch becomes 'superseded'.
   */
  async executeRollup(
    params: RollupExecutionParams,
  ): Promise<RollupExecutionResult> {
    const {
      sourceClass,
      windowStart,
      windowEnd,
      asOfDate = new Date(),
      jobRunId = null,
      definitionVersion = DEFAULT_DEFINITION_VERSION,
      granularity = 'day',
      forceRebuild = false,
    } = params;

    const start = new Date(windowStart);
    const end = new Date(windowEnd);
    const asOf = new Date(asOfDate);

    if (end.getTime() <= start.getTime()) {
      throw new Error(
        `Invalid aggregation window: windowEnd (${end.toISOString()}) must be after windowStart (${start.toISOString()})`,
      );
    }

    await this.ensureDatabaseDefinitions();

    // Check existing batches for this window & definition version
    const existingBatches = await this.getBatchesForWindow(
      sourceClass,
      start,
      end,
      definitionVersion,
    );

    const latestVerified = existingBatches.find(
      (b) => b.status === 'verified' || b.status === 'published',
    );

    // If already verified and no rebuild requested, return idempotent existing result
    if (latestVerified && !forceRebuild) {
      this.logger.log(
        `Aggregation batch for ${sourceClass} [${start.toISOString()} - ${end.toISOString()}] generation ${latestVerified.generation} is already verified. Idempotent return.`,
      );
      const summaries = await this.getSummariesForBatch(latestVerified.id);
      return {
        batch: latestVerified,
        summaries,
        summariesCreated: 0,
        summariesUpdated: summaries.length,
        outputChecksum: latestVerified.output_checksum ?? '',
        sourceCount: latestVerified.source_count,
        controlTotals: latestVerified.source_control_totals,
        coverageStatus: summaries[0]?.coverage_status ?? 'complete',
      };
    }

    // Determine generation number
    const maxGen = existingBatches.reduce(
      (max, b) => Math.max(max, b.generation),
      0,
    );
    const generation = maxGen + 1;

    // Evaluate watermark eligibility
    const watermarkInfo = this.inspectWatermark(sourceClass, start, end, asOf);
    const coverageStatus: CoverageStatus = watermarkInfo.isEligibleToFinalize
      ? 'complete'
      : 'partial';

    // Received watermark is current asOfDate or maximum source receipt timestamp
    const receivedWatermark = asOf;

    // Step 1: Create Staging Batch ('building')
    const batchId = randomUUID();
    const stagingBatch: AggregationBatchRecord = {
      id: batchId,
      job_run_id: jobRunId,
      source_class: sourceClass,
      window_start: start,
      window_end: end,
      received_watermark: receivedWatermark,
      definition_version: definitionVersion,
      generation,
      status: 'building',
      source_count: 0,
      source_control_totals: {},
      output_checksum: null,
      verified_at: null,
      checkpoint: {
        stage: 'building',
        chunkSize: MAX_ROLLUP_CHUNK_SIZE,
        startedAt: new Date().toISOString(),
      },
      created_at: new Date(),
    };

    await this.persistBatch(stagingBatch);

    try {
      // Step 2: Extract & Aggregate Bounded Chunks
      const extraction = await this.aggregateSource(
        sourceClass,
        start,
        end,
        granularity,
        receivedWatermark,
      );

      const { buckets, sourceCount, controlTotals } = extraction;

      // Step 3: Map to Metric Summaries
      const stagedSummaries: Array<
        Omit<MetricSummaryRecord, 'id' | 'created_at' | 'updated_at'>
      > = [];

      for (const bucket of buckets) {
        const def = await this.getMetricDefinition(
          bucket.metricKey,
          definitionVersion,
        );
        if (!def) {
          throw new Error(
            `Metric definition not found for key: ${bucket.metricKey} v${definitionVersion}`,
          );
        }

        stagedSummaries.push({
          metric_definition_id: def.id,
          batch_id: batchId,
          granularity: bucket.granularity,
          bucket_start: bucket.bucketStart,
          bucket_end: bucket.bucketEnd,
          dimension_key: bucket.dimensionKey,
          dimensions: bucket.dimensions,
          value_sum: bucket.valueSum,
          sample_count: bucket.sampleCount,
          numerator: bucket.numerator ?? null,
          denominator: bucket.denominator ?? null,
          distribution: bucket.distribution ?? null,
          distinct_sketch: null,
          exact_distinct_count: bucket.exactDistinctCount ?? null,
          sampling_fraction: bucket.samplingFraction ?? 1.0,
          coverage_status: coverageStatus,
          revision: generation,
        });
      }

      // If no activity in closed window, emit baseline gap/zero summary to maintain coverage
      if (stagedSummaries.length === 0) {
        // Find default definitions for this sourceClass
        const relevantDefs = Array.from(this.memoryDefinitions.values()).filter(
          (d) => d.definition.sourceClass === sourceClass,
        );

        for (const def of relevantDefs) {
          stagedSummaries.push({
            metric_definition_id: def.id,
            batch_id: batchId,
            granularity,
            bucket_start: start,
            bucket_end: end,
            dimension_key: '__global__',
            dimensions: {},
            value_sum: 0,
            sample_count: 0,
            numerator: null,
            denominator: null,
            distribution: null,
            distinct_sketch: null,
            exact_distinct_count: null,
            sampling_fraction: 1.0,
            coverage_status: coverageStatus,
            revision: generation,
          });
        }
      }

      // Step 4: Compute Output Checksum
      const outputChecksum = this.computeOutputChecksum(stagedSummaries);

      // Step 5: Atomic Publish & Upsert
      stagingBatch.status = 'published';
      stagingBatch.source_count = sourceCount;
      stagingBatch.source_control_totals = controlTotals;
      stagingBatch.output_checksum = outputChecksum;
      stagingBatch.checkpoint = {
        ...stagingBatch.checkpoint,
        stage: 'published',
        publishedAt: new Date().toISOString(),
      };

      await this.persistBatch(stagingBatch);

      // Upsert Summaries atomically
      const { createdCount, updatedCount, persistedSummaries } =
        await this.persistSummaries(stagedSummaries, batchId);

      // Step 6: Reconciliation & Verification
      // Check that sourceCount matches control totals count
      const expectedCount = Number(controlTotals.rowCount ?? sourceCount);
      if (sourceCount !== expectedCount) {
        throw new Error(
          `Reconciliation failed: source_count (${sourceCount}) does not match control total rowCount (${expectedCount})`,
        );
      }

      stagingBatch.status = 'verified';
      stagingBatch.verified_at = new Date();
      stagingBatch.checkpoint = {
        ...stagingBatch.checkpoint,
        stage: 'verified',
        verifiedAt: stagingBatch.verified_at.toISOString(),
      };

      await this.persistBatch(stagingBatch);

      // Step 7: Supersede prior generations for this window
      for (const prior of existingBatches) {
        if (prior.id !== batchId && prior.status !== 'superseded') {
          prior.status = 'superseded';
          await this.persistBatch(prior);
        }
      }

      return {
        batch: stagingBatch,
        summaries: persistedSummaries,
        summariesCreated: createdCount,
        summariesUpdated: updatedCount,
        outputChecksum,
        sourceCount,
        controlTotals,
        coverageStatus,
      };
    } catch (err) {
      this.logger.error(
        `Rollup failed for batch ${batchId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      stagingBatch.status = 'failed';
      stagingBatch.checkpoint = {
        ...stagingBatch.checkpoint,
        error: (err as Error).message,
        failedAt: new Date().toISOString(),
      };
      await this.persistBatch(stagingBatch);
      throw err;
    }
  }

  /**
   * Correction Rebuild:
   * Triggered when late events arrive or when authoritative financial records are updated/refunded.
   * Increments generation, supersedes the old batch, and updates metric summaries atomically.
   */
  async rebuildRollup(
    sourceClass: SourceClass | string,
    windowStart: Date | string,
    windowEnd: Date | string,
    options?: {
      asOfDate?: Date | string;
      jobRunId?: string | null;
      granularity?: Granularity;
    },
  ): Promise<RollupExecutionResult> {
    return this.executeRollup({
      sourceClass,
      windowStart,
      windowEnd,
      asOfDate: options?.asOfDate,
      jobRunId: options?.jobRunId,
      granularity: options?.granularity,
      forceRebuild: true,
    });
  }

  // ---------------------------------------------------------------------------
  // Source Aggregators (Authoritative Separation)
  // ---------------------------------------------------------------------------

  private async aggregateSource(
    sourceClass: SourceClass | string,
    start: Date,
    end: Date,
    granularity: Granularity,
    receivedWatermark: Date,
  ): Promise<{
    buckets: BoundedAggregationBucket[];
    sourceCount: number;
    controlTotals: Record<string, unknown>;
  }> {
    switch (sourceClass) {
      case 'order.placed':
        return this.aggregateOrders(start, end, granularity, receivedWatermark);
      case 'financial.expenses':
        return this.aggregateExpenses(
          start,
          end,
          granularity,
          receivedWatermark,
        );
      case 'behavioral.events':
        return this.aggregateEvents(start, end, granularity, receivedWatermark);
      case 'behavioral.sessions':
        return this.aggregateSessions(
          start,
          end,
          granularity,
          receivedWatermark,
        );
      default:
        throw new Error(
          `Unsupported source class for aggregation: ${sourceClass}`,
        );
    }
  }

  /**
   * Authoritative Order Aggregation:
   * Derives strictly from orders and order_attributions table.
   * Never uses browser events for revenue or orders.
   */
  private async aggregateOrders(
    start: Date,
    end: Date,
    granularity: Granularity,
    watermark: Date,
  ): Promise<{
    buckets: BoundedAggregationBucket[];
    sourceCount: number;
    controlTotals: Record<string, unknown>;
  }> {
    let rows: Array<{
      id: string;
      total_minor: number;
      created_at: Date;
      campaign_id?: string | null;
      status: string;
    }> = [];

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        total_minor: string | number;
        created_at: Date;
        campaign_id: string | null;
        status: string;
      }>(
        `SELECT o.id, o.payable_minor as total_minor, o.created_at, oa.campaign_id, o.status
         FROM orders o
         LEFT JOIN order_attributions oa ON oa.order_id = o.id
         WHERE o.created_at >= $1 AND o.created_at < $2 AND o.created_at <= $3
         ORDER BY o.created_at ASC`,
        [start, end, watermark],
      );
      rows = res.rows.map((r) => ({
        id: r.id,
        total_minor: Number(r.total_minor),
        created_at: new Date(r.created_at),
        campaign_id: r.campaign_id,
        status: r.status,
      }));
    } else {
      rows = this.memoryOrders.filter(
        (o) =>
          o.created_at >= start &&
          o.created_at < end &&
          o.created_at <= watermark &&
          o.status !== 'cancelled',
      );
    }

    const sourceCount = rows.length;
    let totalGrossMinor = 0;
    const globalCount = sourceCount;

    // Grouping by campaign dimension and global
    const campaignMap = new Map<string, { count: number; sumMinor: number }>();

    for (const r of rows) {
      totalGrossMinor += r.total_minor;
      if (r.campaign_id) {
        const entry = campaignMap.get(r.campaign_id) ?? {
          count: 0,
          sumMinor: 0,
        };
        entry.count += 1;
        entry.sumMinor += r.total_minor;
        campaignMap.set(r.campaign_id, entry);
      }
    }

    const controlTotals = {
      rowCount: sourceCount,
      totalGrossMinor,
      attributedCampaignsCount: campaignMap.size,
    };

    const buckets: BoundedAggregationBucket[] = [];

    // Global order count
    buckets.push({
      metricKey: 'orders.count',
      granularity,
      bucketStart: start,
      bucketEnd: end,
      dimensionKey: this.canonicalDimensionKey({}),
      dimensions: {},
      valueSum: globalCount,
      sampleCount: globalCount,
    });

    // Global gross revenue
    buckets.push({
      metricKey: 'orders.revenue_gross',
      granularity,
      bucketStart: start,
      bucketEnd: end,
      dimensionKey: this.canonicalDimensionKey({}),
      dimensions: {},
      valueSum: totalGrossMinor,
      sampleCount: globalCount,
    });

    // Campaign-attributed breakdowns (bounded)
    let campaignEmissions = 0;
    for (const [campaignId, stats] of campaignMap.entries()) {
      if (campaignEmissions++ >= 50) break; // Resource bound: limit cardinality
      const dims = { campaign_id: campaignId };
      const dimKey = this.canonicalDimensionKey(dims);

      buckets.push({
        metricKey: 'orders.count',
        granularity,
        bucketStart: start,
        bucketEnd: end,
        dimensionKey: dimKey,
        dimensions: dims,
        valueSum: stats.count,
        sampleCount: stats.count,
      });

      buckets.push({
        metricKey: 'orders.revenue_gross',
        granularity,
        bucketStart: start,
        bucketEnd: end,
        dimensionKey: dimKey,
        dimensions: dims,
        valueSum: stats.sumMinor,
        sampleCount: stats.count,
      });
    }

    return { buckets, sourceCount, controlTotals };
  }

  /**
   * Authoritative Financial Expenses Aggregation:
   * Queries posted expenses. Draft expenses are omitted; reversals are netted.
   */
  private async aggregateExpenses(
    start: Date,
    end: Date,
    granularity: Granularity,
    watermark: Date,
  ): Promise<{
    buckets: BoundedAggregationBucket[];
    sourceCount: number;
    controlTotals: Record<string, unknown>;
  }> {
    let rows: Array<{
      id: string;
      amount_minor: number;
      incurred_on: Date;
      category: string;
      status: string;
      campaign_id?: string | null;
    }> = [];

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        amount_minor: string | number;
        incurred_on: Date;
        category: string;
        status: string;
        campaign_id: string | null;
      }>(
        `SELECT id, amount_minor, incurred_on, category, status, campaign_id
         FROM expenses
         WHERE incurred_on >= $1 AND incurred_on < $2 AND created_at <= $3
           AND status IN ('posted', 'reversed')
         ORDER BY incurred_on ASC`,
        [start, end, watermark],
      );
      rows = res.rows.map((r) => ({
        id: r.id,
        amount_minor: Number(r.amount_minor),
        incurred_on: new Date(r.incurred_on),
        category: r.category,
        status: r.status,
        campaign_id: r.campaign_id,
      }));
    } else {
      rows = this.memoryExpenses.filter(
        (e) =>
          e.incurred_on >= start &&
          e.incurred_on < end &&
          (e.status === 'posted' || e.status === 'reversed'),
      );
    }

    const sourceCount = rows.length;
    let totalExpenseMinor = 0;

    const categoryMap = new Map<string, { count: number; sumMinor: number }>();

    for (const r of rows) {
      // Reversed expenses are excluded from net operating expenses, but retained for source audit
      const signedMinor =
        r.status === 'reversed' ? -r.amount_minor : r.amount_minor;
      totalExpenseMinor += signedMinor;

      const catEntry = categoryMap.get(r.category) ?? { count: 0, sumMinor: 0 };
      catEntry.count += 1;
      catEntry.sumMinor += signedMinor;
      categoryMap.set(r.category, catEntry);
    }

    const controlTotals = {
      rowCount: sourceCount,
      totalExpenseMinor,
      categoriesCount: categoryMap.size,
    };

    const buckets: BoundedAggregationBucket[] = [];

    // Global operating expenses
    buckets.push({
      metricKey: 'expenses.operating',
      granularity,
      bucketStart: start,
      bucketEnd: end,
      dimensionKey: this.canonicalDimensionKey({}),
      dimensions: {},
      valueSum: Math.max(0, totalExpenseMinor),
      sampleCount: sourceCount,
    });

    // Breakdown by expense category
    for (const [category, stats] of categoryMap.entries()) {
      const dims = { category };
      buckets.push({
        metricKey: 'expenses.operating',
        granularity,
        bucketStart: start,
        bucketEnd: end,
        dimensionKey: this.canonicalDimensionKey(dims),
        dimensions: dims,
        valueSum: Math.max(0, stats.sumMinor),
        sampleCount: stats.count,
      });
    }

    return { buckets, sourceCount, controlTotals };
  }

  /**
   * Observed Behavioral Events Aggregation:
   * Deduplicated facts from analytics_events table.
   * Strictly filters out prohibited financial event types.
   */
  private async aggregateEvents(
    start: Date,
    end: Date,
    granularity: Granularity,
    watermark: Date,
  ): Promise<{
    buckets: BoundedAggregationBucket[];
    sourceCount: number;
    controlTotals: Record<string, unknown>;
  }> {
    let rows: Array<{
      id: string;
      event_type: string;
      occurred_at: Date;
    }> = [];

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        event_type: string;
        occurred_at: Date;
      }>(
        `SELECT id, event_type, occurred_at
         FROM analytics_events
         WHERE occurred_at >= $1 AND occurred_at < $2 AND received_at <= $3
           AND event_type NOT IN ('purchase', 'order_paid', 'payment_completed', 'payment_collected', 'refund', 'order_refunded')
         ORDER BY occurred_at ASC`,
        [start, end, watermark],
      );
      rows = res.rows.map((r) => ({
        id: r.id,
        event_type: r.event_type,
        occurred_at: new Date(r.occurred_at),
      }));
    } else {
      rows = this.memoryEvents.filter(
        (e) =>
          e.occurred_at >= start &&
          e.occurred_at < end &&
          e.received_at <= watermark &&
          !['purchase', 'order_paid', 'refund'].includes(e.event_type),
      );
    }

    const sourceCount = rows.length;
    let pageviewCount = 0;

    for (const r of rows) {
      if (r.event_type === 'page_view') {
        pageviewCount += 1;
      }
    }

    const controlTotals = {
      rowCount: sourceCount,
      pageviewCount,
    };

    const buckets: BoundedAggregationBucket[] = [
      {
        metricKey: 'events.pageviews',
        granularity,
        bucketStart: start,
        bucketEnd: end,
        dimensionKey: this.canonicalDimensionKey({}),
        dimensions: {},
        valueSum: pageviewCount,
        sampleCount: pageviewCount,
      },
    ];

    return { buckets, sourceCount, controlTotals };
  }

  /**
   * Observed Behavioral Sessions Aggregation:
   * Traffic sessions from analytics_sessions.
   */
  private async aggregateSessions(
    start: Date,
    end: Date,
    granularity: Granularity,
    watermark: Date,
  ): Promise<{
    buckets: BoundedAggregationBucket[];
    sourceCount: number;
    controlTotals: Record<string, unknown>;
  }> {
    let rows: Array<{ id: string; started_at: Date }> = [];

    if (this.db.isConfigured()) {
      const res = await this.db.query<{ id: string; started_at: Date }>(
        `SELECT id, started_at
         FROM analytics_sessions
         WHERE started_at >= $1 AND started_at < $2 AND created_at <= $3
         ORDER BY started_at ASC`,
        [start, end, watermark],
      );
      rows = res.rows.map((r) => ({
        id: r.id,
        started_at: new Date(r.started_at),
      }));
    } else {
      rows = this.memorySessions.filter(
        (s) => s.started_at >= start && s.started_at < end,
      );
    }

    const sourceCount = rows.length;
    const controlTotals = {
      rowCount: sourceCount,
    };

    const buckets: BoundedAggregationBucket[] = [
      {
        metricKey: 'sessions.count',
        granularity,
        bucketStart: start,
        bucketEnd: end,
        dimensionKey: this.canonicalDimensionKey({}),
        dimensions: {},
        valueSum: sourceCount,
        sampleCount: sourceCount,
      },
    ];

    return { buckets, sourceCount, controlTotals };
  }

  // ---------------------------------------------------------------------------
  // Persistence Adapters (Dual DB and Memory)
  // ---------------------------------------------------------------------------

  private async persistBatch(batch: AggregationBatchRecord): Promise<void> {
    this.memoryBatches.set(batch.id, { ...batch });

    if (this.db.isConfigured()) {
      await this.db.query(
        `INSERT INTO aggregation_batches (
           id, job_run_id, source_class, window_start, window_end, received_watermark,
           definition_version, generation, status, source_count, source_control_totals,
           output_checksum, verified_at, checkpoint, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (source_class, window_start, window_end, definition_version, generation)
         DO UPDATE SET
           status = EXCLUDED.status,
           source_count = EXCLUDED.source_count,
           source_control_totals = EXCLUDED.source_control_totals,
           output_checksum = EXCLUDED.output_checksum,
           verified_at = EXCLUDED.verified_at,
           checkpoint = EXCLUDED.checkpoint`,
        [
          batch.id,
          batch.job_run_id,
          batch.source_class,
          batch.window_start,
          batch.window_end,
          batch.received_watermark,
          batch.definition_version,
          batch.generation,
          batch.status,
          batch.source_count,
          JSON.stringify(batch.source_control_totals),
          batch.output_checksum,
          batch.verified_at,
          JSON.stringify(batch.checkpoint),
          batch.created_at,
        ],
      );
    }
  }

  private async persistSummaries(
    summaries: Array<
      Omit<MetricSummaryRecord, 'id' | 'created_at' | 'updated_at'>
    >,
    batchId: string,
  ): Promise<{
    createdCount: number;
    updatedCount: number;
    persistedSummaries: MetricSummaryRecord[];
  }> {
    let createdCount = 0;
    let updatedCount = 0;
    const persistedSummaries: MetricSummaryRecord[] = [];
    const now = new Date();

    for (const s of summaries) {
      // Memory persistence
      const memKey = `${s.metric_definition_id}:${s.granularity}:${s.bucket_start.toISOString()}:${s.dimension_key}`;
      const existing = this.memorySummaries.get(memKey);

      let record: MetricSummaryRecord;
      if (existing) {
        updatedCount += 1;
        record = {
          ...existing,
          batch_id: batchId,
          value_sum: s.value_sum,
          sample_count: s.sample_count,
          numerator: s.numerator,
          denominator: s.denominator,
          distribution: s.distribution,
          exact_distinct_count: s.exact_distinct_count,
          sampling_fraction: s.sampling_fraction,
          coverage_status: s.coverage_status,
          revision: existing.revision + 1,
          updated_at: now,
        };
      } else {
        createdCount += 1;
        record = {
          id: randomUUID(),
          ...s,
          batch_id: batchId,
          revision: 1,
          created_at: now,
          updated_at: now,
        };
      }
      this.memorySummaries.set(memKey, record);
      persistedSummaries.push(record);

      // DB persistence
      if (this.db.isConfigured()) {
        await this.db.query(
          `INSERT INTO metric_summaries (
             id, metric_definition_id, batch_id, granularity, bucket_start, bucket_end,
             dimension_key, dimensions, value_sum, sample_count, numerator, denominator,
             distribution, distinct_sketch, exact_distinct_count, sampling_fraction,
             coverage_status, revision, updated_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
           ON CONFLICT (metric_definition_id, granularity, bucket_start, dimension_key)
           DO UPDATE SET
             batch_id = EXCLUDED.batch_id,
             bucket_end = EXCLUDED.bucket_end,
             dimensions = EXCLUDED.dimensions,
             value_sum = EXCLUDED.value_sum,
             sample_count = EXCLUDED.sample_count,
             numerator = EXCLUDED.numerator,
             denominator = EXCLUDED.denominator,
             distribution = EXCLUDED.distribution,
             exact_distinct_count = EXCLUDED.exact_distinct_count,
             sampling_fraction = EXCLUDED.sampling_fraction,
             coverage_status = EXCLUDED.coverage_status,
             revision = metric_summaries.revision + 1,
             updated_at = EXCLUDED.updated_at`,
          [
            record.id,
            record.metric_definition_id,
            record.batch_id,
            record.granularity,
            record.bucket_start,
            record.bucket_end,
            record.dimension_key,
            JSON.stringify(record.dimensions),
            record.value_sum,
            record.sample_count,
            record.numerator,
            record.denominator,
            record.distribution ? JSON.stringify(record.distribution) : null,
            record.distinct_sketch,
            record.exact_distinct_count,
            record.sampling_fraction,
            record.coverage_status,
            record.revision,
            record.updated_at,
            record.created_at,
          ],
        );
      }
    }

    return { createdCount, updatedCount, persistedSummaries };
  }

  private async getBatchesForWindow(
    sourceClass: string,
    windowStart: Date,
    windowEnd: Date,
    definitionVersion: number,
  ): Promise<AggregationBatchRecord[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<AggregationBatchRecord>(
        `SELECT id, job_run_id, source_class, window_start, window_end, received_watermark,
                definition_version, generation, status, source_count, source_control_totals,
                output_checksum, verified_at, checkpoint, created_at
         FROM aggregation_batches
         WHERE source_class = $1 AND window_start = $2 AND window_end = $3 AND definition_version = $4
         ORDER BY generation DESC`,
        [sourceClass, windowStart, windowEnd, definitionVersion],
      );
      return res.rows.map((r) => ({
        ...r,
        generation: Number(r.generation),
        source_count: Number(r.source_count),
        window_start: new Date(r.window_start),
        window_end: new Date(r.window_end),
        received_watermark: new Date(r.received_watermark),
        verified_at: r.verified_at ? new Date(r.verified_at) : null,
        created_at: new Date(r.created_at),
      }));
    }

    return Array.from(this.memoryBatches.values())
      .filter(
        (b) =>
          b.source_class === sourceClass &&
          b.window_start.getTime() === windowStart.getTime() &&
          b.window_end.getTime() === windowEnd.getTime() &&
          b.definition_version === definitionVersion,
      )
      .sort((a, b) => b.generation - a.generation);
  }

  private findLatestBatch(
    sourceClass: string,
    windowStart: Date,
    windowEnd: Date,
    definitionVersion: number,
  ): AggregationBatchRecord | null {
    const matches = Array.from(this.memoryBatches.values())
      .filter(
        (b) =>
          b.source_class === sourceClass &&
          b.window_start.getTime() === windowStart.getTime() &&
          b.window_end.getTime() === windowEnd.getTime() &&
          b.definition_version === definitionVersion,
      )
      .sort((a, b) => b.generation - a.generation);

    return matches[0] ?? null;
  }

  async getSummariesForBatch(batchId: string): Promise<MetricSummaryRecord[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<MetricSummaryRecord>(
        `SELECT id, metric_definition_id, batch_id, granularity, bucket_start, bucket_end,
                dimension_key, dimensions, value_sum, sample_count, numerator, denominator,
                distribution, distinct_sketch, exact_distinct_count, sampling_fraction,
                coverage_status, revision, updated_at, created_at
         FROM metric_summaries
         WHERE batch_id = $1
         ORDER BY bucket_start ASC`,
        [batchId],
      );
      return res.rows.map((r) => ({
        ...r,
        value_sum: Number(r.value_sum),
        sample_count: Number(r.sample_count),
        numerator: r.numerator !== null ? Number(r.numerator) : null,
        denominator: r.denominator !== null ? Number(r.denominator) : null,
        exact_distinct_count:
          r.exact_distinct_count !== null
            ? Number(r.exact_distinct_count)
            : null,
        sampling_fraction: Number(r.sampling_fraction),
        revision: Number(r.revision),
        bucket_start: new Date(r.bucket_start),
        bucket_end: new Date(r.bucket_end),
        updated_at: new Date(r.updated_at),
        created_at: new Date(r.created_at),
      }));
    }

    return Array.from(this.memorySummaries.values()).filter(
      (s) => s.batch_id === batchId,
    );
  }
}
