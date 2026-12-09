import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import type {
  AudienceDimension,
  AudienceReportQuery,
  AudienceReportView,
  AudienceGroupItem,
  AudienceReleaseMetadata,
  RawDemographicCell,
} from './audience.types.js';

const DISCLOSURE_THRESHOLD = 10;
const WATERMARK_HOURS = 96;

@Injectable()
export class AudienceService {
  private readonly logger = new Logger(AudienceService.name);

  // In-memory simulation stores for testing and offline modes
  private readonly memoryReleases = new Map<
    string,
    {
      metadata: AudienceReleaseMetadata;
      cells: RawDemographicCell[];
      unknownCount: number;
      monthStart: Date;
      monthEnd: Date;
      created_at: Date;
    }
  >();

  constructor(private readonly db: DatabaseService) {}

  clearMemory(): void {
    this.memoryReleases.clear();
  }

  // ---------------------------------------------------------------------------
  // 1. Audience Report Generation & Disclosure Controls
  // ---------------------------------------------------------------------------

  async getAudienceReport(
    query: AudienceReportQuery,
    asOfDate: Date = new Date(),
  ): Promise<AudienceReportView> {
    const { dimension, month, period, campaignId } = query;

    // Rule 1: Legacy or rolling period check (this_month, last_30_days, etc.)
    if (
      period &&
      (period === 'this_month' ||
        period === 'last_30_days' ||
        period === 'rolling')
    ) {
      return this.insufficientDataResponse(
        dimension,
        period,
        'fixed_month_release_only',
        asOfDate,
      );
    }

    if (!month || !/^\d{4}-\d{2}$/.test(month)) {
      return this.insufficientDataResponse(
        dimension,
        month ?? 'unknown',
        'fixed_month_release_only',
        asOfDate,
      );
    }

    // Rule 2: Completed calendar month check
    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr, 10);
    const monthNum = parseInt(monthStr, 10); // 1-12

    const monthStart = new Date(Date.UTC(year, monthNum - 1, 1, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(year, monthNum, 1, 0, 0, 0));

    // If month is current or in the future
    if (asOfDate < monthEnd) {
      return this.insufficientDataResponse(
        dimension,
        month,
        'fixed_month_release_only',
        asOfDate,
      );
    }

    // Rule 3: Month end + 96 hours watermark horizon
    const watermarkDeadline = new Date(
      monthEnd.getTime() + WATERMARK_HOURS * 60 * 60 * 1000,
    );
    if (asOfDate < watermarkDeadline) {
      return this.insufficientDataResponse(
        dimension,
        month,
        'watermark_pending',
        asOfDate,
      );
    }

    // Rule 4: Resolve verified release from aggregation_batches or memory
    const release = await this.resolveRelease(dimension, month);

    if (!release) {
      return this.insufficientDataResponse(
        dimension,
        month,
        'insufficient_data',
        asOfDate,
      );
    }

    // Rule 5: Withdrawal audit
    if (release.metadata.state === 'withdrawn') {
      return {
        dimension,
        model: 'last_touch',
        basis: 'placed_orders',
        period: month,
        releaseId: release.metadata.release_id,
        asOf: asOfDate.toISOString(),
        approximate: true,
        coverage: 'unavailable',
        reason: 'release_withdrawn',
        groups: [],
        knownOrderCount: null,
        unknownOrderCount: null,
        suppressionApplied: false,
      };
    }

    // Rule 6: Apply Primary & Complementary Suppression and Rounding Down to Tens
    return this.applyDisclosureControls(
      dimension,
      month,
      release.metadata.release_id,
      release.cells,
      release.unknownCount,
      asOfDate,
    );
  }

  // ---------------------------------------------------------------------------
  // 2. Disclosure Controls Engine (Primary + Complementary Suppression)
  // ---------------------------------------------------------------------------

  private applyDisclosureControls(
    dimension: AudienceDimension,
    month: string,
    releaseId: string,
    rawCells: RawDemographicCell[],
    rawUnknownCount: number,
    asOfDate: Date,
  ): AudienceReportView {
    let rawTotalKnown = 0;
    for (const c of rawCells) {
      rawTotalKnown += c.count;
    }

    // Step 1: Primary suppression (count < 10)
    const processedGroups: AudienceGroupItem[] = rawCells.map((cell) => {
      const isSuppressed = cell.count < DISCLOSURE_THRESHOLD;
      return {
        key: cell.key,
        label: cell.label,
        orderCount: isSuppressed ? null : Math.floor(cell.count / 10) * 10,
        suppressed: isSuppressed,
      };
    });

    const suppressedCount = processedGroups.filter((g) => g.suppressed).length;
    let suppressionApplied = suppressedCount > 0;

    // Step 2: Complementary suppression (preventing algebraic differencing)
    // If exactly one cell is suppressed, an attacker can subtract visible cells from the known total:
    // hidden_cell = total_known - sum(visible_cells).
    // To prevent this residual disclosure, suppress a second cell (the smallest visible cell).
    if (suppressedCount === 1 && processedGroups.length > 1) {
      // Find the unsuppressed cell with the lowest count
      let minIdx = -1;
      let minRawCount = Number.MAX_SAFE_INTEGER;

      for (let i = 0; i < rawCells.length; i++) {
        if (!processedGroups[i].suppressed && rawCells[i].count < minRawCount) {
          minRawCount = rawCells[i].count;
          minIdx = i;
        }
      }

      if (minIdx !== -1) {
        processedGroups[minIdx].orderCount = null;
        processedGroups[minIdx].suppressed = true;
        suppressionApplied = true;
      }
    }

    // If ALL cells in the dimension group are suppressed or volume is too small to disclose
    const allSuppressed = processedGroups.every((g) => g.suppressed);
    if (allSuppressed || rawTotalKnown < DISCLOSURE_THRESHOLD) {
      return {
        dimension,
        model: 'last_touch',
        basis: 'placed_orders',
        period: month,
        releaseId,
        asOf: asOfDate.toISOString(),
        approximate: true,
        coverage: 'insufficient_data',
        reason: 'insufficient_volume_for_disclosure_control',
        groups: processedGroups,
        knownOrderCount: null,
        unknownOrderCount: null,
        suppressionApplied: true,
      };
    }

    // Step 3: Round totals down to tens; omit totals if they would reconstruct a lone hidden cell
    let knownOrderCount: number | null = Math.floor(rawTotalKnown / 10) * 10;
    let unknownOrderCount: number | null =
      Math.floor(rawUnknownCount / 10) * 10;

    // If suppression is active and there are only 2 cells total, revealing the total reveals both cells!
    if (suppressionApplied && processedGroups.length <= 2) {
      knownOrderCount = null;
    }

    return {
      dimension,
      model: 'last_touch',
      basis: 'placed_orders',
      period: month,
      releaseId,
      asOf: asOfDate.toISOString(),
      approximate: true,
      coverage: 'complete',
      groups: processedGroups,
      knownOrderCount,
      unknownOrderCount,
      suppressionApplied,
    };
  }

  private insufficientDataResponse(
    dimension: AudienceDimension,
    period: string,
    reason: string,
    asOfDate: Date,
  ): AudienceReportView {
    return {
      dimension,
      model: 'last_touch',
      basis: 'placed_orders',
      period,
      releaseId: null,
      asOf: asOfDate.toISOString(),
      approximate: true,
      coverage: 'insufficient_data',
      reason,
      groups: [],
      knownOrderCount: null,
      unknownOrderCount: null,
      suppressionApplied: false,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Release Lifecycle & Withdrawal Management
  // ---------------------------------------------------------------------------

  /**
   * Publishes an immutable monthly audience release into aggregation_batches.
   */
  async publishAudienceRelease(params: {
    dimension: AudienceDimension;
    month: string;
    cells: RawDemographicCell[];
    unknownCount: number;
    asOfDate?: Date;
  }): Promise<AudienceReleaseMetadata> {
    const {
      dimension,
      month,
      cells,
      unknownCount,
      asOfDate = new Date(),
    } = params;

    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr, 10);
    const monthNum = parseInt(monthStr, 10);
    const monthStart = new Date(Date.UTC(year, monthNum - 1, 1, 0, 0, 0));
    const monthEnd = new Date(Date.UTC(year, monthNum, 1, 0, 0, 0));

    const releaseId = randomUUID();
    const metadata: AudienceReleaseMetadata = {
      schema_version: 1,
      release_id: releaseId,
      dimension,
      month,
      state: 'published',
    };

    const key = `${dimension}:${month}`;
    this.memoryReleases.set(key, {
      metadata,
      cells,
      unknownCount,
      monthStart,
      monthEnd,
      created_at: new Date(),
    });

    if (this.db.isConfigured()) {
      let totalCount = unknownCount;
      for (const c of cells) totalCount += c.count;

      await this.db.query(
        `INSERT INTO aggregation_batches (
           id, source_class, window_start, window_end, received_watermark,
           definition_version, generation, status, source_count, source_control_totals,
           checkpoint, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          releaseId,
          'audience.release',
          monthStart,
          monthEnd,
          asOfDate,
          1,
          1,
          'verified',
          totalCount,
          JSON.stringify(metadata),
          JSON.stringify({ cells, unknownCount }),
          new Date(),
        ],
      );
    }

    return metadata;
  }

  /**
   * Withdraws an entire dimension/month audience release.
   * Supersedes the batch and marks state as withdrawn. Never issues subtractable revised counts.
   */
  async withdrawAudienceRelease(
    dimension: AudienceDimension,
    month: string,
    reason: string,
  ): Promise<void> {
    const key = `${dimension}:${month}`;
    const existing = this.memoryReleases.get(key);

    if (existing) {
      existing.metadata.state = 'withdrawn';
      existing.metadata.withdrawn_at = new Date().toISOString();
      existing.metadata.withdrawal_reason = reason;
    }

    if (this.db.isConfigured() && existing) {
      await this.db.query(
        `UPDATE aggregation_batches
         SET status = 'superseded',
             source_control_totals = $1
         WHERE id = $2`,
        [JSON.stringify(existing.metadata), existing.metadata.release_id],
      );
    }
  }

  private async resolveRelease(
    dimension: AudienceDimension,
    month: string,
  ): Promise<{
    metadata: AudienceReleaseMetadata;
    cells: RawDemographicCell[];
    unknownCount: number;
  } | null> {
    const key = `${dimension}:${month}`;
    const mem = this.memoryReleases.get(key);
    if (mem) {
      return {
        metadata: mem.metadata,
        cells: mem.cells,
        unknownCount: mem.unknownCount,
      };
    }

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        source_control_totals: AudienceReleaseMetadata;
        checkpoint: { cells: RawDemographicCell[]; unknownCount: number };
      }>(
        `SELECT id, source_control_totals, checkpoint
         FROM aggregation_batches
         WHERE source_class = 'audience.release'
           AND source_control_totals->>'dimension' = $1
           AND source_control_totals->>'month' = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [dimension, month],
      );

      if (res.rows.length > 0) {
        const row = res.rows[0];
        return {
          metadata: row.source_control_totals,
          cells: row.checkpoint.cells,
          unknownCount: row.checkpoint.unknownCount,
        };
      }
    }

    return null;
  }
}
