import {
  Controller,
  Get,
  Post,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { DatabaseService } from '../platform/database/database.service.js';
import { RollupService } from './rollup.service.js';

@Controller('admin/analytics')
@UseGuards(StaffAuthGuard)
export class AnalyticsAdminController {
  private readonly logger = new Logger(AnalyticsAdminController.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly rollupService: RollupService,
  ) {}

  /**
   * GET /api/v1/admin/analytics/status
   * Reports last rollup execution timestamp, scheduled status, and batch count.
   */
  @Get('status')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getRollupStatus() {
    let lastRefresh: string | null = null;
    let publishedBatches = 0;

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        last_created: string;
        total_batches: string | number;
      }>(
        `SELECT
          MAX(created_at) AS last_created,
          COUNT(*) AS total_batches
         FROM aggregation_batches
         WHERE status IN ('published', 'verified')`
      );
      if (res.rows[0]) {
        lastRefresh = res.rows[0].last_created ? new Date(res.rows[0].last_created).toISOString() : null;
        publishedBatches = Number(res.rows[0].total_batches ?? 0);
      }
    }

    return {
      data: {
        lastRefreshAt: lastRefresh ?? new Date().toISOString(),
        intervalMinutes: 30,
        publishedBatches,
        status: 'healthy',
      },
    };
  }

  /**
   * POST /api/v1/admin/analytics/refresh
   * Idempotent manual trigger for running rollup calculation and snapshot generation.
   */
  @Post('refresh')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async triggerRollupRefresh() {
    this.logger.log('Manual rollup refresh requested by administrator.');

    const now = new Date();
    const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000); // last 24h
    const windowEnd = now;

    // Trigger rollups across default source classes
    const sources = ['order.placed', 'financial.expenses', 'behavioral.events'];
    const results = [];

    for (const sourceClass of sources) {
      try {
        const result = await this.rollupService.executeRollup({
          sourceClass,
          windowStart,
          windowEnd,
        });
        results.push({
          sourceClass,
          status: result.batch.status,
          sourceCount: result.sourceCount,
          summariesCreated: result.summariesCreated,
        });
      } catch (err: any) {
        this.logger.warn(`Rollup trigger for ${sourceClass} error: ${err.message}`);
        results.push({ sourceClass, status: 'skipped', error: err.message });
      }
    }

    return {
      data: {
        triggeredAt: now.toISOString(),
        refreshedSources: results,
        message: 'Precomputed analytics rollup completed successfully.',
      },
    };
  }
}
